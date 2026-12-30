/* =====================================================================
   DESIGN STUDIO — Web Canvas Certificate Batch Generator (DiemdanhTKT)
   Chạy hoàn toàn trên trình duyệt bằng HTML5 Canvas + SheetJS (XLSX) + JSZip.
   Không cần Adobe Illustrator, không cần backend Python hay file .bat.
   ===================================================================== */
(function () {
  "use strict";

  if (window.DesignStudio) return;

  const LAYOUT_STORAGE_KEY = "ddtk_design_canvas_layout_v1";
  const FIELD_ORDER = ["name", "mssv", "lop"];
  const FIELD_META = {
    name: { label: "Họ và tên", short: "Họ tên", color: "#2563eb", sample: "Nguyễn Văn An" },
    mssv: { label: "MSSV", short: "MSSV", color: "#059669", sample: "2180601234" },
    lop: { label: "Lớp", short: "Lớp", color: "#d97706", sample: "21DTHA1" }
  };

  const DEFAULT_FONTS = [
    "Segoe UI",
    "Arial",
    "Times New Roman",
    "Georgia",
    "Tahoma",
    "Verdana",
    "Trebuchet MS",
    "Courier New",
    "Impact"
  ];

  function createDefaultFields() {
    return {
      name: {
        enabled: true,
        xPct: 50,
        yPct: 48,
        fontSize: 64,
        maxWidthPct: 75,
        autoFit: true,
        fontFamily: "Times New Roman",
        bold: true,
        italic: false,
        transform: "upper",
        align: "center",
        color: "#1e3a8a"
      },
      mssv: {
        enabled: true,
        xPct: 50,
        yPct: 56,
        fontSize: 36,
        maxWidthPct: 60,
        autoFit: true,
        fontFamily: "Segoe UI",
        bold: true,
        italic: false,
        transform: "upper",
        align: "center",
        color: "#1f2937"
      },
      lop: {
        enabled: true,
        xPct: 50,
        yPct: 62,
        fontSize: 34,
        maxWidthPct: 60,
        autoFit: true,
        fontFamily: "Segoe UI",
        bold: false,
        italic: false,
        transform: "upper",
        align: "center",
        color: "#374151"
      }
    };
  }

  const S = {
    ws: null,
    activeField: "name",
    templateImg: null,
    templateName: "",
    templateWidth: 0,
    templateHeight: 0,
    fields: createDefaultFields(),
    customFonts: [],
    excelHeaders: [],
    excelRows: [],
    excelFileName: "",
    colMap: { name: "", mssv: "", lop: "" },
    students: [],
    previewIndex: 0,
    showGuides: true,
    draggingField: null,
    dragOffsetX: 0,
    dragOffsetY: 0,
    isExporting: false,
    toastTimer: null
  };

  function loadSavedLayout() {
    try {
      const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      const defaults = createDefaultFields();
      FIELD_ORDER.forEach((key) => {
        if (parsed[key] && typeof parsed[key] === "object") {
          S.fields[key] = { ...defaults[key], ...parsed[key] };
        }
      });
    } catch (_) {
      // Bỏ qua nếu localStorage lỗi
    }
  }

  function saveLayout() {
    try {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(S.fields));
    } catch (_) {
      // Bỏ qua nếu localStorage đầy
    }
  }

  loadSavedLayout();

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normalizeHeader(h) {
    return String(h || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  }

  function safeFilename(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
  }

  function toTitleCase(str) {
    return String(str || "")
      .toLowerCase()
      .replace(/(^|\s)\S/g, (ch) => ch.toUpperCase());
  }

  function formatFieldText(raw, transform) {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    if (transform === "upper") return text.toUpperCase();
    if (transform === "title") return toTitleCase(text);
    return text;
  }

  function showToast(msg, type = "info") {
    let el = document.getElementById("ds-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "ds-toast";
      el.className = "ds-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = "ds-toast show" + (type === "success" ? " success" : type === "error" ? " error" : "");
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => {
      el.classList.remove("show");
    }, 3000);
  }

  function getActiveStudent() {
    if (S.students.length > 0) {
      const idx = Math.max(0, Math.min(S.previewIndex, S.students.length - 1));
      return S.students[idx];
    }
    return {
      name: FIELD_META.name.sample,
      mssv: FIELD_META.mssv.sample,
      lop: FIELD_META.lop.sample,
      selected: true
    };
  }

  function detectColumns(headers) {
    const map = { name: "", mssv: "", lop: "" };
    headers.forEach((h) => {
      const norm = normalizeHeader(h);
      if (!map.name && (norm.includes("hoten") || norm === "ten" || norm === "name" || norm === "fullname")) {
        map.name = h;
      } else if (!map.mssv && (norm.includes("mssv") || norm.includes("masv") || norm.includes("masinhvien") || norm === "id")) {
        map.mssv = h;
      } else if (!map.lop && (norm === "lop" || norm.includes("malop") || norm === "class")) {
        map.lop = h;
      }
    });
    if (!map.name && headers[0]) map.name = headers[0];
    if (!map.mssv && headers[1]) map.mssv = headers[1];
    if (!map.lop && headers[2]) map.lop = headers[2];
    return map;
  }

  function rebuildStudentsFromExcel() {
    S.students = S.excelRows
      .map((row) => ({
        name: S.colMap.name ? String(row[S.colMap.name] ?? "").trim() : "",
        mssv: S.colMap.mssv ? String(row[S.colMap.mssv] ?? "").trim() : "",
        lop: S.colMap.lop ? String(row[S.colMap.lop] ?? "").trim() : "",
        selected: true
      }))
      .filter((st) => st.name || st.mssv || st.lop);
    S.previewIndex = 0;
  }

  function handleTemplateFile(file) {
    if (!file) return;
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|svg)$/i.test(file.name)) {
      showToast("Vui lòng chọn tệp ảnh (.png, .jpg, .webp, .svg).", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        S.templateImg = img;
        S.templateName = file.name;
        S.templateWidth = img.naturalWidth || img.width || 1920;
        S.templateHeight = img.naturalHeight || img.height || 1357;
        render();
        showToast("Đã nạp ảnh mẫu (" + S.templateWidth + "×" + S.templateHeight + "px).", "success");
      };
      img.onerror = () => {
        showToast("Không đọc được tệp ảnh này.", "error");
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function createBlankTemplate() {
    const off = document.createElement("canvas");
    off.width = 1920;
    off.height = 1357;
    const ctx = off.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.strokeStyle = "#1e3a8a";
    ctx.lineWidth = 24;
    ctx.strokeRect(48, 48, off.width - 96, off.height - 96);
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = 6;
    ctx.strokeRect(76, 76, off.width - 152, off.height - 152);
    ctx.fillStyle = "#1e3a8a";
    ctx.font = "bold 64px 'Times New Roman', serif";
    ctx.textAlign = "center";
    ctx.fillText("GIẤY CHỨNG NHẬN", off.width / 2, 320);
    ctx.fillStyle = "#4b5563";
    ctx.font = "32px 'Segoe UI', sans-serif";
    ctx.fillText("Trân trọng trao tặng sinh viên", off.width / 2, 430);

    const img = new Image();
    img.onload = () => {
      S.templateImg = img;
      S.templateName = "Mau_Trang_1920x1357.png";
      S.templateWidth = 1920;
      S.templateHeight = 1357;
      render();
      showToast("Đã tạo khung mẫu trắng 1920×1357px.", "success");
    };
    img.src = off.toDataURL("image/png");
  }

  function handleExcelFile(file) {
    if (!file) return;
    if (!window.XLSX) {
      showToast("Chưa tải được thư viện XLSX. Kiểm tra kết nối mạng.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target.result);
        const wb = window.XLSX.read(data, { type: "array" });
        const firstSheet = wb.SheetNames[0];
        if (!firstSheet) {
          showToast("File Excel không có sheet nào.", "error");
          return;
        }
        const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[firstSheet], { defval: "" });
        if (!rows.length) {
          showToast("Sheet đầu tiên không có dữ liệu.", "error");
          return;
        }
        const headers = Object.keys(rows[0]);
        S.excelHeaders = headers;
        S.excelRows = rows;
        S.excelFileName = file.name;
        S.colMap = detectColumns(headers);
        rebuildStudentsFromExcel();
        render();
        showToast("Đã nạp " + S.students.length + " sinh viên từ Excel.", "success");
      } catch (err) {
        console.error("Excel parse error:", err);
        showToast("Không đọc được file Excel.", "error");
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function handleCustomFontFile(file) {
    if (!file) return;
    const fontName = file.name.replace(/\.(ttf|otf|woff2?)$/i, "").replace(/[^a-zA-Z0-9 _-]/g, "") || "CustomFont";
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const face = new FontFace(fontName, reader.result);
        await face.load();
        document.fonts.add(face);
        if (!S.customFonts.includes(fontName)) {
          S.customFonts.push(fontName);
        }
        S.fields[S.activeField].fontFamily = fontName;
        saveLayout();
        render();
        showToast("Đã nạp phông chữ \"" + fontName + "\".", "success");
      } catch (err) {
        console.error("Font load error:", err);
        showToast("Không nạp được tệp phông chữ này.", "error");
      }
    };
    reader.readAsArrayBuffer(file);
  }

  function buildFontString(cfg, sizePx) {
    const parts = [];
    if (cfg.italic) parts.push("italic");
    if (cfg.bold) parts.push("bold");
    parts.push(sizePx + "px");
    parts.push('"' + String(cfg.fontFamily || "Segoe UI").replace(/"/g, "") + '"');
    return parts.join(" ");
  }

  function computeFittedFontSize(ctx, cfg, text, canvasW) {
    let size = Math.max(8, Number(cfg.fontSize) || 36);
    if (!cfg.autoFit) return size;
    const maxW = Math.max(40, ((Number(cfg.maxWidthPct) || 75) / 100) * canvasW);
    ctx.font = buildFontString(cfg, size);
    let measured = ctx.measureText(text).width;
    while (measured > maxW && size > 10) {
      size -= 2;
      ctx.font = buildFontString(cfg, size);
      measured = ctx.measureText(text).width;
    }
    return size;
  }

  function getFieldDrawBox(ctx, key, cfg, student, canvasW, canvasH) {
    const raw = student[key] || FIELD_META[key].sample;
    const text = formatFieldText(raw, cfg.transform);
    const size = computeFittedFontSize(ctx, cfg, text, canvasW);
    ctx.font = buildFontString(cfg, size);
    const width = Math.max(40, ctx.measureText(text).width);
    const height = size * 1.15;
    const x = (cfg.xPct / 100) * canvasW;
    const y = (cfg.yPct / 100) * canvasH;
    let left = x;
    if (cfg.align === "center") left = x - width / 2;
    else if (cfg.align === "right") left = x - width;
    const top = y - height / 2;
    return { text, size, x, y, left, top, width, height };
  }

  function drawCertificateOnCanvas(canvas, student, includeGuides) {
    if (!canvas || !S.templateImg) return;
    const w = S.templateWidth;
    const h = S.templateHeight;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(S.templateImg, 0, 0, w, h);

    FIELD_ORDER.forEach((key) => {
      const cfg = S.fields[key];
      if (!cfg.enabled) return;
      const box = getFieldDrawBox(ctx, key, cfg, student, w, h);
      if (!box.text) return;

      ctx.save();
      ctx.font = buildFontString(cfg, box.size);
      ctx.fillStyle = cfg.color || "#111827";
      ctx.textAlign = cfg.align || "center";
      ctx.textBaseline = "middle";
      ctx.fillText(box.text, box.x, box.y);

      if (includeGuides && S.showGuides) {
        const pad = Math.max(8, Math.round(w * 0.006));
        const isActive = S.activeField === key;
        ctx.strokeStyle = FIELD_META[key].color;
        ctx.lineWidth = isActive ? Math.max(3, w * 0.0025) : Math.max(1.5, w * 0.0012);
        if (!isActive) ctx.setLineDash([8, 6]);
        ctx.strokeRect(box.left - pad, box.top - pad, box.width + pad * 2, box.height + pad * 2);

        if (isActive) {
          ctx.setLineDash([]);
          ctx.fillStyle = FIELD_META[key].color;
          ctx.font = "bold " + Math.max(18, Math.round(w * 0.012)) + "px 'Segoe UI', sans-serif";
          ctx.textAlign = "left";
          ctx.textBaseline = "bottom";
          ctx.fillText(FIELD_META[key].short, box.left - pad, box.top - pad - 4);
        }
      }
      ctx.restore();
    });
  }

  function redrawPreview() {
    const canvas = document.getElementById("ds-preview-canvas");
    if (!canvas || !S.templateImg) return;
    drawCertificateOnCanvas(canvas, getActiveStudent(), true);
  }

  function canvasPointFromEvent(canvas, clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY
    };
  }

  function hitTestField(canvas, pt) {
    const ctx = canvas.getContext("2d");
    const student = getActiveStudent();
    const pad = Math.max(16, Math.round(canvas.width * 0.012));
    for (let i = FIELD_ORDER.length - 1; i >= 0; i--) {
      const key = FIELD_ORDER[i];
      const cfg = S.fields[key];
      if (!cfg.enabled) continue;
      const box = getFieldDrawBox(ctx, key, cfg, student, canvas.width, canvas.height);
      if (
        pt.x >= box.left - pad &&
        pt.x <= box.left + box.width + pad &&
        pt.y >= box.top - pad &&
        pt.y <= box.top + box.height + pad
      ) {
        return { key, box };
      }
    }
    return null;
  }

  function bindCanvasDrag(canvas) {
    if (!canvas) return;
    canvas.addEventListener("pointerdown", (e) => {
      if (!S.templateImg) return;
      const pt = canvasPointFromEvent(canvas, e.clientX, e.clientY);
      const hit = hitTestField(canvas, pt);
      if (!hit) return;
      S.activeField = hit.key;
      S.draggingField = hit.key;
      S.dragOffsetX = pt.x - hit.box.x;
      S.dragOffsetY = pt.y - hit.box.y;
      canvas.setPointerCapture(e.pointerId);
      syncFieldControlsUI();
      redrawPreview();
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!S.draggingField || !S.templateImg) return;
      const pt = canvasPointFromEvent(canvas, e.clientX, e.clientY);
      const cfg = S.fields[S.draggingField];
      const nx = Math.max(0, Math.min(100, ((pt.x - S.dragOffsetX) / canvas.width) * 100));
      const ny = Math.max(0, Math.min(100, ((pt.y - S.dragOffsetY) / canvas.height) * 100));
      cfg.xPct = Math.round(nx * 10) / 10;
      cfg.yPct = Math.round(ny * 10) / 10;
      const xInput = document.getElementById("ds-input-x");
      const yInput = document.getElementById("ds-input-y");
      if (xInput) xInput.value = cfg.xPct;
      if (yInput) yInput.value = cfg.yPct;
      redrawPreview();
    });

    const endDrag = () => {
      if (S.draggingField) {
        S.draggingField = null;
        saveLayout();
      }
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
  }

  function syncFieldControlsUI() {
    document.querySelectorAll(".ds-field-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.field === S.activeField);
    });
    const cfg = S.fields[S.activeField];
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val;
    };
    const setChecked = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.checked = !!val;
    };
    setChecked("ds-input-enabled", cfg.enabled);
    setVal("ds-input-x", cfg.xPct);
    setVal("ds-input-y", cfg.yPct);
    setVal("ds-input-size", cfg.fontSize);
    setVal("ds-input-maxw", cfg.maxWidthPct);
    setChecked("ds-input-autofit", cfg.autoFit);
    setVal("ds-input-font", cfg.fontFamily);
    setVal("ds-input-align", cfg.align);
    setVal("ds-input-transform", cfg.transform);
    setChecked("ds-input-bold", cfg.bold);
    setChecked("ds-input-italic", cfg.italic);
    setVal("ds-input-color", cfg.color);
    setVal("ds-input-color-hex", cfg.color);
  }

  function exportSinglePng() {
    if (!S.templateImg) {
      showToast("Hãy tải ảnh mẫu trước khi xuất PNG.", "error");
      return;
    }
    const student = getActiveStudent();
    const off = document.createElement("canvas");
    drawCertificateOnCanvas(off, student, false);
    off.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const base = [safeFilename(student.mssv), safeFilename(student.name)].filter(Boolean).join("_") || "chung_nhan";
      a.href = url;
      a.download = base + ".png";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Đã tải ảnh " + a.download, "success");
    }, "image/png");
  }

  async function exportAllZip() {
    if (!S.templateImg) {
      showToast("Hãy tải ảnh mẫu trước khi xuất hàng loạt.", "error");
      return;
    }
    const selected = S.students.filter((s) => s.selected);
    if (!selected.length) {
      showToast("Chưa có sinh viên nào được chọn từ file Excel.", "error");
      return;
    }
    if (!window.JSZip) {
      showToast("Chưa tải được thư viện JSZip. Kiểm tra kết nối mạng.", "error");
      return;
    }
    if (S.isExporting) return;
    S.isExporting = true;

    const progressWrap = document.getElementById("ds-progress-wrap");
    const progressFill = document.getElementById("ds-progress-fill");
    const progressLabel = document.getElementById("ds-progress-label");
    const btnZip = document.getElementById("ds-btn-export-zip");
    if (btnZip) btnZip.disabled = true;
    if (progressWrap) progressWrap.classList.remove("hidden");

    try {
      const zip = new window.JSZip();
      const off = document.createElement("canvas");
      const usedNames = new Map();

      for (let i = 0; i < selected.length; i++) {
        const st = selected[i];
        drawCertificateOnCanvas(off, st, false);
        const blob = await new Promise((resolve) => off.toBlob(resolve, "image/png"));
        let base = [safeFilename(st.mssv), safeFilename(st.name)].filter(Boolean).join("_") || "chung_nhan_" + (i + 1);
        const count = (usedNames.get(base) || 0) + 1;
        usedNames.set(base, count);
        if (count > 1) base += "_" + count;
        zip.file(base + ".png", blob);

        const pct = Math.round(((i + 1) / selected.length) * 100);
        if (progressFill) progressFill.style.width = pct + "%";
        if (progressLabel) progressLabel.textContent = "Đang tạo " + (i + 1) + "/" + selected.length + " ảnh (" + pct + "%)...";
        if (i % 5 === 0) await new Promise((r) => setTimeout(r, 0));
      }

      if (progressLabel) progressLabel.textContent = "Đang nén file .zip...";
      const zipBlob = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "Chung_Nhan_Hang_Loat_" + selected.length + ".zip";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast("Đã xuất xong " + selected.length + " ảnh vào file ZIP!", "success");
    } catch (err) {
      console.error("ZIP export error:", err);
      showToast("Có lỗi khi xuất file ZIP.", "error");
    } finally {
      S.isExporting = false;
      if (btnZip) btnZip.disabled = false;
    }
  }

  function render() {
    if (!S.ws) return;
    const allFonts = [...DEFAULT_FONTS, ...S.customFonts];
    const cfg = S.fields[S.activeField];
    const selectedCount = S.students.filter((s) => s.selected).length;
    const activeStudent = getActiveStudent();

    S.ws.innerHTML = `
      <div class="ds-root">
        <div class="ds-header-card">
          <div class="ds-title-wrap">
            <h2>🎨 Design Studio <span class="ds-badge-web">Chạy trực tiếp trên Web</span></h2>
            <p>Tải ảnh mẫu chứng nhận + danh sách Excel, kéo thả chỉnh chữ trực tiếp và xuất hàng loạt PNG/ZIP trên mọi máy.</p>
          </div>
          <div class="ds-header-actions">
            <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-reset-layout">↺ Đặt lại bố cục</button>
            <button type="button" class="ds-btn" id="ds-btn-export-png" ${S.templateImg ? "" : "disabled"}>🖼️ Tải 1 PNG</button>
            <button type="button" class="ds-btn ds-btn-success" id="ds-btn-export-zip" ${S.templateImg && selectedCount > 0 ? "" : "disabled"}>
              📦 Xuất ZIP (${selectedCount})
            </button>
          </div>
        </div>

        <div class="ds-layout">
          <div class="ds-panel">
            <!-- 1. Ảnh mẫu -->
            <div class="ds-section">
              <div class="ds-section-title">
                <span>1. Ảnh mẫu chứng nhận</span>
                <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-blank">Mẫu trắng</button>
              </div>
              <div class="ds-dropzone" id="ds-tpl-drop">
                <div class="ds-dropzone-title">${S.templateName ? escapeHtml(S.templateName) : "Chọn hoặc kéo thả ảnh mẫu"}</div>
                <div class="ds-dropzone-sub">Hỗ trợ PNG, JPG, WebP, SVG (giữ nguyên độ phân giải gốc)</div>
                <input type="file" id="ds-tpl-input" accept="image/*,.png,.jpg,.jpeg,.webp,.svg" class="hidden" />
              </div>
              ${
                S.templateImg
                  ? `<div class="ds-meta-line"><span>Kích thước: <strong>${S.templateWidth} × ${S.templateHeight} px</strong></span></div>`
                  : ""
              }
            </div>

            <!-- 2. Excel -->
            <div class="ds-section">
              <div class="ds-section-title">
                <span>2. Danh sách sinh viên (Excel)</span>
              </div>
              <div class="ds-dropzone" id="ds-xls-drop">
                <div class="ds-dropzone-title">${S.excelFileName ? escapeHtml(S.excelFileName) : "Chọn file Excel (.xlsx, .xls, .csv)"}</div>
                <div class="ds-dropzone-sub">Tự nhận diện cột Họ tên, MSSV, Lớp</div>
                <input type="file" id="ds-xls-input" accept=".xlsx,.xls,.csv" class="hidden" />
              </div>
              ${
                S.excelHeaders.length
                  ? `
                <div class="ds-form-grid" style="margin-top:8px;">
                  <div class="ds-form-group">
                    <label>Cột Họ tên</label>
                    <select class="ds-select ds-col-map" data-col="name">
                      <option value="">-- Không dùng --</option>
                      ${S.excelHeaders.map((h) => `<option value="${escapeHtml(h)}" ${S.colMap.name === h ? "selected" : ""}>${escapeHtml(h)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="ds-form-group">
                    <label>Cột MSSV</label>
                    <select class="ds-select ds-col-map" data-col="mssv">
                      <option value="">-- Không dùng --</option>
                      ${S.excelHeaders.map((h) => `<option value="${escapeHtml(h)}" ${S.colMap.mssv === h ? "selected" : ""}>${escapeHtml(h)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="ds-form-group full">
                    <label>Cột Lớp</label>
                    <select class="ds-select ds-col-map" data-col="lop">
                      <option value="">-- Không dùng --</option>
                      ${S.excelHeaders.map((h) => `<option value="${escapeHtml(h)}" ${S.colMap.lop === h ? "selected" : ""}>${escapeHtml(h)}</option>`).join("")}
                    </select>
                  </div>
                </div>
              `
                  : ""
              }
            </div>

            <!-- 3. Chỉnh chữ -->
            <div class="ds-section">
              <div class="ds-section-title">
                <span>3. Điều chỉnh chữ</span>
                <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-center-x">↔ Căn giữa ảnh</button>
              </div>
              <div class="ds-field-tabs">
                ${FIELD_ORDER.map(
                  (k) => `
                  <button type="button" class="ds-field-tab ${S.activeField === k ? "active" : ""}" data-field="${k}">
                    <span class="ds-field-dot" style="background:${FIELD_META[k].color}"></span>
                    ${FIELD_META[k].short}
                  </button>
                `
                ).join("")}
              </div>

              <div class="ds-form-grid">
                <div class="ds-form-group full">
                  <div class="ds-check-row">
                    <label><input type="checkbox" id="ds-input-enabled" ${cfg.enabled ? "checked" : ""} /> Hiển thị trường này</label>
                    <label><input type="checkbox" id="ds-input-autofit" ${cfg.autoFit ? "checked" : ""} /> Tự co chữ</label>
                  </div>
                </div>
                <div class="ds-form-group">
                  <label>Vị trí X (%)</label>
                  <input type="number" step="0.5" min="0" max="100" class="ds-input" id="ds-input-x" value="${cfg.xPct}" />
                </div>
                <div class="ds-form-group">
                  <label>Vị trí Y (%)</label>
                  <input type="number" step="0.5" min="0" max="100" class="ds-input" id="ds-input-y" value="${cfg.yPct}" />
                </div>
                <div class="ds-form-group">
                  <label>Cỡ chữ (px)</label>
                  <input type="number" min="8" max="400" class="ds-input" id="ds-input-size" value="${cfg.fontSize}" />
                </div>
                <div class="ds-form-group">
                  <label>Rộng tối đa (%)</label>
                  <input type="number" min="10" max="100" class="ds-input" id="ds-input-maxw" value="${cfg.maxWidthPct}" />
                </div>
                <div class="ds-form-group full">
                  <label>Phông chữ (+ tải font riêng .ttf/.otf)</label>
                  <div style="display:flex; gap:6px;">
                    <select class="ds-select" id="ds-input-font">
                      ${allFonts.map((f) => `<option value="${escapeHtml(f)}" ${cfg.fontFamily === f ? "selected" : ""}>${escapeHtml(f)}</option>`).join("")}
                    </select>
                    <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-add-font" title="Tải file font .ttf/.otf/.woff">+ Font</button>
                    <input type="file" id="ds-font-input" accept=".ttf,.otf,.woff,.woff2" class="hidden" />
                  </div>
                </div>
                <div class="ds-form-group">
                  <label>Căn lề</label>
                  <select class="ds-select" id="ds-input-align">
                    <option value="left" ${cfg.align === "left" ? "selected" : ""}>Căn trái</option>
                    <option value="center" ${cfg.align === "center" ? "selected" : ""}>Căn giữa</option>
                    <option value="right" ${cfg.align === "right" ? "selected" : ""}>Căn phải</option>
                  </select>
                </div>
                <div class="ds-form-group">
                  <label>Kiểu chữ</label>
                  <select class="ds-select" id="ds-input-transform">
                    <option value="none" ${cfg.transform === "none" ? "selected" : ""}>Giữ nguyên</option>
                    <option value="upper" ${cfg.transform === "upper" ? "selected" : ""}>IN HOA</option>
                    <option value="title" ${cfg.transform === "title" ? "selected" : ""}>Viết Hoa Đầu Từ</option>
                  </select>
                </div>
                <div class="ds-form-group full">
                  <div class="ds-check-row">
                    <label><input type="checkbox" id="ds-input-bold" ${cfg.bold ? "checked" : ""} /> Đậm (Bold)</label>
                    <label><input type="checkbox" id="ds-input-italic" ${cfg.italic ? "checked" : ""} /> Nghiêng (Italic)</label>
                  </div>
                </div>
                <div class="ds-form-group full">
                  <label>Màu chữ</label>
                  <div class="ds-color-row">
                    <input type="color" class="ds-color-picker" id="ds-input-color" value="${escapeHtml(cfg.color)}" />
                    <input type="text" class="ds-input" id="ds-input-color-hex" value="${escapeHtml(cfg.color)}" />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Cột phải: Canvas & Danh sách -->
          <div class="ds-stage-panel">
            <div class="ds-stage-toolbar">
              <div class="ds-nav-group">
                <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-prev" ${S.students.length > 1 ? "" : "disabled"}>◀ Trước</button>
                <span>
                  ${
                    S.students.length
                      ? `<strong>${S.previewIndex + 1}/${S.students.length}</strong> — ${escapeHtml(activeStudent.name)} (${escapeHtml(activeStudent.mssv)})`
                      : "Đang xem dữ liệu mẫu (chưa nạp Excel)"
                  }
                </span>
                <button type="button" class="ds-btn ds-btn-sm" id="ds-btn-next" ${S.students.length > 1 ? "" : "disabled"}>Sau ▶</button>
              </div>
              <label style="font-size:12.5px; display:inline-flex; align-items:center; gap:5px; cursor:pointer;">
                <input type="checkbox" id="ds-input-guides" ${S.showGuides ? "checked" : ""} /> Hiện khung kéo thả
              </label>
            </div>

            <div class="ds-progress-wrap hidden" id="ds-progress-wrap">
              <div class="ds-progress-bar"><div class="ds-progress-fill" id="ds-progress-fill"></div></div>
              <div class="ds-progress-text"><span id="ds-progress-label">Đang xử lý...</span></div>
            </div>

            <div class="ds-canvas-wrap">
              ${
                S.templateImg
                  ? `<canvas id="ds-preview-canvas" class="ds-canvas"></canvas>`
                  : `<div class="ds-canvas-empty">
                      <div style="font-weight:700; color:var(--excel-green-dark); margin-bottom:4px;">Chưa có ảnh mẫu chứng nhận</div>
                      <div>Hãy chọn ảnh mẫu ở cột bên trái hoặc bấm <strong>Mẫu trắng</strong> để thử ngay.</div>
                    </div>`
              }
            </div>

            ${
              S.students.length
                ? `
              <div>
                <div class="ds-section-title" style="margin-bottom:6px;">
                  <span>Danh sách sinh viên (${S.students.length}) — bấm vào dòng để xem trước</span>
                  <label style="font-size:12px; font-weight:500; cursor:pointer;">
                    <input type="checkbox" id="ds-check-all" ${selectedCount === S.students.length ? "checked" : ""} /> Chọn tất cả
                  </label>
                </div>
                <div class="ds-table-wrap">
                  <table class="ds-table">
                    <thead>
                      <tr>
                        <th style="width:32px;"></th>
                        <th style="width:44px;">#</th>
                        <th>Họ và tên</th>
                        <th>MSSV</th>
                        <th>Lớp</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${S.students
                        .map(
                          (st, idx) => `
                        <tr class="ds-student-row ${idx === S.previewIndex ? "ds-row-active" : ""}" data-idx="${idx}" style="cursor:pointer;">
                          <td><input type="checkbox" class="ds-row-check" data-idx="${idx}" ${st.selected ? "checked" : ""} /></td>
                          <td>${idx + 1}</td>
                          <td>${escapeHtml(st.name)}</td>
                          <td>${escapeHtml(st.mssv)}</td>
                          <td>${escapeHtml(st.lop)}</td>
                        </tr>
                      `
                        )
                        .join("")}
                    </tbody>
                  </table>
                </div>
              </div>
            `
                : ""
            }
          </div>
        </div>
      </div>
    `;

    bindEvents();
    redrawPreview();
  }

  function bindEvents() {
    const byId = (id) => document.getElementById(id);

    // Template dropzone
    const tplDrop = byId("ds-tpl-drop");
    const tplInput = byId("ds-tpl-input");
    if (tplDrop && tplInput) {
      tplDrop.addEventListener("click", () => tplInput.click());
      tplInput.addEventListener("change", (e) => handleTemplateFile(e.target.files?.[0]));
      tplDrop.addEventListener("dragover", (e) => {
        e.preventDefault();
        tplDrop.classList.add("dragover");
      });
      tplDrop.addEventListener("dragleave", () => tplDrop.classList.remove("dragover"));
      tplDrop.addEventListener("drop", (e) => {
        e.preventDefault();
        tplDrop.classList.remove("dragover");
        handleTemplateFile(e.dataTransfer.files?.[0]);
      });
    }

    byId("ds-btn-blank")?.addEventListener("click", createBlankTemplate);

    // Excel dropzone
    const xlsDrop = byId("ds-xls-drop");
    const xlsInput = byId("ds-xls-input");
    if (xlsDrop && xlsInput) {
      xlsDrop.addEventListener("click", () => xlsInput.click());
      xlsInput.addEventListener("change", (e) => handleExcelFile(e.target.files?.[0]));
      xlsDrop.addEventListener("dragover", (e) => {
        e.preventDefault();
        xlsDrop.classList.add("dragover");
      });
      xlsDrop.addEventListener("dragleave", () => xlsDrop.classList.remove("dragover"));
      xlsDrop.addEventListener("drop", (e) => {
        e.preventDefault();
        xlsDrop.classList.remove("dragover");
        handleExcelFile(e.dataTransfer.files?.[0]);
      });
    }

    document.querySelectorAll(".ds-col-map").forEach((sel) => {
      sel.addEventListener("change", (e) => {
        S.colMap[e.target.dataset.col] = e.target.value;
        rebuildStudentsFromExcel();
        render();
      });
    });

    // Field tabs
    document.querySelectorAll(".ds-field-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        S.activeField = btn.dataset.field;
        syncFieldControlsUI();
        redrawPreview();
      });
    });

    // Typography controls
    const updateActive = (fn) => {
      fn(S.fields[S.activeField]);
      saveLayout();
      redrawPreview();
    };

    byId("ds-input-enabled")?.addEventListener("change", (e) => updateActive((c) => (c.enabled = e.target.checked)));
    byId("ds-input-autofit")?.addEventListener("change", (e) => updateActive((c) => (c.autoFit = e.target.checked)));
    byId("ds-input-x")?.addEventListener("input", (e) => updateActive((c) => (c.xPct = Number(e.target.value) || 0)));
    byId("ds-input-y")?.addEventListener("input", (e) => updateActive((c) => (c.yPct = Number(e.target.value) || 0)));
    byId("ds-input-size")?.addEventListener("input", (e) => updateActive((c) => (c.fontSize = Math.max(8, Number(e.target.value) || 12))));
    byId("ds-input-maxw")?.addEventListener("input", (e) => updateActive((c) => (c.maxWidthPct = Math.max(10, Math.min(100, Number(e.target.value) || 75)))));
    byId("ds-input-font")?.addEventListener("change", (e) => updateActive((c) => (c.fontFamily = e.target.value)));
    byId("ds-input-align")?.addEventListener("change", (e) => updateActive((c) => (c.align = e.target.value)));
    byId("ds-input-transform")?.addEventListener("change", (e) => updateActive((c) => (c.transform = e.target.value)));
    byId("ds-input-bold")?.addEventListener("change", (e) => updateActive((c) => (c.bold = e.target.checked)));
    byId("ds-input-italic")?.addEventListener("change", (e) => updateActive((c) => (c.italic = e.target.checked)));

    byId("ds-input-color")?.addEventListener("input", (e) => {
      const hex = byId("ds-input-color-hex");
      if (hex) hex.value = e.target.value;
      updateActive((c) => (c.color = e.target.value));
    });
    byId("ds-input-color-hex")?.addEventListener("change", (e) => {
      const val = e.target.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(val)) {
        const picker = byId("ds-input-color");
        if (picker) picker.value = val;
        updateActive((c) => (c.color = val));
      }
    });

    byId("ds-btn-center-x")?.addEventListener("click", () => {
      updateActive((c) => {
        c.xPct = 50;
        c.align = "center";
      });
      syncFieldControlsUI();
    });

    byId("ds-btn-add-font")?.addEventListener("click", () => byId("ds-font-input")?.click());
    byId("ds-font-input")?.addEventListener("change", (e) => handleCustomFontFile(e.target.files?.[0]));

    byId("ds-btn-reset-layout")?.addEventListener("click", () => {
      S.fields = createDefaultFields();
      saveLayout();
      syncFieldControlsUI();
      redrawPreview();
      showToast("Đã đặt lại vị trí chữ mặc định.", "info");
    });

    byId("ds-input-guides")?.addEventListener("change", (e) => {
      S.showGuides = e.target.checked;
      redrawPreview();
    });

    byId("ds-btn-prev")?.addEventListener("click", () => {
      if (!S.students.length) return;
      S.previewIndex = (S.previewIndex - 1 + S.students.length) % S.students.length;
      render();
    });
    byId("ds-btn-next")?.addEventListener("click", () => {
      if (!S.students.length) return;
      S.previewIndex = (S.previewIndex + 1) % S.students.length;
      render();
    });

    byId("ds-check-all")?.addEventListener("change", (e) => {
      S.students.forEach((s) => (s.selected = e.target.checked));
      render();
    });

    document.querySelectorAll(".ds-row-check").forEach((chk) => {
      chk.addEventListener("click", (e) => e.stopPropagation());
      chk.addEventListener("change", (e) => {
        const idx = Number(e.target.dataset.idx);
        if (S.students[idx]) S.students[idx].selected = e.target.checked;
        const selectedCount = S.students.filter((s) => s.selected).length;
        const btnZip = byId("ds-btn-export-zip");
        if (btnZip) {
          btnZip.textContent = "📦 Xuất ZIP (" + selectedCount + ")";
          btnZip.disabled = !S.templateImg || selectedCount === 0;
        }
      });
    });

    document.querySelectorAll(".ds-student-row").forEach((tr) => {
      tr.addEventListener("click", () => {
        S.previewIndex = Number(tr.dataset.idx) || 0;
        render();
      });
    });

    byId("ds-btn-export-png")?.addEventListener("click", exportSinglePng);
    byId("ds-btn-export-zip")?.addEventListener("click", exportAllZip);

    bindCanvasDrag(byId("ds-preview-canvas"));
  }

  window.DesignStudio = {
    mount(ws) {
      S.ws = ws;
      render();
    },
    deactivate() {
      S.draggingField = null;
    }
  };
})();
