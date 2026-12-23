/**
 * Queries to the Commons replica databases.
 *
 * Commons is split over two clusters that can't be joined in one query: the links tables
 * (categorylinks, linktarget, globalimagelinks, with a copy of page) and all the others.
 */
const mariadb = require("mariadb");

const LINKS_HOST = "links.commonswiki.analytics.db.svc.wikimedia.cloud";
const TITLES_PER_QUERY = 5000;
const CATEGORY_NAMESPACE = 14;
const FILE_NAMESPACE = 6;

// Commons stores text in binary columns
function readTextAsString(column, next) {
  const value = next();
  return Buffer.isBuffer(value) ? value.toString() : value;
}

// Pools replace a connection that was closed while the other cluster was working
function connect(options) {
  const openPool = (host) =>
    mariadb.createPool({ ...options, host, connectionLimit: 1, typeCast: readTextAsString });
  const main = openPool(options.host);
  const links = openPool(LINKS_HOST);

  // Yields, in batches, the pages of a namespace that are directly in any of the categories.
  // detailsSql gets their details from the main cluster; pages without any are left out.
  async function* findMembers(categories, namespace, detailsSql) {
    const members = await links.query(
      `SELECT page_title AS title, lt_title AS cl_to
      FROM categorylinks
      JOIN linktarget ON cl_target_id = lt_id
      JOIN page ON page_id = cl_from
      WHERE lt_namespace = ${CATEGORY_NAMESPACE}
      AND lt_title IN (?)
      AND page_namespace = ${namespace}`,
      [categories]
    );
    for (let i = 0; i < members.length; i += TITLES_PER_QUERY) {
      const batch = members.slice(i, i + TITLES_PER_QUERY);
      const rows = await main.query(detailsSql, [batch.map((member) => member.title)]);
      const details = new Map(rows.map((row) => [row.title, row]));
      yield batch
        .filter((member) => details.has(member.title))
        .map((member) => ({ ...member, ...details.get(member.title) }));
    }
  }

  return {
    async getCategory(title) {
      const [category] = await main.query(
        "SELECT cat_subcats, cat_files FROM category WHERE cat_title = ?",
        [title]
      );
      if (category === undefined) throw new Error(`Category ${title} is not on Commons`);
      return category;
    },

    getSubcategories: (categories) =>
      findMembers(
        categories,
        CATEGORY_NAMESPACE,
        "SELECT cat_title AS title, cat_subcats, cat_files FROM category WHERE cat_title IN (?)"
      ),

    getImages: (category) =>
      findMembers(
        [category],
        FILE_NAMESPACE,
        `SELECT img_name AS title, actor_name, img_timestamp, img_size
        FROM image
        JOIN actor ON img_actor = actor_id
        WHERE img_name IN (?)`
      ),

    getUsages: (categories) =>
      links.query(
        `SELECT gil_wiki, gil_page_title, gil_to
        FROM globalimagelinks
        JOIN page ON gil_to = page_title AND page_namespace = ${FILE_NAMESPACE}
        JOIN categorylinks ON page_id = cl_from
        JOIN linktarget ON cl_target_id = lt_id
        WHERE lt_namespace = ${CATEGORY_NAMESPACE}
        AND lt_title IN (?)
        AND gil_page_namespace_id = 0`,
        [categories]
      ),
  };
}
exports.connect = connect;
