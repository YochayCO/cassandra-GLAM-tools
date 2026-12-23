/**
 * Refresh a GLAM's categories, images and usages from Commons.
 *
 * Usage: ENV=<environment> node etl/etl.js <GLAM name>
 */
const { connect } = require("./commons.js");

const CATEGORIES_PER_QUERY = 40;
const USAGE_CATEGORIES_PER_QUERY = 10;

const log = (...args) =>
  console.log(new Date().toLocaleString() + ":", ...args);

const quote = (text) => "'" + text.replace(/'/g, "''") + "'";

// 20180202182521 -> 2018-02-02 18:25:21
const convertTimestamp = (timestamp) =>
  timestamp.replace(/^(....)(..)(..)(..)(..)(..)$/, "$1-$2-$3 $4:$5:$6");

// The root category and everything below it. A category found again before its own
// subcategories were read is listed again, so that all its parents are stored.
async function findCategories(commons, root, limit) {
  const categories = [{ title: root, cl_to: "ROOT", level: 0, ...(await commons.getCategory(root)) }];
  const visited = new Map();

  let i = 0;
  while (i < categories.length) {
    if (categories.length >= limit) {
      throw new Error(`Number of categories (${categories.length}) exceeded limit in config`);
    }
    log(`At ${i} of ${categories.length}`);
    const group = categories.slice(i, i + CATEGORIES_PER_QUERY);
    i += group.length;
    for (const category of group) {
      if (!visited.has(category.title)) visited.set(category.title, category);
    }

    for await (const rows of commons.getSubcategories(group.map((category) => category.title))) {
      for (const row of rows) {
        // Skipping visited categories prevents loops
        if (!visited.has(row.title)) {
          categories.push({ ...row, level: visited.get(row.cl_to).level + 1 });
        }
      }
    }
  }
  return categories;
}

async function storeCategories(db, categories) {
  const statements = categories.map(
    ({ title, cat_subcats, cat_files, cl_to, level }) =>
      `select * from addCategory(${quote(title)},${cat_subcats},${cat_files},${quote(cl_to)},${level});`
  );
  await db.query(
    ["delete from categories; update images set is_alive=false;", ...statements].join("\n")
  );
}

async function importImages(commons, db, titles, limit) {
  let count = 0;
  for (const [i, title] of titles.entries()) {
    if (count >= limit) throw new Error(`Number of images (${count}) exceeded limit in config`);
    log(`At ${i} of ${titles.length}`);
    for await (const images of commons.getImages(title)) {
      const statements = images.map(
        ({ title, actor_name, img_timestamp, img_size, cl_to }) =>
          `select * from addImage(${quote(title)},${quote(actor_name)},` +
          `'${convertTimestamp(img_timestamp)}',${img_size},${quote(cl_to)});`
      );
      await db.query(statements.join("\n"));
      count += images.length;
    }
  }
  return count;
}

async function importUsages(commons, db, titles) {
  for (let i = 0; i < titles.length; i += USAGE_CATEGORIES_PER_QUERY) {
    log(`At ${i} of ${titles.length}`);
    const usages = await commons.getUsages(titles.slice(i, i + USAGE_CATEGORIES_PER_QUERY));
    const statements = usages.map(
      ({ gil_wiki, gil_page_title, gil_to }) =>
        `select * from addUsage(${quote(gil_wiki)},${quote(gil_page_title)},${quote(gil_to)});`
    );
    await db.query(statements.join("\n"));
  }
}

async function importGlam(commons, glam, limits) {
  const db = glam.connection;

  log("Loading categories...");
  const categories = await findCategories(commons, glam.category.replace(/ /g, "_"), limits.categories);
  await storeCategories(db, categories);
  log("Number of categories: " + categories.length);

  const titles = categories.map((category) => category.title);
  log("Loading images...");
  log("Number of images: " + (await importImages(commons, db, titles, limits.images)));

  log("Loading usages...");
  await importUsages(commons, db, titles);

  log("Running doMaintenance() on glam database");
  await db.query("select * from doMaintenance();");
}
exports.importGlam = importGlam;

async function main(name) {
  const config = require("../config/config.js");
  const glam = (await config.loadGlams())[name];
  if (glam === undefined) throw new Error("Unknown GLAM name");

  log("Working for " + glam.fullname);
  await importGlam(connect(config.wmflabs), glam, config.limits);
}

if (require.main === module) {
  main(process.argv[2]).then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    }
  );
}
