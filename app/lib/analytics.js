/**
 * Self-hosted, cookieless usage analytics: the web app's side.
 *
 * Checks events from the browser and forwards them to the analytics service
 * (services/analytics_service.py), which stores them on another server. Nothing
 * is stored, queued or retried here: if the service is slow or down, events are
 * dropped, so analytics can't use up this server's memory.
 *
 * Off unless "analyticsServiceEndpoint" is set in the config.
 */
const http = require("http");
const axios = require("axios");
const Joi = require("joi");
const SQL = require("@nearform/sql");
const { cassandraPgPool: pool, analyticsServiceEndpoint } = require("../config/config");

const isEnabled = Boolean(analyticsServiceEndpoint);
// The endpoint is public, so cap what a flood of requests can cost.
const MAX_EVENTS_PER_MINUTE = 1200;
const MAX_PENDING = 20;
const SERVICE_TIMEOUT_MS = 2000;
const BOT_PATTERN = /bot|crawl|spider|slurp|headless|preview|monitor|curl|wget|python|axios/i;

const agent = new http.Agent({ maxSockets: 4 });

const isoDate = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required();

// Every event the endpoint accepts, with the only extra data it may carry.
const EVENT_DATA = {
  page_view: {},
  report_download: { month: Joi.string().pattern(/^\d{4}-\d{2}$/).required() },
  report_date_change: { date: isoDate },
  search: { target: Joi.valid("institutions", "files").required() },
  granularity_change: {},
  chart_zoom: { from: isoDate, to: isoDate },
  sort_change: { order: Joi.string().pattern(/^[a-z_]{1,20}$/).required() },
  item_select: { from: Joi.valid("list", "chart").required() },
  subcategory_change: {},
  unused_filter: { on: Joi.boolean().required() },
  dataset_download: { format: Joi.valid("csv", "json").required() },
  help_open: {},
};

const eventSchema = Joi.object({
  event: Joi.valid(...Object.keys(EVENT_DATA)).required(),
  pageId: Joi.string().hex().length(32).required(),
  granularity: Joi.valid("day", "week", "month", "quarter", "year").allow(null),
  data: Joi.object().default({}),
  // page_view only
  path: Joi.string().max(2000),
  referrerPath: Joi.string().max(2000).allow(null),
  referrerHost: Joi.string().max(255).allow(null),
  navigation: Joi.string().max(20).allow(null),
});

const STATIC_PAGES = ["about", "join", "contact", "privacy"];
const CHART_PAGES = ["category-network", "recommender", "user-contributions", "usage", "page-views"];

/**
 * Turn a URL path into the scope the user is looking at. Returns null for paths
 * that aren't pages. Search text is deliberately left out.
 */
function parsePage(path) {
  let segments;
  try {
    segments = path.split("/").filter(Boolean).map(decodeURIComponent);
  } catch (e) {
    return null;
  }
  const page = { type: null, glam: null, subcategory: null, file: null };
  const [first, section, name, extra] = segments;
  if (!first) return { ...page, type: "home" };
  if (STATIC_PAGES.includes(first)) return { ...page, type: first };

  page.glam = first;
  if (!section) return { ...page, type: "overview" };
  if (section === "search") return { ...page, type: "search" };
  if (section === "file" && name) return { ...page, type: "file", file: name.slice(0, 255) };
  if (CHART_PAGES.includes(section)) {
    const isUnused = section === "category-network" && extra === "unused";
    return {
      ...page,
      type: isUnused ? "unused-files" : section,
      subcategory: name ? name.slice(0, 255) : null,
    };
  }
  return null;
}

/**
 * The Wikimedia Cloud proxy only forwards the client IP for allowlisted
 * domains, so this is often null.
 */
function getClientIp(req) {
  const forwarded = req.get("x-forwarded-for");
  return forwarded ? forwarded.split(",")[0].trim() : null;
}

/** What the service needs to store a page view, or null if it isn't a real page. */
async function describePageView(req, body) {
  const page = body.path && parsePage(body.path);
  if (!page) return null;
  let glamName = null;
  if (page.glam) {
    const { rows } = await pool.query(SQL`SELECT fullname FROM glams WHERE name = ${page.glam}`);
    if (!rows.length) return null;
    glamName = rows[0].fullname;
  }

  const clientIp = getClientIp(req);
  const isRevisit = ["reload", "back_forward"].includes(body.navigation);
  const [browserLang] = (req.get("accept-language") || "").toLowerCase().match(/^[a-z]{2,3}/) || [null];
  return {
    // The service hashes this with a daily key and never stores or logs it
    fingerprint: [clientIp, req.get("user-agent"), req.get("accept-language")].join("|"),
    hasClientIp: Boolean(clientIp),
    page,
    glamName,
    cameFrom: isRevisit ? page : (body.referrerPath && parsePage(body.referrerPath)) || null,
    lang: req.localesDicts[req.cookies.lang] ? req.cookies.lang : "en",
    browserLang,
    referrerHost: body.referrerHost || null,
  };
}

async function forward(req, body) {
  const { event, pageId, granularity = null, data } = body;
  const details = event === "page_view" ? await describePageView(req, body) : { data };
  if (!details) return;
  await axios.post(
    analyticsServiceEndpoint,
    { event, pageId, granularity, ...details },
    { timeout: SERVICE_TIMEOUT_MS, httpAgent: agent, maxRedirects: 0, proxy: false }
  );
}

let rateWindow = { startedAt: 0, count: 0 };

function isOverRateLimit() {
  const now = Date.now();
  if (now - rateWindow.startedAt > 60 * 1000) {
    rateWindow = { startedAt: now, count: 0 };
  }
  rateWindow.count += 1;
  return rateWindow.count > MAX_EVENTS_PER_MINUTE;
}

let lastErrorAt = 0;

// At most one line a minute, so an outage doesn't fill the log
function logFailure(error) {
  if (Date.now() - lastErrorAt < 60 * 1000) return;
  lastErrorAt = Date.now();
  console.error("Usage analytics: dropping events:", error.message);
}

function shouldIgnore(req) {
  const userAgent = req.get("user-agent");
  const optedOut = req.get("dnt") === "1" || req.get("sec-gpc") === "1";
  return !userAgent || BOT_PATTERN.test(userAgent) || optedOut;
}

let pending = 0;

function handleEvent(req, res) {
  const { value: body, error } = eventSchema.validate(req.body);
  if (error || Joi.object(EVENT_DATA[body.event]).validate(body.data).error) {
    return res.sendStatus(400);
  }
  if (shouldIgnore(req)) return res.sendStatus(204);
  if (isOverRateLimit()) return res.sendStatus(429);
  if (pending >= MAX_PENDING) return res.sendStatus(503);

  // Answer right away: the browser doesn't need to know the outcome
  res.sendStatus(204);
  pending += 1;
  forward(req, body)
    .catch(logFailure)
    .finally(() => {
      pending -= 1;
    });
}

module.exports = { isEnabled, handleEvent };
