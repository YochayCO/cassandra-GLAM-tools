const { pipeline } = require("stream/promises");
const stringify = require("csv-stringify");
const { GLAM_POOL_SIZE } = require("./db");

// Each download keeps a database connection until the client has finished reading,
// so leave some connections for the pages.
const MAX_DOWNLOADS = GLAM_POOL_SIZE - 2;
// In practice, a stalled download is stopped after up to twice this time
const STALL_TIMEOUT_MS = 60 * 1000;
const ROWS_PER_FETCH = 100;

let activeDownloads = 0;

async function* readLines(client, header, rowToLines) {
  yield header;
  let rows;
  do {
    ({ rows } = await client.query(`FETCH ${ROWS_PER_FETCH} FROM download`));
    for (const row of rows) yield* rowToLines(row);
  } while (rows.length > 0);
}

/**
 * Send a query's result as CSV, reading rows from the database only as fast as the
 * client downloads them. For results that may be too large to hold in memory.
 */
async function sendCsvDownload(res, pool, { query, parameters, header, rowToLines }) {
  if (activeDownloads >= MAX_DOWNLOADS) {
    res.set("Retry-After", "60").sendStatus(503);
    return;
  }
  activeDownloads++;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN READ ONLY");
    await client.query(`DECLARE download NO SCROLL CURSOR FOR ${query}`, parameters);

    res.set("Content-Type", "text/csv");
    res.setTimeout(STALL_TIMEOUT_MS, () => res.destroy());
    await pipeline(
      readLines(client, header, rowToLines),
      stringify({ delimiter: ";", record_delimiter: "windows" }),
      res
    );
    await client.query("COMMIT");
    client.release();
  } catch (err) {
    // Closes the connection, because its transaction is still open
    if (client) client.release(err);
    throw err;
  } finally {
    activeDownloads--;
  }
}
exports.sendCsvDownload = sendCsvDownload;
