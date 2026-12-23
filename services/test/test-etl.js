/**
 * Run with: node services/test/test-etl.js
 *
 * Runs the import on a small made-up Commons. The fake clusters check which tables a query
 * uses and how many titles it asks for, but don't run its SQL.
 */
const assert = require("assert");
const mariadb = require("mariadb");
const { connect } = require("../etl/commons.js");
const { importGlam } = require("../etl/etl.js");

const MAIN_HOST = "main.example";
const TABLES = {
  main: ["category", "image", "actor", "page"],
  links: ["categorylinks", "linktarget", "globalimagelinks", "page"],
};
const LIMITS = { categories: 1000, images: 100000 };
const CATEGORY_NAMESPACE = 14;
const FILE_NAMESPACE = 6;

let commons; // the made-up Commons of the current test
let queries; // the queries sent to it

// members: { category: [its subcategories and files] }
function createCommons({ members, usages = [], withoutDetails = [] }) {
  const isCategory = (title) => title in members;
  const text = (value) => Buffer.from(value);
  const subcategories = (title) => members[title].filter(isCategory);
  const files = (title) => members[title].filter((member) => !isCategory(member));
  const hasDetails = (title) => !withoutDetails.includes(title);

  return {
    categorylinks: (titles, sql) => {
      const namespace = Number(sql.match(/page_namespace = (\d+)/)[1]);
      const find = { [CATEGORY_NAMESPACE]: subcategories, [FILE_NAMESPACE]: files }[namespace];
      return titles.flatMap((title) =>
        find(title).map((member) => ({ title: text(member), cl_to: text(title) }))
      );
    },
    category: (titles) =>
      titles
        .filter((title) => isCategory(title) && hasDetails(title))
        .map((title) => ({
          title: text(title),
          cat_subcats: subcategories(title).length,
          cat_files: files(title).length,
        })),
    image: (titles) =>
      [...new Set(titles)].filter(hasDetails).map((title) => ({
        title: text(title),
        actor_name: text("O'Hara"),
        img_timestamp: text("20180202182521"),
        img_size: 100,
      })),
    globalimagelinks: (titles) =>
      titles.flatMap((title) =>
        usages
          .filter(([, , file]) => files(title).includes(file))
          .map(([wiki, page, file]) => ({
            gil_wiki: text(wiki),
            gil_page_title: text(page),
            gil_to: text(file),
          }))
      ),
  };
}

mariadb.createPool = ({ host, typeCast }) => {
  const cluster = host === MAIN_HOST ? "main" : "links";
  return {
    async query(sql, [parameter]) {
      const tables = [...sql.matchAll(/(?:FROM|JOIN) (\w+)/g)].map((match) => match[1]);
      for (const table of tables) {
        assert(TABLES[cluster].includes(table), `${table} is not on the ${cluster} cluster`);
      }
      const titles = [].concat(parameter);
      queries.push({ table: tables[0], titles });
      return commons[tables[0]](titles, sql).map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, typeCast({}, () => value)])
        )
      );
    },
  };
};

// Import a GLAM and return the statements its database got
async function run(fake, { category = "Root", limits = LIMITS } = {}) {
  commons = createCommons(fake);
  queries = [];
  const statements = [];
  const connection = { query: async (sql) => statements.push(...sql.split("\n").filter(Boolean)) };
  await importGlam(connect({ host: MAIN_HOST }), { category, connection }, limits);
  return statements;
}

const calls = (statements, name) =>
  statements
    .filter((statement) => statement.includes(name + "("))
    .map((statement) => statement.slice(statement.indexOf("(") + 1, -2));

const tests = {
  async "stores everything in order"() {
    const statements = await run(
      {
        members: { Museum_photos: ["Paintings", "Hall.jpg"], Paintings: ["Mona.jpg"] },
        usages: [["enwiki", "Mona_Lisa", "Mona.jpg"]],
      },
      { category: "Museum photos" }
    );
    assert.deepStrictEqual(statements, [
      "delete from categories; update images set is_alive=false;",
      "select * from addCategory('Museum_photos',1,1,'ROOT',0);",
      "select * from addCategory('Paintings',0,1,'Museum_photos',1);",
      "select * from addImage('Hall.jpg','O''Hara','2018-02-02 18:25:21',100,'Museum_photos');",
      "select * from addImage('Mona.jpg','O''Hara','2018-02-02 18:25:21',100,'Paintings');",
      "select * from addUsage('enwiki','Mona_Lisa','Mona.jpg');",
      "select * from doMaintenance();",
    ]);
  },

  async "escapes quotes and keeps non-Latin titles"() {
    const statements = await run({
      members: { Root: ["King's"], "King's": ["מוזיאון's.jpg"] },
      usages: [["hewiki", "ציור'", "מוזיאון's.jpg"]],
    });
    assert.deepStrictEqual(calls(statements, "addCategory")[1], "'King''s',0,1,'Root',1");
    assert(calls(statements, "addImage")[0].startsWith("'מוזיאון''s.jpg',"));
    assert.deepStrictEqual(calls(statements, "addUsage"), ["'hewiki','ציור''','מוזיאון''s.jpg'"]);
  },

  async "stops at category loops"() {
    const statements = await run({ members: { Root: ["A"], A: ["B"], B: ["A", "Root"] } });
    assert.deepStrictEqual(calls(statements, "addCategory"), [
      "'Root',1,0,'ROOT',0",
      "'A',1,0,'Root',1",
      "'B',2,0,'A',2",
    ]);
  },

  async "stores every parent of a category and of an image"() {
    const statements = await run({
      members: { Root: ["A", "B"], A: ["Both", "x.jpg"], B: ["Both", "x.jpg"], Both: [] },
    });
    const parents = (name, title) =>
      calls(statements, name)
        .filter((call) => call.startsWith(`'${title}'`))
        .map((call) => call.match(/'(A|B)'/)[1]);
    assert.deepStrictEqual(parents("addCategory", "Both"), ["A", "B"]);
    assert.deepStrictEqual(parents("addImage", "x.jpg"), ["A", "B"]);
  },

  async "leaves out pages without details"() {
    const statements = await run({
      members: { Root: ["Empty", "lost.jpg", "kept.jpg"], Empty: [] },
      withoutDetails: ["Empty", "lost.jpg"],
    });
    assert.strictEqual(calls(statements, "addCategory").length, 1);
    assert.strictEqual(calls(statements, "addImage").length, 1);
    assert(calls(statements, "addImage")[0].startsWith("'kept.jpg'"));
  },

  async "reads a large category in batches, storing each image once"() {
    const files = Array.from({ length: 12001 }, (_, i) => `${i}.jpg`);
    const statements = await run({ members: { Root: files } });
    const sizes = queries.filter(({ table }) => table === "image").map(({ titles }) => titles.length);
    assert.deepStrictEqual(sizes, [5000, 5000, 2001]);
    assert.strictEqual(new Set(calls(statements, "addImage")).size, files.length);
    assert.strictEqual(calls(statements, "addImage").length, files.length);
  },

  async "covers every category when there are many"() {
    const names = Array.from({ length: 95 }, (_, i) => `C${i}`);
    const members = { Root: names };
    for (const name of names) members[name] = [`${name}.jpg`];
    const statements = await run({ members, usages: names.map((name) => ["enwiki", name, `${name}.jpg`]) });
    assert.strictEqual(calls(statements, "addCategory").length, 96);
    assert.strictEqual(calls(statements, "addImage").length, 95);
    assert.strictEqual(calls(statements, "addUsage").length, 95);
  },

  async "fails when the category is not on Commons"() {
    await assert.rejects(run({ members: {} }), /Category Root is not on Commons/);
  },

  async "fails when a limit is exceeded"() {
    const members = { Root: ["A", "1.jpg", "2.jpg"], A: [] };
    await assert.rejects(run({ members }, { limits: { ...LIMITS, categories: 1 } }), /categories \(1\)/);
    await assert.rejects(run({ members }, { limits: { ...LIMITS, images: 2 } }), /images \(2\)/);
  },
};

(async () => {
  console.log = () => {}; // the import's progress
  let failures = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test();
      console.info(`ok    ${name}`);
    } catch (e) {
      failures++;
      console.info(`FAIL  ${name}\n${e.stack}`);
    }
  }
  process.exit(failures ? 1 : 0);
})();
