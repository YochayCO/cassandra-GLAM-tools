/**
 * Self-hosted usage analytics, client side. Sends events to /api/events and
 * keeps nothing in the browser: no cookies, no storage. See lib/analytics.js.
 */
(function () {
  const DEBOUNCE_MS = 1500;
  const SORT_BUTTONS = "#by_num, #by_median, #by_name, #by_proj, #desc_order, #by_total, #by_level";

  let pageId;

  function createId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function getGranularity() {
    const select = document.querySelector("#groupby-select");
    return select ? select.value : null;
  }

  function send(body) {
    const json = JSON.stringify({ pageId, granularity: getGranularity(), ...body });
    navigator.sendBeacon("/api/events", new Blob([json], { type: "application/json" }));
  }

  function trackEvent(event, data = {}) {
    send({ event, data });
  }

  function trackPageView(navigation) {
    pageId = createId();
    const referrer = document.referrer ? new URL(document.referrer) : null;
    const isInternal = referrer && referrer.host === location.host;
    send({
      event: "page_view",
      path: location.pathname,
      referrerPath: isInternal ? referrer.pathname : null,
      referrerHost: referrer && !isInternal ? referrer.host : null,
      navigation,
    });
  }

  // Report only the last of a burst of calls, or when leaving the page
  function debounce(callback) {
    let timer;
    let pendingArgs;
    function flush() {
      clearTimeout(timer);
      if (pendingArgs) callback(...pendingArgs);
      pendingArgs = null;
    }
    window.addEventListener("pagehide", flush);
    return (...args) => {
      pendingArgs = args;
      clearTimeout(timer);
      timer = setTimeout(flush, DEBOUNCE_MS);
    };
  }

  const trackChartZoom = debounce(([...dates]) => {
    if (!dates.length) return;
    const toDay = (date) => new Date(date).toISOString().slice(0, 10);
    trackEvent("chart_zoom", { from: toDay(dates[0]), to: toDay(dates[dates.length - 1]) });
  });

  const trackInstitutionSearch = debounce((input) => {
    if (input.value.trim()) trackEvent("search", { target: "institutions" });
  });

  function onClick(event) {
    // Skip clicks made by scripts, such as re-selecting an item after a redraw
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const closest = (selector) => event.target.closest(selector);

    const link = closest("a[href]");
    if (link) {
      if (closest("#download_dataset")) return trackEvent("dataset_download", { format: "csv" });
      if (closest("#download_json")) return trackEvent("dataset_download", { format: "json" });
      const isSubcategory = /^\/[^/]+\/category-network\/[^/]+\/?$/.test(link.pathname);
      if (link.host === location.host && isSubcategory) trackEvent("subcategory_change");
      return;
    }

    const sortButton = closest(SORT_BUTTONS);
    if (sortButton) {
      if (!sortButton.classList.contains("active_order")) {
        trackEvent("sort_change", { order: sortButton.id });
      }
      return;
    }

    if (closest("#how_to_read_button")) {
      if (!document.querySelector(".how_to_read.show")) trackEvent("help_open");
      return;
    }
    if (closest("[data-open-modal]")) return trackEvent("help_open");

    if (closest("#category_network_container .node")) {
      return trackEvent("item_select", { from: "chart" });
    }
    // Items are only selectable in the lists that have a chart or a file panel
    const item = closest("#right_sidebar_list .list_item, #resultsSearch .list_item");
    if (item && !item.classList.contains("list_item_active")) {
      trackEvent("item_select", { from: "list" });
    }
  }

  function onChange({ target }) {
    if (target.id === "groupby-select") {
      trackEvent("granularity_change");
    } else if (target.id === "reportDate" && target.value) {
      trackEvent("report_date_change", { date: target.value });
    } else if (target.id === "unusedModeCheckbox") {
      trackEvent("unused_filter", { on: target.checked });
    } else if (target.matches("select.autocomplete-categories") && target.selectedIndex > 0) {
      trackEvent("subcategory_change");
    }
  }

  // Capture, because some of the pages' own handlers stop propagation or navigate away
  document.addEventListener("click", onClick, true);
  document.addEventListener("change", onChange, true);
  document.addEventListener("input", ({ target }) => {
    if (target.matches("#searchGlamForm input")) trackInstitutionSearch(target);
  }, true);
  document.addEventListener("submit", ({ target }) => {
    if (target.id === "searchFileForm" && target.elements.fileName.value) {
      trackEvent("search", { target: "files" });
    }
  }, true);

  // Going back can restore a page without loading it again
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) trackPageView("back_forward");
  });

  window.trackEvent = trackEvent;
  window.trackChartZoom = trackChartZoom;

  const [navigation] = performance.getEntriesByType("navigation");
  trackPageView(navigation ? navigation.type : null);
})();
