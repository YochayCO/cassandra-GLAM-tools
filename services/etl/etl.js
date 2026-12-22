const config = require("../config/config.js");
const { connect } = require("./commons.js");

const log = (...args) =>
  console.log(new Date().toLocaleString() + ":", ...args);

const CONST_USE_PER_QUERY = 10;
const CONST_CAT_PER_QUERY = 40;

var commons;
var images;
var catQueue;
var catHead = 0;
var imgIndex;
var countImages = 0;
var catFreeTail = 0;
var usages;
var usagindex = 0;
var glam;

async function finalize(failure) {
  log("===========================================");
  log("Number of categories: " + catFreeTail);
  log("Number of images: " + countImages);

  if (failure === true) {
    throw new Error('Process failed');
  }
  log("Running doMaintenance() on glam database");
  await glam.connection.query("select * from doMaintenance();");
}

function searchCatQueue(page) {
  var i = 0;
  while (i < catHead) {
    if (catQueue[i].page_title == page) break;
    i++;
  }
  if (i == catHead) i = -1;
  return i;
}

async function wikiOpen(starting_cat) {
  catQueue = [];
  catFreeTail = 1;
  catHead = 0;
  catQueue[0] = new Object();
  catQueue[0].page_title = starting_cat;
  catQueue[0].level = 0;
  catQueue[0].cat_subcats = 0;
  catQueue[0].cat_files = 0;
  catQueue[0].father = "ROOT";
  log("===========================================");
  log("Loading categories...");

  const { cat_subcats, cat_files } = await commons.getCategory(starting_cat);
  catQueue[0].cat_subcats = cat_subcats;
  catQueue[0].cat_files = cat_files;
  await getLevelChilds();
}

async function getLevelChilds() {
  if (catHead >= catFreeTail) {
    // all visited
    await afterCategories();
    return;
  }

  if (catFreeTail >= config.limits["categories"]) {
    log(`Number of categories(${catFreeTail}) exceeded limit in config`);
    await finalize(true);
  }

  log("At " + catHead + " of " + catFreeTail);
  const categories = catQueue.slice(catHead, catHead + CONST_CAT_PER_QUERY).map((cat) => cat.page_title);
  catHead += categories.length;

  const rows = await commons.getSubcategories(categories);
  for (var k = 0; k < rows.length; k++) {
    var newPage = rows[k].title;
    var father = rows[k].cl_to;
    if (searchCatQueue(newPage) == -1) {
      //prevent loops
      var fatherIndex = searchCatQueue(father);
      catQueue[catFreeTail] = new Object();
      catQueue[catFreeTail].page_title = newPage;
      catQueue[catFreeTail].cat_subcats = rows[k].cat_subcats;
      catQueue[catFreeTail].cat_files = rows[k].cat_files;
      catQueue[catFreeTail].level = catQueue[fatherIndex].level + 1;
      catQueue[catFreeTail].father = father;

      catFreeTail++;
    }
  }
  await getLevelChilds();
}

async function afterCategories() {
  let storage_query =
    "delete from categories; update images set is_alive=false; ";
  let i = 0;
  while (i < catFreeTail) {
    let temp = "";
    let Cat = catQueue[i];
    temp +=
      "select * from addCategory('" +
      Cat.page_title.replace(/'/g, "''") +
      "'," +
      Cat.cat_subcats +
      "," +
      Cat.cat_files +
      ",'" +
      Cat.father.replace(/'/g, "''") +
      "'," +
      Cat.level +
      ");\r\n";
    storage_query += temp;
    i++;
  }

  log("Updating Postgres data...");
  await glam.connection.query(storage_query);
  log("Completed!");
  log("===========================================");
  log("Now loading images...");
  catHead = 0;
  imgIndex = 0;
  await loadImages();
}

async function loadImages() {
  if (catHead >= catFreeTail) {
    log("===========================================");
    log("Loading usages...");
    usages = [];
    usagindex = 0;
    catHead = 0;
    await loadUsages();
    return;
  }

  if (countImages >= config.limits["images"]) {
    log(`The number of images (${countImages}) exceeded limit in config`);
    await finalize(true);
  }

  // TODO can be optimized looking for files number and merging little cats calls
  log("At " + catHead + " of " + catFreeTail);
  const category = catQueue[catHead].page_title;
  catHead++;

  for await (const rows of commons.getImages(category)) {
    images = rows.map((row) => ({
      img_name: row.title,
      img_user_text: row.actor_name.toString(),
      img_timestamp: convertTimestamp(row.img_timestamp),
      img_size: row.img_size,
      cl_to: row.cl_to,
    }));
    imgIndex = images.length;
    countImages += images.length;
    await loadImagesIntoDB();
  }
  await loadImages();
}

var convertTimestamp = function (timestamp) {
  const TS = timestamp.toString();
  let retval =
    TS.substring(0, 4) +
    "-" +
    TS.substring(4, 6) +
    "-" +
    TS.substring(6, 8) +
    " " +
    TS.substring(8, 10) +
    ":" +
    TS.substring(10, 12) +
    ":" +
    TS.substring(12, 14);
  return retval;
};

async function loadImagesIntoDB() {
  let storage_query = ""; //"update images set is_alive=false;";
  let i = 0;
  while (i < imgIndex) {
    let temp = "";
    let img = images[i];
    temp +=
      "select * from addImage('" +
      img.img_name.replace(/'/g, "''") +
      "','" +
      img.img_user_text.replace(/'/g, "''") +
      "','" +
      img.img_timestamp +
      "'," +
      img.img_size +
      ",'" +
      img.cl_to.replace(/'/g, "''") +
      "');\r\n";
    storage_query += temp;
    if (i % 10000 == 0) {
      log("Adding 10,000 images to database");
      await glam.connection.query(storage_query);
      storage_query = "";
    }
    i++;
  }
  log("Updating Postgres data...");
  if (storage_query) {
    await glam.connection.query(storage_query);
  }
}

async function loadUsages() {
  if (catHead >= catFreeTail) {
    await afterUsages();
    return;
  }
  log("At " + catHead + " of " + catFreeTail);
  const categories = catQueue.slice(catHead, catHead + CONST_USE_PER_QUERY).map((cat) => cat.page_title);
  catHead += categories.length;

  const rows = await commons.getUsages(categories);
  for (var k = 0; k < rows.length; k++) {
    usages[usagindex] = new Object();
    usages[usagindex].gil_wiki = rows[k].gil_wiki;
    usages[usagindex].gil_page_title = rows[k].gil_page_title.toString();
    usages[usagindex].gil_to = rows[k].gil_to.toString();
    usagindex++;
  }
  await loadUsages();
}

async function afterUsages() {
  let i = 0;
  storage_query = "";
  while (i < usagindex) {
    let temp = "";
    let use = usages[i];
    temp +=
      "select * from addUsage('" +
      use.gil_wiki +
      "','" +
      use.gil_page_title.replace(/'/g, "''") +
      "','" +
      use.gil_to.replace(/'/g, "''") +
      "');\r\n";
    storage_query += temp;
    i++;
  }

  log("Updating Postgres data...");
  await glam.connection.query(storage_query);
  await finalize();
}

// ENTRY POINT
if (process.argv.length != 3) {
  log("Missing GLAM name");
  process.exit(1);
}

config.loadGlams().then(async (glams) => {
  glam = glams[process.argv[2]];

  if (glam === undefined) {
    log("Unknown GLAM name");
    process.exit(1);
  }

  log("Application launched...");
  commons = connect(config.wmflabs);

  log("Working for " + glam.fullname);
  await wikiOpen(glam.category.replace(/ /g, "_"));
  process.exit(0);
}).catch(e => {
    console.error(e);
    process.exit(1);
});
