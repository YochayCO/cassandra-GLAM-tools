const puppeteer = require("puppeteer");

/**
 * A promise, so that simultaneous first requests share one browser
 * @type {Promise<import("puppeteer").Browser>}
 */
let browserPromise;
function getPuppeteerInstance() {
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const reset = () => {
      browserPromise = undefined;
    };
    browserPromise.then((browser) => browser.once("disconnected", reset), reset);
  }
  return browserPromise;
}
exports.getPuppeteerInstance = getPuppeteerInstance;

async function printPDF(html) {
  const instance = await getPuppeteerInstance();
  const page = await instance.newPage();
  try {
    await page.setContent(html, {
      waitUntil: "networkidle0",
    });
    return await page.pdf({
      format: "A4",
      printBackground: true,
    });
  } finally {
    await page.close();
  }
}
exports.printPDF = printPDF;
