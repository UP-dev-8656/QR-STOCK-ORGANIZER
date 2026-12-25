(function () {
  "use strict";

  const cfg = window.QR_STOCK_CONFIG || {};
  const cache = window.QrStockCache;
  const store = window.QrStockStore;

  const THEME_STORAGE_KEY = "qrstock_theme_mode";
  const SESSION_STORAGE_KEY = "qrstock_session_v1";
  const AUTH_FAILURE_CODES = {
    AUTH_REQUIRED: true,
    SESSION_INVALID: true,
    SESSION_EXPIRED: true,
    SESSION_REVOKED: true,
    PIN_NOT_CONFIGURED: true,
    PIN_LOCKED: true,
    URL_SESSION_TOKEN_FORBIDDEN: true
  };
  const CACHE_FRESH_MS = (typeof cfg.cacheFreshMs === "number" && cfg.cacheFreshMs > 0)
    ? cfg.cacheFreshMs
    : (5 * 60 * 1000);
  const REQUEST_TIMEOUT_MS = (typeof cfg.requestTimeoutMs === "number" && cfg.requestTimeoutMs > 0)
    ? cfg.requestTimeoutMs
    : 20000;
  const PAGE_SIZE = 50;

  const PAGE_TITLES = {
    dashboard: "Dashboard",
    products: "Products",
    stock: "Stock Overview",
    halls: "Hall-Wise Inventory",
    "hall-detail": "Hall Details",
    locations: "Locations",
    scanner: "QR Scanner",
    transactions: "Transactions",
    production: "Production",
    "weight-ledger": "Raw Material Weight Ledger",
    duplicates: "Duplicate Management",
    reports: "Reports & Export",
    "location-history": "Location History"
  };

  // Transparent runtime metrics for verifying request counts & caching behavior
  const metrics = {
    apiRequests: 0,
    bootstrapRequests: 0,
    notModifiedHits: 0,
    cacheHits: 0,
    backgroundRefreshes: 0,
    duplicateRequestsPrevented: 0,
    lastFetchMs: 0,
    lastPayloadBytes: 0
  };
  window.__QR_STOCK_METRICS__ = metrics;

  function toNumber(val) {
    if (val === null || val === undefined || val === "") return 0;
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function formatQty(val) {
    return toNumber(val).toLocaleString(undefined, { maximumFractionDigits: 3 });
  }

  function formatMoney(val, currency) {
    const code = String(currency || "USD").trim().toUpperCase();
    const n = toNumber(val);
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: code }).format(n);
    } catch (_) {
      return code + " " + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
  }

  function formatDate(val) {
    const ms = toNumber(val);
    if (ms > 0) return new Date(ms).toLocaleString();
    const raw = String(val || "").trim();
    if (!raw) return "—";
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? raw : parsed.toLocaleString();
  }

  function formatRelativeAge(tsMs) {
    const ms = toNumber(tsMs);
    if (ms <= 0) return "never";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return "just now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + "m ago";
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return diffHr + "h ago";
    return Math.floor(diffHr / 24) + "d ago";
  }

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function debounce(fn, delayMs) {
    let timer = null;
    return function () {
      const args = arguments;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        fn.apply(null, args);
      }, delayMs);
    };
  }

  function validateEndpoint(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) throw new Error("Enter your deployed Google Apps Script Web App URL.");
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      throw new Error("URL format is invalid.");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Only HTTPS Apps Script Web App URLs are permitted.");
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") {
      throw new Error("Loopback URLs are not permitted.");
    }
    return parsed;
  }

  const ui = {
    endpoint: "",
    authenticated: false,
    sessionToken: "",
    activePage: "dashboard",
    selectedHallUuid: null,
    previousPageBeforeHistory: "locations",
    selectedLocationBundle: null,
    dupReport: null,
    inFlightFetch: null,
    lockoutTimerId: null,
    isOffline: (typeof navigator !== "undefined" && navigator.onLine === false),
    pages: {
      products: 1,
      stock: 1,
      locations: 1,
      transactions: 1,
      locationHistory: 1
    }
  };

  // Theme management (Hybrid default, persisted safely)
  function applyTheme(mode) {
    const safeMode = (mode === "light" || mode === "dark") ? mode : "hybrid";
    document.documentElement.setAttribute("data-theme", safeMode);
    document.querySelectorAll(".theme-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-theme-mode") === safeMode);
    });
    try { localStorage.setItem(THEME_STORAGE_KEY, safeMode); } catch (_) {}
  }
  const storedTheme = (function () {
    try { return localStorage.getItem(THEME_STORAGE_KEY) || "hybrid"; } catch (_) { return "hybrid"; }
  })();
  applyTheme(storedTheme);
  document.querySelectorAll(".theme-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      applyTheme(btn.getAttribute("data-theme-mode"));
    });
  });

  // Elements
  const appShell = document.getElementById("app-shell");
  const pinLockOverlay = document.getElementById("pin-lock-overlay");
  const pinVerifyForm = document.getElementById("pin-verify-form");
  const pinInput = document.getElementById("pin-input");
  const pinToggleVisBtn = document.getElementById("pin-toggle-vis-btn");
  const pinEyeIconShow = document.getElementById("pin-eye-icon-show");
  const pinEyeIconHide = document.getElementById("pin-eye-icon-hide");
  const pinEndpointWrap = document.getElementById("pin-endpoint-wrap");
  const pinEndpointInput = document.getElementById("pin-endpoint-input");
  const pinErrorBox = document.getElementById("pin-error-box");
  const pinStatusBox = document.getElementById("pin-status-box");
  const pinVerifyBtn = document.getElementById("pin-verify-btn");
  const pinVerifySpinner = document.getElementById("pin-verify-spinner");
  const pinVerifyLabel = document.getElementById("pin-verify-label");
  const sidebarLogoutBtn = document.getElementById("sidebar-logout-btn");
  const topbarLogoutBtn = document.getElementById("topbar-logout-btn");

  const sidebar = document.getElementById("sidebar");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  const menuToggleBtn = document.getElementById("menu-toggle-btn");
  const sidebarCloseBtn = document.getElementById("sidebar-close-btn");
  const mobileMoreBtn = document.getElementById("mobile-more-btn");
  const pageTitle = document.getElementById("page-title");
  const todayDate = document.getElementById("today-date");
  const connectionCard = document.getElementById("connection-card");
  const toggleConnectBtn = document.getElementById("toggle-connect-btn");
  const endpointInput = document.getElementById("endpoint-input");
  const loadBtn = document.getElementById("load-btn");
  const refreshBtn = document.getElementById("refresh-btn");
  const topbarRefreshBtn = document.getElementById("topbar-refresh-btn");
  const cacheStatusPill = document.getElementById("cache-status-pill");
  const loadingSkeleton = document.getElementById("loading-skeleton");
  const statusBanner = document.getElementById("status-banner");
  const errorRetryBar = document.getElementById("error-retry-bar");
  const errorRetryText = document.getElementById("error-retry-text");
  const errorRetryBtn = document.getElementById("error-retry-btn");
  const dupBanner = document.getElementById("dup-banner");
  const syncBadge = document.getElementById("sync-badge");
  const sidebarCompany = document.getElementById("sidebar-company");
  const sidebarDupPill = document.getElementById("sidebar-dup-pill");
  const syncSubtitle = document.getElementById("sync-subtitle");
  const locCard = document.getElementById("location-detail-card");
  const locTitle = document.getElementById("location-detail-title");
  const locMeta = document.getElementById("location-detail-meta");
  const locBody = document.getElementById("location-detail-body");
  const viewLocHistoryBtn = document.getElementById("view-location-history-btn");
  const locHistoryCountPill = document.getElementById("location-history-count-pill");
  const locHistTitle = document.getElementById("loc-hist-title");
  const locHistSubtitle = document.getElementById("loc-hist-subtitle");
  const locHistStatus = document.getElementById("loc-hist-status");
  const locHistList = document.getElementById("loc-hist-list");
  const locHistBackBtn = document.getElementById("loc-hist-back-btn");
  const locHistClearBtn = document.getElementById("loc-hist-clear-btn");
  const txDetailModal = document.getElementById("tx-detail-modal");
  const txDetailModalBody = document.getElementById("tx-detail-modal-body");
  const txDetailCloseBtn = document.getElementById("tx-detail-close-btn");
  const hallDistModal = document.getElementById("hall-dist-modal");
  const hallDistModalTitle = document.getElementById("hall-dist-modal-title");
  const hallDistModalSub = document.getElementById("hall-dist-modal-sub");
  const hallDistModalBody = document.getElementById("hall-dist-modal-body");
  const hallDistCloseBtn = document.getElementById("hall-dist-close-btn");
  const scannerVideo = document.getElementById("scanner-video");
  const scannerStartBtn = document.getElementById("scanner-start-btn");
  const scannerStopBtn = document.getElementById("scanner-stop-btn");
  const scannerStatus = document.getElementById("scanner-status");
  const manualQrInput = document.getElementById("manual-qr-input");
  const manualQrBtn = document.getElementById("manual-qr-btn");
  const dupScanBtn = document.getElementById("dup-scan-btn");
  const printReportBtn = document.getElementById("print-report-btn");
  const footerVersion = document.getElementById("footer-version");
  const footerBuild = document.getElementById("footer-build");

  if (todayDate) {
    todayDate.textContent = new Date().toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  }
  if (footerVersion) {
    footerVersion.textContent = "Website v" + (cfg.websiteVersion && !cfg.websiteVersion.startsWith("__") ? cfg.websiteVersion : "2.1.0");
  }
  if (footerBuild && cfg.buildTimestamp && !cfg.buildTimestamp.startsWith("__")) {
    footerBuild.textContent = "Built: " + cfg.buildTimestamp;
  }

  function showBanner(node, kind, text) {
    if (!node) return;
    node.className = "banner" + (kind ? (" " + kind) : "");
    node.textContent = text || "";
  }

  function showRetryError(msg) {
    if (!errorRetryBar) return;
    if (!msg) {
      errorRetryBar.classList.add("hidden");
      return;
    }
    if (errorRetryText) errorRetryText.textContent = msg;
    errorRetryBar.classList.remove("hidden");
  }

  function setSkeletonVisible(visible) {
    if (!loadingSkeleton) return;
    loadingSkeleton.classList.toggle("hidden", !visible);
    const activePanel = document.getElementById("page-" + ui.activePage);
    if (activePanel && visible) {
      activePanel.classList.add("hidden");
    } else if (activePanel && !visible) {
      activePanel.classList.remove("hidden");
    }
  }

  function setCachePill(cls, text) {
    if (!cacheStatusPill) return;
    if (!text) {
      cacheStatusPill.className = "badge neutral hidden";
      cacheStatusPill.textContent = "";
      return;
    }
    cacheStatusPill.className = "badge " + cls;
    cacheStatusPill.textContent = text;
  }

  function updateRefreshButtons(disabled) {
    if (refreshBtn) refreshBtn.disabled = disabled;
    if (topbarRefreshBtn) topbarRefreshBtn.disabled = disabled;
  }

  function updateSubtitleAndPill(modeText, pillCls) {
    const st = store.getState();
    if (!st.loaded) return;
    const updatedText = formatRelativeAge(st.syncedAt);
    const versionLabel = st.dataVersion ? ("v" + st.dataVersion) : "";
    if (ui.isOffline) {
      setCachePill("offline", "Offline • Cached");
      if (syncSubtitle) {
        syncSubtitle.textContent = "Offline — showing cached data (updated " + formatDate(st.syncedAt) + ")";
      }
      return;
    }
    setCachePill(pillCls || (st.source === "cache" ? "neutral" : "ok"), modeText || (st.source === "cache" ? ("Cached • " + updatedText) : "Live"));
    if (syncSubtitle) {
      syncSubtitle.textContent = "Updated " + formatDate(st.syncedAt) + (versionLabel ? (" • " + versionLabel) : "");
    }
  }

  function openSidebar() {
    sidebar.classList.add("open");
    sidebarBackdrop.classList.remove("hidden");
  }
  function closeSidebar() {
    sidebar.classList.remove("open");
    sidebarBackdrop.classList.add("hidden");
  }
  if (menuToggleBtn) menuToggleBtn.addEventListener("click", openSidebar);
  if (mobileMoreBtn) mobileMoreBtn.addEventListener("click", openSidebar);
  if (sidebarCloseBtn) sidebarCloseBtn.addEventListener("click", closeSidebar);
  if (sidebarBackdrop) sidebarBackdrop.addEventListener("click", closeSidebar);
  const sidebarCollapseBtn = document.getElementById("sidebar-collapse-btn");
  const SIDEBAR_COLLAPSE_KEY = "qrstock_sidebar_collapsed";
  try {
    if (localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === "1") {
      document.body.classList.add("sidebar-collapsed");
    }
  } catch (_e) { /* storage unavailable */ }
  if (sidebarCollapseBtn) {
    sidebarCollapseBtn.addEventListener("click", function () {
      const collapsed = document.body.classList.toggle("sidebar-collapsed");
      try { localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? "1" : "0"); } catch (_e) { /* ignore */ }
    });
  }
  if (toggleConnectBtn) {
    toggleConnectBtn.addEventListener("click", function () {
      connectionCard.classList.toggle("hidden");
    });
  }

  function stopCameraIfActive() {
    if (window.QrStockScanner && scannerVideo) {
      window.QrStockScanner.stopScanner(scannerVideo);
    }
  }

  /**
   * Pure client-side page navigation — makes ZERO Google Sheets API calls.
   */
  function navigateTo(page) {
    if (!PAGE_TITLES[page]) return;
    ui.activePage = page;
    pageTitle.textContent = PAGE_TITLES[page];
    if (page !== "scanner") stopCameraIfActive();
    if (page === "location-history" && locCard) locCard.classList.add("hidden");

    const skeletonActive = loadingSkeleton && !loadingSkeleton.classList.contains("hidden");
    document.querySelectorAll(".page-panel").forEach(function (panel) {
      panel.classList.toggle("hidden", skeletonActive || panel.id !== "page-" + page);
    });
    const navMatch = page === "location-history" ? "locations" : (page === "hall-detail" ? "halls" : page);
    document.querySelectorAll(".nav-item, .bnav-btn[data-page]").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-page") === navMatch);
    });
    closeSidebar();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  document.querySelectorAll("[data-page]").forEach(function (btn) {
    btn.addEventListener("click", function () { navigateTo(btn.getAttribute("data-page")); });
  });
  document.querySelectorAll("[data-jump]").forEach(function (btn) {
    btn.addEventListener("click", function () { navigateTo(btn.getAttribute("data-jump")); });
  });

  function buildTable(headers, rows, onRowClick, emptyText) {
    if (!rows || !rows.length) {
      return el("div", emptyText || "No live records found in this view yet.", "empty");
    }
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headTr = document.createElement("tr");
    headers.forEach(function (h) {
      headTr.appendChild(el("th", h.label, h.right ? "right" : ""));
    });
    thead.appendChild(headTr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    rows.forEach(function (item) {
      const tr = document.createElement("tr");
      if (onRowClick) {
        tr.className = "location-row";
        tr.addEventListener("click", function () { onRowClick(item); });
      }
      headers.forEach(function (h) {
        const td = document.createElement("td");
        if (h.right) td.className = "right";
        const value = h.render(item);
        if (value instanceof Node) {
          td.appendChild(value);
        } else {
          td.textContent = value !== undefined && value !== null && value !== "" ? String(value) : "—";
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  function renderPagination(containerId, totalItems, currentPage, onPageChange) {
    const bar = document.getElementById(containerId);
    if (!bar) return;
    clearNode(bar);
    if (totalItems <= PAGE_SIZE) return;

    const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
    const safePage = Math.min(Math.max(1, currentPage), totalPages);
    const startIdx = (safePage - 1) * PAGE_SIZE + 1;
    const endIdx = Math.min(totalItems, safePage * PAGE_SIZE);

    bar.appendChild(el("span", "Showing " + startIdx + "–" + endIdx + " of " + totalItems));

    const actions = el("div", "", "pagination-actions");
    const prevBtn = el("button", "Prev", "btn-outline btn-sm");
    prevBtn.type = "button";
    prevBtn.disabled = safePage <= 1;
    prevBtn.addEventListener("click", function () { onPageChange(safePage - 1); });

    const pageLbl = el("span", "Page " + safePage + " / " + totalPages, "mono");

    const nextBtn = el("button", "Next", "btn-outline btn-sm");
    nextBtn.type = "button";
    nextBtn.disabled = safePage >= totalPages;
    nextBtn.addEventListener("click", function () { onPageChange(safePage + 1); });

    actions.appendChild(prevBtn);
    actions.appendChild(pageLbl);
    actions.appendChild(nextBtn);
    bar.appendChild(actions);
  }

  function txMetaInfo(type) {
    const raw = String(type || "").toUpperCase();
    if (raw === "STOCK_IN") return { badgeCls: "ok", stripCls: "in", qtyCls: "color-in", label: "Stock In" };
    if (raw === "STOCK_OUT") return { badgeCls: "err", stripCls: "out", qtyCls: "color-out", label: "Stock Out" };
    if (raw === "TRANSFER") return { badgeCls: "transfer", stripCls: "transfer", qtyCls: "color-transfer", label: "Transfer" };
    if (raw === "MATERIAL_ISSUE_TO_PRODUCTION") return { badgeCls: "info", stripCls: "teal", qtyCls: "color-teal", label: "Production Issue" };
    if (raw === "ADJUSTMENT") return { badgeCls: "adjust", stripCls: "adjust", qtyCls: "color-adjust", label: "Adjustment" };
    if (raw === "REVERSAL") return { badgeCls: "neutral", stripCls: "neutral", qtyCls: "", label: "Reversal" };
    return { badgeCls: "neutral", stripCls: "neutral", qtyCls: "", label: raw || "Unknown" };
  }

  function txTypeBadge(type) {
    const m = txMetaInfo(type);
    return el("span", m.label.toUpperCase(), "badge " + m.badgeCls);
  }

  function getCurrency() {
    return store.getState().currency || "USD";
  }

  function readStoredSessionToken() {
    try {
      return String(sessionStorage.getItem(SESSION_STORAGE_KEY) || "").trim();
    } catch (_) {
      return "";
    }
  }

  function writeStoredSessionToken(tok) {
    ui.sessionToken = String(tok || "").trim();
    try {
      if (ui.sessionToken) {
        sessionStorage.setItem(SESSION_STORAGE_KEY, ui.sessionToken);
      } else {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch (_) {}
  }

  function clearLockoutCountdown() {
    if (ui.lockoutTimerId) {
      clearInterval(ui.lockoutTimerId);
      ui.lockoutTimerId = null;
    }
  }

  function setPinAlerts(errorMsg, statusMsg) {
    if (pinErrorBox) {
      if (errorMsg) {
        pinErrorBox.textContent = errorMsg;
        pinErrorBox.classList.remove("hidden");
      } else {
        pinErrorBox.textContent = "";
        pinErrorBox.classList.add("hidden");
      }
    }
    if (pinStatusBox) {
      if (statusMsg) {
        pinStatusBox.textContent = statusMsg;
        pinStatusBox.classList.remove("hidden");
      } else {
        pinStatusBox.textContent = "";
        pinStatusBox.classList.add("hidden");
      }
    }
  }

  function setPinVerifyLoading(isLoading, labelText) {
    if (pinVerifyBtn) pinVerifyBtn.disabled = Boolean(isLoading);
    if (pinVerifySpinner) pinVerifySpinner.classList.toggle("hidden", !isLoading);
    if (pinVerifyLabel) pinVerifyLabel.textContent = labelText || (isLoading ? "Verifying…" : "Verify & Unlock");
  }

  function startLockoutCountdown(seconds) {
    clearLockoutCountdown();
    let remaining = Math.max(0, Math.floor(toNumber(seconds)));
    if (remaining <= 0) {
      setPinVerifyLoading(false, "Verify & Unlock");
      return;
    }
    const tick = function () {
      if (remaining <= 0) {
        clearLockoutCountdown();
        setPinAlerts("", "Lockout ended. You may enter your Website PIN now.");
        setPinVerifyLoading(false, "Verify & Unlock");
        return;
      }
      setPinAlerts("Too many incorrect attempts. Try again in " + remaining + "s.", "");
      if (pinVerifyBtn) pinVerifyBtn.disabled = true;
      if (pinVerifyLabel) pinVerifyLabel.textContent = "Locked (" + remaining + "s)";
      remaining--;
    };
    tick();
    ui.lockoutTimerId = setInterval(tick, 1000);
  }

  function lockPortalUi(errorMsg, statusMsg) {
    ui.authenticated = false;
    writeStoredSessionToken("");
    stopCameraIfActive();
    if (appShell) appShell.classList.add("hidden");
    if (pinLockOverlay) pinLockOverlay.classList.remove("hidden");
    if (pinEndpointWrap) {
      pinEndpointWrap.classList.toggle("hidden", Boolean(ui.endpoint));
      if (pinEndpointInput && !pinEndpointInput.value && ui.endpoint) {
        pinEndpointInput.value = ui.endpoint;
      }
    }
    if (pinInput) pinInput.value = "";
    setPinVerifyLoading(false, "Verify & Unlock");
    setPinAlerts(errorMsg || "", statusMsg || "");
  }

  function unlockPortalUi() {
    clearLockoutCountdown();
    ui.authenticated = true;
    setPinAlerts("", "");
    if (pinInput) pinInput.value = "";
    if (pinLockOverlay) pinLockOverlay.classList.add("hidden");
    if (appShell) appShell.classList.remove("hidden");
  }

  async function postJsonAction(endpointUrl, payloadObj, allowAuthFailureObject) {
    const startMs = Date.now();
    const controller = (typeof AbortController === "function") ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS) : null;
    metrics.apiRequests++;
    try {
      // Content-Type: text/plain avoids CORS preflight on Google Apps Script Web Apps
      // while transmitting sessionToken strictly inside the POST JSON body (never in URLs).
      const fetchOpts = {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payloadObj || {})
      };
      if (controller) fetchOpts.signal = controller.signal;
      const res = await fetch(String(endpointUrl), fetchOpts);
      const text = await res.text();
      metrics.lastFetchMs = Date.now() - startMs;
      metrics.lastPayloadBytes = text.length;
      if (!res.ok) throw new Error("Server returned HTTP " + res.status + ".");
      const trimmed = text.trim();
      if (trimmed.startsWith("<")) {
        throw new Error("Apps Script returned HTML instead of JSON. Confirm Web App access is 'Anyone' and URL ends with /exec.");
      }
      let json;
      try {
        json = JSON.parse(trimmed);
      } catch (_) {
        throw new Error("Invalid JSON returned by Apps Script endpoint.");
      }
      if (!json || json.success !== true) {
        const code = (json && json.code) ? String(json.code) : "";
        if (allowAuthFailureObject) {
          return json || { success: false, message: "Request rejected." };
        }
        if (AUTH_FAILURE_CODES[code]) {
          await handleSessionInvalidated(json.message || "Session expired. Please enter your Website PIN.");
          const authErr = new Error(json.message || "Authentication required.");
          authErr.authCode = code;
          throw authErr;
        }
        const err = new Error((json && json.message) ? json.message : "Apps Script reported an error.");
        err.authCode = code;
        throw err;
      }
      return json;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Request timed out after " + Math.round(REQUEST_TIMEOUT_MS / 1000) + "s. Check your internet connection and retry.");
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async function handleSessionInvalidated(message) {
    if (cache) {
      await cache.clearAll().catch(function () {});
    }
    store.setSnapshot({
      companyName: "",
      currency: "USD",
      products: [],
      halls: [],
      locations: [],
      stock: [],
      transactions: [],
      categories: [],
      subcategories: [],
      rawMaterialWeightEntries: [],
      syncLog: []
    }, { source: "reset", dataVersion: "0", lastUpdated: 0, syncedAt: 0 });
    lockPortalUi(message || "Please enter your Website PIN to continue.", "");
  }

  async function performLogout() {
    const endpoint = ui.endpoint;
    const token = ui.sessionToken || readStoredSessionToken();
    if (endpoint && token && !ui.isOffline) {
      try {
        await postJsonAction(endpoint, { action: "logout", sessionToken: token }, true);
      } catch (_) {}
    }
    await handleSessionInvalidated("");
    setPinAlerts("", "Signed out safely. Enter your Website PIN to unlock.");
  }

  async function checkServerAuthStatus(baseEndpoint) {
    try {
      const json = await postJsonAction(baseEndpoint, { action: "authStatus" }, true);
      if (json && json.locked && toNumber(json.retryAfterSeconds) > 0) {
        startLockoutCountdown(json.retryAfterSeconds);
      } else if (json && json.pinConfigured === false) {
        setPinAlerts("", "Website PIN is not configured yet. Open the Android app -> Settings -> Administrator Security -> Website PIN.");
      }
    } catch (_) {
      // Non-blocking status check failure: allow manual PIN entry or endpoint update.
    }
  }

  async function verifyExistingSession(baseEndpoint, token) {
    setPinVerifyLoading(true, "Checking session…");
    try {
      const json = await postJsonAction(baseEndpoint, {
        action: "verifySession",
        sessionToken: token
      }, true);
      if (json && json.success === true && json.valid === true) {
        ui.sessionToken = token;
        unlockPortalUi();
        await smartInitialize(baseEndpoint);
        return true;
      }
      await handleSessionInvalidated(json && json.message ? json.message : "");
      return false;
    } catch (_) {
      lockPortalUi("Unable to verify session with the server. Please re-enter your Website PIN.", "");
      return false;
    }
  }

  async function submitPinVerification(event) {
    if (event && event.preventDefault) event.preventDefault();
    const rawEndpoint = (pinEndpointInput && pinEndpointInput.value.trim()) || ui.endpoint || (endpointInput && endpointInput.value.trim()) || "";
    let parsedUrl;
    try {
      parsedUrl = validateEndpoint(rawEndpoint);
    } catch (err) {
      if (pinEndpointWrap) pinEndpointWrap.classList.remove("hidden");
      setPinAlerts(err.message, "");
      return;
    }
    const baseEndpoint = parsedUrl.origin + parsedUrl.pathname;
    ui.endpoint = baseEndpoint;
    if (endpointInput) endpointInput.value = baseEndpoint;

    const pin = pinInput ? pinInput.value.trim() : "";
    if (!pin || !/^[0-9]{4,12}$/.test(pin)) {
      setPinAlerts("Enter a valid numeric Website PIN (4–12 digits).", "");
      return;
    }

    setPinVerifyLoading(true, "Verifying…");
    setPinAlerts("", "");
    try {
      const json = await postJsonAction(baseEndpoint, {
        action: "verifyPin",
        pin: pin
      }, true);

      if (json && json.success === true && json.sessionToken) {
        writeStoredSessionToken(json.sessionToken);
        unlockPortalUi();
        await smartInitialize(baseEndpoint);
        return;
      }

      if (pinInput) pinInput.value = "";
      if (json && json.code === "PIN_LOCKED" && toNumber(json.retryAfterSeconds) > 0) {
        startLockoutCountdown(json.retryAfterSeconds);
        return;
      }
      setPinVerifyLoading(false, "Verify & Unlock");
      setPinAlerts((json && json.message) ? json.message : "Incorrect PIN. Please try again.", "");
    } catch (err) {
      setPinVerifyLoading(false, "Verify & Unlock");
      setPinAlerts(err.message || "Unable to verify PIN right now.", "");
    }
  }

  function populateSelectOptions(selectEl, defaultLabel, items) {
    if (!selectEl) return;
    const prev = selectEl.value;
    clearNode(selectEl);
    const allOpt = el("option", defaultLabel);
    allOpt.value = "";
    selectEl.appendChild(allOpt);
    items.forEach(function (item) {
      const opt = el("option", item.label);
      opt.value = item.value;
      selectEl.appendChild(opt);
    });
    selectEl.value = prev;
  }

  function renderMovementChart(txList, products) {
    const box = document.getElementById("movement-chart");
    if (!box) return;
    clearNode(box);
    const currency = getCurrency();
    let inQty = 0, outQty = 0, rawVal = 0, fgVal = 0;
    (txList || []).forEach(function (t) {
      const tp = String(t.type || "").toUpperCase();
      if (tp === "STOCK_IN") inQty += toNumber(t.quantity);
      else if (tp === "STOCK_OUT" || tp === "MATERIAL_ISSUE_TO_PRODUCTION") outQty += toNumber(t.quantity);
    });
    (products || []).forEach(function (p) {
      const it = String(p.inventoryType || "").toUpperCase();
      if (it === "RAW_MATERIAL") rawVal += toNumber(p.stockValue);
      else if (it === "FINISHED_GOODS") fgVal += toNumber(p.stockValue);
    });

    const maxMove = Math.max(inQty, outQty, 1);
    const maxVal = Math.max(rawVal, fgVal, 1);

    function addBar(label, valText, pct, cls) {
      const row = el("div", "", "bar-row");
      const meta = el("div", "", "bar-meta");
      meta.appendChild(el("span", label));
      meta.appendChild(el("span", valText, "mono"));
      const track = el("div", "", "bar-track");
      const fill = el("div", "", "bar-fill " + cls);
      fill.style.width = Math.max(pct, 0) + "%";
      track.appendChild(fill);
      row.appendChild(meta);
      row.appendChild(track);
      box.appendChild(row);
    }

    addBar("Stock In Entries (Qty)", formatQty(inQty), (inQty / maxMove) * 100, "in");
    addBar("Stock Out / Issues (Qty)", formatQty(outQty), (outQty / maxMove) * 100, "out");
    addBar("Raw Material Value", formatMoney(rawVal, currency), (rawVal / maxVal) * 100, "teal");
    addBar("Finished Goods Value", formatMoney(fgVal, currency), (fgVal / maxVal) * 100, "blue");
  }

  function renderProductsTable() {
    const node = document.getElementById("tab-products");
    const countEl = document.getElementById("products-count");
    clearNode(node);
    if (!store.getState().loaded) return;

    const currency = getCurrency();
    const q = (document.getElementById("products-search").value || "").trim().toLowerCase();
    const typeFilter = document.getElementById("products-type-filter").value;
    const lowOnly = document.getElementById("products-low-only").checked;

    const filtered = store.getEnrichedProducts().filter(function (p) {
      const matchQ = !q || p.name.toLowerCase().includes(q) ||
        p.code.toLowerCase().includes(q) ||
        p.categoryName.toLowerCase().includes(q);
      const matchType = !typeFilter || p.inventoryType.toUpperCase() === typeFilter;
      const matchLow = !lowOnly || p.isLowStock;
      return matchQ && matchType && matchLow;
    });
    if (countEl) countEl.textContent = String(filtered.length);

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    ui.pages.products = Math.min(ui.pages.products, totalPages);
    const start = (ui.pages.products - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);

    node.appendChild(buildTable([
      { label: "Product", render: function (p) { return p.name; } },
      { label: "Code", render: function (p) { return p.code; } },
      { label: "Category", render: function (p) { return p.categoryName || p.inventoryType; } },
      { label: "Stock Qty", right: true, render: function (p) { return formatQty(p.totalStock) + (p.unit ? (" " + p.unit) : ""); } },
      { label: "Master Rate", right: true, render: function (p) { return formatMoney(p.purchaseRate > 0 ? p.purchaseRate : p.averageCost, currency); } },
      { label: "Stock Value", right: true, render: function (p) { return formatMoney(p.stockValue, currency); } },
      { label: "Status", render: function (p) { return el("span", p.isLowStock ? "Low Stock" : "OK", "badge " + (p.isLowStock ? "low" : "ok")); } }
    ], pageRows));

    renderPagination("products-pagination", filtered.length, ui.pages.products, function (p) {
      ui.pages.products = p;
      renderProductsTable();
    });
  }

  function renderStockTable() {
    const node = document.getElementById("tab-stock");
    const countEl = document.getElementById("stock-count");
    clearNode(node);
    if (!store.getState().loaded) return;

    const currency = getCurrency();
    const q = (document.getElementById("stock-search").value || "").trim().toLowerCase();
    const locFilter = document.getElementById("stock-location-filter").value;

    const filtered = store.getEnrichedStock().filter(function (s) {
      const matchQ = !q ||
        s.productName.toLowerCase().includes(q) ||
        s.productCode.toLowerCase().includes(q) ||
        s.hallName.toLowerCase().includes(q) ||
        s.rowName.toLowerCase().includes(q);
      const matchLoc = !locFilter || s.locationUuid === locFilter;
      return matchQ && matchLoc;
    });
    if (countEl) countEl.textContent = String(filtered.length);

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    ui.pages.stock = Math.min(ui.pages.stock, totalPages);
    const start = (ui.pages.stock - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);

    node.appendChild(buildTable([
      { label: "Product", render: function (s) { return s.productName; } },
      { label: "Code", render: function (s) { return s.productCode; } },
      { label: "Hall", render: function (s) { return s.hallName; } },
      { label: "Row / Location", render: function (s) { return s.rowName; } },
      { label: "Quantity", right: true, render: function (s) { return formatQty(s.quantity) + (s.unit ? (" " + s.unit) : ""); } },
      { label: "Master Rate", right: true, render: function (s) { return formatMoney(s.purchaseRate > 0 ? s.purchaseRate : s.unitCost, currency); } },
      { label: "Stock Value", right: true, render: function (s) { return formatMoney(s.stockValue, currency); } }
    ], pageRows));

    renderPagination("stock-pagination", filtered.length, ui.pages.stock, function (p) {
      ui.pages.stock = p;
      renderStockTable();
    });
  }

  function renderLocationsTable() {
    const node = document.getElementById("tab-locations");
    const countEl = document.getElementById("locations-count");
    clearNode(node);
    if (!store.getState().loaded) return;

    const currency = getCurrency();
    const q = (document.getElementById("locations-search").value || "").trim().toLowerCase();
    const filtered = store.getEnrichedLocations().filter(function (l) {
      return !q ||
        l.hallName.toLowerCase().includes(q) ||
        l.rowName.toLowerCase().includes(q) ||
        l.code.toLowerCase().includes(q);
    });
    if (countEl) countEl.textContent = String(filtered.length);

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    ui.pages.locations = Math.min(ui.pages.locations, totalPages);
    const start = (ui.pages.locations - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);

    node.appendChild(buildTable([
      { label: "Hall", render: function (l) { return l.hallName; } },
      { label: "Row / Location", render: function (l) { return l.rowName; } },
      { label: "Code", render: function (l) { return l.code; } },
      { label: "Products", right: true, render: function (l) { return formatQty(l.productCount); } },
      { label: "Quantity (by unit)", right: true, render: function (l) { return store.formatUnitTotals(l.unitTotals, formatQty); } },
      { label: "Stock Value", right: true, render: function (l) { return formatMoney(l.totalStockValue, currency); } }
    ], pageRows, function (loc) {
      openLocationDetailFromStore(loc.uuid);
    }));

    renderPagination("locations-pagination", filtered.length, ui.pages.locations, function (p) {
      ui.pages.locations = p;
      renderLocationsTable();
    });
  }

  function renderTransactionsTable() {
    const node = document.getElementById("tab-transactions");
    const countEl = document.getElementById("tx-count");
    clearNode(node);
    if (!store.getState().loaded) return;

    const currency = getCurrency();
    const q = (document.getElementById("tx-search").value || "").trim().toLowerCase();
    const typeFilter = document.getElementById("tx-type-filter").value;
    const filtered = store.getEnrichedTransactions().filter(function (t) {
      const matchQ = !q ||
        t.productName.toLowerCase().includes(q) ||
        t.productCode.toLowerCase().includes(q) ||
        t.referenceNumber.toLowerCase().includes(q) ||
        t.productionReference.toLowerCase().includes(q);
      const matchType = !typeFilter || t.type.toUpperCase() === typeFilter;
      return matchQ && matchType;
    });
    if (countEl) countEl.textContent = String(filtered.length);

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    ui.pages.transactions = Math.min(ui.pages.transactions, totalPages);
    const start = (ui.pages.transactions - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);

    node.appendChild(buildTable([
      { label: "Date", render: function (t) { return formatDate(t.createdAt); } },
      { label: "Type", render: function (t) { return txTypeBadge(t.type); } },
      { label: "Product", render: function (t) { return t.productName; } },
      { label: "Qty", right: true, render: function (t) { return formatQty(t.quantity) + (t.unit ? (" " + t.unit) : ""); } },
      { label: "Unit Cost", right: true, render: function (t) { return formatMoney(t.unitCost, currency); } },
      { label: "Total Cost", right: true, render: function (t) { return formatMoney(t.totalCost, currency); } },
      { label: "Reference", render: function (t) { return t.referenceNumber || t.productionReference; } }
    ], pageRows, function (tx) { openTransactionDetailModal(tx); }));

    renderPagination("tx-pagination", filtered.length, ui.pages.transactions, function (p) {
      ui.pages.transactions = p;
      renderTransactionsTable();
    });
  }

  function renderProductionTables() {
    if (!store.getState().loaded) return;
    const currency = getCurrency();
    const products = store.getEnrichedProducts();
    const rawItems = products.filter(function (p) { return p.inventoryType.toUpperCase() === "RAW_MATERIAL"; });
    const fgItems = products.filter(function (p) { return p.inventoryType.toUpperCase() === "FINISHED_GOODS"; });
    const issues = store.getEnrichedTransactions().filter(function (t) { return t.type.toUpperCase() === "MATERIAL_ISSUE_TO_PRODUCTION"; });

    document.getElementById("prod-raw-count").textContent = formatQty(rawItems.length);
    document.getElementById("prod-fg-count").textContent = formatQty(fgItems.length);

    const issuesNode = document.getElementById("tab-production-issues");
    clearNode(issuesNode);
    issuesNode.appendChild(buildTable([
      { label: "Date", render: function (t) { return formatDate(t.createdAt); } },
      { label: "Production Ref", render: function (t) { return t.productionReference || t.referenceNumber; } },
      { label: "Raw Material", render: function (t) { return t.productName; } },
      { label: "Issued Qty", right: true, render: function (t) { return formatQty(t.quantity) + (t.unit ? (" " + t.unit) : ""); } },
      { label: "Total Cost", right: true, render: function (t) { return formatMoney(t.totalCost, currency); } }
    ], issues.slice(0, 100), null, "No production material issues recorded yet."));

    const fgNode = document.getElementById("tab-production-fg");
    clearNode(fgNode);
    fgNode.appendChild(buildTable([
      { label: "Finished Good", render: function (p) { return p.name; } },
      { label: "Code", render: function (p) { return p.code; } },
      { label: "Available Qty", right: true, render: function (p) { return formatQty(p.totalStock) + (p.unit ? (" " + p.unit) : ""); } },
      { label: "Master Rate", right: true, render: function (p) { return formatMoney(p.purchaseRate > 0 ? p.purchaseRate : p.averageCost, currency); } },
      { label: "Stock Value", right: true, render: function (p) { return formatMoney(p.stockValue, currency); } }
    ], fgItems, null, "No finished goods registered yet."));
  }

  // ---- Hall-Wise Inventory (memoized from centralized store) ----
  function filterAndSortHallProducts(products, q, category, sort) {
    const query = String(q || "").trim().toLowerCase();
    const list = (products || []).filter(function (p) {
      const mQ = !query || p.productName.toLowerCase().includes(query) || p.productCode.toLowerCase().includes(query) || p.categoryName.toLowerCase().includes(query);
      const mC = !category || p.categoryName === category;
      return mQ && mC;
    });
    return list.slice().sort(function (a, b) {
      if (sort === "QTY_DESC") return b.totalQuantity - a.totalQuantity || a.productName.localeCompare(b.productName);
      if (sort === "VALUE_DESC") return b.totalStockValue - a.totalStockValue || a.productName.localeCompare(b.productName);
      return a.productName.localeCompare(b.productName);
    });
  }

  function buildHallCardElement(hall) {
    const currency = getCurrency();
    const card = document.createElement("button");
    card.type = "button";
    card.className = "hall-card";
    card.addEventListener("click", function () { openHallDetail(hall.hallUuid); });

    const top = el("div", "", "hall-card-top");
    const left = el("div");
    const titleRow = el("div", "", "tx-badges");
    titleRow.appendChild(el("span", hall.hallName, "hall-card-title"));
    if (hall.hallCode) titleRow.appendChild(el("span", hall.hallCode, "badge transfer"));
    left.appendChild(titleRow);
    left.appendChild(el("div", hall.totalRows === 0 ? "No rows configured" : (hall.distinctProductCount + " distinct SKU(s) • " + hall.totalRows + " row(s)"), "hall-card-meta"));
    top.appendChild(left);

    const right = el("div", "", "tx-side");
    right.appendChild(el("div", formatMoney(hall.totalStockValue, currency), "hall-card-value"));
    right.appendChild(el("span", hall.occupiedRowCount > 0 ? "OCCUPIED" : "EMPTY", "badge " + (hall.occupiedRowCount > 0 ? "ok" : "low")));
    top.appendChild(right);
    card.appendChild(top);

    if (hall.totalRows > 0) {
      const pct = Math.round((hall.occupiedRowCount / hall.totalRows) * 100);
      const track = el("div", "", "hall-progress");
      const fill = el("div", "", "hall-progress-fill");
      fill.style.width = pct + "%";
      track.appendChild(fill);
      card.appendChild(track);
    }

    const statsRow = el("div", "", "hall-card-stats");
    function addMini(val, lbl, cls) {
      const chip = el("div", "", "hall-mini-chip");
      chip.appendChild(el("div", String(val), "hall-mini-num " + (cls || "")));
      chip.appendChild(el("div", lbl, "hall-mini-lbl"));
      statsRow.appendChild(chip);
    }
    addMini(hall.distinctProductCount, "Products", "color-teal");
    addMini(hall.occupiedRowCount, "Occupied", "color-in");
    addMini(hall.emptyRowCount, "Empty", "");
    card.appendChild(statsRow);

    const unitsBar = el("div", "", "hall-card-units");
    unitsBar.appendChild(el("span", store.formatUnitTotals(hall.unitTotals, formatQty)));
    unitsBar.appendChild(el("span", "Details →", "hall-card-cta"));
    card.appendChild(unitsBar);

    return card;
  }

  function openHallProductDistributionModal(hall, prod) {
    if (!hallDistModal || !hallDistModalBody) return;
    const currency = getCurrency();
    hallDistModalTitle.textContent = prod.productName;
    hallDistModalSub.textContent = prod.productCode + " • " + (prod.categoryName || "Inventory") + " • " + hall.hallName;
    clearNode(hallDistModalBody);

    hallDistModalBody.appendChild(el("div", "Row-wise stored quantities in " + hall.hallName + ":", "helper-text"));
    (prod.rowDistribution || []).forEach(function (d) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dist-row-btn";
      btn.addEventListener("click", function () {
        hallDistModal.classList.add("hidden");
        openLocationDetailFromStore(d.locationUuid);
      });
      const left = el("div");
      left.appendChild(el("div", d.rowName + (d.locationCode ? " (" + d.locationCode + ")" : ""), "tx-title"));
      left.appendChild(el("div", formatMoney(d.stockValue, currency), "tx-meta"));
      btn.appendChild(left);
      btn.appendChild(el("div", formatQty(d.quantity) + (d.unit ? (" " + d.unit) : ""), "tx-qty color-teal"));
      hallDistModalBody.appendChild(btn);
    });

    const totalBar = el("div", "", "dist-total-bar");
    const tLeft = el("div");
    tLeft.appendChild(el("div", "Hall Total"));
    tLeft.appendChild(el("div", "Master Rate: " + formatMoney(prod.masterRate, currency) + (prod.unit ? " / " + prod.unit : ""), "tx-meta"));
    totalBar.appendChild(tLeft);
    const tRight = el("div", "", "tx-side");
    tRight.appendChild(el("div", formatQty(prod.totalQuantity) + (prod.unit ? (" " + prod.unit) : ""), "tx-qty"));
    tRight.appendChild(el("div", formatMoney(prod.totalStockValue, currency), "tx-val color-in"));
    totalBar.appendChild(tRight);
    hallDistModalBody.appendChild(totalBar);

    hallDistModal.classList.remove("hidden");
  }

  function renderHallWiseInventory() {
    const snap = store.getHallInventorySnapshot();
    const currency = getCurrency();

    const dashGrid = document.getElementById("dash-hall-cards");
    if (dashGrid) {
      clearNode(dashGrid);
      if (!snap.halls.length) {
        dashGrid.appendChild(el("div", "No halls found in Google Sheets yet.", "empty"));
      } else {
        snap.halls.slice(0, 4).forEach(function (h) {
          dashGrid.appendChild(buildHallCardElement(h));
        });
      }
    }

    const hwHalls = document.getElementById("hw-halls-count");
    if (hwHalls) hwHalls.textContent = formatQty(snap.totalActiveHalls);
    const hwOcc = document.getElementById("hw-occupied-rows");
    if (hwOcc) hwOcc.textContent = formatQty(snap.totalOccupiedRows);
    const hwEmp = document.getElementById("hw-empty-rows");
    if (hwEmp) hwEmp.textContent = formatQty(snap.totalEmptyRows);
    const hwSkus = document.getElementById("hw-skus");
    if (hwSkus) hwSkus.textContent = formatQty(snap.totalDistinctProducts);
    const hwVal = document.getElementById("hw-total-value");
    if (hwVal) hwVal.textContent = formatMoney(snap.globalTotalValue, currency);
    const hwUnits = document.getElementById("hw-unit-totals");
    if (hwUnits) hwUnits.textContent = store.formatUnitTotals(snap.globalUnitTotals, formatQty);

    populateSelectOptions(
      document.getElementById("halls-filter-hall"),
      "All Halls",
      snap.halls.map(function (h) { return { value: h.hallUuid, label: h.hallName + (h.hallCode ? " (" + h.hallCode + ")" : "") }; })
    );
    populateSelectOptions(
      document.getElementById("halls-filter-category"),
      "All Categories",
      snap.categories.map(function (c) { return { value: c, label: c }; })
    );
    populateSelectOptions(
      document.getElementById("hd-filter-category"),
      "All Categories",
      snap.categories.map(function (c) { return { value: c, label: c }; })
    );

    const grid = document.getElementById("halls-card-grid");
    if (grid) {
      clearNode(grid);
      const q = (document.getElementById("halls-search").value || "").trim().toLowerCase();
      const fHall = document.getElementById("halls-filter-hall").value;
      const fCat = document.getElementById("halls-filter-category").value;
      const fOcc = document.getElementById("halls-filter-occupancy").value;
      const sort = document.getElementById("halls-sort").value;

      const filtered = snap.halls.filter(function (h) {
        const mHall = !fHall || h.hallUuid === fHall;
        const mOcc = fOcc === "ALL" || (fOcc === "OCCUPIED" ? h.occupiedRowCount > 0 : (h.emptyRowCount > 0 || h.totalRows === 0));
        const matchingProds = filterAndSortHallProducts(h.products, q, fCat, sort);
        const mSearch = !q || h.hallName.toLowerCase().includes(q) || h.hallCode.toLowerCase().includes(q) || matchingProds.length > 0;
        const mCat = !fCat || matchingProds.length > 0;
        return mHall && mOcc && mSearch && mCat;
      });

      if (!filtered.length) {
        grid.appendChild(el("div", snap.halls.length ? "No halls match the selected search or filters." : "Load live Google Sheets data to view Hall-Wise Inventory.", "card empty"));
      } else {
        filtered.forEach(function (h) {
          grid.appendChild(buildHallCardElement(h));
        });
      }
    }

    if (ui.activePage === "hall-detail" && ui.selectedHallUuid) {
      renderHallDetailPage();
    }
  }

  function openHallDetail(hallUuid) {
    ui.selectedHallUuid = hallUuid;
    navigateTo("hall-detail");
    renderHallDetailPage();
  }

  function renderHallDetailPage() {
    const snap = store.getHallInventorySnapshot();
    const currency = getCurrency();
    const hall = snap.halls.find(function (h) { return h.hallUuid === ui.selectedHallUuid; });
    const titleEl = document.getElementById("hd-title");
    const subEl = document.getElementById("hd-subtitle");
    const prodTable = document.getElementById("hd-products-table");
    const rowsTable = document.getElementById("hd-rows-table");
    clearNode(prodTable);
    clearNode(rowsTable);

    if (!hall) {
      titleEl.textContent = "Hall Not Found";
      subEl.textContent = "Return to Hall-Wise Inventory and select a hall.";
      prodTable.appendChild(el("div", "No hall selected.", "empty"));
      return;
    }

    titleEl.textContent = hall.hallName + (hall.hallCode ? " (" + hall.hallCode + ")" : "");
    subEl.textContent = hall.description || ("UUID: " + hall.hallUuid + " • Read-only cached view");
    document.getElementById("hd-products-count").textContent = formatQty(hall.distinctProductCount);
    document.getElementById("hd-occupied-rows").textContent = formatQty(hall.occupiedRowCount);
    document.getElementById("hd-empty-rows").textContent = formatQty(hall.emptyRowCount);
    document.getElementById("hd-total-rows").textContent = formatQty(hall.totalRows);
    document.getElementById("hd-total-value").textContent = formatMoney(hall.totalStockValue, currency);
    document.getElementById("hd-unit-totals").textContent = store.formatUnitTotals(hall.unitTotals, formatQty);

    const q = (document.getElementById("hd-search").value || "").trim().toLowerCase();
    const fCat = document.getElementById("hd-filter-category").value;
    const fOcc = document.getElementById("hd-filter-occupancy").value;
    const sort = document.getElementById("hd-sort").value;

    const prods = filterAndSortHallProducts(hall.products, q, fCat, sort);
    document.getElementById("hd-prod-summary-count").textContent = String(prods.length);
    prodTable.appendChild(buildTable([
      { label: "Product", render: function (p) { return p.productName; } },
      { label: "Code", render: function (p) { return p.productCode; } },
      { label: "Category", render: function (p) { return p.categoryName; } },
      { label: "Total Qty", right: true, render: function (p) { return formatQty(p.totalQuantity) + (p.unit ? (" " + p.unit) : ""); } },
      { label: "Rows", right: true, render: function (p) { return String(p.rowCount); } },
      { label: "Master Rate", right: true, render: function (p) { return formatMoney(p.masterRate, currency); } },
      { label: "Stock Value", right: true, render: function (p) { return formatMoney(p.totalStockValue, currency); } }
    ], prods, function (prod) {
      openHallProductDistributionModal(hall, prod);
    }, hall.products.length ? "No products match your filters." : "This hall is currently empty."));

    const rows = hall.rows.filter(function (r) {
      const mOcc = fOcc === "ALL" || (fOcc === "OCCUPIED" ? r.isOccupied : !r.isOccupied);
      const mQ = !q || r.rowName.toLowerCase().includes(q) || r.code.toLowerCase().includes(q);
      return mOcc && mQ;
    });
    document.getElementById("hd-rows-summary-count").textContent = String(rows.length);
    rowsTable.appendChild(buildTable([
      { label: "Row / Location", render: function (r) { return r.rowName; } },
      { label: "Code", render: function (r) { return r.code; } },
      { label: "Status", render: function (r) { return el("span", r.isOccupied ? "Occupied" : "Empty", "badge " + (r.isOccupied ? "ok" : "low")); } },
      { label: "Products", right: true, render: function (r) { return String(r.distinctProducts); } },
      { label: "Quantity (by unit)", right: true, render: function (r) { return store.formatUnitTotals(r.unitTotals, formatQty); } },
      { label: "Stock Value", right: true, render: function (r) { return formatMoney(r.totalStockValue, currency); } }
    ], rows, function (row) {
      openLocationDetailFromStore(row.locationUuid);
    }, hall.rows.length ? "No rows match your current filter." : "No storage rows configured in this hall."));
  }

  function renderAllFromStore() {
    const summary = store.getDashboardSummary();
    const st = store.getState();
    const currency = summary.currency;

    if (sidebarCompany) sidebarCompany.textContent = summary.companyName || "QR-Stock";
    document.getElementById("kpi-products").textContent = formatQty(summary.totalProducts);
    document.getElementById("kpi-qty").textContent = store.formatUnitTotals(summary.globalUnitTotals, formatQty);
    document.getElementById("kpi-value").textContent = formatMoney(summary.totalStockValue, currency);
    document.getElementById("kpi-low").textContent = formatQty(summary.lowStockCount);
    document.getElementById("kpi-locations").textContent = formatQty(summary.totalLocations);
    document.getElementById("kpi-tx").textContent = formatQty(summary.totalTransactions);

    const lastSync = summary.lastSync;
    if (lastSync) {
      const ok = String(lastSync.status || "").toUpperCase() === "SUCCESS";
      syncBadge.className = "badge " + (ok ? "ok" : "err");
      syncBadge.textContent = lastSync.status || "UNKNOWN";
      document.getElementById("kpi-sync-sub").textContent = ok ? "Synced cleanly" : "Check sync status";
    } else {
      syncBadge.className = "badge low";
      syncBadge.textContent = "NO SYNC YET";
      document.getElementById("kpi-sync-sub").textContent = "No sync logs yet";
    }

    const dupSum = summary.duplicateSummary || {};
    const dupTx = toNumber(dupSum.duplicateTransactionCount);
    const dupStock = toNumber(dupSum.duplicateStockCount);
    const totalDups = dupTx + dupStock;
    if (totalDups > 0) {
      sidebarDupPill.textContent = String(totalDups);
      sidebarDupPill.classList.remove("hidden");
      showBanner(dupBanner, "warn", "Integrity warning: " + dupTx + " duplicate transaction UUID(s) and " + dupStock + " duplicate stock key(s) detected in Google Sheets. Review in Duplicates tab (read-only).");
    } else {
      sidebarDupPill.classList.add("hidden");
      showBanner(dupBanner, "", "");
    }

    // Populate Stock location dropdown from centralized store
    populateSelectOptions(
      document.getElementById("stock-location-filter"),
      "All Locations",
      store.getEnrichedLocations().map(function (l) {
        return { value: l.uuid, label: (l.hallName ? l.hallName + " • " : "") + l.rowName };
      })
    );

    renderMovementChart(store.getEnrichedTransactions(), store.getEnrichedProducts());

    const dashLow = document.getElementById("dash-lowstock");
    clearNode(dashLow);
    dashLow.appendChild(buildTable([
      { label: "Product", render: function (p) { return p.name; } },
      { label: "Qty", right: true, render: function (p) { return formatQty(p.totalStock) + (p.unit ? (" " + p.unit) : ""); } },
      { label: "Min", right: true, render: function (p) { return formatQty(p.minStockAlert); } }
    ], summary.lowStockProducts.slice(0, 6), null, "All products are above minimum stock levels."));

    const dashTx = document.getElementById("dash-recent-tx");
    clearNode(dashTx);
    dashTx.appendChild(buildTable([
      { label: "Date", render: function (t) { return formatDate(t.createdAt); } },
      { label: "Type", render: function (t) { return txTypeBadge(t.type); } },
      { label: "Product", render: function (t) { return t.productName; } },
      { label: "Qty", right: true, render: function (t) { return formatQty(t.quantity) + (t.unit ? (" " + t.unit) : ""); } },
      { label: "Total Cost", right: true, render: function (t) { return formatMoney(t.totalCost, currency); } }
    ], summary.recentTransactions, function (tx) { openTransactionDetailModal(tx); }));

    renderProductsTable();
    renderStockTable();
    renderHallWiseInventory();
    renderLocationsTable();
    renderTransactionsTable();
    renderProductionTables();
    renderWeightLedgerPage();

    if (ui.selectedLocationBundle && !locCard.classList.contains("hidden")) {
      openLocationDetailFromStore(ui.selectedLocationBundle.location.uuid);
    }

    const syncNode = document.getElementById("tab-sync");
    clearNode(syncNode);
    const info = document.createElement("div");
    info.appendChild(el("p", "Last Android Sync: " + (lastSync ? (lastSync.status + " (" + formatDate(lastSync.timestamp) + ")") : "No sync recorded yet.")));
    info.appendChild(el("p", "Message: " + (lastSync ? (lastSync.message || "—") : "—"), "muted"));
    info.appendChild(el("p", "Website Cache: " + st.source.toUpperCase() + " • Data Version: " + st.dataVersion + " • Last Refresh: " + formatDate(st.syncedAt), "muted"));
    info.appendChild(el("p", "Products: " + formatQty(summary.totalProducts) + " • Locations: " + formatQty(summary.totalLocations) + " • Transactions: " + formatQty(summary.totalTransactions)));
    info.appendChild(el("p", "API Requests This Session: " + metrics.apiRequests + " • Cache Hits: " + metrics.cacheHits + " • 304/Unchanged Checks: " + metrics.notModifiedHits + " • Last Fetch: " + metrics.lastFetchMs + "ms", "muted"));
    info.appendChild(el("span", "Duplicate Warnings — Transactions: " + dupTx + " | Stock Keys: " + dupStock, (totalDups > 0) ? "badge low" : "badge ok"));
    syncNode.appendChild(info);

    updateSubtitleAndPill();
  }

  function openTransactionDetailModal(tx) {
    if (!txDetailModal || !txDetailModalBody) return;
    const currency = getCurrency();
    clearNode(txDetailModalBody);
    const meta = txMetaInfo(tx.type);
    const topBadges = el("div", "", "tx-badges");
    topBadges.style.marginBottom = "6px";
    topBadges.appendChild(el("span", meta.label, "badge " + meta.badgeCls));
    topBadges.appendChild(el("span", tx.syncStatus || "SYNCED", "badge ok"));
    if (tx.isEdited) topBadges.appendChild(el("span", "EDITED", "badge info"));
    if (tx.isReversed) topBadges.appendChild(el("span", "REVERSED", "badge err"));
    txDetailModalBody.appendChild(topBadges);

    const rows = [
      ["Transaction ID", tx.uuid || "—"],
      ["Product", (tx.productName || "—") + (tx.productCode ? " (" + tx.productCode + ")" : "")],
      ["Quantity", formatQty(tx.quantity) + (tx.unit ? " " + tx.unit : "")],
      ["Unit Cost", formatMoney(tx.unitCost, currency)],
      ["Stock Value", formatMoney(tx.totalCost, currency)],
      ["From Location", tx.sourceLocationLabel || "—"],
      ["To Location", tx.destLocationLabel || "—"],
      ["Date & Time", formatDate(tx.createdAt)],
      ["Reference", tx.referenceNumber || "—"],
      ["Production Ref", tx.productionReference || "—"],
      ["Reason", tx.reason || "—"],
      ["Notes", tx.notes || "—"]
    ];
    rows.forEach(function (pair) {
      const row = el("div", "", "detail-row");
      row.appendChild(el("span", pair[0], "detail-key"));
      row.appendChild(el("span", pair[1], "detail-val"));
      txDetailModalBody.appendChild(row);
    });
    txDetailModal.classList.remove("hidden");
  }

  /**
   * 100% Local In-Memory QR & Location Lookup — ZERO Google Sheets API requests.
   */
  function openLocationDetailFromStore(rawQrOrUuid) {
    if (!store.getState().loaded) {
      showBanner(statusBanner, "warn", "Load inventory data first before scanning or opening a location.");
      return;
    }
    const cleanUuid = store.extractLocationUuid(rawQrOrUuid);
    if (!cleanUuid) {
      showBanner(statusBanner, "error", "Enter a valid QR payload or location UUID.");
      return;
    }
    const bundle = store.getLocationBundle(cleanUuid);
    if (!bundle) {
      showBanner(statusBanner, "warn", "No location found in loaded data for: " + cleanUuid + ". If this location was just added, tap Refresh.");
      return;
    }
    ui.selectedLocationBundle = bundle;
    const loc = bundle.location;
    const locLabel = (loc.hallName ? (loc.hallName + " • ") : "") + loc.rowName;

    locTitle.textContent = locLabel;
    if (locMeta) {
      const metaParts = [];
      if (loc.code) metaParts.push("Code: " + loc.code);
      if (loc.qrCodeValue) metaParts.push(loc.qrCodeValue);
      metaParts.push("Qty: " + store.formatUnitTotals(bundle.unitTotals, formatQty));
      metaParts.push("Stock Value: " + formatMoney(bundle.totalStockValue, bundle.currency));
      locMeta.textContent = metaParts.join(" • ");
    }
    if (locHistoryCountPill) locHistoryCountPill.textContent = String(bundle.historyCount);

    clearNode(locBody);
    locBody.appendChild(buildTable([
      { label: "Product", render: function (it) { return it.productName; } },
      { label: "Code", render: function (it) { return it.productCode; } },
      { label: "Category", render: function (it) { return it.categoryName; } },
      { label: "Available Qty", right: true, render: function (it) { return formatQty(it.quantity) + (it.unit ? (" " + it.unit) : ""); } },
      { label: "Master Rate", right: true, render: function (it) { return formatMoney(it.purchaseRate > 0 ? it.purchaseRate : it.unitCost, bundle.currency); } },
      { label: "Total Value", right: true, render: function (it) { return formatMoney(it.stockValue, bundle.currency); } }
    ], bundle.items, null, "This location currently has zero stock."));

    locCard.classList.remove("hidden");
    showBanner(statusBanner, "", "");
  }

  function renderLocationHistoryPage() {
    if (!locHistList) return;
    const bundle = ui.selectedLocationBundle;
    const loc = bundle ? bundle.location : null;
    const locUuid = loc ? loc.uuid : "";
    const label = loc ? ((loc.hallName ? loc.hallName + " • " : "") + loc.rowName) : "Location";
    if (locHistTitle) locHistTitle.textContent = "Location History";
    if (locHistSubtitle) {
      locHistSubtitle.textContent = loc
        ? (label + (loc.code ? " (" + loc.code + ")" : "") + (loc.qrCodeValue ? " • " + loc.qrCodeValue : ""))
        : "Select a location to view transaction history.";
    }
    clearNode(locHistList);
    showBanner(locHistStatus, "", "");

    const all = bundle ? bundle.history : [];
    let inc = 0, out = 0, tr = 0;
    all.forEach(function (tx) {
      const tp = tx.type.toUpperCase();
      if (tp === "TRANSFER") tr++;
      else if (tp === "STOCK_IN") inc++;
      else if (tp === "STOCK_OUT" || tp === "MATERIAL_ISSUE_TO_PRODUCTION") out++;
      else if (tp === "ADJUSTMENT") { if (tx.quantity >= 0) inc++; else out++; }
      else if (tp === "REVERSAL") { if (tx.destLocationUuid === locUuid) inc++; else out++; }
    });
    document.getElementById("loc-hist-total").textContent = String(all.length);
    document.getElementById("loc-hist-in").textContent = String(inc);
    document.getElementById("loc-hist-out").textContent = String(out);
    document.getElementById("loc-hist-transfer").textContent = String(tr);

    const q = (document.getElementById("loc-hist-search").value || "").trim().toLowerCase();
    const typeFilter = document.getElementById("loc-hist-type-filter").value;
    const fromVal = document.getElementById("loc-hist-from").value;
    const toVal = document.getElementById("loc-hist-to").value;
    const fromMs = fromVal ? new Date(fromVal + "T00:00:00").getTime() : null;
    const toMs = toVal ? new Date(toVal + "T23:59:59.999").getTime() : null;

    const filtered = all.filter(function (tx) {
      const matchType = !typeFilter || tx.type.toUpperCase() === typeFilter;
      const matchFrom = fromMs === null || tx.createdAt >= fromMs;
      const matchTo = toMs === null || tx.createdAt <= toMs;
      const matchQ = !q ||
        tx.productName.toLowerCase().includes(q) ||
        tx.productCode.toLowerCase().includes(q) ||
        tx.referenceNumber.toLowerCase().includes(q) ||
        tx.productionReference.toLowerCase().includes(q) ||
        tx.reason.toLowerCase().includes(q) ||
        tx.notes.toLowerCase().includes(q) ||
        tx.uuid.toLowerCase().includes(q);
      return matchType && matchFrom && matchTo && matchQ;
    });

    if (!filtered.length) {
      locHistList.appendChild(el("div", all.length ? "No transactions match your current filters." : "No transactions recorded at this location yet.", "card empty"));
      renderPagination("loc-hist-pagination", 0, 1, function () {});
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    ui.pages.locationHistory = Math.min(ui.pages.locationHistory, totalPages);
    const start = (ui.pages.locationHistory - 1) * PAGE_SIZE;
    const pageRows = filtered.slice(start, start + PAGE_SIZE);
    const currency = getCurrency();

    pageRows.forEach(function (tx) {
      const meta = txMetaInfo(tx.type);
      const tp = tx.type.toUpperCase();
      const isSource = tx.sourceLocationUuid === locUuid;
      const isDest = tx.destLocationUuid === locUuid;
      let direction = "Incoming";
      let prefix = "+";
      if (tp === "TRANSFER") {
        if (isSource && isDest) { direction = "Internal"; prefix = ""; }
        else if (isDest) { direction = "Incoming"; prefix = "+"; }
        else { direction = "Outgoing"; prefix = "-"; }
      } else if (tp === "STOCK_OUT" || tp === "MATERIAL_ISSUE_TO_PRODUCTION") {
        direction = "Outgoing"; prefix = "-";
      } else if (tp === "ADJUSTMENT" && tx.quantity < 0) {
        direction = "Outgoing"; prefix = "";
      } else if (tp === "REVERSAL") {
        direction = isDest ? "Incoming" : "Outgoing"; prefix = "REV ";
      }

      const card = document.createElement("button");
      card.type = "button";
      card.className = "tx-card" + (tx.isReversed ? " reversed" : "");
      card.addEventListener("click", function () { openTransactionDetailModal(tx); });
      card.appendChild(el("span", "", "tx-strip " + meta.stripCls));

      const main = el("div", "", "tx-main");
      const badges = el("div", "", "tx-badges");
      badges.appendChild(el("span", meta.label, "badge " + meta.badgeCls));
      badges.appendChild(el("span", tx.syncStatus, "badge ok"));
      if (tx.isEdited) badges.appendChild(el("span", "EDITED", "badge info"));
      if (tx.isReversed) badges.appendChild(el("span", "REVERSED", "badge err"));
      main.appendChild(badges);
      main.appendChild(el("div", (tx.productName || "Product") + (tx.productCode ? " (" + tx.productCode + ")" : ""), "tx-title"));
      const routeText = tp === "TRANSFER"
        ? (isDest && !isSource ? "From " + (tx.sourceLocationLabel || "—") : "To " + (tx.destLocationLabel || "—"))
        : (tp === "STOCK_IN" ? "Into " + (tx.destLocationLabel || "—") : "From " + (tx.sourceLocationLabel || tx.destLocationLabel || "—"));
      main.appendChild(el("div", direction + " • " + routeText, "tx-meta"));
      const metaParts = [formatDate(tx.createdAt)];
      if (tx.productionReference) metaParts.push("Batch: " + tx.productionReference);
      else if (tx.referenceNumber) metaParts.push("Ref: " + tx.referenceNumber);
      main.appendChild(el("div", metaParts.join(" • "), "tx-meta"));
      card.appendChild(main);

      const side = el("div", "", "tx-side");
      side.appendChild(el("div", prefix + formatQty(tx.quantity) + (tx.unit ? " " + tx.unit : ""), "tx-qty " + meta.qtyCls));
      if (tx.totalCost !== 0 || tx.unitCost !== 0) {
        side.appendChild(el("div", formatMoney(tx.totalCost, currency), "tx-val"));
      }
      card.appendChild(side);
      locHistList.appendChild(card);
    });

    renderPagination("loc-hist-pagination", filtered.length, ui.pages.locationHistory, function (p) {
      ui.pages.locationHistory = p;
      renderLocationHistoryPage();
    });
  }

  function openLocationHistoryView() {
    if (!ui.selectedLocationBundle) return;
    ui.pages.locationHistory = 1;
    ui.previousPageBeforeHistory = ui.activePage === "location-history" ? "locations" : ui.activePage;
    navigateTo("location-history");
    renderLocationHistoryPage();
  }

  /**
   * Smart Aggregated Fetch with:
   * - Single bootstrap API call (?action=bootstrap)
   * - Fallback to ?action=dashboard for older Apps Script deployments
   * - Client-version conditional check (&clientVersion=...) on background refreshes
   * - In-flight request deduplication (prevents concurrent duplicate API calls)
   * - Offline protection & IndexedDB persistence
   */
  async function fetchBootstrapData(options) {
    const opts = options || {};
    const isManual = Boolean(opts.force);
    const isBackground = Boolean(opts.background);

    if (ui.inFlightFetch) {
      metrics.duplicateRequestsPrevented++;
      return ui.inFlightFetch;
    }

    let url;
    try {
      url = validateEndpoint(endpointInput.value || ui.endpoint);
    } catch (err) {
      showRetryError(err.message);
      return null;
    }

    const baseEndpoint = url.origin + url.pathname;
    ui.endpoint = baseEndpoint;
    const sessionToken = ui.sessionToken || readStoredSessionToken();
    if (!ui.authenticated || !sessionToken) {
      lockPortalUi("Please enter your Website PIN to continue.", "");
      return null;
    }

    if (ui.isOffline) {
      updateSubtitleAndPill();
      if (!store.getState().loaded) {
        showRetryError("You are offline and no cached data is available yet. Connect to the internet and tap Retry.");
      } else {
        showBanner(statusBanner, "warn", "Offline mode — displaying cached inventory from " + formatDate(store.getState().syncedAt) + ".");
      }
      return null;
    }

    if (isBackground) {
      metrics.backgroundRefreshes++;
      setCachePill("updating", "Updating…");
    } else {
      loadBtn.disabled = true;
      updateRefreshButtons(true);
      showRetryError("");
      if (!store.getState().loaded) {
        setSkeletonVisible(true);
      } else {
        setCachePill("updating", "Refreshing…");
      }
    }

    const run = (async function () {
      try {
        const body = {
          action: "bootstrap",
          sessionToken: sessionToken
        };
        if (isManual) body.force = true;
        const st = store.getState();
        if (!isManual && st.loaded && st.dataVersion && st.dataVersion !== "0") {
          body.clientVersion = st.dataVersion;
        }

        metrics.bootstrapRequests++;
        const json = await postJsonAction(baseEndpoint, body, false);

        const now = Date.now();
        if (json.notModified === true && store.getState().loaded) {
          metrics.notModifiedHits++;
          if (cache) {
            await cache.touchSyncedAt(baseEndpoint, {
              dataVersion: json.dataVersion,
              lastUpdated: json.lastUpdated
            });
          }
          // Update local syncedAt without rebuilding DOM unnecessarily
          store.getState().syncedAt = now;
          updateSubtitleAndPill("Up to date", "ok");
          showBanner(statusBanner, "", "");
          return json;
        }

        const meta = {
          source: "network",
          dataVersion: String(json.dataVersion || "1"),
          lastUpdated: toNumber(json.lastUpdated || json.serverTimestamp) || now,
          syncedAt: now
        };
        store.setSnapshot(json, meta);
        if (cache) {
          // Saves sanitized payload to IndexedDB (zero credentials/tokens)
          cache.saveSnapshot(baseEndpoint, json, meta).catch(function () {});
        }
        setSkeletonVisible(false);
        connectionCard.classList.add("hidden");
        showRetryError("");
        showBanner(statusBanner, "", "");
        updateSubtitleAndPill(json.cacheHit ? "Live (Server Cache)" : "Live", "ok");
        return json;
      } catch (err) {
        setSkeletonVisible(false);
        const errMsg = err.message || "Failed to fetch live data from Google Sheets.";
        if (store.getState().loaded) {
          setCachePill("offline", "Cached • Error");
          showBanner(statusBanner, "warn", "Refresh failed (" + errMsg + "). Showing cached data from " + formatDate(store.getState().syncedAt) + ".");
        } else {
          syncBadge.className = "badge err";
          syncBadge.textContent = "ERROR";
          showRetryError(errMsg);
        }
        return null;
      } finally {
        ui.inFlightFetch = null;
        loadBtn.disabled = false;
        updateRefreshButtons(!ui.endpoint);
      }
    })();

    ui.inFlightFetch = run;
    return run;
  }

  /**
   * Smart Startup:
   * 1. Check IndexedDB first -> instant render if cache exists.
   * 2. If fresh (<= 5 min) -> ZERO network requests!
   * 3. If stale (> 5 min) and online -> non-blocking background refresh.
   * 4. If no cache -> show skeleton & perform ONE aggregated bootstrap fetch.
   */
  async function smartInitialize(rawEndpoint) {
    let url;
    try {
      url = validateEndpoint(rawEndpoint);
    } catch (err) {
      showRetryError(err.message);
      return;
    }
    const baseEndpoint = url.origin + url.pathname;
    ui.endpoint = baseEndpoint;
    endpointInput.value = baseEndpoint;
    updateRefreshButtons(false);

    // NEVER load or display cached inventory before server-side PIN verification succeeds!
    if (!ui.authenticated || !(ui.sessionToken || readStoredSessionToken())) {
      lockPortalUi("Please enter your Website PIN to continue.", "");
      return;
    }

    if (cache) {
      const cachedEntry = await cache.getSnapshot(baseEndpoint);
      if (cachedEntry && cachedEntry.payload) {
        metrics.cacheHits++;
        store.setSnapshot(cachedEntry.payload, {
          source: "cache",
          dataVersion: cachedEntry.dataVersion,
          lastUpdated: cachedEntry.lastUpdated,
          syncedAt: cachedEntry.syncedAt
        });
        connectionCard.classList.add("hidden");
        setSkeletonVisible(false);

        if (cache.isFresh(cachedEntry, CACHE_FRESH_MS)) {
          updateSubtitleAndPill("Cached • Fresh", "ok");
          return;
        }
        if (!ui.isOffline) {
          fetchBootstrapData({ background: true });
        } else {
          updateSubtitleAndPill();
        }
        return;
      }
    }

    await fetchBootstrapData({ force: false, background: false });
  }

  async function loadDuplicateReport() {
    if (!dupScanBtn) return;
    const sessionToken = ui.sessionToken || readStoredSessionToken();
    if (!ui.authenticated || !sessionToken) {
      lockPortalUi("Please enter your Website PIN to continue.", "");
      return;
    }
    dupScanBtn.disabled = true;
    try {
      const url = validateEndpoint(ui.endpoint || endpointInput.value);
      const baseEndpoint = url.origin + url.pathname;

      showBanner(statusBanner, "info", "Scanning Google Sheets for duplicates (read-only)...");
      const json = await postJsonAction(baseEndpoint, {
        action: "scanDuplicates",
        sessionToken: sessionToken
      }, false);
      ui.dupReport = json;
      const sum = json.summary || {};
      document.getElementById("dup-exact-uuid").textContent = formatQty(sum.exactUuidDuplicates);
      document.getElementById("dup-conflict-uuid").textContent = formatQty(sum.conflictingUuidRecords);
      document.getElementById("dup-potential").textContent = formatQty(toNumber(sum.potentialDuplicates) + toNumber(sum.exactRecordDuplicates));
      document.getElementById("dup-stock-keys").textContent = formatQty(sum.duplicateStockCompositeKeys);
      const groups = json.groups || [];
      document.getElementById("dup-groups-count").textContent = String(groups.length);

      const node = document.getElementById("tab-duplicates");
      clearNode(node);
      node.appendChild(buildTable([
        { label: "Sheet", render: function (g) { return g.sheetName; } },
        { label: "Category", render: function (g) { return el("span", g.category, "badge low"); } },
        { label: "Status", render: function (g) { return el("span", g.status, "badge " + (g.status === "RESOLVED" || g.status === "LEGITIMATE" ? "ok" : "low")); } },
        { label: "Rows", render: function (g) { return (g.rowNumbers || []).join(", "); } },
        { label: "Key / UUID", render: function (g) { return g.compositeKey || g.transactionUuid || g.groupId; } },
        { label: "Reason", render: function (g) { return g.reasonFlagged; } }
      ], groups, null, "No duplicate records detected across Google Sheets."));
      showBanner(statusBanner, "", "");
    } catch (err) {
      showBanner(statusBanner, "error", err.message || "Could not scan Google Sheets for duplicates.");
    } finally {
      dupScanBtn.disabled = false;
    }
  }

  function exportCsv(kind) {
    if (!store.getState().loaded) {
      showBanner(statusBanner, "warn", "Load inventory data first before exporting CSV.");
      return;
    }
    let headers = [];
    let rows = [];
    if (kind === "products") {
      headers = ["Name", "Code", "Category", "Type", "StockQty", "Unit", "MasterRate", "StockValue", "LowStock"];
      rows = store.getEnrichedProducts().map(function (p) {
        return [p.name, p.code, p.categoryName, p.inventoryType, p.totalStock, p.unit, p.purchaseRate > 0 ? p.purchaseRate : p.averageCost, p.stockValue, p.isLowStock];
      });
    } else if (kind === "stock") {
      headers = ["Product", "Code", "Hall", "Row", "Quantity", "Unit", "MasterRate", "StockValue"];
      rows = store.getEnrichedStock().map(function (s) {
        return [s.productName, s.productCode, s.hallName, s.rowName, s.quantity, s.unit, s.purchaseRate > 0 ? s.purchaseRate : s.unitCost, s.stockValue];
      });
    } else if (kind === "locations") {
      headers = ["Hall", "Row", "Code", "Products", "QuantitiesByUnit", "StockValue"];
      rows = store.getEnrichedLocations().map(function (l) {
        return [l.hallName, l.rowName, l.code, l.productCount, store.formatUnitTotals(l.unitTotals, formatQty), l.totalStockValue];
      });
    } else if (kind === "transactions") {
      headers = ["Date", "Type", "Product", "Qty", "Unit", "UnitCost", "TotalCost", "Reference"];
      rows = store.getEnrichedTransactions().map(function (t) {
        return [formatDate(t.createdAt), t.type, t.productName, t.quantity, t.unit, t.unitCost, t.totalCost, t.referenceNumber || t.productionReference];
      });
    } else if (kind === "halls") {
      const snap = store.getHallInventorySnapshot();
      headers = ["Hall", "HallCode", "Product", "Code", "Category", "TotalQty", "Unit", "MasterRate", "StockValue", "Rows"];
      snap.halls.forEach(function (h) {
        h.products.forEach(function (p) {
          const rowText = p.rowDistribution.map(function (d) { return d.rowName + ": " + d.quantity; }).join(" | ");
          rows.push([h.hallName, h.hallCode, p.productName, p.productCode, p.categoryName, p.totalQuantity, p.unit, p.masterRate, p.totalStockValue, rowText]);
        });
      });
    } else if (kind === "hall-detail" && ui.selectedHallUuid) {
      const snap = store.getHallInventorySnapshot();
      const hall = snap.halls.find(function (h) { return h.hallUuid === ui.selectedHallUuid; });
      headers = ["Hall", "Product", "Code", "Category", "TotalQty", "Unit", "MasterRate", "StockValue", "Rows"];
      if (hall) {
        hall.products.forEach(function (p) {
          const rowText = p.rowDistribution.map(function (d) { return d.rowName + ": " + d.quantity; }).join(" | ");
          rows.push([hall.hallName, p.productName, p.productCode, p.categoryName, p.totalQuantity, p.unit, p.masterRate, p.totalStockValue, rowText]);
        });
      }
    } else if (kind === "lowstock") {
      headers = ["Product", "Category", "CurrentQty", "Unit", "MinAlert", "StockValue"];
      rows = store.getLowStockProducts().map(function (p) {
        return [p.name, p.categoryName, p.totalStock, p.unit, p.minStockAlert, p.stockValue];
      });
    }
    const esc = function (v) { return '"' + String(v === null || v === undefined ? "" : v).replace(/"/g, '""') + '"'; };
    const csv = [headers.map(esc).join(",")].concat(rows.map(function (r) { return r.map(esc).join(","); })).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "qr-stock-" + kind + ".csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
  }

  // Subscribe once: any store update re-renders active views cleanly
  store.subscribe(function () {
    renderAllFromStore();
  });

  // Network online/offline listeners
  window.addEventListener("offline", function () {
    ui.isOffline = true;
    updateSubtitleAndPill();
    if (store.getState().loaded) {
      showBanner(statusBanner, "warn", "You are offline. Showing cached inventory data from " + formatDate(store.getState().syncedAt) + ".");
    }
  });
  window.addEventListener("online", function () {
    ui.isOffline = false;
    showBanner(statusBanner, "", "");
    if (ui.endpoint) {
      updateSubtitleAndPill("Back online", "ok");
      fetchBootstrapData({ background: true });
    }
  });

  // Event wiring
  loadBtn.addEventListener("click", function () { smartInitialize(endpointInput.value); });
  refreshBtn.addEventListener("click", function () { fetchBootstrapData({ force: true, background: false }); });
  if (topbarRefreshBtn) topbarRefreshBtn.addEventListener("click", function () { fetchBootstrapData({ force: true, background: false }); });
  if (errorRetryBtn) errorRetryBtn.addEventListener("click", function () { fetchBootstrapData({ force: true, background: false }); });
  if (dupScanBtn) dupScanBtn.addEventListener("click", loadDuplicateReport);
  if (printReportBtn) printReportBtn.addEventListener("click", function () { window.print(); });
  document.getElementById("close-location-btn").addEventListener("click", function () { locCard.classList.add("hidden"); });
  if (viewLocHistoryBtn) viewLocHistoryBtn.addEventListener("click", openLocationHistoryView);
  if (locHistBackBtn) {
    locHistBackBtn.addEventListener("click", function () {
      navigateTo(ui.previousPageBeforeHistory || "locations");
      if (ui.selectedLocationBundle && locCard) locCard.classList.remove("hidden");
    });
  }
  if (locHistClearBtn) {
    locHistClearBtn.addEventListener("click", function () {
      document.getElementById("loc-hist-search").value = "";
      document.getElementById("loc-hist-type-filter").value = "";
      document.getElementById("loc-hist-from").value = "";
      document.getElementById("loc-hist-to").value = "";
      ui.pages.locationHistory = 1;
      renderLocationHistoryPage();
    });
  }
  ["loc-hist-search", "loc-hist-type-filter", "loc-hist-from", "loc-hist-to"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    const handler = function () { ui.pages.locationHistory = 1; renderLocationHistoryPage(); };
    node.addEventListener(id === "loc-hist-search" ? "input" : "change", id === "loc-hist-search" ? debounce(handler, 150) : handler);
  });
  if (txDetailCloseBtn) txDetailCloseBtn.addEventListener("click", function () { txDetailModal.classList.add("hidden"); });
  if (txDetailModal) {
    txDetailModal.addEventListener("click", function (e) { if (e.target === txDetailModal) txDetailModal.classList.add("hidden"); });
  }

  ["products-search", "products-type-filter", "products-low-only"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    const handler = function () { ui.pages.products = 1; renderProductsTable(); };
    node.addEventListener(id === "products-search" ? "input" : "change", id === "products-search" ? debounce(handler, 150) : handler);
  });
  ["stock-search", "stock-location-filter"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    const handler = function () { ui.pages.stock = 1; renderStockTable(); };
    node.addEventListener(id === "stock-search" ? "input" : "change", id === "stock-search" ? debounce(handler, 150) : handler);
  });
  const locSearch = document.getElementById("locations-search");
  if (locSearch) locSearch.addEventListener("input", debounce(function () { ui.pages.locations = 1; renderLocationsTable(); }, 150));
  ["tx-search", "tx-type-filter"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    const handler = function () { ui.pages.transactions = 1; renderTransactionsTable(); };
    node.addEventListener(id === "tx-search" ? "input" : "change", id === "tx-search" ? debounce(handler, 150) : handler);
  });
  ["halls-search", "halls-filter-hall", "halls-filter-category", "halls-filter-occupancy", "halls-sort"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    node.addEventListener(id === "halls-search" ? "input" : "change", id === "halls-search" ? debounce(renderHallWiseInventory, 150) : renderHallWiseInventory);
  });
  ["hd-search", "hd-filter-category", "hd-filter-occupancy", "hd-sort"].forEach(function (id) {
    const node = document.getElementById(id);
    if (!node) return;
    node.addEventListener(id === "hd-search" ? "input" : "change", id === "hd-search" ? debounce(renderHallDetailPage, 150) : renderHallDetailPage);
  });
  const hdBackBtn = document.getElementById("hd-back-btn");
  if (hdBackBtn) hdBackBtn.addEventListener("click", function () { navigateTo("halls"); });
  const hdExportBtn = document.getElementById("hd-export-btn");
  if (hdExportBtn) hdExportBtn.addEventListener("click", function () { exportCsv("hall-detail"); });
  const hallsPrintBtn = document.getElementById("halls-print-btn");
  if (hallsPrintBtn) hallsPrintBtn.addEventListener("click", function () { window.print(); });
  if (hallDistCloseBtn) hallDistCloseBtn.addEventListener("click", function () { hallDistModal.classList.add("hidden"); });
  if (hallDistModal) {
    hallDistModal.addEventListener("click", function (e) { if (e.target === hallDistModal) hallDistModal.classList.add("hidden"); });
  }
  document.querySelectorAll(".export-csv-btn").forEach(function (btn) {
    btn.addEventListener("click", function () { exportCsv(btn.getAttribute("data-export")); });
  });

  if (scannerStartBtn) {
    scannerStartBtn.addEventListener("click", function () {
      if (!window.QrStockScanner) return;
      window.QrStockScanner.startScanner(
        scannerVideo,
        function (raw, uuid) {
          manualQrInput.value = raw;
          showBanner(scannerStatus, "info", "Detected QR location UUID: " + uuid + " (local lookup)");
          stopCameraIfActive();
          openLocationDetailFromStore(uuid);
        },
        function (kind, message) { showBanner(scannerStatus, kind, message); }
      );
    });
  }
  if (scannerStopBtn) {
    scannerStopBtn.addEventListener("click", function () {
      stopCameraIfActive();
      showBanner(scannerStatus, "", "");
    });
  }
  if (manualQrBtn) {
    manualQrBtn.addEventListener("click", function () {
      openLocationDetailFromStore(manualQrInput.value);
    });
  }

  // Raw Material Weight Ledger (Read-Only, Pure DOM, Zero Extra API Calls)
  let selectedWeightMaterialUuid = "";

  function formatWeightDate(ms) {
    const d = new Date(toNumber(ms));
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleDateString(undefined, { month: "short", day: "2-digit" }) + " " +
      d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function renderWeightLedgerDetail(materialUuid) {
    const card = document.getElementById("wl-detail-card");
    const titleEl = document.getElementById("wl-detail-title");
    const metaEl = document.getElementById("wl-detail-meta");
    const daySelect = document.getElementById("wl-detail-day-filter");
    const sheetEl = document.getElementById("wl-detail-sheet");
    if (!card || !sheetEl || !store.getWeightLedgerSnapshot) return;

    const snap = store.getWeightLedgerSnapshot();
    const mat = snap.materials.find(function (m) { return m.materialUuid === materialUuid; });
    if (!mat) {
      card.classList.add("hidden");
      return;
    }

    selectedWeightMaterialUuid = materialUuid;
    card.classList.remove("hidden");
    titleEl.textContent = mat.materialName + (mat.materialCode ? " (" + mat.materialCode + ")" : "");
    metaEl.textContent = mat.categoryName + " • IN: " + mat.totalInKg + " KG (" + mat.inCount + ") | OUT: " +
      mat.totalOutKg + " KG (" + mat.outCount + ") | Remaining: " + mat.remainingKg + " KG";

    const prevDay = daySelect.value;
    const days = Array.from(new Set(mat.entries.map(function (e) {
      const d = new Date(toNumber(e.entryDate));
      return isNaN(d.getTime()) ? "" : (d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"));
    }).filter(Boolean))).sort().reverse();
    clearNode(daySelect);
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "All Dates";
    daySelect.appendChild(allOpt);
    days.forEach(function (dk) {
      const o = document.createElement("option");
      o.value = dk;
      o.textContent = dk;
      daySelect.appendChild(o);
    });
    if (days.indexOf(prevDay) >= 0) daySelect.value = prevDay;

    const activeDay = daySelect.value;
    const filtered = mat.entries.filter(function (e) {
      if (!activeDay) return true;
      const d = new Date(toNumber(e.entryDate));
      const dk = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      return dk === activeDay;
    });

    const inList = filtered.filter(function (e) { return e.entryType === "IN"; });
    const outList = filtered.filter(function (e) { return e.entryType === "OUT"; });
    const rows = Math.max(inList.length, outList.length);

    clearNode(sheetEl);
    const table = document.createElement("table");
    table.className = "wl-sheet-table";

    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    hr.appendChild(el("th", "#", "wl-col-idx"));
    hr.appendChild(el("th", "IN (KG)", "wl-col-in"));
    hr.appendChild(el("th", "OUT (KG)", "wl-col-out"));
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    if (rows === 0) {
      const emptyTr = document.createElement("tr");
      const emptyTd = el("td", "No individual weight entries recorded for this selection.", "muted");
      emptyTd.colSpan = 3;
      emptyTd.style.textAlign = "center";
      emptyTd.style.padding = "20px";
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    } else {
      for (let i = 0; i < rows; i++) {
        const tr = document.createElement("tr");
        tr.appendChild(el("td", String(i + 1), "wl-col-idx"));

        const inTd = document.createElement("td");
        inTd.className = "wl-cell-in";
        if (inList[i]) {
          const e = inList[i];
          inTd.appendChild(el("div", e.formattedKg + " KG", "wl-kg-val color-in"));
          inTd.appendChild(el("div", (e.individualWeight ? (e.individualWeight + " " + e.inputUnit + " • ") : "") + formatWeightDate(e.entryDate), "wl-sub"));
          if (e.reference) inTd.appendChild(el("div", e.reference, "wl-ref"));
        } else {
          inTd.appendChild(el("span", "—", "muted"));
        }
        tr.appendChild(inTd);

        const outTd = document.createElement("td");
        outTd.className = "wl-cell-out";
        if (outList[i]) {
          const e = outList[i];
          outTd.appendChild(el("div", e.formattedKg + " KG", "wl-kg-val color-out"));
          outTd.appendChild(el("div", (e.individualWeight ? (e.individualWeight + " " + e.inputUnit + " • ") : "") + formatWeightDate(e.entryDate), "wl-sub"));
          const rLabel = e.productionReference || e.reference;
          if (rLabel) outTd.appendChild(el("div", rLabel, "wl-ref"));
        } else {
          outTd.appendChild(el("span", "—", "muted"));
        }
        tr.appendChild(outTd);
        tbody.appendChild(tr);
      }
    }
    table.appendChild(tbody);

    // Exact BigInt totals footer
    let fIn = 0n;
    let fOut = 0n;
    inList.forEach(function (e) { fIn += e.microKg; });
    outList.forEach(function (e) { fOut += e.microKg; });
    const fRem = fIn - fOut;

    const tfoot = document.createElement("tfoot");
    const sumTr = document.createElement("tr");
    sumTr.className = "wl-total-row";
    sumTr.appendChild(el("td", "Σ", "wl-col-idx"));
    sumTr.appendChild(el("td", store.formatMicroKg(fIn) + " KG (" + inList.length + ")", "color-in"));
    sumTr.appendChild(el("td", store.formatMicroKg(fOut) + " KG (" + outList.length + ")", "color-out"));
    tfoot.appendChild(sumTr);

    const remTr = document.createElement("tr");
    remTr.className = "wl-remaining-row";
    const remTd = el("td", (activeDay ? ("Net for " + activeDay + ": ") : "Remaining KG (IN − OUT): ") + store.formatMicroKg(fRem) + " KG");
    remTd.colSpan = 3;
    remTr.appendChild(remTd);
    tfoot.appendChild(remTr);

    table.appendChild(tfoot);
    sheetEl.appendChild(table);
  }

  function renderWeightLedgerPage() {
    const grid = document.getElementById("wl-materials-grid");
    const dailyEl = document.getElementById("wl-daily-summary");
    const searchEl = document.getElementById("wl-search");
    const catSelect = document.getElementById("wl-category-filter");
    if (!grid || !store.getWeightLedgerSnapshot) return;

    const snap = store.getWeightLedgerSnapshot();
    const setTxt = function (id, val) { const n = document.getElementById(id); if (n) n.textContent = val; };
    setTxt("wl-total-in", snap.totalInKg + " KG");
    setTxt("wl-total-out", snap.totalOutKg + " KG");
    setTxt("wl-remaining", snap.remainingKg + " KG");
    setTxt("wl-in-count", snap.totalInCount + " IN entries");
    setTxt("wl-out-count", snap.totalOutCount + " OUT entries");
    setTxt("wl-material-count", String(snap.materialCount));

    if (dailyEl) {
      clearNode(dailyEl);
      if (!snap.dailySummaries.length) {
        dailyEl.appendChild(el("div", "No daily weight ledger summaries yet.", "muted"));
      } else {
        snap.dailySummaries.slice(0, 12).forEach(function (d) {
          const chip = el("div", "", "wl-day-card");
          chip.appendChild(el("div", d.dayKey, "wl-day-title"));
          chip.appendChild(el("div", "IN (" + d.inCount + "): " + d.totalInKg + " KG", "color-in"));
          chip.appendChild(el("div", "OUT (" + d.outCount + "): " + d.totalOutKg + " KG", "color-out"));
          chip.appendChild(el("div", "Net: " + d.netKg + " KG", d.netNegative ? "color-out" : "wl-net"));
          dailyEl.appendChild(chip);
        });
      }
    }

    if (catSelect) {
      const prevCat = catSelect.value;
      const cats = Array.from(new Set(snap.materials.map(function (m) { return m.categoryName; }))).sort();
      clearNode(catSelect);
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "All Categories (" + snap.materials.length + ")";
      catSelect.appendChild(allOpt);
      cats.forEach(function (c) {
        const o = document.createElement("option");
        o.value = c;
        o.textContent = c;
        catSelect.appendChild(o);
      });
      if (cats.indexOf(prevCat) >= 0) catSelect.value = prevCat;
    }

    const q = searchEl ? searchEl.value.trim().toLowerCase() : "";
    const catFilter = catSelect ? catSelect.value : "";
    const filtered = snap.materials.filter(function (m) {
      const catOk = !catFilter || m.categoryName === catFilter;
      const qOk = !q ||
        m.materialName.toLowerCase().indexOf(q) >= 0 ||
        m.materialCode.toLowerCase().indexOf(q) >= 0 ||
        m.categoryName.toLowerCase().indexOf(q) >= 0;
      return catOk && qOk;
    });

    clearNode(grid);
    if (!filtered.length) {
      grid.appendChild(el("div", "No raw materials match the current filter.", "empty"));
    } else {
      filtered.forEach(function (m) {
        const card = el("button", "", "wl-mat-card");
        card.type = "button";
        card.addEventListener("click", function () {
          renderWeightLedgerDetail(m.materialUuid);
        });
        const top = el("div", "", "wl-mat-top");
        top.appendChild(el("span", m.materialCode || "RAW", "wl-code-pill"));
        top.appendChild(el("span", m.categoryName, "muted"));
        card.appendChild(top);
        card.appendChild(el("div", m.materialName, "wl-mat-name"));
        const stats = el("div", "", "wl-mat-stats");
        stats.appendChild(el("div", "IN: " + m.totalInKg + " KG (" + m.inCount + ")", "color-in"));
        stats.appendChild(el("div", "OUT: " + m.totalOutKg + " KG (" + m.outCount + ")", "color-out"));
        stats.appendChild(el("div", "BAL: " + m.remainingKg + " KG", "wl-net"));
        card.appendChild(stats);
        grid.appendChild(card);
      });
    }

    if (selectedWeightMaterialUuid) {
      renderWeightLedgerDetail(selectedWeightMaterialUuid);
    }
  }

  const wlSearch = document.getElementById("wl-search");
  if (wlSearch) wlSearch.addEventListener("input", debounce(renderWeightLedgerPage, 120));
  const wlCat = document.getElementById("wl-category-filter");
  if (wlCat) wlCat.addEventListener("change", renderWeightLedgerPage);
  const wlDay = document.getElementById("wl-detail-day-filter");
  if (wlDay) wlDay.addEventListener("change", function () {
    if (selectedWeightMaterialUuid) renderWeightLedgerDetail(selectedWeightMaterialUuid);
  });
  const wlClose = document.getElementById("wl-detail-close-btn");
  if (wlClose) wlClose.addEventListener("click", function () {
    selectedWeightMaterialUuid = "";
    const dc = document.getElementById("wl-detail-card");
    if (dc) dc.classList.add("hidden");
  });

  // PIN Lock & Logout Event Wiring
  if (pinVerifyForm) pinVerifyForm.addEventListener("submit", submitPinVerification);
  if (pinInput) {
    pinInput.addEventListener("input", function () {
      const cleaned = pinInput.value.replace(/[^0-9]/g, "").slice(0, 12);
      if (pinInput.value !== cleaned) pinInput.value = cleaned;
    });
  }
  if (pinToggleVisBtn && pinInput) {
    pinToggleVisBtn.addEventListener("click", function () {
      const isHidden = pinInput.type === "password";
      pinInput.type = isHidden ? "text" : "password";
      pinToggleVisBtn.setAttribute("aria-label", isHidden ? "Hide PIN" : "Show PIN");
      if (pinEyeIconShow) pinEyeIconShow.classList.toggle("hidden", isHidden);
      if (pinEyeIconHide) pinEyeIconHide.classList.toggle("hidden", !isHidden);
    });
  }
  if (sidebarLogoutBtn) sidebarLogoutBtn.addEventListener("click", performLogout);
  if (topbarLogoutBtn) topbarLogoutBtn.addEventListener("click", performLogout);

  // Startup initialization — ALWAYS locked until server verifies PIN or active session
  const params = new URLSearchParams(window.location.search);
  const queryApi = params.get("api");
  const defaultApi = cfg.defaultApiUrl && !cfg.defaultApiUrl.startsWith("__") ? cfg.defaultApiUrl : "";
  const initialApi = queryApi || defaultApi;
  if (initialApi) {
    try {
      const parsed = validateEndpoint(initialApi);
      ui.endpoint = parsed.origin + parsed.pathname;
      if (endpointInput) endpointInput.value = ui.endpoint;
      if (pinEndpointInput) pinEndpointInput.value = ui.endpoint;
    } catch (_) {
      ui.endpoint = "";
    }
  }

  lockPortalUi("", "");
  const existingToken = readStoredSessionToken();
  if (ui.endpoint && existingToken) {
    verifyExistingSession(ui.endpoint, existingToken);
  } else if (ui.endpoint) {
    checkServerAuthStatus(ui.endpoint);
  } else if (pinEndpointWrap) {
    pinEndpointWrap.classList.remove("hidden");
  }
})();
