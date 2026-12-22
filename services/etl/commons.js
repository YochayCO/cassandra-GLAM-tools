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

// Pools replace a connection that was closed while the other cluster was working
function connect(options) {
  const main = mariadb.createPool({ ...options, connectionLimit: 1 });
  const links = mariadb.createPool({ ...options, host: LINKS_HOST, connectionLimit: 1 });

  // The pages of a namespace that are directly in any of the categories
  async function findMembers(categories, namespace) {
    const rows = await links.query(
      `SELECT page_title, lt_title
      FROM categorylinks
      JOIN linktarget ON cl_target_id = lt_id
      JOIN page ON page_id = cl_from
      WHERE lt_namespace = ${CATEGORY_NAMESPACE}
      AND lt_title IN (?)
      AND page_namespace = ${namespace}`,
      [categories]
    );
    return rows.map((row) => ({ title: row.page_title.toString(), cl_to: row.lt_title.toString() }));
  }

  // Yields the members in batches, with their details from the main cluster.
  // Members without any are left out.
  async function* addDetails(members, sql) {
    for (let i = 0; i < members.length; i += TITLES_PER_QUERY) {
      const batch = members.slice(i, i + TITLES_PER_QUERY);
      const rows = await main.query(sql, [batch.map((member) => member.title)]);
      const details = new Map(rows.map(({ title, ...rest }) => [title.toString(), rest]));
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
      return category;
    },

    async getSubcategories(categories) {
      const subcategories = [];
      const batches = addDetails(
        await findMembers(categories, CATEGORY_NAMESPACE),
        "SELECT cat_title AS title, cat_subcats, cat_files FROM category WHERE cat_title IN (?)"
      );
      for await (const batch of batches) subcategories.push(...batch);
      return subcategories;
    },

    // In batches, because a category can have millions of images
    async *getImages(category) {
      yield* addDetails(
        await findMembers([category], FILE_NAMESPACE),
        `SELECT img_name AS title, actor_name, img_timestamp, img_size
        FROM image
        JOIN actor ON img_actor = actor_id
        WHERE img_name IN (?)`
      );
    },

    getUsages(categories) {
      return links.query(
        `SELECT gil_wiki, gil_page_title, gil_to
        FROM globalimagelinks
        JOIN page ON gil_to = page_title AND page_namespace = ${FILE_NAMESPACE}
        JOIN categorylinks ON page_id = cl_from
        JOIN linktarget ON cl_target_id = lt_id
        WHERE lt_namespace = ${CATEGORY_NAMESPACE}
        AND lt_title IN (?)
        AND gil_page_namespace_id = 0`,
        [categories]
      );
    },
  };
}
exports.connect = connect;
