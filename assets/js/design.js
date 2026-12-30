/* =====================================================================
   DESIGN STUDIO — Trang 4: Certificate Batch Generator (DiemdanhTKT)
   Giao diện web gọi Python API (backend/design_server.py) chạy cục bộ
   trên Windows, điều khiển Adobe Illustrator qua COM Automation + JSX.
   Toàn bộ DOM/ID đều mang tiền tố "ds-" để không đụng tới mã nguồn trang khác.
   ===================================================================== */
(function () {
  "use strict";

  if (window.DesignStudio) return;

  const DEFAULT_BASE = "http://127.0.0.1:5057";
  const DEVICE_STORAGE_KEY = "ddtk_design_devices";
  const DEVICE_ACTIVE_KEY = "ddtk_design_active_device";
  const FIELD_ORDER = ["name", "mssv", "lop"];
  const FIELD_META = {
    name: { label: "Họ và tên", short: "Họ tên", cls: "field-name", color: "#2563eb" },
    mssv: { label: "MSSV", short: "MSSV", cls: "field-mssv", color: "#059669" },
    lop: { label: "Lớp", short: "Lớp", cls: "field-lop", color: "#d97706" }
  };
  const ALIGN_OPTIONS = [
    ["", "Mặc định (gốc)"],
    ["LEFT", "Căn trái"],
    ["CENTER", "Căn giữa"],
    ["RIGHT", "Căn phải"],
    ["FULLJUSTIFY", "Căn đều"]
  ];
  const PPI_OPTIONS = [72, 150, 300, 600];

  const S = {
    view: "picker",
    workspaceEpoch: 0,
    root: null,
    ws: null,
    handlers: null,
    resizeObserver: null,
    winResizeHandler: null,
    baseUrl: DEFAULT_BASE,
    token: "",
    devices: [],
    activeDeviceId: "",
    autoTimer: null,
    autoPromise: null,
    designName: "",
    history: [],
    health: null,
    lastHealthError: "",
    online: false,
    snapshot: null,
    sourceSig: "",
    students: [],
    studentsRev: -1,
    studentsLoading: false,
    studentsReloadQueued: false,
    jobLogsSig: "",
    prevJobStatus: "",
    appliedJobResultsSig: "",
    actionPending: "",
    pauseRequested: false,
    stopRequested: false,
    reconnectBusy: false,
    pollTimer: null,
    pollBusy: false,
    previewGen: -1,
    previewTokenLoaded: "",
    previewCache: new Map(),
    previewLoading: false,
    imageLoading: false,
    imageNatural: { w: 0, h: 0 },
    previewRequestId: 0,
    pendingPreviewRow: null,
    previewLastRow: null,
    currentPreview: null,
    previewErrorShown: "",
    activeField: null,
    explicitActive: false,
    drawMode: "frame",
    drag: null,
    clickTimer: null,
    pendingClick: null,
    fonts: null,
    fontsLoading: false,
    fontsError: "",
    modalOpen: false,
    modalBusy: false,
    modalField: null,
    modalOrig: null,
    modalFontValue: "",
    modalFontFilter: "",
    modalError: "",
    searchQuery: "",
    searchDebounce: null,
    downloadingRar: false,
    jobResultsSig: "",
    previewFailedToken: "",
    ensureRowVisible: false,
    emptyKey: "",
    toastKeys: new Set(),
    toastSeq: 0,
    previewZoom: 1,
    logOpen: false,
    showOverlay: true,
    pan: null,
    fontDropdownOpen: false
  };

  /* ---------------------------- Tiện ích ---------------------------- */
  function $(sel, root) {
    return (root || S.root || document).querySelector(sel);
  }

  function $all(sel, root) {
    return Array.from((root || S.root || document).querySelectorAll(sel));
  }

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escAttr(value) {
    return esc(value).replace(/\n/g, " ");
  }

  function truncate(text, max) {
    const s = String(text === null || text === undefined ? "" : text);
    if (s.length <= max) return s;
    return s.slice(0, Math.max(0, max - 1)) + "…";
  }

  function fmtNum(value) {
    const n = Number(value);
    if (!isFinite(n)) return "—";
    const rounded = Math.round(n * 100) / 100;
    return String(rounded).replace(".", ",");
  }

  function fmtBytes(size) {
    const n = Number(size) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(".", ",") + " KB";
    return (n / (1024 * 1024)).toFixed(1).replace(".", ",") + " MB";
  }

  function fmtClock(ts) {
    try {
      const d = new Date((Number(ts) || 0) * 1000);
      return d.toLocaleTimeString("vi-VN", { hour12: false });
    } catch (e) {
      return "";
    }
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function isHexColor(value) {
    return /^#[0-9a-fA-F]{6}$/.test(String(value || "").trim());
  }

  function hexToRgb(hex) {
    const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || "").trim());
    if (!m) return [0, 0, 0];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbToHex(rgb) {
    if (!Array.isArray(rgb) || rgb.length !== 3) return "#000000";
    const parts = rgb.map(function (v) {
      const n = Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
      return n.toString(16).padStart(2, "0");
    });
    return "#" + parts.join("");
  }

  function storageGet(key, fallback) {
    try {
      const v = window.localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      /* bỏ qua khi trình duyệt chặn localStorage */
    }
  }

  function storageGetJson(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function storageSetJson(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* ignore */
    }
  }

  function parseBaseUrl(value) {
    let url = String(value || "").trim();
    if (!url) return "";
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = "http://" + url;
    if (/\s/.test(url)) return "";
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      if (!parsed.hostname) return "";
      if (parsed.search || parsed.hash) return "";
      return (parsed.origin + parsed.pathname.replace(/\/+$/, "")).replace(/\/+$/, "");
    } catch (e) {
      return "";
    }
  }

  function normalizeBaseUrl(value) {
    return parseBaseUrl(value) || DEFAULT_BASE;
  }

  function hostOfBaseUrl(baseUrl) {
    const m = /^https?:\/\/([^/:?#]+)/i.exec(String(baseUrl || ""));
    return m ? m[1] : "";
  }

  function isLoopbackHost(host) {
    const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || h === "127.0.0.1" || h.indexOf("127.") === 0 || /\.localhost$/.test(h);
  }

  function isHttpsToLanHttp(baseUrl) {
    try {
      const proto = String((window.location && window.location.protocol) || "");
      if (proto !== "https:") return false;
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:") return false;
      return !isLoopbackHost(parsed.hostname);
    } catch (e) {
      return false;
    }
  }

  function mixedContentHint() {
    return isHttpsToLanHttp(S.baseUrl)
      ? " Trang web đang mở bằng HTTPS nên trình duyệt chặn gọi HTTP tới địa chỉ LAN; hãy mở trang web bằng HTTP (file index.html hoặc máy chủ nội bộ)."
      : "";
  }

  function defaultDeviceBase() {
    try {
      const loc = window.location || {};
      const host = String(loc.hostname || "");
      const proto = String(loc.protocol || "");
      if (
        proto === "http:" &&
        host &&
        host !== "localhost" &&
        host !== "127.0.0.1" &&
        !/^127\./.test(host) &&
        !/\.github\.io$/i.test(host)
      ) {
        return parseBaseUrl("http://" + host + ":5057") || DEFAULT_BASE;
      }
    } catch (e) { /* ignore */ }
    return DEFAULT_BASE;
  }

  function defaultDeviceName(baseUrl) {
    const base = normalizeBaseUrl(baseUrl);
    if (base === DEFAULT_BASE) return "Máy này (127.0.0.1)";
    const host = hostOfBaseUrl(base);
    return host ? ("Laptop " + host) : "Thiết bị Design";
  }

  function makeDeviceId() {
    return "dev-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  }

  function sanitizeDevice(raw) {
    if (!raw || typeof raw !== "object") return null;
    const baseUrl = parseBaseUrl(raw.baseUrl || raw.base || "");
    if (!baseUrl) return null;
    const host = hostOfBaseUrl(baseUrl);
    let name = String(raw.name || "").trim().slice(0, 60);
    if (!name) name = host ? ("Laptop " + host) : "Thiết bị Design";
    const token = String(raw.token || "").trim().slice(0, 200);
    const id = String(raw.id || "").trim().slice(0, 80) || makeDeviceId();
    return { id: id, name: name, baseUrl: baseUrl, token: token };
  }

  function getActiveDevice() {
    for (let i = 0; i < S.devices.length; i += 1) {
      if (S.devices[i].id === S.activeDeviceId) return S.devices[i];
    }
    return S.devices[0] || null;
  }

  function saveConnectedBackend(cand) {
    storageSet("ddtk_design_base", S.baseUrl);
    storageSet("ddtk_design_token", S.token || "");
    if (isLoopbackHost(hostOfBaseUrl(cand.baseUrl))) {
      storageSet("ddtk_design_local_token", cand.token || "");
    }
    if (!S.devices.length) return;
    let match = null;
    S.devices.forEach(function (d) {
      if (d.baseUrl !== S.baseUrl) return;
      if (!match || d.token === S.token) match = d;
    });
    if (!match) return;
    S.activeDeviceId = match.id;
    storageSetJson(DEVICE_STORAGE_KEY, S.devices);
    storageSet(DEVICE_ACTIVE_KEY, match.id);
  }

  function buildAutoCandidates() {
    const list = [];
    const seen = new Set();
    function add(baseUrl, token, name) {
      const base = parseBaseUrl(baseUrl);
      if (!base) return;
      const tok = String(token || "").trim().slice(0, 200);
      const key = base + "\n" + tok;
      if (seen.has(key)) return;
      seen.add(key);
      list.push({
        baseUrl: base,
        token: tok,
        name: String(name || "").trim().slice(0, 60) || defaultDeviceName(base)
      });
    }
    // Ưu tiên backend chạy ngay trên máy đang mở web.
    add(DEFAULT_BASE, "");
    add("http://localhost:5057", "");
    try {
      const loc = window.location || {};
      if (String(loc.protocol || "") === "http:" && loc.hostname &&
          loc.hostname !== "localhost" && loc.hostname !== "127.0.0.1" &&
          !/\.github\.io$/i.test(loc.hostname)) {
        add("http://" + loc.hostname + ":5057", "");
      }
    } catch (e) { /* ignore */ }
    // Nếu máy này dùng chế độ LAN có token (đã lưu trước đó), thử kèm token.
    try {
      const localToken = storageGet("ddtk_design_local_token", "");
      if (localToken) {
        add(DEFAULT_BASE, localToken);
        add("http://localhost:5057", localToken);
      }
    } catch (e) { /* ignore */ }
    const active = getActiveDevice();
    const ordered = [];
    if (active) ordered.push(active);
    S.devices.forEach(function (d) { if (d !== active) ordered.push(d); });
    ordered.forEach(function (d) { add(d.baseUrl, d.token, d.name); });
    add(S.baseUrl, S.token);
    add(storageGet("ddtk_design_base", ""), storageGet("ddtk_design_token", ""));
    try {
      if (Array.isArray(window.DDTK_DESIGN_BACKENDS)) {
        window.DDTK_DESIGN_BACKENDS.forEach(function (item) {
          if (typeof item === "string") add(item, "");
          else if (item && typeof item === "object") add(item.baseUrl || item.base, item.token, item.name);
        });
      }
    } catch (e) { /* ignore */ }
    return list;
  }

  function loadPrefs() {
    const savedBase = parseBaseUrl(storageGet("ddtk_design_base", ""));
    const legacyToken = storageGet("ddtk_design_token", "");
    S.baseUrl = savedBase || defaultDeviceBase();
    S.token = legacyToken;
    const rawDevices = storageGetJson(DEVICE_STORAGE_KEY, null);
    let devices = [];
    if (Array.isArray(rawDevices)) {
      devices = rawDevices.map(sanitizeDevice).filter(function (d) { return !!d; });
    }
    const seenIds = new Set();
    devices.forEach(function (d) {
      while (seenIds.has(d.id)) d.id = makeDeviceId();
      seenIds.add(d.id);
    });
    S.devices = devices;
    let activeId = storageGet(DEVICE_ACTIVE_KEY, "");
    if (!devices.some(function (d) { return d.id === activeId; })) activeId = devices.length ? devices[0].id : "";
    S.activeDeviceId = activeId;
    S.autoTimer = null;
    S.autoPromise = null;
    storageSet("ddtk_design_base", S.baseUrl);
    storageSet("ddtk_design_token", S.token || "");
    S.designName = storageGet("ddtk_design_name", "");
    const hist = storageGetJson("ddtk_design_history", []);
    S.history = Array.isArray(hist) ? hist.filter(function (x) { return typeof x === "string" && x.trim(); }).slice(0, 12) : [];
  }

  function rememberDesign(name) {
    const clean = String(name || "").trim().slice(0, 80);
    if (!clean) return;
    S.designName = clean;
    storageSet("ddtk_design_name", clean);
    const next = [clean].concat(S.history.filter(function (x) { return x !== clean; })).slice(0, 10);
    S.history = next;
    storageSetJson("ddtk_design_history", next);
  }

  /* ------------------------- Giao tiếp backend ------------------------- */
  function buildHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    if (S.token) headers["X-Bridge-Token"] = S.token;
    return headers;
  }

  function createNetError(message) {
    const err = new Error(message || "Không kết nối được backend Design.");
    err.network = true;
    return err;
  }

  async function request(path, options) {
    const opts = options || {};
    const timeoutMs = Number(opts.timeoutMs) || 30000;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;
    const headers = buildHeaders(opts.formData ? {} : { Accept: "application/json" });
    const fetchOpts = { method: opts.method || "GET", headers: headers, cache: "no-store" };
    if (controller) fetchOpts.signal = controller.signal;
    if (opts.formData) {
      fetchOpts.body = opts.formData;
    } else if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(opts.body);
    }
    let resp;
    try {
      resp = await fetch(S.baseUrl + path, fetchOpts);
    } catch (err) {
      if (timer) clearTimeout(timer);
      const aborted = err && err.name === "AbortError";
      throw createNetError(
        aborted
          ? "Máy chủ Design phản hồi quá lâu. Vui lòng kiểm tra cửa sổ Adobe Illustrator rồi thử lại."
          : "Không kết nối được backend Design tại " + S.baseUrl + ". Hãy kiểm tra máy đã chạy scripts\\start_design_server.bat." + mixedContentHint()
      );
    }
    if (timer) clearTimeout(timer);
    let data = null;
    const ct = resp.headers.get("content-type") || "";
    if (ct.indexOf("application/json") !== -1) {
      try { data = await resp.json(); } catch (e) { data = null; }
    }
    if (!resp.ok) {
      const msg = (data && data.error) || ("Lỗi máy chủ Design (HTTP " + resp.status + ").");
      const err = new Error(msg);
      err.status = resp.status;
      err.code = (data && data.code) || "";
      if (resp.status === 401) err.auth = true;
      throw err;
    }
    if (!data || typeof data !== "object") {
      throw new Error("Phản hồi không hợp lệ từ backend Design.");
    }
    return data;
  }

  async function requestBlob(path, timeoutMs) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, Number(timeoutMs) || 60000) : null;
    const fetchOpts = { method: "GET", headers: buildHeaders({}), cache: "no-store" };
    if (controller) fetchOpts.signal = controller.signal;
    let resp;
    try {
      resp = await fetch(S.baseUrl + path, fetchOpts);
    } catch (err) {
      if (timer) clearTimeout(timer);
      throw createNetError(err && err.name === "AbortError"
        ? "Tải dữ liệu quá lâu từ backend Design."
        : "Không kết nối được backend Design tại " + S.baseUrl + "." + mixedContentHint());
    }
    if (timer) clearTimeout(timer);
    if (!resp.ok) {
      let msg = "Không tải được dữ liệu từ backend Design (HTTP " + resp.status + ").";
      try {
        const data = await resp.json();
        if (data && data.error) msg = data.error;
      } catch (e) { /* ignore */ }
      const err = new Error(msg);
      err.status = resp.status;
      throw err;
    }
    return resp.blob();
  }

  async function checkHealth(timeoutMs) {
    try {
      const data = await request("/health", { timeoutMs: timeoutMs || 5000 });
      S.health = data;
      S.online = true;
      S.lastHealthError = "";
      return true;
    } catch (err) {
      S.online = false;
      if (err && err.status === 401) {
        S.lastHealthError = "Backend yêu cầu mã truy cập (DESIGN_SERVER_TOKEN).";
      } else {
        S.lastHealthError = (err && err.message) || "";
      }
      return false;
    }
  }

  /* ----------------------------- Toast ----------------------------- */
  function toast(type, message, ms) {
    const host = S.root ? $("#ds-toasts", S.root) : null;
    if (!host) return;
    const text = String(message || "").trim();
    if (!text) return;
    const icons = { success: "✅", error: "⛔", warn: "⚠️", info: "ℹ️" };
    const el = document.createElement("div");
    el.className = "ds-toast is-" + (type || "info");
    const ico = document.createElement("span");
    ico.className = "ds-toast-ico";
    ico.textContent = icons[type] || icons.info;
    const body = document.createElement("span");
    body.textContent = text;
    el.appendChild(ico);
    el.appendChild(body);
    el.addEventListener("click", function () { el.remove(); });
    host.appendChild(el);
    while (host.children.length > 4) host.removeChild(host.firstChild);
    const ttl = Number(ms) || (type === "error" ? 8000 : 5000);
    setTimeout(function () { if (el.parentNode) el.remove(); }, ttl);
  }

  function toastOnce(key, type, message, ms) {
    const k = String(key || "");
    if (k && S.toastKeys.has(k)) return;
    if (k) {
      S.toastKeys.add(k);
      if (S.toastKeys.size > 80) S.toastKeys.clear();
    }
    toast(type, message, ms);
  }

  function toastApiError(err) {
    if (!err) return;
    if (err.network) {
      handleOnline(false);
      toast("error", err.message || "Không kết nối được backend Design.");
    } else if (err.status === 401) {
      toast("error", "Backend yêu cầu mã truy cập (DESIGN_SERVER_TOKEN). Hãy chạy scripts\\start_design_server.bat hoặc kiểm tra cấu hình token.");
    } else {
      toast("error", err.message || "Đã xảy ra lỗi khi xử lý yêu cầu.");
    }
  }

  /* ============================== PICKER ============================== */
  function renderPickerHistory() {
    const host = $("#ds-picker-history", S.root);
    if (!host) return;
    if (!S.history.length) {
      host.classList.add("ds-hidden");
      return;
    }
    host.classList.remove("ds-hidden");
    host.innerHTML =
      '<span class="ds-picker-history-label">Design gần đây:</span>' +
      S.history.map(function (name) {
        return (
          '<span class="ds-history-item">' +
            '<button type="button" class="ds-history-chip" data-action="pick-history" data-name="' + escAttr(name) + '">' + esc(name) + "</button>" +
            '<button type="button" class="ds-history-del" data-action="delete-history" data-name="' + escAttr(name) + '" title="Xóa tên design" aria-label="Xóa tên design ' + escAttr(name) + '">✕</button>' +
          "</span>"
        );
      }).join("");
  }

  function openDeleteHistoryModal(name) {
    if (!S.root || !name) return;
    const host = $("#ds-modal-host", S.root);
    if (!host) return;
    S.modalOpen = true;
    S.modalBusy = false;
    host.innerHTML =
      '<div class="ds-modal-backdrop">' +
        '<div class="ds-modal ds-modal-confirm" role="dialog" aria-modal="true">' +
          '<div class="ds-modal-head">' +
            '<div class="ds-modal-title">Xác nhận xóa</div>' +
            '<button type="button" class="ds-btn ds-btn-ghost ds-btn-xs" data-action="modal-cancel">✕</button>' +
          "</div>" +
          '<div class="ds-modal-body">' +
            '<p class="ds-confirm-msg">Bạn muốn xóa tên design <strong>' + esc(name) + "</strong>?</p>" +
          "</div>" +
          '<div class="ds-modal-foot">' +
            '<button type="button" class="ds-btn ds-btn-soft" data-action="modal-cancel">Hủy bỏ</button>' +
            '<button type="button" class="ds-btn ds-btn-danger" data-action="confirm-delete-history" data-name="' + escAttr(name) + '">Xác nhận</button>' +
          "</div>" +
        "</div>" +
      "</div>";
  }

  function removeDesignFromHistory(name) {
    S.history = S.history.filter(function (x) { return x !== name; });
    storageSetJson("ddtk_design_history", S.history);
    if (S.designName === name) {
      S.designName = "";
      storageSet("ddtk_design_name", "");
      const inp = $("#ds-picker-name", S.root);
      if (inp && inp.value.trim() === name) inp.value = "";
    }
    closeModal(true);
    renderPickerHistory();
  }

  async function probeBackend(cand, timeoutMs, controllers) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (controller) controllers.push(controller);
    const timer = controller
      ? setTimeout(function () { try { controller.abort(); } catch (e) { /* ignore */ } }, timeoutMs)
      : null;
    try {
      const headers = {};
      if (cand.token) headers["X-Bridge-Token"] = cand.token;
      const opts = { method: "GET", headers: headers, cache: "no-store" };
      if (controller) opts.signal = controller.signal;
      const resp = await fetch(cand.baseUrl + "/health", opts);
      if (!resp.ok) return null;
      const ct = resp.headers.get("content-type") || "";
      if (ct.indexOf("application/json") === -1) return null;
      const data = await resp.json();
      if (!data || data.ok !== true) return null;
      return { cand: cand, data: data };
    } catch (e) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function firstBackendHit(promises) {
    return new Promise(function (resolve) {
      let remaining = promises.length;
      let done = false;
      if (!remaining) {
        resolve(null);
        return;
      }
      promises.forEach(function (p) {
        p.then(function (hit) {
          if (done) return;
          if (hit) {
            done = true;
            resolve(hit);
            return;
          }
          remaining -= 1;
          if (remaining === 0) {
            done = true;
            resolve(null);
          }
        }, function () {
          if (done) return;
          remaining -= 1;
          if (remaining === 0) {
            done = true;
            resolve(null);
          }
        });
      });
    });
  }

  function autoConnectBackend() {
    if (S.autoPromise) return S.autoPromise;
    const candidates = buildAutoCandidates();
    if (!candidates.length) {
      candidates.push({ baseUrl: DEFAULT_BASE, token: "", name: defaultDeviceName(DEFAULT_BASE) });
    }
    const controllers = [];
    const probes = candidates.map(function (c) { return probeBackend(c, 2500, controllers); });
    const promise = (async function () {
      const hit = await firstBackendHit(probes);
      controllers.forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } });
      if (hit) {
        S.baseUrl = hit.cand.baseUrl;
        S.token = hit.cand.token || "";
        S.health = hit.data || null;
        S.online = true;
        S.lastHealthError = "";
        saveConnectedBackend(hit.cand);
        return true;
      }
      S.online = false;
      S.health = null;
      if (!S.lastHealthError || S.lastHealthError.indexOf("Không kết nối được") !== -1) {
        S.lastHealthError = "Không kết nối được backend Design.";
      }
      return false;
    })();
    S.autoPromise = promise;
    promise.then(function () {
      if (S.autoPromise === promise) S.autoPromise = null;
    }, function () {
      if (S.autoPromise === promise) S.autoPromise = null;
    });
    return promise;
  }

  function clearAutoTimer() {
    if (S.autoTimer) {
      clearTimeout(S.autoTimer);
      S.autoTimer = null;
    }
  }

  function scheduleAutoConnect(delay) {
    if (S.view !== "picker") return;
    clearAutoTimer();
    S.autoTimer = setTimeout(function () {
      S.autoTimer = null;
      if (S.view !== "picker" || !S.root) return;
      autoConnectBackend().then(function (ok) {
        if (!ok && S.view === "picker" && S.root) scheduleAutoConnect(5000);
      }, function () {
        if (S.view === "picker" && S.root) scheduleAutoConnect(5000);
      });
    }, typeof delay === "number" ? delay : 40);
  }

  function confirmPicker() {
    const nameInput = $("#ds-picker-name", S.root);
    const errEl = $("#ds-picker-error", S.root);
    const name = nameInput ? String(nameInput.value || "").trim() : "";
    if (errEl) errEl.textContent = "";
    if (!name) {
      if (errEl) errEl.textContent = "Vui lòng nhập hoặc chọn tên Design trước khi xác nhận.";
      if (nameInput) nameInput.focus();
      return;
    }
    if (name.length > 80) {
      if (errEl) errEl.textContent = "Tên Design tối đa 80 ký tự.";
      return;
    }
    const isNewDesign = S.history.indexOf(name) === -1;
    rememberDesign(name);
    enterWorkspace(name, isNewDesign);
  }

  function mountPicker(ws) {
    S.workspaceEpoch += 1;
    stopPolling();
    teardownWorkspaceDom();
    removeFullscreen();
    closeModal(true);
    S.view = "picker";
    S.ws = ws;
    S.actionPending = "";
    S.previewRequestId += 1;
    S.pendingPreviewRow = null;
    S.snapshot = null;
    S.students = [];
    S.studentsRev = -1;
    S.jobResultsSig = "";
    S.prevJobStatus = "";
    S.jobLogsSig = "";
    const savedPpi = String(storageGet("ddtk_design_ppi", "300"));
    const selectedType = ["72", "150", "300", "600", "custom"].indexOf(savedPpi) !== -1 ? savedPpi : "300";

    const root = document.createElement("div");
    root.className = "ds-root ds-picker-root";
    root.id = "ds-picker-root";
    root.innerHTML =
      '<div class="ds-picker-wrap">' +
        '<div class="ds-picker-card">' +
          '<div class="ds-picker-hero">' +
            '<div class="ds-picker-hero-icon">🎨</div>' +
            '<div>' +
              "<h2>Design — Tạo chứng nhận hàng loạt</h2>" +
              "<p>Tự động kết nối backend Design trên máy này.</p>" +
            "</div>" +
          "</div>" +
          '<div class="ds-picker-body">' +
            '<div>' +
              '<label class="ds-picker-label" for="ds-picker-name">Tên Design</label>' +
              '<div class="ds-picker-input-row">' +
                '<input id="ds-picker-name" class="ds-picker-input" type="text" maxlength="80" autocomplete="off" placeholder="Nhập tên Design…" value="' + escAttr(S.designName) + '" />' +
                '<button type="button" id="ds-picker-confirm" class="ds-picker-confirm" data-action="picker-confirm">Xác nhận →</button>' +
              "</div>" +
            "</div>" +
            '<div id="ds-picker-history" class="ds-picker-history ds-hidden"></div>' +
            '<div id="ds-picker-error" class="ds-picker-error" role="alert"></div>' +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="ds-toasts" id="ds-toasts"></div>' +
      '<div id="ds-modal-host"></div>';

    ws.innerHTML = "";
    ws.appendChild(root);
    S.root = root;
    attachCommonHandlers(root);
    renderPickerHistory();
    storageSet("ddtk_design_ppi", selectedType);
    const input = $("#ds-picker-name", root);
    if (input) setTimeout(function () { if (S.view === "picker" && input) input.focus(); }, 30);
    scheduleAutoConnect(40);
  }

  /* ===================== Vòng đời workspace & polling ===================== */
  function addFullscreen() {
    const pageApp = document.getElementById("page-app");
    if (pageApp) pageApp.classList.add("design-workspace-mode");
  }

  function removeFullscreen() {
    const pageApp = document.getElementById("page-app");
    if (pageApp) pageApp.classList.remove("design-workspace-mode");
  }

  function stopPolling() {
    if (S.pollTimer) {
      clearTimeout(S.pollTimer);
      S.pollTimer = null;
    }
  }

  function startPolling(initialDelay) {
    stopPolling();
    const epoch = S.workspaceEpoch;
    const delay = typeof initialDelay === "number" ? initialDelay : 900;
    S.pollTimer = setTimeout(function () { pollTick(epoch); }, Math.max(0, delay));
  }

  async function pollTick(epoch) {
    if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
    if (!document.hidden) {
      await refreshState();
    }
    if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
    const active = !!(S.snapshot && S.snapshot.job && S.snapshot.job.active);
    const delay = !S.online ? 2600 : active ? 650 : 1100;
    S.pollTimer = setTimeout(function () { pollTick(epoch); }, delay);
  }

  function kickPoll(delay) {
    if (S.view !== "workspace") return;
    stopPolling();
    const epoch = S.workspaceEpoch;
    S.pollTimer = setTimeout(function () { pollTick(epoch); }, typeof delay === "number" ? delay : 70);
  }

  function resetWorkspaceCaches() {
    S.snapshot = null;
    S.sourceSig = "";
    S.students = [];
    S.studentsRev = -1;
    S.studentsLoading = false;
    S.studentsReloadQueued = false;
    S.jobLogsSig = "";
    S.prevJobStatus = "";
    S.appliedJobResultsSig = "";
    S.pauseRequested = false;
    S.stopRequested = false;
    S.previewGen = -1;
    S.previewTokenLoaded = "";
    S.previewLoading = false;
    S.imageLoading = false;
    S.imageNatural = { w: 0, h: 0 };
    S.previewRequestId += 1;
    S.pendingPreviewRow = null;
    S.previewLastRow = null;
    S.currentPreview = null;
    S.previewErrorShown = "";
    S.activeField = null;
    S.explicitActive = false;
    S.drawMode = "frame";
    S.drag = null;
    S.fonts = null;
    S.fontsLoading = false;
    S.fontsError = "";
    S.health = null;
    S.downloadingRar = false;
    S.jobResultsSig = "";
    S.previewFailedToken = "";
    S.ensureRowVisible = false;
    S.emptyKey = "";
    S.toastKeys = new Set();
    S.previewZoom = 1;
    S.logOpen = false;
    S.showOverlay = true;
    S.pan = null;
    S.fontDropdownOpen = false;
    clearPreviewBlobCache(true);
  }

  function enterWorkspace(name, autoReset) {
    const ws = document.getElementById("main-workspace");
    if (!ws) return;
    rememberDesign(name);
    S.workspaceEpoch += 1;
    stopPolling();
    teardownWorkspaceDom();
    closeModal(true);
    S.view = "workspace";
    S.ws = ws;
    resetWorkspaceCaches();
    S.online = false;
    S.actionPending = "";
    addFullscreen();
    renderWorkspace(ws);
    startWorkspaceSession(!!autoReset);
  }

  function startWorkspaceSession(autoReset) {
    const epoch = S.workspaceEpoch;
    setConnChecking();
    handleOnline(false, { quiet: true });
    (async function () {
      let ok = false;
      if (S.autoPromise) {
        ok = await S.autoPromise;
        if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
        if (!ok) ok = await checkHealth(6000);
      } else {
        ok = await checkHealth(6000);
        if (!ok) {
          ok = await autoConnectBackend();
        }
      }
      if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
      handleOnline(ok);
      if (ok) {
        if (autoReset) {
          try {
            const data = await request("/api/design/reset", { method: "POST", body: {}, timeoutMs: 60000 });
            if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
            if (data && data.state) applySnapshot(data.state);
          } catch (e) {
            await refreshState();
          }
        } else {
          await refreshState();
        }
      }
      startPolling(900);
    })();
  }

  function reconnectWorkspace() {
    if (S.reconnectBusy) return;
    S.reconnectBusy = true;
    setConnChecking();
    const epoch = S.workspaceEpoch;
    checkHealth(6000).then(function (ok) {
      S.reconnectBusy = false;
      if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
      handleOnline(ok);
      if (ok) {
        toast("success", "Đã kết nối backend Design.");
        refreshState();
        kickPoll(800);
      } else {
        toast("error", "Chưa kết nối được backend Design tại " + S.baseUrl + ". Hãy kiểm tra máy đã chạy scripts\\start_design_server.bat.");
      }
    });
  }

  function teardownWorkspaceDom() {
    clearAutoTimer();
    if (S.resizeObserver) {
      try { S.resizeObserver.disconnect(); } catch (e) { /* ignore */ }
      S.resizeObserver = null;
    }
    if (S.winResizeHandler) {
      window.removeEventListener("resize", S.winResizeHandler);
      S.winResizeHandler = null;
    }
    if (S.clickTimer) {
      clearTimeout(S.clickTimer);
      S.clickTimer = null;
    }
    if (S.searchDebounce) {
      clearTimeout(S.searchDebounce);
      S.searchDebounce = null;
    }
    detachDragListeners();
    clearPreviewBlobCache(true);
    S.previewTokenLoaded = "";
    S.currentPreview = null;
    S.imageNatural = { w: 0, h: 0 };
    S.previewLoading = false;
    S.imageLoading = false;
    S.modalOpen = false;
    S.modalBusy = false;
    S.jobLogsSig = "";
    S.jobResultsSig = "";
    S.emptyKey = "";
    S.downloadingRar = false;
    S.ensureRowVisible = false;
  }

  function showPicker() {
    if (S.view === "picker" && S.root && S.root.isConnected && S.root.classList.contains("ds-picker-root")) {
      return;
    }
    S.view = "picker";
    S.workspaceEpoch += 1;
    stopPolling();
    teardownWorkspaceDom();
    closeModal(true);
    removeFullscreen();
    S.actionPending = "";
    S.snapshot = null;
    S.students = [];
    S.studentsRev = -1;
    S.previewLoading = false;
    S.imageLoading = false;
    clearAutoTimer();
    S.root = null;
  }

  function deactivate() {
    showPicker();
  }

  /* ======================= Kết nối & trạng thái ======================= */
  function setConnChecking() {
    if (S.view !== "workspace" || !S.root) return;
    const pill = $("#ds-conn-pill");
    if (pill) pill.className = "ds-conn-pill is-checking";
    const txt = $("#ds-conn-text");
    if (txt) txt.textContent = "Đang kết nối…";
  }

  function handleOnline(ok, opts) {
    S.online = !!ok;
    if (S.view !== "workspace" || !S.root) return;
    const pill = $("#ds-conn-pill");
    if (pill) pill.className = "ds-conn-pill " + (S.online ? "is-ok" : "is-err");
    const txt = $("#ds-conn-text");
    if (txt) txt.textContent = S.online ? "Backend đã kết nối" : "Mất kết nối backend";
    const banner = $("#ds-offline-banner");
    if (banner) banner.classList.toggle("ds-hidden", S.online);
    const baseEl = $("#ds-offline-base");
    if (baseEl) baseEl.textContent = S.baseUrl;
    const detailEl = $("#ds-offline-detail");
    if (detailEl) {
      const detail = !S.online && S.lastHealthError ? (" Chi tiết: " + S.lastHealthError) : "";
      if (detailEl.textContent !== detail) detailEl.textContent = detail;
    }
    updateExportControls();
    updatePreviewChrome();
    if (S.snapshot) {
      const sig = buildSourceSig(S.snapshot);
      if (sig !== S.sourceSig) {
        S.sourceSig = sig;
        renderSourcePanel();
      }
    } else {
      S.sourceSig = "__offline__" + (S.online ? "1" : "0");
      renderSourcePanel();
    }
    if (!opts || !opts.quiet) {
      /* trạng thái đã được phản ánh qua pill + banner */
    }
  }

  async function refreshState() {
    if (S.pollBusy || S.view !== "workspace" || !S.root) return;
    const epoch = S.workspaceEpoch;
    S.pollBusy = true;
    try {
      const data = await request("/api/design/state", { timeoutMs: 20000 });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      if (!S.online) handleOnline(true);
      applySnapshot(data && data.state ? data.state : data);
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
      if (err && err.network) {
        const was = S.online;
        handleOnline(false);
        if (was) toastOnce("backend-offline-" + S.baseUrl, "error", "Mất kết nối tới backend Design. Đang thử kết nối lại…");
      } else if (err && err.status === 401) {
        S.lastHealthError = "Backend yêu cầu mã truy cập (DESIGN_SERVER_TOKEN).";
        if (S.online) handleOnline(false);
        toastOnce("backend-auth-" + S.baseUrl, "error", "Backend Design từ chối truy cập (401). Hãy kiểm tra mã truy cập (DESIGN_SERVER_TOKEN).");
      }
    } finally {
      S.pollBusy = false;
    }
  }

  function buildSourceSig(snap) {
    if (!snap) return "";
    const doc = snap.document || {};
    const excel = snap.excel || {};
    const job = snap.job || {};
    return JSON.stringify({
      doc: doc.opened ? [doc.source_name, (doc.frames || []).length, (doc.artboards || []).length] : null,
      excel: excel.loaded ? [excel.name, excel.sheet, excel.headers, excel.sheets, excel.raw_count] : null,
      mappings: snap.mappings || {},
      settings: snap.settings || {},
      active: S.activeField,
      draw: S.drawMode,
      locked: !!job.active,
      running: job.status === "running"
    });
  }

  function ensureActiveField() {
    const snap = S.snapshot;
    if (!snap || !snap.document || !snap.document.opened) {
      S.activeField = null;
      S.explicitActive = false;
      return;
    }
    const map = snap.mappings || {};
    if (S.activeField && map[S.activeField]) return;
    S.activeField = null;
    for (let i = 0; i < FIELD_ORDER.length; i += 1) {
      const key = FIELD_ORDER[i];
      const fm = map[key];
      if (!(fm && fm.linked && fm.text_frame)) {
        S.activeField = key;
        break;
      }
    }
    S.explicitActive = false;
  }

  function applySnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    S.snapshot = snap;
    if (S.view !== "workspace" || !S.root) return;
    ensureActiveField();
    updateHeaderState(snap);
    const sig = buildSourceSig(snap);
    if (sig !== S.sourceSig) {
      S.sourceSig = sig;
      renderSourcePanel();
    }
    if (snap.students_rev !== S.studentsRev) loadStudents();
    updateStudentsSummary(snap.students_summary || {});
    updateJob(snap.job || {});
    syncPreview(snap);
  }

  function updateHeaderState(snap) {
    if (!S.root) return;
    const nameEl = $("#ds-design-name");
    if (nameEl) {
      nameEl.textContent = S.designName || "Design";
      nameEl.title = S.designName || "";
    }
    const doc = (snap && snap.document) || {};
    const excel = (snap && snap.excel) || {};
    const ai = (snap && snap.illustrator) || {};
    const env = (snap && snap.env) || {};
    const chipAi = $("#ds-chip-ai");
    if (chipAi) {
      chipAi.className = "ds-meta-chip " + (doc.opened ? "is-ready" : "");
      chipAi.innerHTML = '📄 <span>' + esc(doc.opened ? (doc.source_name || doc.name || "Tài liệu .ai") : "Chưa có .ai") + "</span>";
      chipAi.title = doc.opened ? "Tài liệu Illustrator đang mở" : "Chưa nhập tài liệu Illustrator (.ai)";
    }
    const chipExcel = $("#ds-chip-excel");
    if (chipExcel) {
      chipExcel.className = "ds-meta-chip " + (excel.loaded ? "is-ready" : "");
      chipExcel.innerHTML = '📊 <span>' + esc(excel.loaded ? ((excel.name || "Excel") + " • " + (excel.sheet || "")) : "Chưa có .xlsx") + "</span>";
      chipExcel.title = excel.loaded ? ("File Excel: " + (excel.name || "") + " — Sheet: " + (excel.sheet || "")) : "Chưa nhập file Excel (.xlsx)";
    }
    const chipEnv = $("#ds-chip-env");
    if (chipEnv) {
      const aiLabel = ai.connected ? ("Illustrator " + (ai.version || "COM")) : "Illustrator chờ kết nối";
      const rarLabel = env.winrar ? "WinRAR OK" : "Thiếu WinRAR";
      const pyLabel = env.pywin32 ? "" : "Thiếu pywin32";
      const warn = !env.winrar || !env.pywin32;
      chipEnv.className = "ds-meta-chip " + (warn ? "is-warn" : (ai.connected ? "is-ready" : ""));
      chipEnv.innerHTML = '⚙️ <span>' + esc(aiLabel + " • " + rarLabel + (pyLabel ? " • " + pyLabel : "")) + "</span>";
      chipEnv.title = "Môi trường backend: " + aiLabel + " • " + (env.winrar ? "Tìm thấy Rar.exe" : "Không tìm thấy WinRAR (Rar.exe) để đóng gói RAR") + (pyLabel ? " • " + pyLabel : "");
    }
  }

  /* ======================== Workspace skeleton ======================== */
  function initExportPrefs() {
    const savedPpi = storageGet("ddtk_design_ppi", "300");
    const ppiSel = $("#ds-ppi-select");
    const customWrap = $("#ds-ppi-custom-wrap");
    const customInput = $("#ds-ppi-custom");
    const savedCustom = storageGet("ddtk_design_ppi_custom", "450");
    if (customInput) customInput.value = savedCustom || "450";
    if (ppiSel) {
      const valid = ["72", "150", "300", "600", "custom"];
      ppiSel.value = valid.indexOf(savedPpi) !== -1 ? savedPpi : "300";
      if (customWrap) customWrap.classList.toggle("ds-hidden", ppiSel.value !== "custom");
    }
    const rarInput = $("#ds-rar-name");
    if (rarInput) rarInput.value = storageGet("ddtk_design_rar", "ChungNhan");
    const shrink = $("#ds-auto-shrink");
    if (shrink) shrink.checked = storageGet("ddtk_design_autoshrink", "1") !== "0";
  }

  function setupResizeObserver() {
    const stage = $("#ds-stage");
    if (!stage) return;
    if (typeof ResizeObserver !== "undefined") {
      S.resizeObserver = new ResizeObserver(function () {
        if (S.view === "workspace") fitCanvas();
      });
      S.resizeObserver.observe(stage);
    }
    S.winResizeHandler = function () {
      if (S.view === "workspace") fitCanvas();
    };
    window.addEventListener("resize", S.winResizeHandler);
  }

  function renderWorkspace(ws) {
    const root = document.createElement("div");
    root.className = "ds-root ds-workspace-root";
    root.id = "ds-workspace-root";
    root.innerHTML =
      '<div class="ds-topbar">' +
        '<div class="ds-topbar-left">' +
          '<div class="ds-logo-badge">🎨</div>' +
          "<div>" +
            '<div class="ds-topbar-title">Design <span class="ds-topbar-sep">/</span> <span id="ds-design-name"></span></div>' +
          "</div>" +
        "</div>" +
        '<div class="ds-topbar-meta">' +
          '<span class="ds-meta-chip" id="ds-chip-ai">📄 <span>Chưa có .ai</span></span>' +
          '<span class="ds-meta-chip" id="ds-chip-excel">📊 <span>Chưa có .xlsx</span></span>' +
          '<span class="ds-meta-chip" id="ds-chip-env">⚙️ <span>Đang kiểm tra môi trường…</span></span>' +
        "</div>" +
        '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm ds-log-toggle-btn" id="ds-btn-log-toggle" data-action="toggle-log" title="Bật/tắt nhật ký xử lý">📋 Nhật ký xử lý <span class="ds-log-badge ds-hidden" id="ds-log-badge">0</span></button>' +
        '<div class="ds-topbar-right">' +
          '<span class="ds-conn-pill is-checking" id="ds-conn-pill"><span class="ds-conn-dot"></span><span id="ds-conn-text">Đang kết nối…</span></span>' +
          '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm" data-action="reconnect" title="Kiểm tra và kết nối lại backend Design">↻ Kết nối lại</button>' +
          '<button type="button" class="ds-btn ds-btn-ghost ds-btn-sm" data-action="change-design" title="Quay lại màn hình nhập tên Design">Đổi Design</button>' +
        "</div>" +
      "</div>" +
      '<div class="ds-offline-banner ds-hidden" id="ds-offline-banner">' +
        "<span>🔌</span>" +
        "<span>Chưa kết nối được backend Design tại <code id=\"ds-offline-base\"></code>. Trên máy Windows có Adobe Illustrator, hãy chạy <code>scripts\\start_design_server.bat</code> rồi bấm <strong>Kết nối lại</strong>.<span id=\"ds-offline-detail\"></span></span>" +
      "</div>" +
      '<div class="ds-body" id="ds-body">' +
        '<div class="ds-col ds-left" id="ds-left-col"></div>' +
        '<section class="ds-center">' +
          '<div class="ds-card ds-preview-card">' +
            '<div class="ds-preview-toolbar">' +
              '<div class="ds-preview-target"><span class="ds-eyebrow">XEM TRƯỚC</span><strong id="ds-preview-label">Chưa có ảnh xem trước</strong></div>' +
              '<div class="ds-preview-actions">' +
                '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm" data-action="preview-placeholder" title="Xem mẫu gốc chưa điền dữ liệu">Mẫu gốc</button>' +
                '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm" data-action="preview-prev" title="Sinh viên trước">‹</button>' +
                '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm" data-action="preview-next" title="Sinh viên tiếp theo">›</button>' +
                '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm" data-action="preview-reload" title="Tạo lại ảnh xem trước">↻</button>' +
              "</div>" +
            "</div>" +
            '<div class="ds-stage" id="ds-stage">' +
              '<div class="ds-canvas ds-hidden" id="ds-canvas">' +
                '<img id="ds-preview-img" alt="Ảnh xem trước chứng nhận" draggable="false" />' +
                '<div class="ds-overlay" id="ds-overlay"></div>' +
                '<div class="ds-draw-box ds-hidden" id="ds-draw-box"></div>' +
              "</div>" +
              '<div class="ds-stage-empty" id="ds-stage-empty">' +
                '<img src="assets/img/LogoTKT.png" alt="Logo TKT" class="ds-stage-empty-logo" />' +
                '<div class="ds-stage-empty-title">Nhập tài liệu Illustrator (.ai) để bắt đầu</div>' +
              "</div>" +
              '<div class="ds-stage-loading ds-hidden" id="ds-stage-loading"><div class="ds-spinner"></div><span>Đang tạo ảnh xem trước…</span></div>' +
            "</div>" +
            '<div class="ds-preview-foot">' +
              '<div class="ds-legend">' +
                '<span class="ds-legend-item" style="color:#2563eb"><span class="ds-legend-swatch"></span>Họ và tên</span>' +
                '<span class="ds-legend-item" style="color:#059669"><span class="ds-legend-swatch"></span>MSSV</span>' +
                '<span class="ds-legend-item" style="color:#d97706"><span class="ds-legend-swatch"></span>Lớp</span>' +
                '<span class="ds-legend-item" style="color:#db2777"><span class="ds-legend-swatch" style="border-style:dashed"></span>Vùng quét</span>' +
              "</div>" +
              '<div class="ds-preview-zoom-pill" id="ds-zoom-pill" title="Lăn chuột trên ảnh để phóng to / thu nhỏ">100%</div>' +
            "</div>" +
          "</div>" +
        "</section>" +
        '<div class="ds-col ds-right" id="ds-right-col">' +
          '<section class="ds-card ds-students-card">' +
            '<div class="ds-card-head"><div class="ds-card-title"><span class="ds-step">3</span> Danh sách sinh viên <span class="ds-count-pill" id="ds-student-count">0</span></div></div>' +
            '<div class="ds-card-body ds-students-body">' +
              '<div class="ds-students-tools">' +
                '<input id="ds-student-search" class="ds-input ds-input-sm" type="search" autocomplete="off" placeholder="Tìm theo họ tên, MSSV, lớp…" />' +
                '<div class="ds-students-summary" id="ds-students-summary">' +
                  '<span class="ds-sum-chip">Tổng <strong id="ds-sum-total">0</strong></span>' +
                  '<span class="ds-sum-chip is-ok">Hợp lệ <strong id="ds-sum-valid">0</strong></span>' +
                  '<span class="ds-sum-chip is-warn">Thiếu <strong id="ds-sum-missing">0</strong></span>' +
                  '<span class="ds-sum-chip is-warn" id="ds-sum-dup-chip" title="Số sinh viên có MSSV trùng">Trùng <strong id="ds-sum-dup">0</strong></span>' +
                "</div>" +
              "</div>" +
              '<div class="ds-table-scroll" id="ds-table-scroll">' +
                '<table class="ds-table">' +
                  "<thead><tr><th>#</th><th>Họ và tên</th><th>MSSV</th><th>Lớp</th><th>Trạng thái</th></tr></thead>" +
                  '<tbody id="ds-student-tbody"><tr><td colspan="5" class="ds-table-empty">Chưa có dữ liệu sinh viên. Hãy nhập file Excel (.xlsx).</td></tr></tbody>' +
                "</table>" +
              "</div>" +
            "</div>" +
          "</section>" +
          '<section class="ds-card ds-export-card">' +
            '<div class="ds-card-head"><div class="ds-card-title"><span class="ds-step">4</span> Xuất ảnh &amp; đóng gói</div></div>' +
            '<div class="ds-card-body">' +
              '<div class="ds-form-row-2">' +
                '<div class="ds-form-group"><label for="ds-ppi-select">Độ phân giải (PPI)</label>' +
                  '<select id="ds-ppi-select" class="ds-select" data-change="ppi">' +
                    '<option value="72">72 PPI — Nhẹ</option>' +
                    '<option value="150">150 PPI — Chuẩn</option>' +
                    '<option value="300">300 PPI — In ấn</option>' +
                    '<option value="600">600 PPI — Cao</option>' +
                    '<option value="custom">Tùy chỉnh…</option>' +
                  "</select>" +
                "</div>" +
                '<div class="ds-form-group ds-hidden" id="ds-ppi-custom-wrap"><label for="ds-ppi-custom">PPI tùy chỉnh (36–1200)</label>' +
                  '<input id="ds-ppi-custom" class="ds-input" type="number" min="36" max="1200" step="1" value="450" />' +
                "</div>" +
              "</div>" +
              '<div class="ds-form-group"><label for="ds-rar-name">Tên file RAR</label>' +
                '<div class="ds-input-affix"><input id="ds-rar-name" class="ds-input" type="text" maxlength="120" spellcheck="false" value="ChungNhan" /><span>.rar</span></div>' +
              "</div>" +
              '<div class="ds-export-actions">' +
                '<button type="button" class="ds-btn ds-btn-soft ds-btn-block" data-action="start-upload" title="Điền thử dữ liệu vào tài liệu cho toàn bộ sinh viên để kiểm tra">📤 Upload hàng loạt</button>' +
                '<button type="button" class="ds-btn ds-btn-primary ds-btn-block" data-action="start-export" title="Xuất PNG theo PPI đã chọn và đóng gói thành file RAR">🖼️ Xuất PNG + RAR</button>' +
              "</div>" +
              '<div class="ds-progress-box">' +
                '<div class="ds-progress-top"><span id="ds-progress-label">Chưa có tác vụ</span><strong id="ds-progress-pct">0%</strong></div>' +
                '<div class="ds-progress-track"><div class="ds-progress-bar" id="ds-progress-bar"></div></div>' +
                '<div class="ds-progress-stats">' +
                  '<div class="ds-stat"><span>Thành công</span><strong id="ds-stat-ok" class="is-ok">0</strong></div>' +
                  '<div class="ds-stat"><span>Lỗi / Bỏ qua</span><strong id="ds-stat-err" class="is-err">0</strong></div>' +
                  '<div class="ds-stat"><span>Đã xử lý</span><strong id="ds-stat-done">0/0</strong></div>' +
                "</div>" +
                '<div class="ds-job-msg" id="ds-job-msg">Sẵn sàng nhận lệnh.</div>' +
                '<div class="ds-job-actions">' +
                  '<button type="button" class="ds-btn ds-btn-warn ds-btn-sm" data-action="pause-batch" disabled>⏸ Tạm dừng</button>' +
                  '<button type="button" class="ds-btn ds-btn-success ds-btn-sm" data-action="resume-batch" disabled>▶ Tiếp tục</button>' +
                  '<button type="button" class="ds-btn ds-btn-danger ds-btn-sm" data-action="stop-batch" disabled>⏹ Dừng</button>' +
                  '<button type="button" class="ds-btn ds-btn-download ds-btn-sm ds-hidden" id="ds-btn-download-rar" data-action="download-rar" title="Tải file RAR về máy">⬇ Tải RAR</button>' +
                "</div>" +
              "</div>" +
            "</div>" +
          "</section>" +
        "</div>" +
      "</div>" +
      '<div class="ds-log-window ds-hidden" id="ds-log-window" role="dialog" aria-label="Nhật ký xử lý">' +
        '<div class="ds-log-window-head">' +
          '<div class="ds-log-title">📋 Nhật ký xử lý <span id="ds-log-count">0 dòng</span></div>' +
          '<button type="button" class="ds-btn ds-btn-ghost ds-btn-xs" data-action="toggle-log" title="Đóng nhật ký">✕</button>' +
        "</div>" +
        '<div class="ds-log" id="ds-log"><div class="ds-log-empty">Chưa có nhật ký xử lý.</div></div>' +
      "</div>" +
      '<div class="ds-toasts" id="ds-toasts"></div>' +
      '<div id="ds-modal-host"></div>';

    ws.innerHTML = "";
    ws.appendChild(root);
    S.root = root;
    S.ws = ws;
    S.emptyKey = "";
    attachCommonHandlers(root);
    initExportPrefs();
    setupResizeObserver();
    updateHeaderState(S.snapshot);
    renderSourcePanel();
    if (S.snapshot) {
      updateStudentsSummary(S.snapshot.students_summary || {});
      updateJob(S.snapshot.job || {});
      if (S.students.length) renderStudentTable();
      syncPreview(S.snapshot);
    } else {
      updateExportControls();
      updatePreviewChrome();
    }
  }

  /* ====================== Cột trái: nguồn & mapping ====================== */
  function mappingCardHtml(key, snap) {
    const meta = FIELD_META[key];
    const fm = (snap.mappings && snap.mappings[key]) || {};
    const tf = fm.text_frame || null;
    const linked = !!(fm.linked && tf);
    const locked = !!(snap.job && snap.job.active);
    const running = !!(snap.job && snap.job.status === "running" && !snap.job.stopping) || !!(snap.job && snap.job.status === "running");
    const canEdit = !running;
    const excelLoaded = !!(snap.excel && snap.excel.loaded);
    const headers = (snap.excel && snap.excel.headers) || [];
    const col = fm.excel_column || "";
    const colOptions = ['<option value="">— Chưa chọn cột —</option>']
      .concat(headers.map(function (h) {
        return '<option value="' + escAttr(h) + '"' + (h === col ? " selected" : "") + ">" + esc(h) + "</option>";
      }))
      .join("");
    const isActive = S.activeField === key;
    let cardCls = "ds-map-card " + meta.cls + (isActive ? " is-active" : "") + (linked ? " is-linked" : "");
    let html =
      '<div class="' + cardCls + '" data-action="select-field" data-field="' + key + '" role="button" tabindex="0" aria-label="Chọn trường ' + escAttr(meta.label) + '">' +
        '<div class="ds-map-head">' +
          '<div class="ds-map-name"><span class="ds-dot"></span>' + esc(meta.label) + (isActive ? '<span class="ds-target-tag">Đang chọn</span>' : "") + "</div>" +
          '<span class="ds-chip' + (linked ? " is-on" : "") + '">' + (linked ? "● Đã liên kết" : "○ Chưa liên kết") + "</span>" +
        "</div>" +
        '<div class="ds-map-grid">' +
          '<label class="ds-mini-label" for="ds-col-' + key + '">Cột Excel</label>' +
          '<select id="ds-col-' + key + '" class="ds-select ds-select-sm" data-change="column" data-field="' + key + '"' + (!excelLoaded || locked ? " disabled" : "") + ">" + colOptions + "</select>" +
        "</div>";
    if (linked) {
      const frameNo = Number(tf.frame_index) >= 0 ? Number(tf.frame_index) + 1 : "?";
      const frameLabel = "Vùng chữ #" + frameNo + (tf.name ? " • " + tf.name : "");
      const content = tf.contents ? truncate(tf.contents, 34) : "(trống)";
      const fontBits = [];
      if (tf.font_family || tf.font_name) fontBits.push("Font: " + (tf.font_family || tf.font_name));
      if (tf.font_size) fontBits.push(fmtNum(tf.font_size) + " pt");
      if (tf.color_hex) fontBits.push(tf.color_hex);
      html +=
        '<div class="ds-map-frame">' +
          '<div class="ds-map-frame-main">' +
            '<div class="ds-map-frame-title" title="' + escAttr(frameLabel) + '">' + esc(frameLabel) + "</div>" +
            '<div class="ds-map-frame-sub" title="' + escAttr(tf.contents || "") + '">Nội dung mẫu: “' + esc(content) + "”</div>" +
            (fontBits.length ? '<div class="ds-map-frame-sub">' + esc(fontBits.join(" • ")) + "</div>" : "") +
          "</div>" +
          '<button type="button" class="ds-btn ds-btn-soft ds-btn-xs" data-action="edit-text" data-field="' + key + '"' + (!canEdit ? " disabled" : "") + ' title="Sửa nội dung, font, kích thước, màu sắc, vị trí">✎ Sửa chữ</button>' +
        "</div>";
    } else {
      html +=
        '<div class="ds-map-frame">' +
          '<div class="ds-map-frame-main">' +
            '<div class="ds-map-frame-title">Chưa liên kết vùng chữ</div>' +
            '<div class="ds-map-frame-sub">Kéo khung trên ảnh xem trước hoặc bấm “Nhận diện”.</div>' +
          "</div>" +
        "</div>";
    }
    if (linked) {
      const align = String(fm.alignment || "").toUpperCase();
      const sb = Array.isArray(fm.scan_bounds) && fm.scan_bounds.length === 4 ? fm.scan_bounds : null;
      const scanning = S.drawMode === "scan" && isActive;
      const alignIconLeft = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="2" y="3" width="12" height="2" rx="1" fill="currentColor"/><rect x="2" y="6.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="2" y="10" width="11" height="2" rx="1" fill="currentColor"/><rect x="2" y="13.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="2" y="17" width="10" height="2" rx="1" fill="currentColor"/></svg>';
      const alignIconCenter = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="4" y="3" width="12" height="2" rx="1" fill="currentColor"/><rect x="2" y="6.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="4.5" y="10" width="11" height="2" rx="1" fill="currentColor"/><rect x="2" y="13.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="5" y="17" width="10" height="2" rx="1" fill="currentColor"/></svg>';
      const alignIconRight = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><rect x="6" y="3" width="12" height="2" rx="1" fill="currentColor"/><rect x="2" y="6.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="7" y="10" width="11" height="2" rx="1" fill="currentColor"/><rect x="2" y="13.5" width="16" height="2" rx="1" fill="currentColor"/><rect x="8" y="17" width="10" height="2" rx="1" fill="currentColor"/></svg>';
      html +=
        '<div class="ds-map-controls">' +
          '<div class="ds-inline-control"><span class="ds-mini-label">Căn lề</span>' +
            '<div class="ds-align-group" role="group" aria-label="Căn lề">' +
              '<button type="button" class="ds-align-btn' + (align === "LEFT" ? " is-active" : "") + '" data-action="set-align" data-field="' + key + '" data-align="LEFT" title="Căn trái"' + (locked ? " disabled" : "") + ">" + alignIconLeft + "</button>" +
              '<button type="button" class="ds-align-btn' + (align === "CENTER" ? " is-active" : "") + '" data-action="set-align" data-field="' + key + '" data-align="CENTER" title="Căn giữa"' + (locked ? " disabled" : "") + ">" + alignIconCenter + "</button>" +
              '<button type="button" class="ds-align-btn' + (align === "RIGHT" ? " is-active" : "") + '" data-action="set-align" data-field="' + key + '" data-align="RIGHT" title="Căn phải"' + (locked ? " disabled" : "") + ">" + alignIconRight + "</button>" +
            "</div>" +
          "</div>" +
          '<div class="ds-inline-control"><span class="ds-mini-label">Vùng quét</span>' +
            '<div class="ds-mini-btns">' +
              '<button type="button" class="ds-btn ds-btn-soft ds-btn-xs' + (scanning ? " is-pink" : "") + '" data-action="draw-scan" data-field="' + key + '"' + (locked ? " disabled" : "") + ' title="Kéo khung giới hạn vùng co giãn chữ">▭ ' + (sb ? "Vẽ lại" : "Vẽ vùng") + "</button>" +
              (sb ? '<button type="button" class="ds-btn ds-btn-ghost ds-btn-xs" data-action="clear-scan" data-field="' + key + '"' + (locked ? " disabled" : "") + ' title="Xóa vùng quét">Xóa</button>' : "") +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="ds-map-actions">' +
          '<button type="button" class="ds-btn ds-btn-ghost ds-btn-xs" data-action="unlink-frame" data-field="' + key + '"' + (locked ? " disabled" : "") + ' title="Bỏ liên kết vùng chữ của trường này">✕ Bỏ liên kết</button>' +
        "</div>";
    }
    html += "</div>";
    return html;
  }

  function actionPendingLabel() {
    const map = {
      ai: "Đang mở tài liệu Illustrator… (lần đầu có thể mất vài giây)",
      excel: "Đang đọc dữ liệu Excel…",
      detect: "Đang nhận diện vùng chữ…",
      column: "Đang cập nhật cột dữ liệu…",
      sheet: "Đang đọc sheet…",
      link: "Đang liên kết vùng chữ…",
      align: "Đang cập nhật căn lề…",
      scan: "Đang cập nhật vùng quét…",
      unlink: "Đang bỏ liên kết…",
      reset: "Đang làm mới phiên…"
    };
    return map[S.actionPending] || "";
  }

  function renderSourcePanel() {
    if (!S.root || S.view !== "workspace") return;
    const host = $("#ds-left-col");
    if (!host) return;
    const snap = S.snapshot;
    if (!snap) {
      host.innerHTML =
        '<section class="ds-card"><div class="ds-card-head"><div class="ds-card-title"><span class="ds-step">1</span> Tài liệu &amp; dữ liệu nguồn</div></div>' +
        '<div class="ds-card-body"><div class="skeleton-note">' + (S.online ? "Đang tải trạng thái phiên Design…" : "Chưa kết nối được backend Design. Hãy khởi động server rồi bấm “Kết nối lại”.") + "</div></div></section>";
      return;
    }
    const doc = snap.document || {};
    const excel = snap.excel || {};
    const job = snap.job || {};
    const locked = !!job.active;
    const busy = S.actionPending || "";
    const pendingText = actionPendingLabel();
    const docFrames = (doc.frames || []).length;
    const canChangeFile = !locked && !busy;

    let html = "";
    // --- Card 1: nguồn dữ liệu ---
    html +=
      '<section class="ds-card">' +
        '<div class="ds-card-head"><div class="ds-card-title"><span class="ds-step">1</span> Tài liệu &amp; dữ liệu nguồn</div>' +
          '<button type="button" class="ds-btn ds-btn-ghost ds-btn-sm" data-action="reset-session"' + (locked || busy ? " disabled" : "") + ' title="Xóa toàn bộ phiên Design hiện tại (tài liệu, Excel, liên kết, kết quả)">↺ Làm mới</button>' +
        "</div>" +
        '<div class="ds-card-body">' +
          '<div class="ds-drop' + (doc.opened ? " has-file" : "") + '" data-kind="ai">' +
            '<div class="ds-drop-icon">📄</div>' +
            '<div class="ds-drop-info">' +
              '<div class="ds-drop-title">Tài liệu Illustrator (.ai)</div>' +
              '<div class="ds-drop-name" title="' + escAttr(doc.opened ? (doc.source_name || doc.name || "") : "") + '">' + esc(doc.opened ? (doc.source_name || doc.name || "Tài liệu .ai") : "Chưa nhập tệp .ai") + "</div>" +
              '<div class="ds-drop-sub">' + (doc.opened ? (docFrames + " vùng chữ • " + ((doc.artboards || []).length || 1) + " artboard") : "Kéo thả hoặc bấm để chọn tệp .ai") + "</div>" +
            "</div>" +
            '<label class="ds-btn ds-btn-primary ds-btn-sm' + (!canChangeFile ? " is-disabled" : "") + '">' +
              (doc.opened ? "Đổi tệp" : "Chọn tệp") +
              '<input type="file" id="ds-ai-input" class="ds-visually-hidden" accept=".ai,application/postscript,application/illustrator,application/pdf" data-kind="ai"' + (!canChangeFile ? " disabled" : "") + " />" +
            "</label>" +
          "</div>" +
          '<div class="ds-drop' + (excel.loaded ? " has-file" : "") + '" data-kind="excel">' +
            '<div class="ds-drop-icon">📊</div>' +
            '<div class="ds-drop-info">' +
              '<div class="ds-drop-title">Danh sách Excel (.xlsx)</div>' +
              '<div class="ds-drop-name" title="' + escAttr(excel.loaded ? (excel.name || "") : "") + '">' + esc(excel.loaded ? (excel.name || "Excel") : "Chưa nhập tệp .xlsx") + "</div>" +
              '<div class="ds-drop-sub">' + (excel.loaded ? ((excel.raw_count || 0) + " dòng dữ liệu • " + ((excel.headers || []).length) + " cột") : "Kéo thả hoặc bấm để chọn tệp .xlsx") + "</div>" +
            "</div>" +
            '<label class="ds-btn ds-btn-primary ds-btn-sm' + (!canChangeFile ? " is-disabled" : "") + '">' +
              (excel.loaded ? "Đổi tệp" : "Chọn tệp") +
              '<input type="file" id="ds-excel-input" class="ds-visually-hidden" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-kind="excel"' + (!canChangeFile ? " disabled" : "") + " />" +
            "</label>" +
          "</div>";
    if (pendingText) {
      html += '<div class="ds-note"><span class="ds-spinner" style="width:14px;height:14px;border-width:2px;border-color:#cbd5e1;border-top-color:#2563eb;flex-shrink:0"></span><span>' + esc(pendingText) + "</span></div>";
    }
    html += "</div></section>";

    // --- Card 2: liên kết dữ liệu ---
    const overlayBtnLabel = S.showOverlay ? "👁 Ẩn vùng" : "👁 Hiện vùng";
    html +=
      '<section class="ds-card">' +
        '<div class="ds-card-head"><div class="ds-card-title"><span class="ds-step">2</span> Liên kết dữ liệu</div>' +
          '<button type="button" class="ds-btn ds-btn-soft ds-btn-sm' + (!S.showOverlay ? " is-active" : "") + '" data-action="toggle-overlay"' + (!doc.opened ? " disabled" : "") + ' title="Ẩn hoặc hiện các khung vùng chữ trên ảnh xem trước">' + overlayBtnLabel + "</button>" +
        "</div>" +
        '<div class="ds-card-body">' +
          FIELD_ORDER.map(function (key) { return mappingCardHtml(key, snap); }).join("") +
        "</div>" +
      "</section>";
    host.innerHTML = html;
  }

  function setActiveField(key, explicit) {
    key = key || null;
    if (key) S.drawMode = "frame";
    S.activeField = key;
    S.explicitActive = !!explicit;
    if (S.snapshot && S.view === "workspace") {
      S.sourceSig = buildSourceSig(S.snapshot);
      renderSourcePanel();
      renderOverlay();
      updatePreviewChrome();
    }
  }

  function setBusy(kind) {
    S.actionPending = kind || "";
    if (S.view !== "workspace" || !S.root) return;
    if (S.snapshot) {
      S.sourceSig = buildSourceSig(S.snapshot);
      renderSourcePanel();
      updateExportControls();
      updatePreviewChrome();
    }
  }

  /* ========================= Xem trước & overlay ========================= */
  function jobOf() {
    return (S.snapshot && S.snapshot.job) || {};
  }

  function isJobActive() {
    const st = jobOf().status;
    return st === "running" || st === "paused";
  }

  function isJobRunning() {
    return jobOf().status === "running";
  }

  function setBtnDisabled(selector, disabled) {
    const el = $(selector);
    if (el) el.disabled = !!disabled;
  }

  function clearPreviewBlobCache(revoke) {
    if (revoke) {
      S.previewCache.forEach(function (url) {
        try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      });
    }
    S.previewCache.clear();
    S.previewFailedToken = "";
  }

  function trimPreviewCache(keepToken) {
    while (S.previewCache.size > 16) {
      const first = S.previewCache.keys().next().value;
      if (first === keepToken) break;
      const url = S.previewCache.get(first);
      S.previewCache.delete(first);
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
    }
  }

  function fitCanvas() {
    const stage = $("#ds-stage");
    const canvas = $("#ds-canvas");
    if (!stage || !canvas) return;
    if (canvas.classList.contains("ds-hidden")) return;
    if (!S.imageNatural.w || !S.imageNatural.h) return;
    const availW = stage.clientWidth - 28;
    const availH = stage.clientHeight - 28;
    if (availW <= 20 || availH <= 20) return;
    const baseScale = Math.min(availW / S.imageNatural.w, availH / S.imageNatural.h);
    const zoom = clamp(Number(S.previewZoom) || 1, 0.5, 5);
    const scale = baseScale * zoom;
    const w = Math.max(60, Math.floor(S.imageNatural.w * scale));
    const h = Math.max(60, Math.floor(S.imageNatural.h * scale));
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";
    const zoomEl = $("#ds-zoom-pill");
    if (zoomEl) zoomEl.textContent = Math.round(zoom * 100) + "%";
  }

  function loadPreviewImage(token, epoch) {
    S.imageLoading = true;
    updatePreviewChrome();
    const cached = S.previewCache.get(token);
    if (cached) {
      S.previewCache.delete(token);
      S.previewCache.set(token, cached);
    }
    (async function () {
      let url = cached;
      try {
        if (!url) {
          const blob = await requestBlob("/api/design/preview/" + encodeURIComponent(token), 180000);
          url = URL.createObjectURL(blob);
          S.previewCache.set(token, url);
          trimPreviewCache(token);
        }
        if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
        const cur = S.currentPreview;
        if (!cur || cur.token !== token) return;
        S.imageLoading = false;
        S.previewTokenLoaded = token;
        S.previewFailedToken = "";
        const canvas = $("#ds-canvas");
        const img = $("#ds-preview-img");
        const empty = $("#ds-stage-empty");
        if (canvas) canvas.classList.remove("ds-hidden");
        if (empty) empty.classList.add("ds-hidden");
        if (img && img.dataset.token !== token) {
          img.dataset.token = token;
          img.onload = function () {
            if (!img.dataset.token || img.dataset.token !== token) return;
            S.imageNatural = { w: img.naturalWidth || img.width || 0, h: img.naturalHeight || img.height || 0 };
            fitCanvas();
            renderOverlay();
            updatePreviewChrome();
          };
          img.onerror = function () {
            if (img.dataset.token !== token) return;
            S.imageLoading = false;
            S.previewTokenLoaded = "";
            S.previewFailedToken = token;
            img.dataset.token = "";
            img.removeAttribute("src");
            if (canvas) canvas.classList.add("ds-hidden");
            updatePreviewChrome();
            toastOnce("imgfail:" + token, "error", "Không hiển thị được ảnh xem trước.");
          };
          img.src = url;
        } else {
          fitCanvas();
          renderOverlay();
          updatePreviewChrome();
        }
      } catch (err) {
        if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
        S.imageLoading = false;
        S.previewTokenLoaded = "";
        S.previewFailedToken = token;
        if (err && err.network) {
          handleOnline(false);
        } else {
          toastOnce("pv:" + token, "error", (err && err.message) || "Không tải được ảnh xem trước.");
        }
        const canvas = $("#ds-canvas");
        if (canvas) canvas.classList.add("ds-hidden");
        updatePreviewChrome();
      }
    })();
  }

  function syncPreview(snap) {
    if (!S.root || S.view !== "workspace") return;
    const env = snap.env || {};
    const gen = Number(env.preview_generation) || 0;
    if (gen !== S.previewGen) {
      S.previewGen = gen;
      clearPreviewBlobCache(true);
      S.previewTokenLoaded = "";
      S.imageLoading = false;
      S.imageNatural = { w: 0, h: 0 };
      const img = $("#ds-preview-img");
      if (img) {
        img.dataset.token = "";
        img.removeAttribute("src");
      }
      const canvas = $("#ds-canvas");
      if (canvas) canvas.classList.add("ds-hidden");
    }
    const prev = snap.preview || null;
    S.currentPreview = prev;
    const token = prev && prev.token ? String(prev.token) : "";
    if (token) {
      if (S.previewFailedToken === token) {
        S.imageLoading = false;
        updatePreviewChrome();
      } else if (S.previewTokenLoaded === token) {
        S.imageLoading = false;
        const canvas = $("#ds-canvas");
        if (canvas) canvas.classList.remove("ds-hidden");
        const empty = $("#ds-stage-empty");
        if (empty) empty.classList.add("ds-hidden");
        fitCanvas();
        renderOverlay();
        updatePreviewChrome();
      } else {
        loadPreviewImage(token, S.workspaceEpoch);
      }
    } else {
      S.previewTokenLoaded = "";
      S.imageLoading = false;
      const img = $("#ds-preview-img");
      if (img) {
        img.dataset.token = "";
        img.removeAttribute("src");
      }
      const canvas = $("#ds-canvas");
      if (canvas) canvas.classList.add("ds-hidden");
      S.imageNatural = { w: 0, h: 0 };
      renderOverlay();
      updatePreviewChrome();
    }
    highlightCurrentStudentRow();
  }

  function setStageEmpty(icon, title, sub) {
    const empty = $("#ds-stage-empty");
    if (!empty) return;
    const key = icon + "|" + title + "|" + sub;
    if (S.emptyKey !== key) {
      S.emptyKey = key;
      const visualHtml = icon === "LOGO_TKT"
        ? '<img src="assets/img/LogoTKT.png" alt="Logo TKT" class="ds-stage-empty-logo" />'
        : '<div class="ds-stage-empty-icon">' + esc(icon) + "</div>";
      empty.innerHTML =
        visualHtml +
        '<div class="ds-stage-empty-title">' + esc(title) + "</div>" +
        (sub ? '<div class="ds-stage-empty-sub">' + esc(sub) + "</div>" : "");
    }
  }

  function updatePreviewChrome() {
    if (!S.root || S.view !== "workspace") return;
    const snap = S.snapshot;
    const job = (snap && snap.job) || {};
    const running = job.status === "running";
    const paused = job.status === "paused";
    const active = running || paused;
    const docOpen = !!(snap && snap.document && snap.document.opened);
    const prev = S.currentPreview;
    const token = prev && prev.token ? String(prev.token) : "";
    const hasImage = !!(token && S.previewTokenLoaded === token && S.imageNatural.w > 0);
    const loading = !!(S.previewLoading || S.imageLoading);

    const labelEl = $("#ds-preview-label");
    if (labelEl) {
      let label = "Chưa có tài liệu";
      if (prev && prev.label) label = prev.label;
      else if (docOpen) label = "Chưa có ảnh xem trước";
      labelEl.textContent = label;
      labelEl.title = label;
    }

    const curRow = prev && typeof prev.row_index === "number" ? prev.row_index : -1;
    const studs = S.students || [];
    const baseDisable = running || !S.online || !!S.actionPending;
    setBtnDisabled('[data-action="preview-placeholder"]', !docOpen || baseDisable);
    setBtnDisabled('[data-action="preview-reload"]', !docOpen || baseDisable);
    setBtnDisabled('[data-action="preview-prev"]', !studs.length || baseDisable || curRow < 0);
    const canNext = studs.length > 0 && curRow < studs.length - 1;
    setBtnDisabled('[data-action="preview-next"]', !canNext || baseDisable);

    const canvas = $("#ds-canvas");
    if (canvas) {
      canvas.classList.toggle("is-locked", active || !S.online);
      canvas.classList.toggle("is-link-mode", !active && S.online && docOpen && !!S.activeField && S.drawMode !== "scan");
      canvas.classList.toggle("is-scan-mode", !active && S.online && docOpen && S.drawMode === "scan" && !!S.activeField);
    }

    const empty = $("#ds-stage-empty");
    const loadingEl = $("#ds-stage-loading");
    if (hasImage && !loading) {
      if (empty) empty.classList.add("ds-hidden");
      if (loadingEl) loadingEl.classList.add("ds-hidden");
      if (canvas) canvas.classList.remove("ds-hidden");
    } else if (loading) {
      if (loadingEl) loadingEl.classList.remove("ds-hidden");
      if (empty) empty.classList.add("ds-hidden");
      if (canvas && !hasImage) canvas.classList.add("ds-hidden");
    } else {
      if (loadingEl) loadingEl.classList.add("ds-hidden");
      if (canvas) canvas.classList.add("ds-hidden");
      if (empty) empty.classList.remove("ds-hidden");
      let icon = "LOGO_TKT";
      let title = "Nhập tài liệu Illustrator (.ai) để bắt đầu";
      let sub = "";
      if (!S.online) {
        icon = "🔌";
        title = "Chưa kết nối backend Design";
        sub = "Chạy scripts\\start_design_server.bat trên máy Windows có Adobe Illustrator, rồi bấm “Kết nối lại”.";
      } else if (!snap) {
        icon = "⏳";
        title = "Đang tải dữ liệu…";
        sub = "Vui lòng chờ trong giây lát.";
      } else if (docOpen) {
        if (running) {
          icon = "⏳";
          title = "Đang xử lý hàng loạt…";
          sub = "Tạm dừng tác vụ để xem trước hoặc chỉnh sửa nội dung.";
        } else if (paused && !prev) {
          icon = "⏸";
          title = "Tác vụ đang tạm dừng";
          sub = "Chọn một sinh viên trong bảng bên phải để xem trước, hoặc nhấn “Tiếp tục”.";
        } else if (snap.preview_error) {
          icon = "⚠️";
          title = "Chưa tạo được ảnh xem trước";
          sub = String(snap.preview_error);
        } else if (S.previewFailedToken && prev && prev.token === S.previewFailedToken) {
          icon = "⚠️";
          title = "Không tải được ảnh xem trước";
          sub = "Bấm ↻ để thử tạo lại ảnh xem trước.";
        } else {
          icon = "🖼️";
          title = "Chưa có ảnh xem trước";
          sub = "Bấm “Mẫu gốc” hoặc chọn một sinh viên trong bảng để xem trước.";
        }
      }
      setStageEmpty(icon, title, sub);
    }

    const hintEl = $("#ds-preview-hint");
    if (hintEl) {
      let hint = "";
      let warn = false;
      const meta = S.activeField ? FIELD_META[S.activeField] : null;
      if (!S.online) {
        hint = "Backend Design chưa kết nối.";
        warn = true;
      } else if (!snap) {
        hint = "Đang tải trạng thái phiên Design…";
      } else if (!docOpen) {
        hint = "Nhập tài liệu .ai để bắt đầu liên kết vùng chữ.";
      } else if (active) {
        hint = running
          ? "Đang xử lý hàng loạt — chưa thể thao tác liên kết. Có thể tạm dừng để xem trước và sửa chữ."
          : "Tác vụ đang tạm dừng: có thể xem trước và sửa chữ, nhưng chưa thể thay đổi liên kết.";
        warn = true;
      } else if (S.drawMode === "scan" && meta) {
        hint = "Kéo khung trên ảnh để đặt vùng quét chữ cho trường " + meta.label + ".";
      } else if (meta) {
        hint = "Đang chọn “" + meta.label + "”: kéo khung quanh vùng chữ trên ảnh để liên kết (bấm đúp để sửa chữ, bấm vào vùng chữ để chọn trường).";
      } else {
        hint = "Bấm vào vùng chữ hoặc chọn một trường ở cột trái để sửa; bấm đúp để mở hộp thoại sửa chữ.";
      }
      if (hintEl.textContent !== hint) hintEl.textContent = hint;
      hintEl.classList.toggle("is-warn", warn);
    }
  }

  function frameIdent(f) {
    if (!f) return "";
    if (f.uuid) return "u:" + String(f.uuid);
    return "f:" + String(f.layer_name || "") + "|" + String(f.name || "") + "|" + String(f.frame_index);
  }

  function rectOfFrame(f, clampToPage) {
    if (!f) return null;
    const b = f.norm_bounds;
    if (!Array.isArray(b) || b.length !== 4) return null;
    let x0 = Number(b[0]);
    let y0 = Number(b[1]);
    let x1 = Number(b[2]);
    let y1 = Number(b[3]);
    if (![x0, y0, x1, y1].every(isFinite)) return null;
    if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
    if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
    if (clampToPage) {
      x0 = clamp(x0, 0, 1);
      y0 = clamp(y0, 0, 1);
      x1 = clamp(x1, 0, 1);
      y1 = clamp(y1, 0, 1);
    }
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0.0005 || h <= 0.0005) return null;
    return { x0: x0, y0: y0, x1: x1, y1: y1, w: w, h: h, area: w * h };
  }

  function pct(v) {
    return (Math.round(v * 10000) / 100) + "%";
  }

  function renderOverlay() {
    if (!S.root) return;
    const overlay = $("#ds-overlay");
    if (!overlay) return;
    const snap = S.snapshot;
    if (!snap || !snap.document || !snap.document.opened) {
      overlay.innerHTML = "";
      return;
    }
    if (!S.showOverlay) {
      overlay.innerHTML = "";
      return;
    }
    let html = "";
    const linked = [];
    const linkedIds = new Set();
    const mappings = snap.mappings || {};
    FIELD_ORDER.forEach(function (key) {
      const fm = mappings[key];
      if (fm && fm.linked && fm.text_frame) {
        linked.push({ key: key, tf: fm.text_frame, fm: fm });
        linkedIds.add(frameIdent(fm.text_frame));
      }
    });
    FIELD_ORDER.forEach(function (key) {
      const fm = mappings[key];
      if (!fm || !Array.isArray(fm.scan_bounds) || fm.scan_bounds.length !== 4) return;
      let x0 = Number(fm.scan_bounds[0]);
      let y0 = Number(fm.scan_bounds[1]);
      let x1 = Number(fm.scan_bounds[2]);
      let y1 = Number(fm.scan_bounds[3]);
      if (![x0, y0, x1, y1].every(isFinite)) return;
      if (x1 < x0) { const t = x0; x0 = x1; x1 = t; }
      if (y1 < y0) { const t = y0; y0 = y1; y1 = t; }
      if (x1 - x0 <= 0.0005 || y1 - y0 <= 0.0005) return;
      const inner = y0 < 0.04 ? " is-inside" : "";
      const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"].map(function (dir) {
        return '<span class="ds-scan-handle is-' + dir + '" data-scan-field="' + key + '" data-scan-dir="' + dir + '"></span>';
      }).join("");
      html +=
        '<div class="ds-scan-box" data-scan-field="' + key + '" style="left:' + pct(x0) + ";top:" + pct(y0) + ";width:" + pct(x1 - x0) + ";height:" + pct(y1 - y0) + '">' +
          '<span class="ds-scan-tag' + inner + '">Quét: ' + esc(FIELD_META[key].short) + "</span>" +
          handles +
        "</div>";
    });
    (snap.document.frames || []).forEach(function (f) {
      if (linkedIds.has(frameIdent(f))) return;
      const r = rectOfFrame(f, true);
      if (!r) return;
      html += '<div class="ds-frame-box ds-frame-unlinked" style="left:' + pct(r.x0) + ";top:" + pct(r.y0) + ";width:" + pct(r.w) + ";height:" + pct(r.h) + '"></div>';
    });
    linked.forEach(function (item) {
      const r = rectOfFrame(item.tf, true);
      if (!r) return;
      const meta = FIELD_META[item.key];
      const isActive = S.activeField === item.key;
      const inner = r.y0 < 0.045 ? " is-inside" : "";
      html +=
        '<div class="ds-frame-box ' + meta.cls + (isActive ? " is-active" : "") + '" style="left:' + pct(r.x0) + ";top:" + pct(r.y0) + ";width:" + pct(r.w) + ";height:" + pct(r.h) + '">' +
          '<span class="ds-frame-tag' + inner + '">' + esc(meta.label) + "</span>" +
        "</div>";
    });
    overlay.innerHTML = html;
  }

  function collectSelectableFrames() {
    const snap = S.snapshot;
    if (!snap || !snap.document || !snap.document.opened) return [];
    const out = [];
    const linkedIds = new Set();
    const mappings = snap.mappings || {};
    FIELD_ORDER.forEach(function (key) {
      const fm = mappings[key];
      if (!(fm && fm.linked && fm.text_frame)) return;
      const r = rectOfFrame(fm.text_frame, true);
      linkedIds.add(frameIdent(fm.text_frame));
      if (!r) return;
      out.push({ type: "linked", fieldKey: key, frame: fm.text_frame, rect: r, frameIndex: Number(fm.text_frame.frame_index) });
    });
    (snap.document.frames || []).forEach(function (f, idx) {
      if (linkedIds.has(frameIdent(f))) return;
      const r = rectOfFrame(f, true);
      if (!r) return;
      const fi = Number.isInteger(f.frame_index) && f.frame_index >= 0 ? f.frame_index : idx;
      out.push({ type: "unlinked", fieldKey: null, frame: f, rect: r, frameIndex: fi });
    });
    return out;
  }

  function hitFramesAt(x, y) {
    return collectSelectableFrames()
      .filter(function (c) {
        return x >= c.rect.x0 && x <= c.rect.x1 && y >= c.rect.y0 && y <= c.rect.y1;
      })
      .sort(function (a, b) {
        if (a.rect.area !== b.rect.area) return a.rect.area - b.rect.area;
        if (a.type !== b.type) return a.type === "linked" ? -1 : 1;
        return 0;
      });
  }

  function pickFrameInRect(rect) {
    let best = null;
    let bestScore = -1;
    let bestArea = Infinity;
    collectSelectableFrames().forEach(function (c) {
      const ix0 = Math.max(rect.x0, c.rect.x0);
      const iy0 = Math.max(rect.y0, c.rect.y0);
      const ix1 = Math.min(rect.x1, c.rect.x1);
      const iy1 = Math.min(rect.y1, c.rect.y1);
      const iw = ix1 - ix0;
      const ih = iy1 - iy0;
      if (iw <= 0 || ih <= 0) return;
      const inter = iw * ih;
      const coverage = inter / c.rect.area;
      if (coverage < 0.12) return;
      if (coverage > bestScore + 1e-6 || (Math.abs(coverage - bestScore) <= 1e-6 && c.rect.area < bestArea)) {
        best = c;
        bestScore = coverage;
        bestArea = c.rect.area;
      }
    });
    return best;
  }

  function docIndexForFrame(frame) {
    const snap = S.snapshot;
    if (!snap || !snap.document || !frame) return -1;
    const frames = snap.document.frames || [];
    const ident = frameIdent(frame);
    for (let i = 0; i < frames.length; i += 1) {
      if (ident && frameIdent(frames[i]) === ident) return i;
    }
    if (Number.isInteger(frame.frame_index) && frame.frame_index >= 0 && frame.frame_index < frames.length) return frame.frame_index;
    return -1;
  }

  /* ----------------------- Tương tác trên ảnh xem trước ----------------------- */
  function normPointFromEvent(e) {
    const canvas = $("#ds-canvas");
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((e.clientY - rect.top) / rect.height, 0, 1)
    };
  }

  function dragRect(drag) {
    return {
      x0: Math.min(drag.x0, drag.x1),
      y0: Math.min(drag.y0, drag.y1),
      x1: Math.max(drag.x0, drag.x1),
      y1: Math.max(drag.y0, drag.y1)
    };
  }

  function updateDrawBox(drag) {
    const box = $("#ds-draw-box");
    if (!box) return;
    const r = dragRect(drag);
    box.style.left = pct(r.x0);
    box.style.top = pct(r.y0);
    box.style.width = pct(r.x1 - r.x0);
    box.style.height = pct(r.y1 - r.y0);
    box.classList.toggle("is-scan", drag.mode === "scan");
    box.classList.remove("ds-hidden");
  }

  function detachDragListeners() {
    window.removeEventListener("pointermove", onStagePointerMove);
    window.removeEventListener("pointerup", onStagePointerUp);
    window.removeEventListener("pointercancel", onStagePointerCancel);
  }

  function handleStagePointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (S.view !== "workspace" || !S.snapshot || !S.snapshot.document || !S.snapshot.document.opened) return;
    if (S.drag) return;
    const canvas = $("#ds-canvas");
    if (!canvas || canvas.classList.contains("ds-hidden") || !S.previewTokenLoaded) return;
    if (isJobActive() || !S.online || S.actionPending) return;

    const targetEl = e.target instanceof Element ? e.target : null;
    const handleEl = targetEl ? targetEl.closest(".ds-scan-handle") : null;
    if (handleEl) {
      const fk = handleEl.dataset.scanField || "";
      const dir = handleEl.dataset.scanDir || "";
      const fm = S.snapshot.mappings ? S.snapshot.mappings[fk] : null;
      if (fk && dir && fm && Array.isArray(fm.scan_bounds) && fm.scan_bounds.length === 4) {
        let bx0 = Number(fm.scan_bounds[0]);
        let by0 = Number(fm.scan_bounds[1]);
        let bx1 = Number(fm.scan_bounds[2]);
        let by1 = Number(fm.scan_bounds[3]);
        if (bx1 < bx0) { const t = bx0; bx0 = bx1; bx1 = t; }
        if (by1 < by0) { const t = by0; by0 = by1; by1 = t; }
        e.preventDefault();
        S.activeField = fk;
        S.explicitActive = true;
        S.drag = {
          mode: "scan-resize",
          fieldKey: fk,
          dir: dir,
          orig: { x0: bx0, y0: by0, x1: bx1, y1: by1 },
          x0: bx0, y0: by0, x1: bx1, y1: by1,
          sx: e.clientX, sy: e.clientY, moved: false
        };
        window.addEventListener("pointermove", onStagePointerMove);
        window.addEventListener("pointerup", onStagePointerUp);
        window.addEventListener("pointercancel", onStagePointerCancel);
        return;
      }
    }

    const p = normPointFromEvent(e);
    if (!p) return;
    e.preventDefault();
    const mode = S.drawMode === "scan" && S.activeField ? "scan" : "frame";
    S.drag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, sx: e.clientX, sy: e.clientY, moved: false, mode: mode };
    window.addEventListener("pointermove", onStagePointerMove);
    window.addEventListener("pointerup", onStagePointerUp);
    window.addEventListener("pointercancel", onStagePointerCancel);
  }

  function onStagePointerMove(e) {
    if (!S.drag) return;
    const p = normPointFromEvent(e);
    if (!p) return;
    if (S.drag.mode === "scan-resize") {
      const d = S.drag;
      const dir = d.dir;
      const minSpan = 0.008;
      let x0 = d.orig.x0, y0 = d.orig.y0, x1 = d.orig.x1, y1 = d.orig.y1;
      if (dir.indexOf("w") !== -1) x0 = Math.min(p.x, x1 - minSpan);
      if (dir.indexOf("e") !== -1) x1 = Math.max(p.x, x0 + minSpan);
      if (dir.indexOf("n") !== -1) y0 = Math.min(p.y, y1 - minSpan);
      if (dir.indexOf("s") !== -1) y1 = Math.max(p.y, y0 + minSpan);
      d.x0 = clamp(x0, 0, 1);
      d.y0 = clamp(y0, 0, 1);
      d.x1 = clamp(x1, 0, 1);
      d.y1 = clamp(y1, 0, 1);
      d.moved = true;
      const scanBox = document.querySelector('.ds-scan-box[data-scan-field="' + d.fieldKey + '"]');
      if (scanBox) {
        scanBox.style.left = pct(d.x0);
        scanBox.style.top = pct(d.y0);
        scanBox.style.width = pct(d.x1 - d.x0);
        scanBox.style.height = pct(d.y1 - d.y0);
      }
      return;
    }
    S.drag.x1 = p.x;
    S.drag.y1 = p.y;
    if (!S.drag.moved) {
      const dx = e.clientX - S.drag.sx;
      const dy = e.clientY - S.drag.sy;
      if (Math.sqrt(dx * dx + dy * dy) > 5) S.drag.moved = true;
    }
    if (S.drag.moved) updateDrawBox(S.drag);
  }

  function onStagePointerUp() {
    if (!S.drag) return;
    detachDragListeners();
    const drag = S.drag;
    S.drag = null;
    const box = $("#ds-draw-box");
    if (box) box.classList.add("ds-hidden");
    if (drag.mode === "scan-resize") {
      if (drag.moved) {
        applyScanBounds({ x0: drag.x0, y0: drag.y0, x1: drag.x1, y1: drag.y1 });
      }
      return;
    }
    if (!drag.moved) {
      scheduleStageClick({ x: drag.x1, y: drag.y1 });
      return;
    }
    const rect = dragRect(drag);
    if (rect.x1 - rect.x0 < 0.004 || rect.y1 - rect.y0 < 0.004) return;
    if (drag.mode === "scan") {
      applyScanBounds(rect);
      return;
    }
    const best = pickFrameInRect(rect);
    if (!best) {
      toast("warn", "Không tìm thấy vùng chữ nào trong khung đã kéo. Hãy kéo sát quanh vùng chữ cần liên kết.");
      return;
    }
    handleFrameDrop(best, true);
  }

  function onStagePointerCancel() {
    detachDragListeners();
    S.drag = null;
    const box = $("#ds-draw-box");
    if (box) box.classList.add("ds-hidden");
  }

  function scheduleStageClick(point) {
    if (S.clickTimer) clearTimeout(S.clickTimer);
    S.clickTimer = setTimeout(function () {
      S.clickTimer = null;
      handleStageClick(point);
    }, 220);
  }

  function handleStageClick(point) {
    if (isJobActive() || !S.online) return;
    const hits = hitFramesAt(point.x, point.y);
    if (!hits.length) return;
    handleFrameDrop(hits[0], false);
  }

  function handleFrameDrop(candidate, fromDrag) {
    if (!candidate) return;
    if (candidate.type === "linked") {
      const idx = docIndexForFrame(candidate.frame);
      if (fromDrag && S.activeField && S.activeField !== candidate.fieldKey) {
        if (idx < 0) {
          toast("warn", "Vùng chữ này không còn trong tài liệu hiện tại. Hãy nhấn ↻ hoặc mở lại tài liệu.");
          return;
        }
        linkFrameToField(S.activeField, idx);
        return;
      }
      setActiveField(candidate.fieldKey, true);
      return;
    }
    let target = S.activeField;
    if (!target) {
      for (let i = 0; i < FIELD_ORDER.length; i += 1) {
        const fm = S.snapshot && S.snapshot.mappings ? S.snapshot.mappings[FIELD_ORDER[i]] : null;
        if (!(fm && fm.linked && fm.text_frame)) {
          target = FIELD_ORDER[i];
          break;
        }
      }
    }
    if (!target) {
      toast("warn", "Cả 3 trường đã được liên kết. Hãy bấm chọn trường cần liên kết lại ở cột bên trái rồi kéo khung lại.");
      return;
    }
    linkFrameToField(target, candidate.frameIndex);
  }

  function handleStageDblClick(e) {
    if (S.clickTimer) {
      clearTimeout(S.clickTimer);
      S.clickTimer = null;
    }
    if (S.view !== "workspace" || !S.snapshot || !S.snapshot.document || !S.snapshot.document.opened) return;
    if (isJobRunning()) {
      toast("info", "Vui lòng tạm dừng tác vụ hàng loạt để chỉnh sửa văn bản.");
      return;
    }
    const point = normPointFromEvent(e);
    if (!point) return;
    const hits = hitFramesAt(point.x, point.y);
    const linkedHit = hits.find(function (h) { return h.type === "linked"; });
    if (linkedHit) openTextEditor(linkedHit.fieldKey);
  }

  /* ====================== Danh sách sinh viên ====================== */
  function normSearch(value) {
    let s = String(value === null || value === undefined ? "" : value);
    try { s = s.normalize("NFD"); } catch (e) { /* ignore */ }
    return s
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function studentStatusInfo(st) {
    const raw = String((st && (st.status || st.base_status)) || "Chờ xử lý");
    let cls = "";
    let label = raw;
    if (raw === "Đã xuất PNG") { cls = "is-ok"; label = "🖼️ Đã xuất"; }
    else if (raw === "Sẵn sàng") { cls = "is-ok"; label = "✓ Sẵn sàng"; }
    else if (raw === "Lỗi") { cls = "is-err"; label = "✕ Lỗi"; }
    else if (raw === "Thiếu dữ liệu") { cls = "is-warn"; label = "⚠ Thiếu dữ liệu"; }
    else if (raw === "Trùng MSSV") { cls = "is-warn"; label = "⚠ Trùng MSSV"; }
    else if (raw === "Chờ xử lý") { cls = ""; label = "Chờ xử lý"; }
    const titleParts = [raw];
    if (st && st.output) titleParts.push("File: " + st.output);
    if (st && st.error) titleParts.push("Lỗi: " + st.error);
    if (st && st.is_duplicate_mssv) titleParts.push("MSSV bị trùng trong danh sách");
    if (st && st.has_missing_data) titleParts.push("Thiếu dữ liệu bắt buộc");
    return { cls: cls, label: label, title: titleParts.join(" • ") };
  }

  function studentBadgeHtml(st) {
    const info = studentStatusInfo(st);
    return '<span class="ds-badge' + (info.cls ? " " + info.cls : "") + '" title="' + escAttr(info.title) + '">' + esc(info.label) + "</span>";
  }

  function filteredStudentEntries() {
    const q = normSearch(S.searchQuery || "");
    const out = [];
    for (let i = 0; i < S.students.length; i += 1) {
      const st = S.students[i];
      if (!st) continue;
      if (!q) { out.push(st); continue; }
      const hay = normSearch([st.name, st.mssv, st.lop, st.status, st.row_index + 1].join(" "));
      if (hay.indexOf(q) !== -1) out.push(st);
    }
    return out;
  }

  function studentRowHtml(st) {
    const rowIndex = Number(st.row_index);
    const cur = !!(S.currentPreview && Number(S.currentPreview.row_index) === rowIndex);
    const num = isFinite(rowIndex) ? rowIndex + 1 : "";
    return (
      '<tr class="ds-student-row' + (cur ? " is-current" : "") + '" data-row-index="' + escAttr(rowIndex) + '" title="Bấm để xem trước sinh viên này">' +
        '<td class="ds-td-num">' + esc(num) + "</td>" +
        '<td class="ds-td-name" title="' + escAttr(st.name || "(thiếu họ tên)") + '">' + esc(st.name || "—") + "</td>" +
        '<td class="ds-td-mssv" title="' + escAttr(st.mssv || "(thiếu MSSV)") + '">' + esc(st.mssv || "—") + "</td>" +
        '<td class="ds-td-lop" title="' + escAttr(st.lop || "(thiếu lớp)") + '">' + esc(st.lop || "—") + "</td>" +
        '<td class="ds-td-status">' + studentBadgeHtml(st) + "</td>" +
      "</tr>"
    );
  }

  function renderStudentTable() {
    const tbody = $("#ds-student-tbody");
    if (!tbody) return;
    const entries = filteredStudentEntries();
    const total = S.students.length;
    const pill = $("#ds-student-count");
    if (pill) pill.textContent = String(total);
    if (!total) {
      tbody.innerHTML = '<tr><td colspan="5" class="ds-table-empty">Chưa có dữ liệu sinh viên. Hãy nhập file Excel (.xlsx) và chọn cột Họ tên / MSSV.</td></tr>';
      return;
    }
    if (!entries.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="ds-table-empty">Không tìm thấy sinh viên phù hợp với từ khóa “' + esc(truncate(S.searchQuery, 60)) + '”.</td></tr>';
      return;
    }
    tbody.innerHTML = entries.map(studentRowHtml).join("");
  }

  function updateStudentsSummary(summary) {
    if (!S.root) return;
    const s = summary || {};
    const total = Number(s.total) || 0;
    const valid = Number(s.valid) || 0;
    const missing = Number(s.missing) || 0;
    const duplicates = Number(s.duplicates) || 0;
    const setText = function (sel, txt) { const el = $(sel); if (el) el.textContent = String(txt); };
    setText("#ds-student-count", total);
    setText("#ds-sum-total", total);
    setText("#ds-sum-valid", valid);
    setText("#ds-sum-missing", missing);
    setText("#ds-sum-dup", duplicates);
    const dupChip = $("#ds-sum-dup-chip");
    if (dupChip) dupChip.classList.toggle("ds-hidden", duplicates <= 0);
  }

  function patchStudentRowDom(tbody, st) {
    if (!tbody) return;
    const tr = tbody.querySelector('tr[data-row-index="' + String(st.row_index) + '"]');
    if (!tr) return;
    const td = tr.querySelector(".ds-td-status");
    if (td) td.innerHTML = studentBadgeHtml(st);
  }

  function syncStudentsFromJob(job, force) {
    const results = (job && job.results) || {};
    const resCount = Object.keys(results).length;
    const sig = [job && job.mode || "", job && job.status || "", job && job.completed || 0, resCount, job && job.success_count || 0, job && job.error_count || 0].join("|");
    if (!force && sig === S.jobResultsSig) return;
    S.jobResultsSig = sig;
    if (!S.students.length) return;
    const tbody = $("#ds-student-tbody");
    for (let i = 0; i < S.students.length; i += 1) {
      const st = S.students[i];
      const r = results[String(st.row_index)];
      let newStatus;
      let newOutput = "";
      let newError = "";
      if (r) {
        newStatus = String(r.status || "Lỗi");
        newOutput = String(r.output || "");
        newError = String(r.error || "");
      } else {
        newStatus = String(st.base_status || "Chờ xử lý");
      }
      if (st.status !== newStatus || st.output !== newOutput || st.error !== newError) {
        st.status = newStatus;
        st.output = newOutput;
        st.error = newError;
        patchStudentRowDom(tbody, st);
      }
    }
  }

  function highlightCurrentStudentRow() {
    const tbody = $("#ds-student-tbody");
    if (!tbody) return;
    const cur = S.currentPreview && typeof S.currentPreview.row_index === "number" ? Number(S.currentPreview.row_index) : -2;
    const rows = tbody.querySelectorAll("tr.ds-student-row");
    let curTr = null;
    for (let i = 0; i < rows.length; i += 1) {
      const tr = rows[i];
      const isCur = Number(tr.dataset.rowIndex) === cur;
      tr.classList.toggle("is-current", isCur);
      if (isCur) curTr = tr;
    }
    if (S.ensureRowVisible) {
      if (curTr) {
        try { curTr.scrollIntoView({ block: "nearest" }); } catch (e) { /* ignore */ }
      }
      S.ensureRowVisible = false;
    }
  }

  async function loadStudents() {
    const epoch = S.workspaceEpoch;
    if (S.studentsLoading) {
      S.studentsReloadQueued = true;
      return;
    }
    S.studentsLoading = true;
    try {
      const data = await request("/api/design/students", { timeoutMs: 30000 });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      if (!S.online) handleOnline(true);
      S.studentsRev = data.students_rev;
      S.students = Array.isArray(data.students) ? data.students : [];
      S.jobResultsSig = "";
      renderStudentTable();
      const summary = (S.snapshot && S.snapshot.students_summary) || {};
      updateStudentsSummary(summary);
      highlightCurrentStudentRow();
      syncStudentsFromJob(jobOf(), true);
      updateExportControls();
      updatePreviewChrome();
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
      if (err && err.network) handleOnline(false);
      else toastOnce("students-load-fail", "error", (err && err.message) || "Không tải được danh sách sinh viên.");
    } finally {
      S.studentsLoading = false;
      if (S.studentsReloadQueued) {
        S.studentsReloadQueued = false;
        const snapRev = (S.snapshot && typeof S.snapshot.students_rev === "number") ? S.snapshot.students_rev : S.studentsRev;
        if (S.view === "workspace" && S.studentsRev !== snapRev) loadStudents();
      }
    }
  }

  function studentRowClicked(rowIndex) {
    if (!S.online) { toast("error", "Chưa kết nối được backend Design."); return; }
    if (S.actionPending) return;
    const job = jobOf();
    if (job.status === "running") {
      toast("info", "Đang xử lý hàng loạt. Vui lòng tạm dừng để xem trước sinh viên.");
      return;
    }
    const n = Number(rowIndex);
    if (!isFinite(n) || n < 0 || n >= S.students.length) return;
    requestPreview(n, { revealRow: true });
  }

  /* ===================== Xem trước & điều hướng ===================== */
  async function requestPreview(rowIndex, opts) {
    opts = opts || {};
    if (S.view !== "workspace" || !S.online || !S.root) return;
    if (S.actionPending) return;
    const job = jobOf();
    if (job.status === "running") {
      if (!opts.quiet) toast("info", "Đang xử lý hàng loạt. Vui lòng tạm dừng để xem trước.");
      return;
    }
    if (S.previewLoading) {
      S.pendingPreviewRow = rowIndex;
      return;
    }
    S.previewLoading = true;
    S.pendingPreviewRow = null;
    updatePreviewChrome();
    const epoch = S.workspaceEpoch;
    try {
      const data = await request("/api/design/preview", {
        method: "POST",
        body: { row_index: Number(rowIndex) },
        timeoutMs: 300000
      });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      S.previewLoading = false;
      if (opts.revealRow) S.ensureRowVisible = true;
      if (data && data.state) applySnapshot(data.state);
      const next = S.pendingPreviewRow;
      S.pendingPreviewRow = null;
      if (next !== null && next !== undefined) {
        requestPreview(next, { quiet: opts.quiet, revealRow: opts.revealRow });
        return;
      }
      updatePreviewChrome();
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      S.previewLoading = false;
      S.pendingPreviewRow = null;
      if (err && err.network) handleOnline(false);
      if (err && err.status === 409) {
        if (!opts.quiet) toast("info", err.message || "Không thể xem trước lúc này.");
        kickPoll(50);
      } else if (err && err.status === 401) {
        toastApiError(err);
      } else if (!opts.quiet) {
        toast("error", (err && err.message) || "Không tạo được ảnh xem trước.");
      }
      updatePreviewChrome();
    }
  }

  function handlePreviewAction(action) {
    const cur = S.currentPreview ? Number(S.currentPreview.row_index) : -1;
    if (action === "preview-placeholder") {
      requestPreview(-1, { revealRow: true });
    } else if (action === "preview-reload") {
      requestPreview(isFinite(cur) ? cur : -1, { revealRow: true });
    } else if (action === "preview-prev") {
      if (cur > 0) requestPreview(cur - 1, { revealRow: true });
    } else if (action === "preview-next") {
      if (S.students.length && cur < S.students.length - 1) {
        requestPreview(cur < 0 ? 0 : cur + 1, { revealRow: true });
      }
    }
  }

  /* ================== Batch / xuất ảnh / RAR ================== */
  function setText(selector, text) {
    const el = $(selector);
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setButtonState(selector, disabled, title) {
    const el = $(selector);
    if (!el) return;
    el.disabled = !!disabled;
    if (title !== undefined) el.title = title || "";
  }

  function sanitizeRarInput(value) {
    let s = String(value === null || value === undefined ? "" : value);
    s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ");
    s = s.replace(/\s+/g, " ").trim();
    s = s.replace(/\.rar$/i, "").replace(/^\.+|\.+$/g, "").trim();
    if (s.length > 120) s = s.slice(0, 120).trim();
    return s;
  }

  function onRarNameChange() {
    const inp = $("#ds-rar-name");
    if (!inp) return;
    let name = sanitizeRarInput(inp.value);
    if (!name) name = "ChungNhan";
    if (inp.value !== name) inp.value = name;
    storageSet("ddtk_design_rar", name);
  }

  function getRarName() {
    const inp = $("#ds-rar-name");
    let name = sanitizeRarInput(inp ? inp.value : "");
    if (!name) name = "ChungNhan";
    if (inp && inp.value !== name) inp.value = name;
    storageSet("ddtk_design_rar", name);
    return name;
  }

  function readPpiSelection() {
    const sel = $("#ds-ppi-select");
    const customWrap = $("#ds-ppi-custom-wrap");
    const customInput = $("#ds-ppi-custom");
    const raw = sel ? String(sel.value || "300") : "300";
    if (raw === "custom") {
      if (customWrap) customWrap.classList.remove("ds-hidden");
      const txt = customInput ? String(customInput.value || "").trim().replace(",", ".") : "";
      if (!txt) return { ok: false, error: "Vui lòng nhập PPI tùy chỉnh trong khoảng 36 – 1200." };
      const n = Number(txt);
      if (!isFinite(n) || Math.floor(n) !== n || n < 36 || n > 1200) {
        return { ok: false, error: "PPI tùy chỉnh phải là số nguyên trong khoảng 36 – 1200." };
      }
      return { ok: true, value: n };
    }
    if (customWrap) customWrap.classList.add("ds-hidden");
    const v = Number(raw);
    if (!isFinite(v) || v <= 0) return { ok: false, error: "Vui lòng chọn độ phân giải PPI hợp lệ." };
    return { ok: true, value: v };
  }

  function onPpiSelectChange(value) {
    const customWrap = $("#ds-ppi-custom-wrap");
    if (customWrap) customWrap.classList.toggle("ds-hidden", value !== "custom");
    if (value === "custom") {
      storageSet("ddtk_design_ppi", "custom");
      const inp = $("#ds-ppi-custom");
      if (inp) {
        const cur = readPpiSelection();
        if (cur.ok) storageSet("ddtk_design_ppi_custom", String(cur.value));
        setTimeout(function () { if (inp.isConnected) { inp.focus(); try { inp.select(); } catch (e) { /* ignore */ } } }, 0);
      }
    } else {
      storageSet("ddtk_design_ppi", String(value));
    }
  }

  function onPpiCustomChange() {
    const res = readPpiSelection();
    if (res.ok) storageSet("ddtk_design_ppi_custom", String(res.value));
  }

  function batchStartBlockReason() {
    if (!S.online) return "Chưa kết nối backend Design.";
    if (S.actionPending) return "Đang xử lý một thao tác khác…";
    const snap = S.snapshot;
    if (!snap) return "Đang tải trạng thái phiên Design…";
    const job = snap.job || {};
    const doc = snap.document || {};
    const excel = snap.excel || {};
    const mappings = snap.mappings || {};
    const linkedCount = FIELD_ORDER.filter(function (k) {
      return !!(mappings[k] && mappings[k].linked && mappings[k].text_frame);
    }).length;
    if (job.status === "running" || job.status === "paused") {
      return "Đang có tác vụ hàng loạt chạy hoặc tạm dừng. Hãy Tiếp tục hoặc Dừng trước.";
    }
    if (!doc.opened) return "Chưa nhập tài liệu Illustrator (.ai).";
    if (!excel.loaded || !S.students.length) return "Chưa có dữ liệu sinh viên từ file Excel (.xlsx).";
    if (!linkedCount) return "Cần liên kết ít nhất 1 trường (Họ tên / MSSV / Lớp) với vùng chữ trên ảnh xem trước.";
    const sum = snap.students_summary || {};
    if (Number(sum.total) > 0 && Number(sum.valid) === 0) return "Không có sinh viên hợp lệ để xử lý (thiếu Họ tên hoặc MSSV).";
    return "";
  }

  function updateExportControls() {
    if (!S.root || S.view !== "workspace") return;
    const snap = S.snapshot;
    const job = jobOf();
    const status = String(job.status || "idle");
    const running = status === "running";
    const paused = status === "paused";
    const active = running || paused;
    const stopping = !!job.stopping || !!S.stopRequested;
    const reason = batchStartBlockReason();
    const blockStart = !!reason;
    setButtonState('[data-action="start-upload"]', blockStart, blockStart ? reason : "Điền thử dữ liệu vào tài liệu cho toàn bộ sinh viên để kiểm tra.");
    setButtonState('[data-action="start-export"]', blockStart, blockStart ? reason : "Xuất PNG theo PPI đã chọn và đóng gói thành file RAR.");

    const pauseBtn = $('[data-action="pause-batch"]');
    const pauseDisabled = !running || stopping || !!S.pauseRequested || !!S.actionPending || !S.online;
    setButtonState('[data-action="pause-batch"]', pauseDisabled, pauseDisabled ? (paused ? "Tác vụ đang tạm dừng." : "Chỉ dùng khi tác vụ đang chạy.") : "Tạm dừng sau khi hoàn tất thao tác Illustrator hiện tại.");
    if (pauseBtn) setTextBtn(pauseBtn, S.pauseRequested ? "⏳ Đang tạm dừng…" : "⏸ Tạm dừng");

    const resumeBtn = $('[data-action="resume-batch"]');
    const resumeDisabled = !paused || stopping || !!S.actionPending || !S.online;
    setButtonState('[data-action="resume-batch"]', resumeDisabled, resumeDisabled ? (running ? "Tác vụ đang chạy." : "Chỉ dùng khi tác vụ đang tạm dừng.") : "Tiếp tục xử lý từ bản ghi đã tạm dừng.");
    if (resumeBtn) setTextBtn(resumeBtn, "▶ Tiếp tục");

    const stopBtn = $('[data-action="stop-batch"]');
    const stopDisabled = !active || stopping || !!S.actionPending || !S.online;
    setButtonState('[data-action="stop-batch"]', stopDisabled, stopDisabled ? (active ? "Đang dừng tác vụ…" : "Chỉ dùng khi tác vụ đang chạy hoặc tạm dừng.") : "Dừng an toàn, giữ lại kết quả đã xử lý.");
    if (stopBtn) setTextBtn(stopBtn, stopping && active ? "⏳ Đang dừng…" : "⏹ Dừng");

    const lockFields = active || S.actionPending === "batch";
    const ppiSel = $("#ds-ppi-select");
    const ppiCustom = $("#ds-ppi-custom");
    const rarInp = $("#ds-rar-name");
    const shrink = $("#ds-auto-shrink");
    if (ppiSel) ppiSel.disabled = lockFields;
    if (ppiCustom) ppiCustom.disabled = lockFields;
    if (rarInp) rarInp.disabled = lockFields;
    if (shrink) shrink.disabled = lockFields;

    const rar = job.rar && job.rar.filename ? job.rar : null;
    const showRar = !!rar && !active;
    const dlBtn = $("#ds-btn-download-rar");
    if (dlBtn) {
      dlBtn.classList.toggle("ds-hidden", !showRar);
      dlBtn.disabled = !showRar || !!S.downloadingRar || !S.online;
      dlBtn.textContent = S.downloadingRar ? "⏳ Đang tải…" : "⬇ Tải RAR";
      dlBtn.title = showRar ? ("Tải " + rar.filename + " (" + fmtBytes(rar.size) + ")") : "";
    }
  }

  function setTextBtn(btn, text) {
    if (btn && btn.textContent !== text) btn.textContent = text;
  }

  function setLogWindowOpen(open) {
    S.logOpen = !!open;
    const win = $("#ds-log-window");
    const btn = $("#ds-btn-log-toggle");
    if (win) win.classList.toggle("ds-hidden", !S.logOpen);
    if (btn) btn.classList.toggle("is-active", S.logOpen);
  }

  function renderJobLogs(job) {
    const logEl = $("#ds-log");
    if (!logEl) return;
    const logs = Array.isArray(job.logs) ? job.logs : [];
    const last = logs.length ? logs[logs.length - 1] : null;
    const sig = [logs.length, last ? last.t : "", last ? last.row : "", last ? (last.ok ? "1" : "0") : "", job.status || ""].join("|");
    if (sig === S.jobLogsSig) return;
    S.jobLogsSig = sig;
    const countEl = $("#ds-log-count");
    if (countEl) countEl.textContent = logs.length ? (logs.length + " dòng") : "0 dòng";
    const badgeEl = $("#ds-log-badge");
    if (badgeEl) {
      badgeEl.textContent = String(logs.length);
      badgeEl.classList.toggle("ds-hidden", logs.length === 0);
    }
    if (!logs.length) {
      logEl.innerHTML = '<div class="ds-log-empty">Chưa có nhật ký xử lý.</div>';
      return;
    }
    const stick = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 28;
    const slice = logs.length > 200 ? logs.slice(logs.length - 200) : logs;
    let html = "";
    if (logs.length > 200) html += '<div class="ds-log-empty">… ' + (logs.length - 200) + " dòng cũ hơn được ẩn bớt.</div>";
    slice.forEach(function (entry) {
      const ok = !!entry.ok;
      const status = String(entry.status || "");
      const label = String(entry.label || ("Dòng " + (Number(entry.row) + 1)));
      const detail = String(entry.detail || "");
      html +=
        '<div class="ds-log-row ' + (ok ? "is-ok" : "is-err") + '" title="' + escAttr((status ? status + " • " : "") + fmtClock(entry.t)) + '">' +
          '<span class="ds-log-ico">' + (ok ? "✅" : "❌") + "</span>" +
          '<span class="ds-log-label" title="' + escAttr(label) + '">' + esc(label) + "</span>" +
          '<span class="ds-log-detail" title="' + escAttr(detail) + '">' + esc(detail || (ok ? "Thành công" : "Lỗi")) + "</span>" +
        "</div>";
    });
    logEl.innerHTML = html;
    if (stick) logEl.scrollTop = logEl.scrollHeight;
  }

  function notifyJobFinished(job) {
    const status = String(job.status || "");
    const msg = String(job.message || job.error || "").trim();
    const shortMsg = truncate(msg, 320);
    if (status === "error") {
      toast("error", "Tác vụ gặp lỗi: " + (job.error || shortMsg || "Không xác định"), 9000);
      return;
    }
    if (status === "stopped") {
      toast("warn", shortMsg || "Đã dừng tác vụ hàng loạt.", 8000);
      return;
    }
    if (job.mode === "export") {
      if (job.rar && job.rar.filename) {
        toast("success", shortMsg || "Hoàn tất xuất PNG và đóng gói RAR!", 8000);
      } else if (Number(job.success_count) > 0) {
        toast("warn", shortMsg || "Đã xuất PNG nhưng không tạo được file RAR.", 9000);
      } else {
        toast("warn", shortMsg || "Không có ảnh nào xuất thành công.", 9000);
      }
    } else if (Number(job.error_count) > 0) {
      toast("warn", shortMsg || "Kiểm tra dữ liệu hoàn tất nhưng có bản ghi lỗi/bỏ qua.", 8000);
    } else {
      toast("success", shortMsg || "Kiểm tra dữ liệu hoàn tất!", 7000);
    }
  }

  function schedulePostJobPreview() {
    const epoch = S.workspaceEpoch;
    setTimeout(function () {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      if (!S.online || S.actionPending || isJobActive()) return;
      const snap = S.snapshot;
      if (!snap || !snap.document || !snap.document.opened) return;
      requestPreview(-1, { quiet: true });
    }, 80);
  }

  function updateJob(job) {
    job = job || {};
    if (!S.root || S.view !== "workspace") return;
    const status = String(job.status || "idle");
    const prev = S.prevJobStatus || "";
    if (prev !== status) {
      S.prevJobStatus = status;
      if (status === "paused") {
        S.pauseRequested = false;
        if (prev === "running") {
          toast("info", "Đã tạm dừng tác vụ. Có thể xem trước hoặc sửa chữ rồi bấm “Tiếp tục”.", 4500);
        }
      }
      if (status !== "running" && status !== "paused") {
        S.pauseRequested = false;
        S.stopRequested = false;
      }
      const finishedNow = (prev === "running" || prev === "paused") && (status === "done" || status === "stopped" || status === "error");
      if (finishedNow) {
        notifyJobFinished(job);
        if (status !== "error") schedulePostJobPreview();
      }
    }
    syncStudentsFromJob(job, false);

    const total = Number(job.total) || 0;
    const completed = Number(job.completed) || 0;
    let pctVal = 0;
    if (status === "done") pctVal = 100;
    else if (total > 0) pctVal = clamp(Math.round((completed / total) * 100), 0, 100);

    let label = "Chưa có tác vụ";
    if (status === "running") {
      if (job.packing_rar) label = "Đang nén RAR…";
      else if (job.mode === "export") label = "Đang xuất PNG…";
      else label = "Đang kiểm tra dữ liệu…";
    } else if (status === "paused") label = "Đã tạm dừng";
    else if (status === "stopped") label = "Đã dừng";
    else if (status === "done") label = "Hoàn tất";
    else if (status === "error") label = "Lỗi tác vụ";
    if (total > 0 && status !== "idle") label += " (" + completed + "/" + total + ")";
    setText("#ds-progress-label", label);
    setText("#ds-progress-pct", pctVal + "%");

    const bar = $("#ds-progress-bar");
    if (bar) {
      bar.style.width = pctVal + "%";
      let barCls = "ds-progress-bar";
      if (status === "error" || (status === "done" && job.mode === "export" && !job.rar && Number(job.success_count) > 0)) barCls += " is-error";
      else if (status === "done") barCls += " is-done";
      else if (status === "paused") barCls += " is-paused";
      else if (status === "stopped") barCls += " is-stopped";
      if (bar.className !== barCls) bar.className = barCls;
    }
    setText("#ds-stat-ok", String(Number(job.success_count) || 0));
    setText("#ds-stat-err", String(Number(job.error_count) || 0));
    setText("#ds-stat-done", completed + "/" + total);

    const msgEl = $("#ds-job-msg");
    if (msgEl) {
      let msg = "";
      let msgCls = "ds-job-msg";
      if (status === "error" || job.error) {
        msg = job.error ? ("Lỗi: " + job.error) : (job.message || "Tác vụ gặp lỗi.");
        msgCls += " is-error";
      } else if (status === "idle" && !job.message) {
        msg = "Sẵn sàng nhận lệnh.";
      } else {
        msg = String(job.message || "");
        if (job.rar_error) {
          msgCls += " is-error";
          if (job.rar_error && msg.indexOf(job.rar_error) === -1) {
            msg += (msg ? " " : "") + "Lỗi RAR: " + job.rar_error;
          }
        } else if (status === "stopped" || (status === "done" && job.mode === "export" && !job.rar)) {
          msgCls += " is-warn";
        }
        if (!msg) msg = status === "idle" ? "Sẵn sàng nhận lệnh." : "";
      }
      if (msgEl.className !== msgCls) msgEl.className = msgCls;
      if (msgEl.textContent !== msg) msgEl.textContent = msg;
    }

    renderJobLogs(job);
    updateExportControls();
  }

  async function startBatch(mode) {
    if (S.view !== "workspace" || !S.online) { toast("error", "Chưa kết nối được backend Design."); return; }
    if (S.actionPending) return;
    const reason = batchStartBlockReason();
    if (reason) { toast("warn", reason); return; }
    const payload = { mode: mode };
    payload.auto_shrink_name = false;
    payload.min_font_size = 10.0;
    payload.batch_size = 10;
    if (mode === "export") {
      const ppi = readPpiSelection();
      if (!ppi.ok) { toast("warn", ppi.error); return; }
      payload.ppi = ppi.value;
      payload.rar_filename = getRarName();
      if (ppi.value === 36 || ppi.value === 1200) { /* vẫn hợp lệ */ }
    }
    S.pauseRequested = false;
    S.stopRequested = false;
    setLogWindowOpen(true);
    setBusy("batch");
    try {
      const data = await request("/api/design/batch/start", {
        method: "POST",
        body: payload,
        timeoutMs: 90000
      });
      if (S.view !== "workspace" || !S.root) return;
      S.actionPending = "";
      if (data && data.state) applySnapshot(data.state);
      toast("info", mode === "export" ? "Đã bắt đầu xuất PNG và đóng gói RAR." : "Đã bắt đầu kiểm tra dữ liệu hàng loạt.", 3500);
      kickPoll(80);
    } catch (err) {
      if (S.view !== "workspace" || !S.root) return;
      setBusy("");
      toastApiError(err);
    }
  }

  async function pauseBatch() {
    if (S.view !== "workspace" || !S.online || S.actionPending) return;
    if (jobOf().status !== "running" || S.pauseRequested || S.stopRequested) return;
    S.pauseRequested = true;
    updateExportControls();
    try {
      const data = await request("/api/design/batch/pause", { method: "POST", body: {}, timeoutMs: 30000 });
      if (S.view !== "workspace" || !S.root) return;
      if (data && data.state) applySnapshot(data.state);
      toast("info", "Đã gửi yêu cầu tạm dừng. Tác vụ sẽ dừng sau thao tác Illustrator hiện tại.", 3500);
      kickPoll(60);
    } catch (err) {
      S.pauseRequested = false;
      updateExportControls();
      toastApiError(err);
      kickPoll(100);
    }
  }

  async function resumeBatch() {
    if (S.view !== "workspace" || !S.online || S.actionPending) return;
    if (jobOf().status !== "paused" || S.stopRequested) return;
    S.pauseRequested = false;
    try {
      const data = await request("/api/design/batch/resume", { method: "POST", body: {}, timeoutMs: 30000 });
      if (S.view !== "workspace" || !S.root) return;
      if (data && data.state) applySnapshot(data.state);
      toast("success", "Đã tiếp tục xử lý.", 2500);
      kickPoll(60);
    } catch (err) {
      toastApiError(err);
      kickPoll(100);
    }
  }

  async function stopBatch() {
    if (S.view !== "workspace" || !S.online || S.actionPending) return;
    const st = jobOf().status;
    if ((st !== "running" && st !== "paused") || S.stopRequested) return;
    S.stopRequested = true;
    updateExportControls();
    try {
      const data = await request("/api/design/batch/stop", { method: "POST", body: {}, timeoutMs: 30000 });
      if (S.view !== "workspace" || !S.root) return;
      if (data && data.state) applySnapshot(data.state);
      toast("info", "Đang dừng an toàn và lưu kết quả đã xử lý…", 3500);
      kickPoll(60);
    } catch (err) {
      S.stopRequested = false;
      updateExportControls();
      toastApiError(err);
      kickPoll(100);
    }
  }

  async function downloadRar() {
    if (S.downloadingRar) return;
    if (!S.online) { toast("error", "Chưa kết nối được backend Design."); return; }
    const job = jobOf();
    const rar = job.rar && job.rar.filename ? job.rar : null;
    if (!rar) { toast("warn", "Chưa có file RAR nào được tạo."); return; }
    S.downloadingRar = true;
    updateExportControls();
    try {
      const blob = await requestBlob("/api/design/output/rar", 900000);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = rar.filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 60000);
      toast("success", "Đã tải file " + rar.filename + " (" + fmtBytes(rar.size || blob.size) + ").");
    } catch (err) {
      if (err && err.network) handleOnline(false);
      toastApiError(err);
    } finally {
      S.downloadingRar = false;
      updateExportControls();
    }
  }

  /* ======================= Modal chỉnh sửa chữ ======================= */
  const JUSTIFY_LABELS = {
    LEFT: "Căn trái",
    CENTER: "Căn giữa",
    RIGHT: "Căn phải",
    FULLJUSTIFY: "Căn đều",
    FULLJUSTIFYLASTLINELEFT: "Căn đều (dòng cuối trái)",
    FULLJUSTIFYLASTLINECENTER: "Căn đều (dòng cuối giữa)",
    FULLJUSTIFYLASTLINERIGHT: "Căn đều (dòng cuối phải)"
  };

  function numInput(value) {
    const n = Number(value);
    if (!isFinite(n)) return "0";
    const r = Math.round(n * 10000) / 10000;
    return String(r);
  }

  function focusById(id) {
    const el = document.getElementById(id);
    if (el) {
      try { el.focus(); } catch (e) { /* ignore */ }
    }
  }

  function clearModalError() {
    const el = document.getElementById("ds-modal-error");
    if (el) el.textContent = "";
  }

  function setModalError(msg) {
    const el = document.getElementById("ds-modal-error");
    if (el) el.textContent = String(msg || "");
  }

  function ensureFontsLoaded(force) {
    if (S.fontsLoading) return;
    if (S.fonts !== null && !force) {
      if (S.modalOpen) { rebuildFontSelect(); updateFontStatusUI(); }
      return;
    }
    if (!S.online) {
      S.fontsError = "Chưa kết nối được backend Design.";
      if (S.modalOpen) { rebuildFontSelect(); updateFontStatusUI(); }
      return;
    }
    S.fontsLoading = true;
    S.fontsError = "";
    if (force) S.fonts = null;
    if (S.modalOpen) { rebuildFontSelect(); updateFontStatusUI(); updateModalBusyUI(); }
    const epoch = S.workspaceEpoch;
    (async function () {
      try {
        const data = await request("/api/design/fonts", { timeoutMs: 190000 });
        if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
        S.fontsLoading = false;
        S.fonts = Array.isArray(data.fonts) ? data.fonts.slice() : [];
        S.fontsError = "";
        if (S.modalOpen) { rebuildFontSelect(); updateFontStatusUI(); updateModalBusyUI(); }
        if (data.state) applySnapshot(data.state);
      } catch (err) {
        if (epoch !== S.workspaceEpoch || S.view !== "workspace") return;
        S.fontsLoading = false;
        if (err && err.network) {
          handleOnline(false);
          S.fontsError = "Không kết nối được backend Design.";
        } else {
          S.fontsError = (err && err.message) || "Không tải được danh sách font.";
        }
        if (S.modalOpen) { rebuildFontSelect(); updateFontStatusUI(); updateModalBusyUI(); }
      }
    })();
  }

  function updateFontStatusUI() {
    const el = document.getElementById("ds-font-status");
    if (!el) return;
    if (S.fontsLoading) {
      el.innerHTML =
        '<span class="ds-font-loading"><span class="ds-spinner" style="width:12px;height:12px;border-width:2px;border-color:#cbd5e1;border-top-color:#2563eb;display:inline-block;vertical-align:-2px;margin-right:5px"></span>' +
        "Đang tải danh sách font từ Illustrator… (lần đầu có thể mất vài giây)</span>";
      return;
    }
    if (S.fontsError) {
      el.innerHTML =
        '<span style="color:#b91c1c">Không tải được font: ' + esc(S.fontsError) + "</span> " +
        '<button type="button" class="ds-btn ds-btn-soft ds-btn-xs" data-action="modal-reload-fonts">Thử lại</button>';
      return;
    }
    if (S.fonts === null) {
      el.textContent = "";
      return;
    }
    el.textContent = "Có " + S.fonts.length + " font. Gõ vào ô lọc phía trên để tìm nhanh.";
  }

  function rebuildFontSelect(showAll) {
    const inp = document.getElementById("ds-edit-font");
    const arrow = document.getElementById("ds-font-arrow");
    const dd = document.getElementById("ds-font-dropdown");
    if (!inp || !dd) return;
    inp.disabled = !!S.modalBusy || S.fonts === null;
    if (arrow) arrow.disabled = !!S.modalBusy || S.fonts === null;
    if (S.fonts === null) {
      dd.classList.add("ds-hidden");
      dd.innerHTML = "";
      return;
    }
    const q = showAll ? "" : String(S.modalFontFilter || "").trim().toLowerCase();
    const matched = q
      ? S.fonts.filter(function (n) { return String(n).toLowerCase().indexOf(q) !== -1; })
      : S.fonts.slice();
    if (!S.fontDropdownOpen) {
      dd.classList.add("ds-hidden");
      return;
    }
    dd.classList.remove("ds-hidden");
    if (!matched.length) {
      dd.innerHTML = '<div class="ds-font-empty">Không có font phù hợp với “' + esc(S.modalFontFilter || "") + '”</div>';
      return;
    }
    const cur = S.modalFontValue || "";
    const limit = matched.length > 150 ? 150 : matched.length;
    let html = "";
    for (let i = 0; i < limit; i += 1) {
      const n = String(matched[i]);
      html += '<button type="button" class="ds-font-opt' + (n === cur ? " is-selected" : "") + '" data-action="pick-font" data-font="' + escAttr(n) + '">' + esc(n) + "</button>";
    }
    if (matched.length > limit) {
      html += '<div class="ds-font-empty">… còn ' + (matched.length - limit) + " font nữa, hãy gõ tên để lọc.</div>";
    }
    dd.innerHTML = html;
  }

  function updateModalBusyUI() {
    if (!S.modalOpen) return;
    const saveBtn = document.getElementById("ds-edit-save");
    if (saveBtn) {
      saveBtn.disabled = !!S.modalBusy;
      saveBtn.textContent = S.modalBusy ? "⏳ Đang lưu…" : "💾 Áp dụng & lưu";
    }
    const ids = [
      "ds-edit-contents", "ds-edit-size", "ds-edit-color", "ds-edit-color-hex",
      "ds-edit-justify", "ds-edit-tracking", "ds-edit-left", "ds-edit-top"
    ];
    ids.forEach(function (id) {
      const el = document.getElementById(id);
      if (el) el.disabled = !!S.modalBusy;
    });
    rebuildFontSelect(false);
  }

  function closeModal(force) {
    if (S.modalBusy && !force) return;
    const host = S.root ? $("#ds-modal-host", S.root) : null;
    if (host) host.innerHTML = "";
    S.modalOpen = false;
    S.modalBusy = false;
    S.modalField = null;
    S.modalOrig = null;
    S.modalFontValue = "";
    S.modalFontFilter = "";
    S.modalError = "";
  }

  function openTextEditor(fieldKey) {
    if (S.view !== "workspace" || !S.root) return;
    if (!S.online) { toast("error", "Chưa kết nối được backend Design."); return; }
    if (S.modalOpen) return;
    const snap = S.snapshot;
    if (!snap || !snap.document || !snap.document.opened) { toast("warn", "Chưa có tài liệu Illustrator (.ai)."); return; }
    const job = snap.job || {};
    if (job.status === "running") {
      toast("info", "Vui lòng tạm dừng tác vụ hàng loạt để chỉnh sửa chữ.");
      return;
    }
    const fm = snap.mappings ? snap.mappings[fieldKey] : null;
    const tf = fm && fm.linked ? fm.text_frame : null;
    if (!tf) { toast("warn", "Trường này chưa liên kết với vùng chữ nào."); return; }
    const host = $("#ds-modal-host", S.root);
    if (!host) return;
    const meta = FIELD_META[fieldKey] || { label: fieldKey };

    const origContents = String(tf.contents === null || tf.contents === undefined ? "" : tf.contents);
    const origFont = String(tf.font_name || "");
    const origSize = Number(numInput(Number(tf.font_size) || 12));
    const origColorRgb = Array.isArray(tf.color_rgb) && tf.color_rgb.length === 3
      ? tf.color_rgb.map(function (v) { return Math.max(0, Math.min(255, Math.round(Number(v) || 0))); })
      : hexToRgb(tf.color_hex || "#000000");
    const origColorHex = rgbToHex(origColorRgb).toUpperCase();
    const origJust = String(tf.justification || "LEFT").toUpperCase();
    const origLeft = Number(numInput(Number(tf.left) || 0));
    const origTop = Number(numInput(Number(tf.top) || 0));
    const origTracking = Number(numInput(Number(tf.tracking) || 0));

    S.modalOrig = {
      contents: origContents,
      fontName: origFont,
      fontSize: origSize,
      colorRgb: origColorRgb,
      justification: origJust,
      left: origLeft,
      top: origTop,
      tracking: origTracking
    };
    S.modalField = fieldKey;
    S.modalFontValue = origFont;
    S.modalFontFilter = "";
    S.modalBusy = false;
    S.modalError = "";
    S.modalOpen = true;

    const frameNo = Number(tf.frame_index) >= 0 ? Number(tf.frame_index) + 1 : "?";
    const layerLabel = tf.layer_path || tf.layer_name || "—";
    const baseJust = ["LEFT", "CENTER", "RIGHT", "FULLJUSTIFY"];
    const justList = baseJust.slice();
    if (justList.indexOf(origJust) === -1) justList.unshift(origJust);
    const justOptions = justList.map(function (j) {
      return '<option value="' + escAttr(j) + '"' + (j === origJust ? " selected" : "") + ">" + esc(JUSTIFY_LABELS[j] || j) + "</option>";
    }).join("");
    const summaryLine =
      "Gốc: font <code>" + esc(origFont || "—") + "</code> • cỡ <code>" + esc(numInput(origSize)) + " pt</code> • màu <code>" + esc(origColorHex) +
      "</code> • căn lề <code>" + esc(JUSTIFY_LABELS[origJust] || origJust) + "</code> • X=<code>" + esc(numInput(origLeft)) + "</code>, Y=<code>" + esc(numInput(origTop)) +
      "</code> • tracking <code>" + esc(numInput(origTracking)) + "</code>.";

    host.innerHTML =
      '<div class="ds-modal-backdrop" role="presentation">' +
        '<div class="ds-modal" role="dialog" aria-modal="true" aria-labelledby="ds-modal-title">' +
          '<div class="ds-modal-head">' +
            '<h3 id="ds-modal-title">Chỉnh sửa chữ — ' + esc(meta.label) + "</h3>" +
            '<button type="button" class="ds-modal-close" data-action="modal-cancel" title="Đóng (Esc)" aria-label="Đóng">✕</button>' +
          "</div>" +
          '<form id="ds-edit-form" class="ds-modal-body" autocomplete="off" novalidate>' +
            '<div class="ds-modal-info">Vùng chữ #' + esc(frameNo) + (tf.name ? " • " + esc(tf.name) : "") + " • Layer: " + esc(layerLabel) + "</div>" +
            '<div class="ds-form-group"><label for="ds-edit-contents">Nội dung mẫu</label>' +
              '<textarea id="ds-edit-contents" class="ds-textarea" rows="2" maxlength="2000" spellcheck="false">' + esc(origContents) + "</textarea>" +
              '<div class="ds-field-hint">Nội dung mẫu hiển thị khi xem “Mẫu gốc”; khi xử lý hàng loạt, vùng chữ đã liên kết sẽ được thay bằng dữ liệu sinh viên.</div>' +
            "</div>" +
            '<div class="ds-modal-grid">' +
              '<div class="ds-form-group"><label for="ds-edit-font">Font chữ</label>' +
                '<div class="ds-font-combo" id="ds-font-combo">' +
                  '<input id="ds-edit-font" class="ds-input ds-font-input" type="text" autocomplete="off" placeholder="Nhập tên font…" value="' + escAttr(origFont) + '" />' +
                  '<button type="button" class="ds-font-arrow" id="ds-font-arrow" data-action="toggle-font-dropdown" title="Mở danh sách font" aria-label="Mở danh sách font">⌄</button>' +
                  '<div class="ds-font-dropdown ds-hidden" id="ds-font-dropdown"></div>' +
                "</div>" +
                '<div class="ds-field-hint" id="ds-font-status"></div>' +
              "</div>" +
              '<div class="ds-form-group"><label for="ds-edit-size">Cỡ chữ (pt)</label>' +
                '<input id="ds-edit-size" class="ds-input" type="number" min="1" max="1000" step="0.5" value="' + escAttr(numInput(origSize)) + '" />' +
                '<div class="ds-field-hint">Khoảng hợp lệ: 1 – 1000 pt.</div>' +
              "</div>" +
            "</div>" +
            '<div class="ds-modal-grid-3">' +
              '<div class="ds-form-group"><label for="ds-edit-color">Màu sắc</label>' +
                '<div class="ds-modal-color-row">' +
                  '<input id="ds-edit-color" type="color" value="' + escAttr(origColorHex.toLowerCase()) + '" title="Chọn màu" />' +
                  '<input id="ds-edit-color-hex" class="ds-input" type="text" maxlength="7" spellcheck="false" value="' + escAttr(origColorHex) + '" />' +
                "</div>" +
              "</div>" +
              '<div class="ds-form-group"><label for="ds-edit-justify">Căn lề</label>' +
                '<select id="ds-edit-justify" class="ds-select">' + justOptions + "</select>" +
              "</div>" +
              '<div class="ds-form-group"><label for="ds-edit-tracking">Khoảng cách ký tự</label>' +
                '<input id="ds-edit-tracking" class="ds-input" type="number" min="-1000" max="2000" step="1" value="' + escAttr(numInput(origTracking)) + '" />' +
              "</div>" +
            "</div>" +
            '<div class="ds-modal-grid">' +
              '<div class="ds-form-group"><label for="ds-edit-left">Vị trí X — left (pt)</label>' +
                '<input id="ds-edit-left" class="ds-input" type="number" step="0.5" value="' + escAttr(numInput(origLeft)) + '" />' +
              "</div>" +
              '<div class="ds-form-group"><label for="ds-edit-top">Vị trí Y — top (pt)</label>' +
                '<input id="ds-edit-top" class="ds-input" type="number" step="0.5" value="' + escAttr(numInput(origTop)) + '" />' +
              "</div>" +
            "</div>" +
            '<div class="ds-modal-info">' + summaryLine + " Thay đổi chỉ áp dụng cho tài liệu làm việc trong phiên, không ghi đè file .ai gốc.</div>" +
            '<div class="ds-modal-error" id="ds-modal-error" role="alert"></div>' +
          "</form>" +
          '<div class="ds-modal-foot">' +
            '<button type="button" class="ds-btn ds-btn-soft" data-action="modal-cancel">Hủy</button>' +
            '<button type="submit" form="ds-edit-form" class="ds-btn ds-btn-primary" id="ds-edit-save">💾 Áp dụng &amp; lưu</button>' +
          "</div>" +
        "</div>" +
      "</div>";

    rebuildFontSelect();
    updateFontStatusUI();
    if (S.fonts === null && !S.fontsLoading) ensureFontsLoaded(false);
    setTimeout(function () {
      if (!S.modalOpen) return;
      const ta = document.getElementById("ds-edit-contents");
      if (ta) {
        try {
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        } catch (e) { /* ignore */ }
      }
    }, 30);
  }

  function syncModalColorFromPicker(hex) {
    const clean = String(hex || "").trim().toLowerCase();
    if (!isHexColor(clean)) return;
    const hexEl = document.getElementById("ds-edit-color-hex");
    if (hexEl) hexEl.value = clean.toUpperCase();
    clearModalError();
  }

  function syncModalColorFromHex(value) {
    const raw = String(value || "").trim();
    const clean = raw.charAt(0) === "#" ? raw : (raw ? "#" + raw : "");
    if (!isHexColor(clean)) return false;
    const picker = document.getElementById("ds-edit-color");
    if (picker) picker.value = clean.toLowerCase();
    return true;
  }

  async function saveTextEditor() {
    if (!S.modalOpen || S.modalBusy || !S.modalField || !S.modalOrig) return;
    if (!S.online) { setModalError("Chưa kết nối được backend Design."); return; }
    const orig = S.modalOrig;
    const contentsEl = document.getElementById("ds-edit-contents");
    const fontEl = document.getElementById("ds-edit-font");
    const sizeEl = document.getElementById("ds-edit-size");
    const colorEl = document.getElementById("ds-edit-color");
    const colorHexEl = document.getElementById("ds-edit-color-hex");
    const justEl = document.getElementById("ds-edit-justify");
    const trackEl = document.getElementById("ds-edit-tracking");
    const leftEl = document.getElementById("ds-edit-left");
    const topEl = document.getElementById("ds-edit-top");

    const contents = String(contentsEl ? contentsEl.value : "");
    const fontName = String(fontEl ? fontEl.value : "").trim();
    const sizeRaw = String(sizeEl ? sizeEl.value : "").trim().replace(",", ".");
    const sizeNum = Number(sizeRaw);
    const colorHexRaw = String(colorHexEl ? colorHexEl.value : (colorEl ? colorEl.value : "")).trim();
    const colorHex = colorHexRaw.toLowerCase();
    const justification = String(justEl ? justEl.value : "").trim().toUpperCase();
    const trackRaw = String(trackEl ? trackEl.value : "").trim().replace(",", ".");
    const trackNum = Number(trackRaw);
    const leftRaw = String(leftEl ? leftEl.value : "").trim().replace(",", ".");
    const leftNum = Number(leftRaw);
    const topRaw = String(topEl ? topEl.value : "").trim().replace(",", ".");
    const topNum = Number(topRaw);

    if (!sizeRaw || !isFinite(sizeNum)) { setModalError("Cỡ chữ không hợp lệ. Vui lòng nhập số trong khoảng 1 – 1000 pt."); focusById("ds-edit-size"); return; }
    if (sizeNum < 1 || sizeNum > 1000) { setModalError("Cỡ chữ phải nằm trong khoảng 1 – 1000 pt."); focusById("ds-edit-size"); return; }
    if (!isHexColor(colorHex)) { setModalError("Mã màu phải có dạng #RRGGBB (ví dụ #1d4ed8)."); focusById("ds-edit-color-hex"); return; }
    const allowedJust = ["LEFT", "CENTER", "RIGHT", "FULLJUSTIFY"];
    if (justification !== orig.justification && allowedJust.indexOf(justification) === -1) {
      setModalError("Kiểu căn lề không hợp lệ. Vui lòng chọn Căn trái / giữa / phải / đều.");
      return;
    }
    if (!trackRaw || !isFinite(trackNum)) { setModalError("Khoảng cách ký tự không hợp lệ."); focusById("ds-edit-tracking"); return; }
    if (trackNum < -1000 || trackNum > 2000) { setModalError("Khoảng cách ký tự phải nằm trong khoảng -1000 – 2000."); focusById("ds-edit-tracking"); return; }
    if (!leftRaw || !isFinite(leftNum)) { setModalError("Vị trí X (left) không hợp lệ."); focusById("ds-edit-left"); return; }
    if (!topRaw || !isFinite(topNum)) { setModalError("Vị trí Y (top) không hợp lệ."); focusById("ds-edit-top"); return; }
    if (Math.abs(leftNum) > 100000 || Math.abs(topNum) > 100000) {
      setModalError("Vị trí X/Y phải nằm trong khoảng -100000 – 100000 pt.");
      return;
    }
    if (fontName && fontName !== orig.fontName && S.fonts && S.fonts.indexOf(fontName) === -1) {
      setModalError("Font “" + fontName + "” không có trong danh sách font của Illustrator.");
      return;
    }

    const cleanHex = colorHex;
    const props = {};
    if (contents !== orig.contents) props.contents = contents;
    if (fontName && fontName !== orig.fontName) props.fontName = fontName;
    if (Math.abs(sizeNum - orig.fontSize) > 1e-6) props.fontSize = sizeNum;
    if (cleanHex !== rgbToHex(orig.colorRgb).toLowerCase()) props.colorRgb = hexToRgb(cleanHex);
    if (justification !== orig.justification) props.justification = justification;
    if (Math.abs(leftNum - orig.left) > 1e-6) props.left = leftNum;
    if (Math.abs(topNum - orig.top) > 1e-6) props.top = topNum;
    if (Math.abs(trackNum - orig.tracking) > 1e-6) props.tracking = trackNum;
    if (!Object.keys(props).length) {
      setModalError("Chưa có thay đổi nào để áp dụng.");
      return;
    }

    const fieldKey = S.modalField;
    S.modalBusy = true;
    setModalError("");
    updateModalBusyUI();
    const epoch = S.workspaceEpoch;
    try {
      const data = await request("/api/design/text/update", {
        method: "POST",
        body: { field_key: fieldKey, props: props },
        timeoutMs: 120000
      });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      S.modalBusy = false;
      closeModal(true);
      if (data && data.state) applySnapshot(data.state);
      const label = FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey;
      toast("success", "Đã cập nhật “" + label + "” trên tài liệu.", 3500);
      kickPoll(250);
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      S.modalBusy = false;
      updateModalBusyUI();
      if (err && err.network) {
        handleOnline(false);
        setModalError(err.message || "Không kết nối được backend Design.");
      } else {
        setModalError((err && err.message) || "Không lưu được thay đổi.");
      }
    }
  }

  /* ================== Hành động dữ liệu nguồn & liên kết ================== */
  function revertSourceControls() {
    if (!S.root || S.view !== "workspace" || !S.snapshot) return;
    S.sourceSig = buildSourceSig(S.snapshot);
    renderSourcePanel();
    updateExportControls();
    updatePreviewChrome();
  }

  function applyActionState(data) {
    S.actionPending = "";
    if (data && data.state) applySnapshot(data.state);
    if (S.root && S.view === "workspace" && S.snapshot) {
      S.sourceSig = buildSourceSig(S.snapshot);
      renderSourcePanel();
      renderOverlay();
      updateExportControls();
      updatePreviewChrome();
    }
  }

  function failSourceAction(err) {
    S.actionPending = "";
    if (S.view !== "workspace" || !S.root) return;
    toastApiError(err);
    if (S.snapshot) {
      S.sourceSig = buildSourceSig(S.snapshot);
      renderSourcePanel();
      renderOverlay();
      updateExportControls();
      updatePreviewChrome();
    }
    if (err && err.status === 409) kickPoll(60);
  }

  async function runSourceAction(path, body, busyKind, timeoutMs) {
    const epoch = S.workspaceEpoch;
    setBusy(busyKind);
    try {
      const data = await request(path, {
        method: "POST",
        body: body || {},
        timeoutMs: timeoutMs || 120000
      });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return null;
      return { ok: true, data: data };
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return null;
      return { ok: false, err: err };
    }
  }

  function sourceEditBlockReason() {
    if (!S.online) return "Chưa kết nối được backend Design.";
    if (S.actionPending) return "Đang xử lý một thao tác khác…";
    if (isJobActive()) return "Không thể thay đổi khi tác vụ hàng loạt đang chạy hoặc tạm dừng. Hãy Dừng tác vụ trước.";
    return "";
  }

  async function changeColumn(fieldKey, value) {
    if (!fieldKey) return;
    const block = sourceEditBlockReason();
    if (block) {
      revertSourceControls();
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const res = await runSourceAction(
      "/api/design/mapping/column",
      { field_key: fieldKey, excel_column: String(value || "") },
      "column",
      60000
    );
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      kickPoll(160);
    } else {
      failSourceAction(res.err);
    }
  }

  async function changeSheet(sheetName) {
    const sheet = String(sheetName || "");
    if (!sheet) return;
    const block = sourceEditBlockReason();
    if (block) {
      revertSourceControls();
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const res = await runSourceAction("/api/design/excel/sheet", { sheet_name: sheet }, "sheet", 180000);
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      toast("info", "Đã chọn sheet “" + sheet + "”.", 2600);
      kickPoll(150);
    } else {
      failSourceAction(res.err);
    }
  }

  async function uploadFile(kind, file) {
    if (!file) return;
    if (kind !== "ai" && kind !== "excel") return;
    if (!S.online) {
      toast("error", "Chưa kết nối được backend Design.");
      return;
    }
    if (S.actionPending) return;
    if (isJobActive()) {
      toast("info", "Không thể đổi tệp khi tác vụ hàng loạt đang chạy hoặc tạm dừng. Hãy Dừng tác vụ trước.");
      return;
    }
    const name = String(file.name || "file");
    const lower = name.toLowerCase();
    if (kind === "ai" && lower.slice(-3) !== ".ai") {
      toast("warn", "Vui lòng chọn tệp Adobe Illustrator (.ai).");
      return;
    }
    if (kind === "excel" && lower.slice(-5) !== ".xlsx") {
      toast("warn", "Vui lòng chọn tệp Excel (.xlsx).");
      return;
    }
    if (!file.size) {
      toast("warn", "Tệp rỗng hoặc không hợp lệ.");
      return;
    }
    if (file.size > 80 * 1024 * 1024) {
      toast("warn", "Tệp vượt quá dung lượng cho phép (80 MB).");
      return;
    }
    S.actionPending = kind;
    if (S.root && S.view === "workspace") {
      if (S.snapshot) S.sourceSig = buildSourceSig(S.snapshot);
      renderSourcePanel();
      updateExportControls();
      updatePreviewChrome();
    }
    const epoch = S.workspaceEpoch;
    try {
      const fd = new FormData();
      fd.append("file", file, name);
      const data = await request(kind === "ai" ? "/api/design/ai/open" : "/api/design/excel/open", {
        method: "POST",
        formData: fd,
        timeoutMs: kind === "ai" ? 360000 : 180000
      });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      applyActionState(data);
      if (kind === "ai") toast("success", "Đã nhập tài liệu “" + name + "”.", 3200);
      else toast("success", "Đã nhập Excel “" + name + "”.", 3200);
      kickPoll(180);
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      failSourceAction(err);
    }
  }

  async function resetSession() {
    if (!S.online) {
      toast("error", "Chưa kết nối được backend Design.");
      return;
    }
    if (S.actionPending) return;
    if (isJobActive()) {
      toast("info", "Không thể làm mới khi tác vụ hàng loạt đang chạy hoặc tạm dừng. Hãy Dừng tác vụ trước.");
      return;
    }
    if (typeof window.confirm === "function") {
      const ok = window.confirm(
        "Làm mới toàn bộ phiên Design?\n\n" +
        "Tài liệu .ai đang mở, dữ liệu Excel, liên kết vùng chữ, ảnh xem trước và kết quả xuất trước đó sẽ bị xóa khỏi phiên làm việc (các tệp gốc trên ổ đĩa không bị ảnh hưởng)."
      );
      if (!ok) return;
    }
    const epoch = S.workspaceEpoch;
    setBusy("reset");
    try {
      const data = await request("/api/design/reset", { method: "POST", body: {}, timeoutMs: 120000 });
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      S.activeField = null;
      S.explicitActive = false;
      S.drawMode = "frame";
      S.searchQuery = "";
      const searchEl = $("#ds-student-search");
      if (searchEl) searchEl.value = "";
      S.jobResultsSig = "";
      S.prevJobStatus = "";
      S.jobLogsSig = "";
      applyActionState(data);
      toast("success", "Đã làm mới phiên Design.", 2800);
      kickPoll(200);
    } catch (err) {
      if (epoch !== S.workspaceEpoch || S.view !== "workspace" || !S.root) return;
      failSourceAction(err);
    }
  }

  async function autoDetect() {
    const block = sourceEditBlockReason();
    if (block) {
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const res = await runSourceAction("/api/design/mapping/auto_detect", {}, "detect", 180000);
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      const info = (res.data && res.data.info) || {};
      const applied = Array.isArray(info.applied) ? info.applied : [];
      const ambiguous = Array.isArray(info.ambiguous) ? info.ambiguous : [];
      const msg = String(info.message || "");
      if (applied.length) {
        toast(ambiguous.length ? "warn" : "success", msg || "Đã nhận diện vùng chữ.", 6500);
      } else {
        toast("warn", msg || "Không nhận diện được vùng chữ tự động. Hãy kéo khung thủ công trên ảnh xem trước.", 7000);
      }
      kickPoll(160);
    } else {
      failSourceAction(res.err);
    }
  }

  async function linkFrameToField(fieldKey, frameIndex) {
    if (!fieldKey) return;
    const block = sourceEditBlockReason();
    if (block) {
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const idx = Number(frameIndex);
    if (!isFinite(idx) || Math.floor(idx) !== idx || idx < 0) {
      toast("warn", "Vùng chữ không hợp lệ. Hãy thử lại.");
      return;
    }
    const label = FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey;
    S.activeField = fieldKey;
    S.explicitActive = true;
    S.drawMode = "frame";
    const res = await runSourceAction(
      "/api/design/mapping/link",
      { field_key: fieldKey, frame_index: idx },
      "link",
      60000
    );
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      const warnings = Array.isArray(res.data.warnings) ? res.data.warnings : [];
      if (warnings.length) toast("warn", warnings.join(" "), 8500);
      else toast("success", "Đã liên kết vùng chữ #" + (idx + 1) + " với “" + label + "”.", 3000);
      kickPoll(140);
    } else {
      failSourceAction(res.err);
    }
  }

  async function unlinkFrame(fieldKey) {
    if (!fieldKey) return;
    const block = sourceEditBlockReason();
    if (block) {
      revertSourceControls();
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const label = FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey;
    S.activeField = fieldKey;
    S.explicitActive = true;
    S.drawMode = "frame";
    const res = await runSourceAction("/api/design/mapping/unlink", { field_key: fieldKey }, "unlink", 60000);
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      toast("info", "Đã bỏ liên kết vùng chữ của “" + label + "”.", 3000);
      kickPoll(150);
    } else {
      failSourceAction(res.err);
    }
  }

  async function setAlignment(fieldKey, value) {
    if (!fieldKey) return;
    const block = sourceEditBlockReason();
    if (block) {
      revertSourceControls();
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const res = await runSourceAction(
      "/api/design/mapping/update",
      { field_key: fieldKey, alignment: String(value || "") },
      "align",
      60000
    );
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      kickPoll(160);
    } else {
      failSourceAction(res.err);
    }
  }

  async function applyScanBounds(rect) {
    const fieldKey = S.activeField;
    if (!fieldKey) {
      toast("warn", "Hãy chọn một trường ở cột bên trái trước khi vẽ vùng quét.");
      return;
    }
    const block = sourceEditBlockReason();
    if (block) {
      toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    const bounds = [
      clamp(rect.x0, 0, 1),
      clamp(rect.y0, 0, 1),
      clamp(rect.x1, 0, 1),
      clamp(rect.y1, 0, 1)
    ];
    if (bounds[2] - bounds[0] < 0.002 || bounds[3] - bounds[1] < 0.002) {
      toast("warn", "Khung quét quá nhỏ. Vui lòng kéo khung lớn hơn.");
      return;
    }
    const label = FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey;
    S.drawMode = "frame";
    const res = await runSourceAction(
      "/api/design/mapping/update",
      { field_key: fieldKey, scan_bounds: bounds },
      "scan",
      60000
    );
    if (!res) return;
    if (res.ok) {
      S.activeField = fieldKey;
      applyActionState(res.data);
      toast("success", "Đã đặt vùng quét cho “" + label + "”.", 3000);
      kickPoll(160);
    } else {
      failSourceAction(res.err);
    }
  }

  async function clearScanBounds(fieldKey) {
    if (!fieldKey) return;
    const block = sourceEditBlockReason();
    if (block) {
      revertSourceControls();
      if (!S.actionPending) toast(isJobActive() || !S.online ? "info" : "warn", block);
      return;
    }
    S.drawMode = "frame";
    const res = await runSourceAction(
      "/api/design/mapping/update",
      { field_key: fieldKey, scan_bounds: null },
      "scan",
      60000
    );
    if (!res) return;
    if (res.ok) {
      applyActionState(res.data);
      const label = FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey;
      toast("info", "Đã xóa vùng quét của “" + label + "”.", 2800);
      kickPoll(160);
    } else {
      failSourceAction(res.err);
    }
  }

  /* ======================== Gắn sự kiện DOM ======================== */
  function attachCommonHandlers(root) {
    if (!root || root.dataset.dsBound === "1") return;
    root.dataset.dsBound = "1";

    root.addEventListener("click", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.classList && t.classList.contains("ds-modal-backdrop")) {
        if (S.modalOpen && !S.modalBusy) closeModal();
        return;
      }
      if (S.modalOpen && !t.closest(".ds-modal")) return;

      if (S.view === "workspace") {
        const studentRow = t.closest("#ds-student-tbody tr.ds-student-row");
        if (studentRow) {
          studentRowClicked(studentRow.dataset.rowIndex);
          return;
        }
      }

      if (S.view === "workspace" && !t.closest("label, input")) {
        const dropZone = t.closest(".ds-drop");
        if (dropZone) {
          const kind = dropZone.dataset.kind || "";
          const inp = $("#" + (kind === "ai" ? "ds-ai-input" : "ds-excel-input"), root);
          if (inp && !inp.disabled) {
            inp.click();
          } else if (inp && inp.disabled && !S.actionPending) {
            toast("info", isJobActive()
              ? "Không thể đổi tệp khi tác vụ hàng loạt đang chạy hoặc tạm dừng."
              : "Đang xử lý thao tác khác, vui lòng chờ hoàn tất.");
          }
          return;
        }
      }

      if (S.modalOpen && !t.closest("#ds-font-combo") && S.fontDropdownOpen) {
        S.fontDropdownOpen = false;
        const dd = document.getElementById("ds-font-dropdown");
        if (dd) dd.classList.add("ds-hidden");
      }

      const actionEl = t.closest("[data-action]");
      if (!actionEl || !root.contains(actionEl)) return;
      const action = actionEl.dataset.action || "";

      if (action === "select-field") {
        if (t.closest("select, button, input, textarea, label, a")) return;
        if (!S.snapshot || !S.snapshot.document || !S.snapshot.document.opened) return;
        if (S.actionPending) return;
        const clickedKey = actionEl.dataset.field || null;
        if (S.activeField === clickedKey) {
          S.drawMode = "frame";
          setActiveField(null, false);
        } else {
          setActiveField(clickedKey, true);
        }
        return;
      }
      if (actionEl.disabled) return;

      switch (action) {
        case "picker-confirm":
          confirmPicker();
          break;
        case "pick-history": {
          const inp = $("#ds-picker-name", root);
          if (inp) {
            inp.value = actionEl.dataset.name || "";
            const err = $("#ds-picker-error", root);
            if (err) err.textContent = "";
            inp.focus();
          }
          break;
        }
        case "delete-history":
          openDeleteHistoryModal(actionEl.dataset.name || "");
          break;
        case "confirm-delete-history":
          removeDesignFromHistory(actionEl.dataset.name || "");
          break;
        case "toggle-log":
          setLogWindowOpen(!S.logOpen);
          break;
        case "set-align": {
          const fk = actionEl.dataset.field || "";
          const al = actionEl.dataset.align || "";
          if (fk && al) {
            const curFm = S.snapshot && S.snapshot.mappings ? S.snapshot.mappings[fk] : null;
            const curAl = curFm ? String(curFm.alignment || "").toUpperCase() : "";
            setAlignment(fk, curAl === al ? "" : al);
          }
          break;
        }
        case "reconnect":
          reconnectWorkspace();
          break;
        case "change-design": {
          const job = jobOf();
          if ((job.status === "running" || job.status === "paused") && typeof window.confirm === "function") {
            const ok = window.confirm(
              "Tác vụ hàng loạt đang " + (job.status === "paused" ? "tạm dừng" : "chạy") +
              " trên backend. Quay lại màn hình nhập tên Design?\n\nTác vụ vẫn tiếp tục trên máy chủ nhưng bạn sẽ không theo dõi tiến trình cho đến khi quay lại."
            );
            if (!ok) break;
          }
          mountPicker(S.ws || document.getElementById("main-workspace"));
          break;
        }
        case "reset-session":
          resetSession();
          break;
        case "auto-detect":
          autoDetect();
          break;
        case "edit-text":
          openTextEditor(actionEl.dataset.field || "");
          break;
        case "draw-scan": {
          const fieldKey = actionEl.dataset.field || "";
          if (!fieldKey || !S.snapshot || !S.snapshot.document || !S.snapshot.document.opened) {
            toast("warn", "Hãy nhập tài liệu .ai trước.");
            break;
          }
          if (isJobActive()) {
            toast("info", "Tác vụ đang chạy hoặc tạm dừng — chưa thể vẽ vùng quét.");
            break;
          }
          if (S.actionPending) break;
          const fm = S.snapshot.mappings ? S.snapshot.mappings[fieldKey] : null;
          if (!(fm && fm.linked)) {
            toast("warn", "Hãy liên kết vùng chữ cho trường này trước khi vẽ vùng quét.");
            break;
          }
          S.activeField = fieldKey;
          S.explicitActive = true;
          S.drawMode = "scan";
          S.sourceSig = buildSourceSig(S.snapshot);
          renderSourcePanel();
          renderOverlay();
          updatePreviewChrome();
          toast("info", "Kéo khung trên ảnh xem trước để đặt vùng quét cho “" + (FIELD_META[fieldKey] ? FIELD_META[fieldKey].label : fieldKey) + "”.", 3200);
          break;
        }
        case "clear-scan":
          clearScanBounds(actionEl.dataset.field || "");
          break;
        case "unlink-frame":
          unlinkFrame(actionEl.dataset.field || "");
          break;
        case "preview-placeholder":
        case "preview-reload":
        case "preview-prev":
        case "preview-next":
          handlePreviewAction(action);
          break;
        case "start-upload":
          startBatch("upload");
          break;
        case "start-export":
          startBatch("export");
          break;
        case "pause-batch":
          pauseBatch();
          break;
        case "resume-batch":
          resumeBatch();
          break;
        case "stop-batch":
          stopBatch();
          break;
        case "download-rar":
          downloadRar();
          break;
        case "toggle-overlay":
          S.showOverlay = !S.showOverlay;
          if (S.snapshot) {
            S.sourceSig = buildSourceSig(S.snapshot);
            renderSourcePanel();
            renderOverlay();
          }
          break;
        case "toggle-font-dropdown":
          S.fontDropdownOpen = !S.fontDropdownOpen;
          rebuildFontSelect(true);
          break;
        case "pick-font": {
          const picked = actionEl.dataset.font || "";
          S.modalFontValue = picked;
          S.modalFontFilter = picked;
          S.fontDropdownOpen = false;
          const inp = document.getElementById("ds-edit-font");
          if (inp) inp.value = picked;
          rebuildFontSelect(false);
          clearModalError();
          break;
        }
        case "modal-cancel":
          closeModal();
          break;
        case "modal-reload-fonts":
          ensureFontsLoaded(true);
          break;
        default:
          break;
      }
    });

    root.addEventListener("change", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.matches('select[data-change="column"]')) {
        changeColumn(t.dataset.field || "", t.value);
      } else if (t.matches('select[data-change="sheet"]')) {
        changeSheet(t.value);
      } else if (t.matches('select[data-change="alignment"]')) {
        setAlignment(t.dataset.field || "", t.value);
      } else if (t.matches('select[data-change="ppi"]')) {
        onPpiSelectChange(t.value);
      } else if (t.id === "ds-ai-input" || t.id === "ds-excel-input") {
        const kind = t.id === "ds-ai-input" ? "ai" : "excel";
        const file = t.files && t.files.length ? t.files[0] : null;
        try { t.value = ""; } catch (err) { /* ignore */ }
        if (file) uploadFile(kind, file);
      } else if (t.id === "ds-edit-color") {
        syncModalColorFromPicker(t.value);
      } else if (t.id === "ds-auto-shrink") {
        storageSet("ddtk_design_autoshrink", t.checked ? "1" : "0");
      } else if (t.id === "ds-rar-name") {
        onRarNameChange();
      } else if (t.id === "ds-ppi-custom") {
        onPpiCustomChange();
      } else if (t.id === "ds-student-search") {
        if (S.searchDebounce) {
          clearTimeout(S.searchDebounce);
          S.searchDebounce = null;
        }
        S.searchQuery = t.value || "";
        renderStudentTable();
        highlightCurrentStudentRow();
      }
    });

    root.addEventListener("input", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.id === "ds-student-search") {
        if (S.searchDebounce) clearTimeout(S.searchDebounce);
        const val = t.value || "";
        S.searchDebounce = setTimeout(function () {
          S.searchDebounce = null;
          if (S.view !== "workspace" || !S.root) return;
          S.searchQuery = val;
          renderStudentTable();
          highlightCurrentStudentRow();
        }, 140);
      } else if (t.id === "ds-rar-name") {
        storageSet("ddtk_design_rar", String(t.value || ""));
      } else if (t.id === "ds-ppi-custom") {
        onPpiCustomChange();
      } else if (t.id === "ds-edit-font") {
        S.modalFontFilter = String(t.value || "");
        S.modalFontValue = String(t.value || "");
        S.fontDropdownOpen = true;
        rebuildFontSelect(false);
      } else if (t.id === "ds-edit-color-hex") {
        syncModalColorFromHex(t.value);
        clearModalError();
      } else if (t.id === "ds-edit-color") {
        syncModalColorFromPicker(t.value);
      }
    });

    root.addEventListener("keydown", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (S.modalOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          if (!S.modalBusy) closeModal();
          return;
        }
        if (e.key === "Enter" && t.id === "ds-font-filter") {
          e.preventDefault();
          return;
        }
        return;
      }
      if (S.view === "picker") {
        if (e.key === "Enter" && t.id === "ds-picker-name") {
          e.preventDefault();
          confirmPicker();
        }
        return;
      }
      if (e.key === "Escape" && S.drawMode === "scan") {
        S.drawMode = "frame";
        if (S.snapshot) {
          S.sourceSig = buildSourceSig(S.snapshot);
          renderSourcePanel();
          renderOverlay();
          updatePreviewChrome();
        }
        return;
      }
      if ((e.key === "Enter" || e.key === " ") && t.matches && t.matches('[data-action="select-field"]')) {
        e.preventDefault();
        if (!S.actionPending && S.snapshot && S.snapshot.document && S.snapshot.document.opened) {
          setActiveField(t.dataset.field || null, true);
        }
      }
    });

    root.addEventListener("submit", function (e) {
      if (e.target && e.target.id === "ds-edit-form") {
        e.preventDefault();
        saveTextEditor();
      }
    });

    root.addEventListener("pointerdown", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (e.button === 1 && S.view === "workspace" && t.closest("#ds-stage")) {
        const stage = $("#ds-stage");
        if (!stage) return;
        e.preventDefault();
        S.pan = {
          sx: e.clientX,
          sy: e.clientY,
          sl: stage.scrollLeft,
          st: stage.scrollTop
        };
        stage.classList.add("is-panning");
        const onPanMove = function (ev) {
          if (!S.pan) return;
          stage.scrollLeft = S.pan.sl - (ev.clientX - S.pan.sx);
          stage.scrollTop = S.pan.st - (ev.clientY - S.pan.sy);
        };
        const onPanUp = function () {
          S.pan = null;
          stage.classList.remove("is-panning");
          window.removeEventListener("pointermove", onPanMove);
          window.removeEventListener("pointerup", onPanUp);
          window.removeEventListener("pointercancel", onPanUp);
        };
        window.addEventListener("pointermove", onPanMove);
        window.addEventListener("pointerup", onPanUp);
        window.addEventListener("pointercancel", onPanUp);
        return;
      }
      if (t.closest("#ds-canvas")) handleStagePointerDown(e);
    });

    root.addEventListener("dblclick", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.closest("#ds-canvas")) handleStageDblClick(e);
    });

    root.addEventListener("wheel", function (e) {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (S.view !== "workspace" || !t.closest("#ds-stage")) return;
      const stage = $("#ds-stage");
      const canvas = $("#ds-canvas");
      if (!stage || !canvas || canvas.classList.contains("ds-hidden")) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
      const prevZoom = Number(S.previewZoom) || 1;
      const nextZoom = clamp(prevZoom * factor, 0.5, 5);
      if (Math.abs(nextZoom - prevZoom) < 0.001) return;

      const sRect = stage.getBoundingClientRect();
      const cRect = canvas.getBoundingClientRect();
      const relX = (e.clientX - cRect.left) / Math.max(1, cRect.width);
      const relY = (e.clientY - cRect.top) / Math.max(1, cRect.height);
      const mouseXInStage = e.clientX - sRect.left;
      const mouseYInStage = e.clientY - sRect.top;

      S.previewZoom = nextZoom;
      fitCanvas();

      const targetX = relX * canvas.clientWidth;
      const targetY = relY * canvas.clientHeight;
      stage.scrollLeft = Math.max(0, canvas.offsetLeft + targetX - mouseXInStage);
      stage.scrollTop = Math.max(0, canvas.offsetTop + targetY - mouseYInStage);
    }, { passive: false });

    root.addEventListener("dragover", function (e) {
      const dt = e.dataTransfer;
      if (!dt) return;
      let hasFiles = false;
      try {
        const types = dt.types ? Array.prototype.slice.call(dt.types) : [];
        hasFiles = types.indexOf("Files") !== -1;
      } catch (err) { hasFiles = false; }
      if (!hasFiles) return;
      e.preventDefault();
      try { dt.dropEffect = "copy"; } catch (err) { /* ignore */ }
      const t = e.target instanceof Element ? e.target : null;
      const zone = t ? t.closest(".ds-drop") : null;
      $all(".ds-drop.dragover", root).forEach(function (el) {
        if (el !== zone) el.classList.remove("dragover");
      });
      if (zone && S.view === "workspace" && S.online && !S.actionPending && !isJobActive()) {
        zone.classList.add("dragover");
      }
    });

    root.addEventListener("dragleave", function (e) {
      const t = e.target instanceof Element ? e.target : null;
      const zone = t ? t.closest(".ds-drop") : null;
      if (zone) zone.classList.remove("dragover");
      if (!e.relatedTarget || !root.contains(e.relatedTarget)) {
        $all(".ds-drop.dragover", root).forEach(function (el) { el.classList.remove("dragover"); });
      }
    });

    root.addEventListener("drop", function (e) {
      const dt = e.dataTransfer;
      if (!dt) return;
      const files = dt.files;
      if (!files || !files.length) return;
      e.preventDefault();
      const t = e.target instanceof Element ? e.target : null;
      const zone = t ? t.closest(".ds-drop") : null;
      $all(".ds-drop.dragover", root).forEach(function (el) { el.classList.remove("dragover"); });
      if (S.view !== "workspace") return;
      const file = files[0];
      let kind = zone && zone.dataset.kind ? zone.dataset.kind : "";
      if (kind !== "ai" && kind !== "excel") {
        const lower = String(file.name || "").toLowerCase();
        if (lower.slice(-3) === ".ai") kind = "ai";
        else if (lower.slice(-5) === ".xlsx") kind = "excel";
      }
      if (kind === "ai" || kind === "excel") {
        uploadFile(kind, file);
      } else {
        toast("warn", "Chỉ hỗ trợ kéo thả tệp .ai hoặc .xlsx.");
      }
    });
  }

  /* ====================== Xuất giao diện cho website ====================== */
  function mount(wsArg) {
    const ws = wsArg || document.getElementById("main-workspace");
    if (!ws) return;
    if (S.root && S.ws === ws && S.root.isConnected && ws.contains(S.root)) {
      if (S.view === "workspace") fitCanvas();
      return;
    }
    if (S.view === "workspace") {
      S.ws = ws;
      S.previewGen = -1;
      S.previewTokenLoaded = "";
      S.previewLoading = false;
      S.imageLoading = false;
      S.imageNatural = { w: 0, h: 0 };
      S.currentPreview = null;
      S.jobLogsSig = "";
      S.modalOpen = false;
      S.modalBusy = false;
      S.pendingPreviewRow = null;
      S.previewRequestId += 1;
      renderWorkspace(ws);
      startWorkspaceSession();
    } else {
      mountPicker(ws);
    }
  }

  loadPrefs();

  window.DesignStudio = {
    mount: mount,
    showPicker: showPicker,
    deactivate: deactivate
  };
})();
