/**
 * OCR BATCH CERTIFICATE UPLOAD & DEBUG ENGINE (Tesseract.js vie+eng)
 * - Chỉ dành cho Quản trị viên (role === 'admin').
 * - Hỗ trợ:
 *   1. Tự động phát hiện & tách 1 ảnh chứa nhiều giấy chứng nhận đặt cạnh nhau.
 *   2. Đọc đa bố cục (trái-phải, trên-dưới, có nhãn / không nhãn, tiếng Việt & tiếng Anh).
 *   3. Phân biệt Đơn vị/Viện/Institute với Lớp/Class/Chi hội.
 *   4. Chuẩn hóa độc lập: normalizeName(), normalizeMSSV(), normalizeClass().
 *   5. Đối chiếu tiếng Việt có dấu & tiếng Anh không dấu theo quy tắc an toàn tuyệt đối.
 *   6. Chế độ DEBUG OCR hiển thị ảnh đã tách, ảnh tiền xử lý, từng vùng OCR, tọa độ & kết quả đối chiếu.
 */
(function () {
  "use strict";

  const BATCH_YIELD_MS = 35;
  const ALLOWED_EXT_REGEX = /\.(jpe?g|png)$/i;
  const ALLOWED_MIMES = new Set(["image/jpeg", "image/jpg", "image/png"]);
  const BROKEN_THUMB_URL =
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="100%" height="100%" fill="#f1f5f9"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" font-size="14" fill="#94a3b8">Lỗi ảnh</text></svg>'
    );

  const NON_NAME_PHRASES_FOLDED = [
    "giay chung nhan",
    "chung nhan",
    "certificate",
    "giay khen",
    "bang khen",
    "truong dai hoc",
    "university",
    "cong nghe",
    "ky thuat",
    "hutech",
    "doan thanh nien",
    "hoi sinh vien",
    "ban chap hanh",
    "da tham gia",
    "da hoan thanh",
    "chuc mung",
    "tran trong",
    "ky ten",
    "chu tich",
    "bi thu",
    "hieu truong",
    "thanh pho ho chi minh",
    "ho chi minh city",
    "cong hoa xa hoi",
    "doc lap tu do hanh phuc",
    "don vi",
    "institute",
    "faculty"
  ];

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Giải phóng bộ nhớ bitmap của canvas ngay lập tức (thay vì chờ GC).
  function releaseCanvas(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch (_) {}
  }

  // Tạo ảnh thu nhỏ JPEG rất nhẹ để hiển thị trong bảng thay vì giữ ảnh gốc.
  function makeThumbDataUrl(sourceCanvas, maxDim = 240, quality = 0.62) {
    const w = sourceCanvas?.width || 0;
    const h = sourceCanvas?.height || 0;
    if (!w || !h) return "";
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));
    const c = document.createElement("canvas");
    c.width = tw;
    c.height = th;
    const ctx = c.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "medium";
    ctx.drawImage(sourceCanvas, 0, 0, tw, th);
    const url = c.toDataURL("image/jpeg", quality);
    releaseCanvas(c);
    return url;
  }

  // ============================================================================
  // 1. BA HÀM CHUẨN HÓA ĐỘC LẬP
  // ============================================================================

  function normalizeName(str) {
    return String(str || "")
      .normalize("NFC")
      .replace(/[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000\s]+/g, " ")
      .trim()
      .toUpperCase();
  }

  function normalizeMSSV(str) {
    return String(str || "")
      .normalize("NFC")
      .replace(/[\u00A0\u2000-\u200B\u3000\s]+/g, "")
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase();
  }

  function normalizeClass(str) {
    return String(str || "")
      .normalize("NFC")
      .replace(/[\u00A0\u2000-\u200B\u3000\s]+/g, "")
      .replace(/[-_./]+/g, "")
      .replace(/[^A-Za-z0-9À-Ỹà-ỹ]/g, "")
      .toUpperCase();
  }

  function foldNameNoAccents(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/[\u00A0\u2000-\u200B\u3000\s]+/g, " ")
      .trim()
      .toUpperCase();
  }

  function foldForFilterOnly(str) {
    return foldNameNoAccents(str)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripNamePrefixes(rawName) {
    return String(rawName || "")
      .normalize("NFC")
      .replace(
        /^(HỌ VÀ TÊN|HỌ TÊN|SINH VIÊN|HỌC VIÊN|STUDENT|FULL NAME|NAME|BẠN|EM|ÔNG\/BÀ|ÔNG|BÀ|ANH|CHỊ|THÍ SINH)\s*[:\-]?\s*/i,
        ""
      )
      .replace(/^[:\-–—.,\s]+|[:\-–—.,\s]+$/g, "")
      .trim();
  }

  function hasOcrDigitConfusion(rawToken) {
    const clean = String(rawToken || "").trim();
    return /[OolISs]/.test(clean) && /\d/.test(clean);
  }

  function isLikelyNonName(rawText) {
    const folded = foldForFilterOnly(rawText);
    if (!folded) return true;
    return NON_NAME_PHRASES_FOLDED.some((p) => folded.includes(p));
  }

  function isStyledLikeName(rawText) {
    const letters = rawText.replace(/[^a-zA-ZÀ-ỹ]/g, "");
    if (!letters) return false;
    const upperCount = (letters.match(/[A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯẠ-Ỹ]/g) || []).length;
    const upperRatio = upperCount / letters.length;
    const words = rawText.trim().split(/\s+/).filter(Boolean);
    const titleCaseWords = words.filter((w) => /^[A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯẠ-Ỹ]/.test(w)).length;
    return upperRatio >= 0.75 || (words.length >= 2 && titleCaseWords === words.length);
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = new Array(n + 1);
    for (let j = 0; j <= n; j++) dp[j] = j;
    for (let i = 1; i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = tmp;
      }
    }
    return dp[n];
  }

  function similarity(a, b) {
    if (!a || !b) return 0;
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 1;
    return 1 - levenshtein(a, b) / maxLen;
  }

  async function computeFileHash(file) {
    try {
      if (window.crypto?.subtle) {
        const buf = await file.arrayBuffer();
        const hashBuf = await window.crypto.subtle.digest("SHA-256", buf);
        return Array.from(new Uint8Array(hashBuf))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      }
    } catch (e) {}
    return `${file.size}_${file.lastModified}_${file.type}`;
  }

  // ============================================================================
  // 2. ĐỌC ẢNH, TÁCH NHIỀU GIẤY CHỨNG NHẬN & TIỀN XỬ LÝ
  // ============================================================================

  async function loadOrientedImage(file) {
    if (typeof window.createImageBitmap === "function") {
      try {
        const bmp = await window.createImageBitmap(file, { imageOrientation: "from-image" });
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext("2d").drawImage(bmp, 0, 0);
        bmp.close();
        return canvas;
      } catch (e) {}
    }

    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext("2d").drawImage(img, 0, 0);
        resolve(canvas);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Không đọc được file ảnh."));
      };
      img.src = url;
    });
  }

  function cropCanvas(sourceCanvas, x, y, w, h) {
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(w));
    out.height = Math.max(1, Math.round(h));
    out.getContext("2d").drawImage(
      sourceCanvas,
      Math.round(x),
      Math.round(y),
      Math.round(w),
      Math.round(h),
      0,
      0,
      out.width,
      out.height
    );
    return out;
  }

  /**
   * Phát hiện một ảnh có chứa nhiều giấy chứng nhận đặt cạnh nhau hay không.
   * Sử dụng mật độ biến thiên pixel theo cột ở vùng giữa để tìm rãnh ngăn cách.
   */
  function detectAndSplitCertificates(sourceCanvas) {
    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    const aspect = w / Math.max(1, h);

    // Nếu ảnh không đủ rộng (không phải 2 giấy đặt cạnh nhau), giữ nguyên 1 giấy
    if (aspect < 1.32) {
      return [
        {
          partIndex: 1,
          totalParts: 1,
          label: "Giấy duy nhất",
          canvas: sourceCanvas,
          thumbUrl: makeThumbDataUrl(sourceCanvas)
        }
      ];
    }

    const sampleW = Math.min(480, w);
    const scale = sampleW / w;
    const sampleH = Math.max(40, Math.round(h * scale));

    const sc = document.createElement("canvas");
    sc.width = sampleW;
    sc.height = sampleH;
    const ctx = sc.getContext("2d");
    ctx.drawImage(sourceCanvas, 0, 0, sampleW, sampleH);
    const data = ctx.getImageData(0, 0, sampleW, sampleH).data;

    // Tính độ biến thiên màu/nét theo từng cột ở khoảng 12%..88% chiều cao
    const y0 = Math.round(sampleH * 0.12);
    const y1 = Math.round(sampleH * 0.88);
    const colActivity = new Float32Array(sampleW);

    for (let x = 1; x < sampleW - 1; x++) {
      let diffSum = 0;
      for (let y = y0; y < y1; y += 2) {
        const idx = (y * sampleW + x) * 4;
        const prevIdx = (y * sampleW + (x - 1)) * 4;
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        const prevLum = 0.299 * data[prevIdx] + 0.587 * data[prevIdx + 1] + 0.114 * data[prevIdx + 2];
        diffSum += Math.abs(lum - prevLum);
      }
      colActivity[x] = diffSum / Math.max(1, (y1 - y0) / 2);
    }

    // Tính trung bình hoạt động bên trái (15%..35%) và bên phải (65%..85%)
    let leftAvg = 0;
    let rightAvg = 0;
    let cnt = 0;
    for (let x = Math.round(sampleW * 0.15); x < Math.round(sampleW * 0.35); x++) {
      leftAvg += colActivity[x];
      cnt++;
    }
    leftAvg /= Math.max(1, cnt);
    cnt = 0;
    for (let x = Math.round(sampleW * 0.65); x < Math.round(sampleW * 0.85); x++) {
      rightAvg += colActivity[x];
      cnt++;
    }
    rightAvg /= Math.max(1, cnt);

    // Tìm rãnh chia ở vùng giữa 38%..62%
    const searchStart = Math.round(sampleW * 0.38);
    const searchEnd = Math.round(sampleW * 0.62);
    let minVal = Infinity;
    let minX = Math.round(sampleW * 0.5);

    for (let x = searchStart; x <= searchEnd; x++) {
      // Trung bình trượt 5 cột để tránh nhiễu điểm ảnh đơn lẻ
      const smooth =
        (colActivity[x - 2] + colActivity[x - 1] + colActivity[x] + colActivity[x + 1] + colActivity[x + 2]) / 5;
      if (smooth < minVal) {
        minVal = smooth;
        minX = x;
      }
    }

    const sideAvg = Math.min(leftAvg, rightAvg);
    const hasClearGutter = sideAvg > 1.2 && minVal < sideAvg * 0.38;
    const isWideSideBySide = aspect >= 1.55 && minVal < sideAvg * 0.72;

    if (!hasClearGutter && !isWideSideBySide) {
      return [
        {
          partIndex: 1,
          totalParts: 1,
          label: "Giấy duy nhất",
          canvas: sourceCanvas,
          thumbUrl: makeThumbDataUrl(sourceCanvas)
        }
      ];
    }

    const splitPx = Math.round(minX / scale);
    const rightHalfStartRatio = Math.max(0.42, Math.min(0.58, splitPx / Math.max(1, w)));

    // Giữ nguyên 1 ảnh gốc (không tách đôi thành 2 file) để khi upload lên hồ sơ vẫn đủ toàn bộ giấy chứng nhận;
    // khi OCR mặc định sẽ chỉ quét nửa bên phải (tiếng Việt).
    return [
      {
        partIndex: 1,
        totalParts: 1,
        label: "Giấy song ngữ (quét bên phải TV)",
        rightHalfStartRatio,
        canvas: sourceCanvas,
        thumbUrl: makeThumbDataUrl(sourceCanvas)
      }
    ];
  }

  function estimateAndDeskew(sourceCanvas) {
    const maxSampleW = 480;
    const scale = sourceCanvas.width > maxSampleW ? maxSampleW / sourceCanvas.width : 1;
    const sw = Math.max(40, Math.round(sourceCanvas.width * scale));
    const sh = Math.max(40, Math.round(sourceCanvas.height * scale));

    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
    const sctx = sampleCanvas.getContext("2d");
    sctx.drawImage(sourceCanvas, 0, 0, sw, sh);
    const data = sctx.getImageData(0, 0, sw, sh).data;

    const yStart = Math.round(sh * 0.2);
    const yEnd = Math.round(sh * 0.8);
    let bestAngle = 0;
    let bestScore = -1;

    for (let deg = -4; deg <= 4; deg += 1) {
      const rad = (deg * Math.PI) / 180;
      const tanA = Math.tan(rad);
      const rowSums = new Float32Array(sh);

      for (let y = yStart; y < yEnd; y += 2) {
        for (let x = 10; x < sw - 10; x += 3) {
          const sy = Math.round(y + (x - sw / 2) * tanA);
          if (sy < 0 || sy >= sh) continue;
          const idx = (sy * sw + x) * 4;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          if (lum < 165) rowSums[y] += 1;
        }
      }

      let variance = 0;
      for (let y = yStart; y < yEnd; y += 2) {
        variance += rowSums[y] * rowSums[y];
      }
      if (variance > bestScore) {
        bestScore = variance;
        bestAngle = deg;
      }
    }

    if (Math.abs(bestAngle) < 1) {
      return { canvas: sourceCanvas, skewAngle: 0 };
    }

    const out = document.createElement("canvas");
    out.width = sourceCanvas.width;
    out.height = sourceCanvas.height;
    const octx = out.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, out.width, out.height);
    octx.translate(out.width / 2, out.height / 2);
    octx.rotate((-bestAngle * Math.PI) / 180);
    octx.drawImage(sourceCanvas, -out.width / 2, -out.height / 2);
    return { canvas: out, skewAngle: bestAngle };
  }

  // Nới rộng vùng khoanh một chút để OCR không cắt mất chữ/số ở sát mép.
  function expandNormRect(nr, padRatio = 0.1) {
    if (!nr) return nr;
    const padX = Math.max(0.008, nr.w * padRatio);
    const padY = Math.max(0.015, nr.h * padRatio);
    const x = Math.max(0, nr.x - padX);
    const y = Math.max(0, nr.y - padY);
    return {
      ...nr,
      x,
      y,
      w: Math.max(0.01, Math.min(1 - x, nr.w + padX * 2)),
      h: Math.max(0.01, Math.min(1 - y, nr.h + padY * 2))
    };
  }

  function createRegionVariant(sourceCanvas, regionRect, variant, customMinW) {
    const sx = Math.max(0, Math.round(sourceCanvas.width * regionRect.x));
    const sy = Math.max(0, Math.round(sourceCanvas.height * regionRect.y));
    const sw = Math.max(10, Math.round(sourceCanvas.width * regionRect.w));
    const sh = Math.max(10, Math.round(sourceCanvas.height * regionRect.h));

    const targetMinW = customMinW || 1500;
    // Vừa đủ nét cho OCR, vừa chặn ảnh quá lớn (giảm mạnh RAM và thời gian xử lý).
    let scale = 1;
    if (sw < targetMinW) scale = Math.min(3.5, targetMinW / sw);
    else if (sw > 2400) scale = 2400 / sw;
    const dw = Math.max(1, Math.round(sw * scale));
    const dh = Math.max(1, Math.round(sh * scale));

    const canvas = document.createElement("canvas");
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, dw, dh);

    const imgData = ctx.getImageData(0, 0, dw, dh);
    const d = imgData.data;

    if (variant === "adaptive") {
      const n = dw * dh;
      const gray = new Uint8Array(n);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        gray[p] = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      }
      const integral = new Float64Array((dw + 1) * (dh + 1));
      const stride = dw + 1;
      for (let y = 0; y < dh; y++) {
        let rowSum = 0;
        const yOff = y * dw;
        const iOff = (y + 1) * stride;
        const prevOff = y * stride;
        for (let x = 0; x < dw; x++) {
          rowSum += gray[yOff + x];
          integral[iOff + x + 1] = integral[prevOff + x + 1] + rowSum;
        }
      }
      const r = Math.max(10, Math.round(Math.min(dw, dh) / 28));
      const t = 0.08;
      for (let y = 0; y < dh; y++) {
        const y1 = Math.max(0, y - r);
        const y2 = Math.min(dh - 1, y + r);
        for (let x = 0; x < dw; x++) {
          const x1 = Math.max(0, x - r);
          const x2 = Math.min(dw - 1, x + r);
          const count = (x2 - x1 + 1) * (y2 - y1 + 1);
          const sum =
            integral[(y2 + 1) * stride + (x2 + 1)] -
            integral[y1 * stride + (x2 + 1)] -
            integral[(y2 + 1) * stride + x1] +
            integral[y1 * stride + x1];
          const mean = sum / count;
          const p = y * dw + x;
          const val = gray[p] < mean * (1 - t) ? 0 : 255;
          const idx = p * 4;
          d[idx] = val;
          d[idx + 1] = val;
          d[idx + 2] = val;
        }
      }
    } else if (variant === "inverted") {
      const contrast = 1.35;
      const intercept = 128 * (1 - contrast);
      for (let i = 0; i < d.length; i += 4) {
        const gray = 255 - (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        const val = Math.max(0, Math.min(255, gray * contrast + intercept));
        d[i] = val;
        d[i + 1] = val;
        d[i + 2] = val;
      }
    } else {
      const contrast = variant === "sharp" ? 1.36 : 1.16;
      const intercept = 128 * (1 - contrast);

      for (let i = 0; i < d.length; i += 4) {
        const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const val = Math.max(0, Math.min(255, gray * contrast + intercept));
        d[i] = val;
        d[i + 1] = val;
        d[i + 2] = val;
      }
    }
    ctx.putImageData(imgData, 0, 0);

    return {
      canvas,
      width: dw,
      height: dh,
      regionRect,
      variant
    };
  }

  const OCR_REGIONS = [
    { key: "middle_overall", label: "Vùng giữa tổng thể", x: 0.04, y: 0.18, w: 0.92, h: 0.62 },
    { key: "middle_center", label: "Vùng trung tâm", x: 0.06, y: 0.28, w: 0.88, h: 0.38 },
    { key: "middle_upper", label: "Vùng giữa phía trên", x: 0.06, y: 0.18, w: 0.88, h: 0.30 },
    { key: "middle_lower", label: "Vùng giữa phía dưới", x: 0.06, y: 0.46, w: 0.88, h: 0.34 },
    { key: "full_image", label: "Toàn bộ giấy", x: 0.0, y: 0.0, w: 1.0, h: 1.0 }
  ];

  // ============================================================================
  // 3. CHỈ MỤC SUPABASE & TRÍCH XUẤT ĐA BỐ CỤC (CÓ NHÃN / KHÔNG NHÃN / TRÁI-PHẢI)
  // ============================================================================

  function buildStudentIndex(students) {
    const byMssv = new Map();
    const byNormName = new Map();
    const byFoldedName = new Map();
    const knownClassesMap = new Map();
    const mssvLengths = new Set();
    const indexed = [];

    for (const s of students) {
      const nMssv = normalizeMSSV(s.mssv);
      const nName = normalizeName(s.name);
      const fName = foldNameNoAccents(s.name);
      const nClass = normalizeClass(s.lop);

      if (nMssv) {
        byMssv.set(nMssv, s);
        mssvLengths.add(nMssv.length);
      }
      if (nClass && !knownClassesMap.has(nClass)) {
        knownClassesMap.set(nClass, s.lop);
      }
      if (nName) {
        if (!byNormName.has(nName)) byNormName.set(nName, []);
        byNormName.get(nName).push(s);
      }
      if (fName) {
        if (!byFoldedName.has(fName)) byFoldedName.set(fName, []);
        byFoldedName.get(fName).push(s);
      }
      if (nName) {
        indexed.push({
          student: s,
          normName: nName,
          foldedName: fName,
          filterName: foldForFilterOnly(s.name),
          normMssv: nMssv,
          normClass: nClass
        });
      }
    }

    return {
      byMssv,
      byNormName,
      byFoldedName,
      knownClassesMap,
      mssvLengths: mssvLengths.size > 0 ? mssvLengths : new Set([8, 9, 10, 11]),
      indexed
    };
  }

  /**
   * Tách các cặp Nhãn: Giá trị trên cùng 1 dòng (ví dụ: "Sinh viên: VŨ TRÍ DŨNG   MSSV: 24800400017").
   */
  function parseLabeledSegments(rawText) {
    const text = String(rawText || "").normalize("NFC");
    const labelRegex =
      /(Sinh\s*viên|Họ\s*(?:và\s*)?tên|Student|Full\s*name|MSSV|Student\s*ID|Mã\s*(?:số\s*)?(?:sinh\s*viên|SV)|Chi\s*hội|Lớp|Class|Đơn\s*vị|Viện|Institute|Faculty|Khoa)\s*[:\-–]?\s*/gi;

    const matches = [];
    let m;
    while ((m = labelRegex.exec(text)) !== null) {
      matches.push({
        label: m[1],
        start: m.index,
        valueStart: m.index + m[0].length
      });
    }

    if (matches.length === 0) return [];

    const segments = [];
    for (let i = 0; i < matches.length; i++) {
      const cur = matches[i];
      const nextStart = i + 1 < matches.length ? matches[i + 1].start : text.length;
      const val = text.slice(cur.valueStart, nextStart).replace(/^[:\-–\s]+|[:\-–\s]+$/g, "").trim();
      const lFold = foldForFilterOnly(cur.label);

      let type = "unknown";
      if (lFold.includes("mssv") || lFold.includes("student id") || lFold.includes("ma so") || lFold === "ma sv") {
        type = "mssv";
      } else if (lFold.includes("sinh vien") || lFold.includes("ho ten") || lFold.includes("ho va ten") || lFold === "student" || lFold === "full name") {
        type = "name";
      } else if (lFold.includes("chi hoi") || lFold.includes("lop") || lFold === "class") {
        type = "class";
      } else if (lFold.includes("don vi") || lFold.includes("vien") || lFold.includes("institute") || lFold.includes("faculty") || lFold === "khoa") {
        type = "unit";
      }

      if (val) segments.push({ type, value: val });
    }
    return segments;
  }

  function extractStructuredFromRegion(ocrData, regionInfo, studentIndex) {
    const lines = Array.isArray(ocrData?.lines) ? ocrData.lines : [];
    const { regionRect, width, height, key, label } = regionInfo;
    const { byMssv, byNormName, byFoldedName, knownClassesMap, mssvLengths } = studentIndex;

    const structuredLines = [];
    const nameCandidates = [];
    const mssvCandidates = [];
    const classCandidates = [];
    const unitCandidates = [];

    let maxLineH = 1;
    for (const l of lines) {
      const h = l.bbox ? Math.max(1, l.bbox.y1 - l.bbox.y0) : 16;
      if (h > maxLineH) maxLineH = h;
    }

    for (const l of lines) {
      const rawText = String(l.text || "").trim();
      if (!rawText) continue;
      const conf = typeof l.confidence === "number" ? l.confidence : 60;
      const bbox = l.bbox || { x0: 0, y0: 0, x1: width, y1: 20 };
      const lineW = Math.max(1, bbox.x1 - bbox.x0);
      const lineH = Math.max(1, bbox.y1 - bbox.y0);

      const globalX = regionRect.x + (((bbox.x0 + bbox.x1) / 2) / Math.max(1, width)) * regionRect.w;
      const globalY = regionRect.y + (((bbox.y0 + bbox.y1) / 2) / Math.max(1, height)) * regionRect.h;

      structuredLines.push({
        regionKey: key,
        regionLabel: label,
        text: rawText,
        confidence: Math.round(conf),
        x0: Math.round(bbox.x0),
        y0: Math.round(bbox.y0),
        x1: Math.round(bbox.x1),
        y1: Math.round(bbox.y1),
        width: Math.round(lineW),
        height: Math.round(lineH),
        globalX,
        globalY
      });

      // 1. Kiểm tra các đoạn có nhãn (hỗ trợ cả "Sinh viên: X   MSSV: Y" trên cùng 1 dòng)
      const labeled = parseLabeledSegments(rawText);
      let lineHasUnitLabel = false;
      for (const seg of labeled) {
        if (seg.type === "unit") {
          lineHasUnitLabel = true;
          unitCandidates.push({ raw: seg.value, confidence: conf, globalX, globalY });
        } else if (seg.type === "name") {
          const cleanN = stripNamePrefixes(seg.value);
          const normN = normalizeName(cleanN);
          const words = normN.split(" ").filter(Boolean);
          if (words.length >= 2 && words.length <= 6 && !isLikelyNonName(cleanN)) {
            nameCandidates.push({
              raw: cleanN,
              normalized: normN,
              folded: foldNameNoAccents(cleanN),
              confidence: conf,
              globalX,
              globalY,
              lineH,
              regionKey: key,
              score: 1.25
            });
          }
        } else if (seg.type === "mssv") {
          const tok = seg.value.split(/\s+/)[0] || seg.value;
          const cleanM = normalizeMSSV(tok);
          if (cleanM.length >= 6) {
            mssvCandidates.push({
              raw: tok,
              normalized: cleanM,
              confidence: conf,
              globalX,
              globalY,
              regionKey: key,
              inDb: byMssv.has(cleanM),
              confusionWarning: hasOcrDigitConfusion(tok),
              labeledBonus: 0.45
            });
          }
        } else if (seg.type === "class") {
          const tok = seg.value.split(/\s+/)[0] || seg.value;
          const cleanC = normalizeClass(tok);
          if (cleanC && !/^\d+$/.test(cleanC)) {
            classCandidates.push({
              raw: tok,
              normalized: cleanC,
              canonical: knownClassesMap.get(cleanC) || cleanC,
              confidence: conf,
              globalX,
              globalY,
              regionKey: key,
              inDb: knownClassesMap.has(cleanC),
              labeledBonus: 0.45
            });
          }
        }
      }

      // 2. Quét token không nhãn cho MSSV & Lớp/Chi hội (trừ khi dòng đó là Đơn vị/Viện)
      const tokens = rawText.split(/[\s,;:|/()]+/).map((t) => t.trim()).filter(Boolean);
      for (const tok of tokens) {
        const cleanM = normalizeMSSV(tok);
        const isDigits = /^\d+$/.test(cleanM);
        const lenOk = mssvLengths.has(cleanM.length) || (isDigits && cleanM.length >= 7 && cleanM.length <= 13);

        if (lenOk && (isDigits || byMssv.has(cleanM))) {
          mssvCandidates.push({
            raw: tok,
            normalized: cleanM,
            confidence: conf,
            globalX,
            globalY,
            regionKey: key,
            inDb: byMssv.has(cleanM),
            confusionWarning: false,
            labeledBonus: 0
          });
        } else if (
          hasOcrDigitConfusion(tok) &&
          tok.length >= 7 &&
          tok.length <= 13 &&
          !knownClassesMap.has(normalizeClass(tok))
        ) {
          mssvCandidates.push({
            raw: tok,
            normalized: cleanM,
            confidence: conf,
            globalX,
            globalY,
            regionKey: key,
            inDb: false,
            confusionWarning: true,
            labeledBonus: 0
          });
        }

        if (!lineHasUnitLabel) {
          const cleanC = normalizeClass(tok);
          if (!cleanC || /^\d+$/.test(cleanC)) continue;
          if (knownClassesMap.has(cleanC)) {
            classCandidates.push({
              raw: tok,
              normalized: cleanC,
              canonical: knownClassesMap.get(cleanC),
              confidence: conf,
              globalX,
              globalY,
              regionKey: key,
              inDb: true,
              labeledBonus: 0
            });
          } else if (/^\d{2}[A-Z]{2,6}\d{1,3}[A-Z0-9]*$/.test(cleanC) && !byMssv.has(cleanC)) {
            classCandidates.push({
              raw: tok,
              normalized: cleanC,
              canonical: cleanC,
              confidence: conf,
              globalX,
              globalY,
              regionKey: key,
              inDb: false,
              labeledBonus: 0
            });
          }
        }
      }

      // 3. Quét Họ tên không nhãn (cũng tách bỏ phần MSSV/Lớp nếu nằm cùng 1 dòng)
      if (!lineHasUnitLabel && labeled.length === 0) {
        const cleanedLineForName = rawText
          .replace(/\b\d{7,13}\b/g, " ")
          .replace(/\b\d{2}[A-Z]{2,6}\d{1,3}[A-Z0-9]*\b/gi, " ")
          .trim();

        const digitCount = (cleanedLineForName.match(/\d/g) || []).length;
        if (digitCount <= 1 && !isLikelyNonName(cleanedLineForName)) {
          const cleanN = stripNamePrefixes(cleanedLineForName);
          const normN = normalizeName(cleanN);
          const foldN = foldNameNoAccents(cleanN);
          const words = normN.split(" ").filter(Boolean);

          if (words.length >= 2 && words.length <= 6) {
            const sizeScore = lineH / maxLineH;
            const centerXScore = Math.max(0, 1 - Math.abs(globalX - 0.5) * 1.9);
            const centerYScore = Math.max(0, 1 - Math.abs(globalY - 0.48) * 1.6);
            const styleScore = isStyledLikeName(cleanN) ? 1 : 0.35;
            const regionBonus = key === "full_image" ? 0 : 0.15;
            const dbBoost = byNormName.has(normN) || byFoldedName.has(foldN) ? 0.45 : 0;

            const score =
              sizeScore * 0.35 +
              centerXScore * 0.20 +
              centerYScore * 0.15 +
              styleScore * 0.10 +
              regionBonus * 0.10 +
              dbBoost;

            nameCandidates.push({
              raw: cleanN,
              normalized: normN,
              folded: foldN,
              confidence: conf,
              globalX,
              globalY,
              lineH,
              regionKey: key,
              score
            });
          }
        }
      }
    }

    // 4. Quét trực tiếp theo từ điển DB trên toàn văn bản vùng OCR
    const fullRegionNorm = normalizeName(String(ocrData?.text || "").replace(/[\r\n]+/g, " "));
    const fullRegionFolded = foldNameNoAccents(String(ocrData?.text || "").replace(/[\r\n]+/g, " "));
    if (fullRegionFolded && studentIndex.indexed) {
      const existingFoldedNames = new Set(nameCandidates.map((n) => n.folded));
      const existingMssvs = new Set(mssvCandidates.map((m) => m.normalized));
      for (const entry of studentIndex.indexed) {
        if (entry.normMssv && !existingMssvs.has(entry.normMssv)) {
          const mssvRe = new RegExp(`(?:^|[^A-Z0-9])${entry.normMssv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^A-Z0-9])`);
          if (mssvRe.test(fullRegionFolded)) {
            mssvCandidates.push({
              raw: entry.student.mssv,
              normalized: entry.normMssv,
              confidence: 75,
              globalX: 0.5,
              globalY: 0.5,
              regionKey: key,
              inDb: true,
              confusionWarning: false,
              labeledBonus: 0.2
            });
            existingMssvs.add(entry.normMssv);
          }
        }
        if (entry.foldedName && entry.foldedName.includes(" ") && !existingFoldedNames.has(entry.foldedName)) {
          const paddedFolded = ` ${fullRegionFolded} `;
          const paddedNorm = ` ${fullRegionNorm} `;
          const exactHit = entry.normName && paddedNorm.includes(` ${entry.normName} `);
          const foldedHit = paddedFolded.includes(` ${entry.foldedName} `);
          if (exactHit || foldedHit) {
            nameCandidates.push({
              raw: exactHit ? entry.student.name : entry.foldedName,
              normalized: exactHit ? entry.normName : entry.foldedName,
              folded: entry.foldedName,
              confidence: 75,
              globalX: 0.5,
              globalY: 0.5,
              lineH: maxLineH,
              regionKey: key,
              score: exactHit ? 1.2 : 1.05
            });
            existingFoldedNames.add(entry.foldedName);
          }
        }
      }
    }

    return {
      regionKey: key,
      regionLabel: label,
      rawText: String(ocrData?.text || "").trim(),
      structuredLines,
      nameCandidates,
      mssvCandidates,
      classCandidates,
      unitCandidates
    };
  }

  function aggregateRegionResults(regionResults, studentIndex) {
    const { byNormName, byFoldedName } = studentIndex;
    const allNames = [];
    const allMssvs = [];
    const allClasses = [];
    const allUnits = [];
    const allLines = [];
    const regionTexts = {};

    for (const r of regionResults) {
      regionTexts[r.regionKey] = r.rawText;
      allLines.push(...r.structuredLines);
      allNames.push(...r.nameCandidates);
      allMssvs.push(...r.mssvCandidates);
      allClasses.push(...r.classCandidates);
      allUnits.push(...r.unitCandidates);
    }

    const nameMap = new Map();
    for (const n of allNames) {
      const prev = nameMap.get(n.normalized);
      const inDbBonus = byNormName.has(n.normalized) ? 0.55 : (byFoldedName.has(n.folded) ? 0.38 : 0);
      const totalScore = n.score + inDbBonus;
      if (!prev || totalScore > prev.totalScore) {
        nameMap.set(n.normalized, { ...n, totalScore });
      }
    }
    const rankedNames = Array.from(nameMap.values()).sort((a, b) => b.totalScore - a.totalScore);
    const bestName = rankedNames[0] || null;

    const mssvMap = new Map();
    for (const m of allMssvs) {
      const dist = bestName ? Math.hypot(m.globalX - bestName.globalX, m.globalY - bestName.globalY) : 0.3;
      const score = (m.inDb ? 1.0 : 0.2) + (m.labeledBonus || 0) + (m.regionKey !== "full_image" ? 0.25 : 0) - dist * 0.4;
      const prev = mssvMap.get(m.normalized);
      if (!prev || score > prev.score) {
        mssvMap.set(m.normalized, { ...m, score });
      }
    }
    const rankedMssvs = Array.from(mssvMap.values()).sort((a, b) => b.score - a.score);
    const bestMssv = rankedMssvs[0] || null;

    const classMap = new Map();
    for (const c of allClasses) {
      const dist = bestName ? Math.hypot(c.globalX - bestName.globalX, c.globalY - bestName.globalY) : 0.3;
      const score = (c.inDb ? 1.0 : 0.2) + (c.labeledBonus || 0) + (c.regionKey !== "full_image" ? 0.25 : 0) - dist * 0.4;
      const prev = classMap.get(c.normalized);
      if (!prev || score > prev.score) {
        classMap.set(c.normalized, { ...c, score });
      }
    }
    const rankedClasses = Array.from(classMap.values()).sort((a, b) => b.score - a.score);
    const bestClass = rankedClasses[0] || null;
    const bestUnit = allUnits[0] || null;

    return {
      bestName,
      bestMssv,
      bestClass,
      bestUnit,
      rankedNames,
      rankedMssvs,
      rankedClasses,
      allLines,
      regionTexts
    };
  }

  // ============================================================================
  // 4. ĐỐI CHIẾU SUPABASE (HỖ TRỢ TÊN CÓ DẤU & TIẾNG ANH KHÔNG DẤU AN TOÀN)
  // ============================================================================

  function evaluateMatch(agg, studentIndex) {
    const { byMssv, byNormName, byFoldedName, indexed } = studentIndex;
    const { bestName, bestMssv, bestClass, rankedNames } = agg;

    const ocrName = bestName ? bestName.normalized : "";
    const ocrFoldedName = bestName ? bestName.folded : "";
    const ocrMssv = bestMssv ? bestMssv.normalized : "";
    const ocrClass = bestClass ? bestClass.normalized : "";

    const fieldCheck = { name: "THIẾU", mssv: "THIẾU", lop: "THIẾU" };

    if (!ocrName && !ocrMssv && !ocrClass) {
      return {
        method: "Không xác định",
        status: "OCR không đọc được thông tin",
        autoEligible: false,
        matchedStudent: null,
        candidates: [],
        fieldCheck,
        conclusion: "KHÔNG ĐỌC ĐƯỢC THÔNG TIN TỪ ẢNH.",
        reason: "OCR không trích xuất được Họ tên hoặc MSSV từ vùng giữa giấy chứng nhận."
      };
    }

    const exactNameMatches = ocrName && byNormName.has(ocrName) ? byNormName.get(ocrName) : [];
    const foldedNameMatches = ocrFoldedName && byFoldedName.has(ocrFoldedName) ? byFoldedName.get(ocrFoldedName) : [];
    const effectiveNameMatches = exactNameMatches.length > 0 ? exactNameMatches : foldedNameMatches;
    const isExactAccentedName = exactNameMatches.length > 0;

    // === TẦNG 1: KHỚP THEO MSSV (Chỉ cần có MSSV hợp lệ trong DB) ===
    if (ocrMssv && !bestMssv?.confusionWarning) {
      const mssvStu = byMssv.get(ocrMssv) || null;
      if (mssvStu) {
        const stuExact = normalizeName(mssvStu.name) === ocrName;
        const stuFolded = foldNameNoAccents(mssvStu.name) === ocrFoldedName;
        const classMatchMssv = !ocrClass || normalizeClass(mssvStu.lop) === ocrClass;

        if (stuExact || stuFolded) {
          return {
            method: stuExact ? "Họ tên + MSSV" : "Họ tên (EN) + MSSV",
            status: "Khớp Họ tên + MSSV",
            autoEligible: true,
            matchedStudent: mssvStu,
            candidates: [mssvStu],
            fieldCheck: {
              name: stuExact ? "KHỚP" : "KHỚP (KHÔNG DẤU)",
              mssv: "KHỚP",
              lop: ocrClass ? (classMatchMssv ? "KHỚP" : "KHÔNG KHỚP") : "KHÔNG CÓ TRÊN ẢNH"
            },
            conclusion: "XÁC ĐỊNH ĐÚNG SINH VIÊN (HỌ TÊN + MSSV).",
            reason: ""
          };
        }

        const conflictsOtherStudent =
          effectiveNameMatches.length > 0 && !effectiveNameMatches.some((s) => s.mssv === mssvStu.mssv);
        if (conflictsOtherStudent) {
          const cands = [mssvStu, ...effectiveNameMatches.filter((s) => s.mssv !== mssvStu.mssv)];
          return {
            method: "Họ tên + MSSV (Mâu thuẫn)",
            status: "Thông tin mâu thuẫn",
            autoEligible: false,
            matchedStudent: null,
            candidates: cands,
            fieldCheck: { name: "SAI (TRÙNG SV KHÁC)", mssv: "KHỚP", lop: classMatchMssv ? (ocrClass ? "KHỚP" : "THIẾU") : "KHÔNG KHỚP" },
            conclusion: "KHÔNG TỰ ĐỘNG LƯU — MSSV ĐÚNG NHƯNG HỌ TÊN TRÙNG VỚI SINH VIÊN KHÁC.",
            reason: `MSSV ${mssvStu.mssv} thuộc về "${mssvStu.name}" nhưng OCR đọc Họ tên là "${ocrName}".`
          };
        }

        return {
          method: "Chỉ MSSV",
          status: "Khớp MSSV",
          autoEligible: true,
          matchedStudent: mssvStu,
          candidates: [mssvStu],
          fieldCheck: {
            name: ocrName ? "KHÔNG RÕ (ƯU TIÊN MSSV)" : "KHÔNG CÓ TRÊN ẢNH",
            mssv: "KHỚP",
            lop: ocrClass ? (classMatchMssv ? "KHỚP" : "KHÔNG KHỚP") : "KHÔNG CÓ TRÊN ẢNH"
          },
          conclusion: "XÁC ĐỊNH ĐÚNG SINH VIÊN THEO MSSV.",
          reason: ""
        };
      }
    }

    // === TẦNG 2: KHỚP THEO HỌ TÊN DUY NHẤT (Chỉ cần quét được Họ và tên) ===
    if (effectiveNameMatches.length === 1) {
      const matchedStu = effectiveNameMatches[0];
      const classMatch = !ocrClass || normalizeClass(matchedStu.lop) === ocrClass;
      if (!classMatch) {
        return {
          method: "Họ tên + Lớp (Mâu thuẫn)",
          status: "Chờ xác nhận thủ công",
          autoEligible: false,
          matchedStudent: null,
          candidates: effectiveNameMatches,
          fieldCheck: {
            name: isExactAccentedName ? "KHỚP" : "KHỚP (KHÔNG DẤU)",
            mssv: ocrMssv ? "CHƯA KHỚP" : "KHÔNG CÓ TRÊN ẢNH",
            lop: "KHÔNG KHỚP"
          },
          conclusion: "HỌ TÊN KHỚP NHƯNG LỚP TRÊN ẢNH KHÔNG KHỚP.",
          reason: `Lớp đọc được "${ocrClass}" không khớp lớp ${matchedStu.lop} của hồ sơ cùng họ tên.`
        };
      }
      return {
        method: isExactAccentedName ? "Chỉ Họ tên" : "Chỉ Họ tên (Không dấu)",
        status: "Khớp Họ tên",
        autoEligible: true,
        matchedStudent: matchedStu,
        candidates: effectiveNameMatches,
        fieldCheck: {
          name: isExactAccentedName ? "KHỚP" : "KHỚP (KHÔNG DẤU)",
          mssv: ocrMssv ? "CHƯA KHỚP" : "KHÔNG CÓ TRÊN ẢNH",
          lop: ocrClass ? (classMatch ? "KHỚP" : "KHÔNG KHỚP") : "KHÔNG CÓ TRÊN ẢNH"
        },
        conclusion: "XÁC ĐỊNH ĐÚNG SINH VIÊN THEO HỌ VÀ TÊN.",
        reason: ""
      };
    }

    // === TẦNG 3: TRÙNG HỌ TÊN (Thử phân biệt bằng Lớp/Chi hội nếu có) ===
    if (effectiveNameMatches.length > 1) {
      if (ocrClass) {
        const classMatches = effectiveNameMatches.filter((s) => normalizeClass(s.lop) === ocrClass);
        if (classMatches.length === 1) {
          return {
            method: isExactAccentedName ? "Họ tên + Lớp" : "Họ tên (EN) + Lớp",
            status: "Khớp Họ tên + Lớp",
            autoEligible: true,
            matchedStudent: classMatches[0],
            candidates: classMatches,
            fieldCheck: {
              name: isExactAccentedName ? "KHỚP" : "KHỚP (KHÔNG DẤU)",
              mssv: "KHÔNG CÓ TRÊN ẢNH",
              lop: "KHỚP"
            },
            conclusion: "XÁC ĐỊNH ĐÚNG SINH VIÊN (HỌ TÊN + LỚP/CHI HỘI).",
            reason: ""
          };
        }
        if (classMatches.length > 1) {
          return {
            method: "Họ tên + Lớp",
            status: "Trùng họ tên",
            autoEligible: false,
            matchedStudent: null,
            candidates: classMatches,
            fieldCheck: { name: "KHỚP (TRÙNG)", mssv: "THIẾU", lop: "KHỚP (TRÙNG)" },
            conclusion: "TRÙNG NHIỀU SINH VIÊN CÙNG TÊN VÀ LỚP — CẦN XÁC NHẬN THỦ CÔNG.",
            reason: `Có ${classMatches.length} sinh viên trùng cả Họ tên và Lớp ${ocrClass}.`
          };
        }
      }

      return {
        method: isExactAccentedName ? "Chỉ Họ tên" : "Chỉ Họ tên (Không dấu)",
        status: "Trùng họ tên",
        autoEligible: false,
        matchedStudent: null,
        candidates: effectiveNameMatches,
        fieldCheck: { name: "TRÙNG NHIỀU HỒ SƠ", mssv: "THIẾU", lop: ocrClass ? "CHƯA KHỚP" : "THIẾU" },
        conclusion: `TRÙNG HỌ TÊN (${effectiveNameMatches.length} TÀI KHOẢN) — CẦN CHỌN ĐÚNG SINH VIÊN.`,
        reason: `Tìm thấy ${effectiveNameMatches.length} tài khoản phù hợp với "${ocrName}".`
      };
    }

    if (bestMssv?.confusionWarning) {
      return {
        method: "MSSV nghi ngờ nhầm ký tự (O/0, I/1, S/5)",
        status: "Thông tin mâu thuẫn",
        autoEligible: false,
        matchedStudent: null,
        candidates: effectiveNameMatches,
        fieldCheck: { name: ocrName ? "CHƯA RÕ" : "THIẾU", mssv: "NGHI NGỜ (O/0, I/1, S/5)", lop: ocrClass ? "CHƯA RÕ" : "THIẾU" },
        conclusion: "CẦN KIỂM TRA THỦ CÔNG DO KÝ TỰ MSSV DỄ NHẦM LẪN.",
        reason: `MSSV OCR "${bestMssv.raw}" chứa ký tự dễ nhầm giữa O/0, I/1, S/5 — không tự động sửa.`
      };
    }

    if (ocrMssv) {
      return {
        method: "MSSV không tồn tại",
        status: "Không tìm thấy sinh viên",
        autoEligible: false,
        matchedStudent: null,
        candidates: [],
        fieldCheck: {
          name: ocrName ? "SAI" : "THIẾU",
          mssv: "SAI (KHÔNG TỒN TẠI)",
          lop: ocrClass ? "CHƯA RÕ" : "THIẾU"
        },
        conclusion: "KHÔNG TÌM THẤY MSSV HOẶC HỌ TÊN TRONG SUPABASE.",
        reason: `MSSV OCR "${ocrMssv}" không tìm thấy trong bảng students.`
      };
    }

    // === GỢI Ý GẦN ĐÚNG (KHÔNG TỰ ĐỘNG LƯU) ===
    const scored = [];
    for (const cand of rankedNames.slice(0, 4)) {
      const foldedCand = foldForFilterOnly(cand.raw);
      for (const item of indexed) {
        if (Math.abs(item.filterName.length - foldedCand.length) > 5) continue;
        const sc = similarity(foldedCand, item.filterName);
        if (sc >= 0.78) {
          scored.push({ student: item.student, score: sc });
        }
      }
    }

    if (scored.length > 0) {
      scored.sort((a, b) => b.score - a.score);
      const uniqueCands = [];
      const seen = new Set();
      for (const s of scored) {
        if (!seen.has(s.student.mssv)) {
          seen.add(s.student.mssv);
          uniqueCands.push(s.student);
        }
        if (uniqueCands.length >= 6) break;
      }
      return {
        method: "Gợi ý gần đúng (Thủ công)",
        status: "Chờ xác nhận thủ công",
        autoEligible: false,
        matchedStudent: null,
        candidates: uniqueCands,
        fieldCheck: { name: "GẦN ĐÚNG (CHƯA KHỚP 100%)", mssv: ocrMssv ? "SAI" : "THIẾU", lop: ocrClass ? "CHƯA RÕ" : "THIẾU" },
        conclusion: "TÊN CHƯA KHỚP CHÍNH XÁC — CẦN XÁC NHẬN THỦ CÔNG.",
        reason: "Hệ thống không tự động gán khi tên chỉ gần giống."
      };
    }

    return {
      method: "Không khớp",
      status: "Không tìm thấy sinh viên",
      autoEligible: false,
      matchedStudent: null,
      candidates: [],
      fieldCheck: { name: ocrName ? "SAI" : "THIẾU", mssv: ocrMssv ? "SAI" : "THIẾU", lop: ocrClass ? "SAI" : "THIẾU" },
      conclusion: "KHÔNG TÌM THẤY SINH VIÊN PHÙ HỢP TRONG SUPABASE.",
      reason: "Không tìm thấy hồ sơ nào khớp với thông tin OCR."
    };
  }

  function isDuplicateCert(mssv, file, fileHash, sessionHashes) {
    if (sessionHashes.has(`${mssv}::${fileHash}`)) return true;
    const certsMap = window.SupabaseService.getState().certs || {};
    const existing = certsMap[mssv] || [];
    return existing.some(
      (c) =>
        Number(c.file_size || 0) === Number(file.size) &&
        String(c.name || "").trim().toLowerCase() === String(file.name || "").trim().toLowerCase()
    );
  }

  // ============================================================================
  // 5. GIAO DIỆN QUẢN LÝ UPLOAD HÀNG LOẠT & DEBUG OCR (ADMIN ONLY)
  // ============================================================================

  const PYTHON_CV_SERVER_URL = "http://127.0.0.1:5055";

  async function tryPythonCvScan(file, students, serverUrl = PYTHON_CV_SERVER_URL) {
    try {
      const formData = new FormData();
      formData.append("image", file);
      formData.append(
        "students",
        JSON.stringify(
          (students || []).map((s) => ({
            mssv: s.mssv,
            name: s.name,
            lop: s.lop || ""
          }))
        )
      );
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const resp = await fetch(`${serverUrl}/api/cv/scan`, {
        method: "POST",
        body: formData,
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (!resp.ok) return null;
      const data = await resp.json();
      if (!data || !data.ok || data.engine === "none") return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  async function openBatchOcrModal(initialFiles, onBatchDone, options = {}) {
    const opts = (options && typeof options === 'object' && !Array.isArray(options)) ? options : {};
    const autoLinkAllFields = !!opts.autoLinkAllFields;
    const user = window.SupabaseService?.getCurrentUser?.();
    if (!user || user.role !== "admin") {
      alert("Chỉ tài khoản Quản trị viên mới có quyền Upload hàng loạt.");
      return;
    }

    const modal = document.getElementById("app-modal");
    const modalTitle = document.getElementById("modal-title");
    const modalContent = document.getElementById("modal-content");
    if (!modal || !modalTitle || !modalContent) return;

    const students = window.SupabaseService.getState().students || [];
    const studentIndex = buildStudentIndex(students);
    const sessionHashes = new Set();

    const items = []; // Mỗi giấy chứng nhận (sau khi tách vùng) là 1 item độc lập
    let selectedItemId = null;
    let isScanning = false;
    let isPaused = false;
    let isBatchSaving = false;
    let debugMode = false;
    let cancelled = false;
    let worker = null;
    let workerPool = [];
    const sourceFolderName = String(opts.sourceFolderName || '').trim();
    let syncDataMode = !!opts.syncDataMode || autoLinkAllFields;
    let statusMessage = (autoLinkAllFields || opts.syncDataMode)
      ? "Đã vào chế độ Đồng bộ hóa dữ liệu: Họ và tên → MSSV → Lớp. Bạn có thể tải ảnh hàng loạt để hệ thống tự nhận diện & liên kết."
      : "Lần 1: Tải trước 1 ảnh mẫu để khoanh ô Họ và tên hoặc MSSV.";
    let processedCount = 0;
    let renderTimer = null;
    let tplMoveHandler = null;
    let tplUpHandler = null;
    let cropMoveHandler = null;
    let cropUpHandler = null;
    const templateRegions = { name: null, mssv: null, lop: null };
    let activeTemplateField = "name"; // "name" | "mssv" | "lop"
    let samplePreviewItem = null; // Ảnh mẫu riêng ở Lần 1
    let templateConfirmed = !!(autoLinkAllFields || opts.syncDataMode); // sync mode: bỏ qua khoanh vùng, vào thẳng Lần 2
    let uploadFolderName = sourceFolderName || ""; // Tên thư mục năm đã xác nhận (vd: 2026)
    let uploadFolderConfirmed = !!sourceFolderName; // nếu có tên từ RAR thì xác nhận sẵn
    let uploadFolderEditing = false; // Đang mở ô nhập tên thư mục
    let uploadFolderDraft = ""; // Nội dung đang nhập
    let ocrTableFilter = "all"; // "all" | "saved" | "recognized" | "notfound"

    async function addFilesAndSplit(fileList) {
      const valid = Array.from(fileList || []).filter(
        (f) => f && (ALLOWED_MIMES.has(f.type) || ALLOWED_EXT_REGEX.test(f.name))
      );
      if (valid.length === 0) return 0;

      let addedCerts = 0;
      for (const f of valid) {
        let rawCanvas = null;
        try {
          const fHash = await computeFileHash(f);
          rawCanvas = await loadOrientedImage(f);
          const parts = detectAndSplitCertificates(rawCanvas);

          for (const part of parts) {
            // Tạo File riêng cho từng giấy đã tách để upload chuẩn xác (nếu chỉ có 1 giấy thì giữ nguyên file gốc)
            let uploadFile = f;
            if (parts.length > 1) {
              const blob = await new Promise((resolve) =>
                part.canvas.toBlob((b) => resolve(b), "image/jpeg", 0.92)
              );
              const base = f.name.replace(/\.[^.]+$/, "");
              uploadFile = new File([blob], `${base}_part${part.partIndex}.jpg`, { type: "image/jpeg" });
            }

            const id = `ocr_${items.length + 1}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            items.push({
              id,
              file: uploadFile,
              partLabel: part.totalParts > 1 ? part.label : "Giấy đơn",
              rightHalfStartRatio: part.rightHalfStartRatio || 0,
              thumbUrl: part.thumbUrl,
              // Không giữ canvas ảnh gốc trong RAM: ảnh sẽ được đọc lại từ file khi OCR.
              splitCanvas: null,
              fileHash: `${fHash}_p${part.partIndex}`,
              skewAngle: 0,
              previews: [],
              agg: null,
              match: null,
              method: "Chờ OCR",
              status: "Chờ OCR",
              selectedMssv: "",
              searchFilter: "",
              uploading: false,
              error: ""
            });
            addedCerts++;
          }
        } catch (err) {
          const id = `ocr_${items.length + 1}_${Date.now()}`;
          items.push({
            id,
            file: f,
            partLabel: "Lỗi đọc ảnh",
            thumbUrl: BROKEN_THUMB_URL,
            splitCanvas: null,
            fileHash: "",
            skewAngle: 0,
            previews: [],
            agg: null,
            match: null,
            method: "Lỗi đọc ảnh",
            status: "OCR không đọc được thông tin",
            selectedMssv: "",
            searchFilter: "",
            uploading: false,
            error: err.message || "Không mở được ảnh"
          });
          processedCount++;
        } finally {
          releaseCanvas(rawCanvas);
        }
      }

      if (!selectedItemId && items.length > 0) selectedItemId = items[0].id;
      return addedCerts;
    }

    async function loadSingleSampleFile(file) {
      if (!file || !(ALLOWED_MIMES.has(file.type) || ALLOWED_EXT_REGEX.test(file.name))) return false;
      const rawCanvas = await loadOrientedImage(file);
      try {
        const parts = detectAndSplitCertificates(rawCanvas);
        const part = parts[0];
        samplePreviewItem = {
          file,
          thumbUrl: part.thumbUrl,
          previewUrl: makeThumbDataUrl(rawCanvas, 1200, 0.86),
          canvas: null,
          rightHalfStartRatio: part.rightHalfStartRatio || 0
        };
      } finally {
        releaseCanvas(rawCanvas);
      }
      templateConfirmed = false;
      templateRegions.name = null;
      templateRegions.mssv = null;
      templateRegions.lop = null;
      statusMessage = "Đã tải 1 ảnh mẫu. Hãy chọn 'Họ và tên', 'MSSV' hoặc 'Lớp', khoanh ô trên ảnh rồi nhấn 'Xác nhận vùng mẫu'.";
      return true;
    }

    async function scanSingleNormRect(sourceCanvas, normRect, sharedWorker, fieldHint, classHint = "") {
      // Nới vùng quét để không mất chữ cuối của Họ tên / chữ số cuối của MSSV.
      const scanRect = expandNormRect(normRect, 0.12);
      const cropCanvasEl = cropCanvas(
        sourceCanvas,
        Math.round(sourceCanvas.width * scanRect.x),
        Math.round(sourceCanvas.height * scanRect.y),
        Math.max(12, Math.round(sourceCanvas.width * scanRect.w)),
        Math.max(12, Math.round(sourceCanvas.height * scanRect.h))
      );

      const cropBlob = await new Promise((resolve) => cropCanvasEl.toBlob(resolve, "image/png"));
      releaseCanvas(cropCanvasEl);
      if (cropBlob) {
        const pyRes = await tryPythonCvScan(new File([cropBlob], "crop.png", { type: "image/png" }), students);
        if (pyRes && pyRes.match) {
          return {
            extractedName: pyRes.extracted?.name || "",
            extractedMssv: pyRes.extracted?.mssv || "",
            extractedClass: pyRes.extracted?.lop || "",
            match: {
              autoEligible: Boolean(pyRes.match.auto_eligible),
              status: pyRes.match.status || "",
              method: pyRes.match.method || `Python CV (${fieldHint})`,
              matchedStudent: pyRes.match.matched_student || null,
              candidates: pyRes.match.candidates || [],
              reason: pyRes.match.reason || ""
            }
          };
        }
      }

      let tempWorker = null;
      const activeWorker = sharedWorker || (typeof window.Tesseract !== "undefined" ? (tempWorker = await window.Tesseract.createWorker("vie+eng", 1)) : null);
      if (!activeWorker) {
        throw new Error("Không kết nối được Python CV Server và chưa có Tesseract.js.");
      }

      const regionRect = { key: `template_${fieldHint}`, label: fieldHint, ...scanRect };
      const variants = ["soft", "sharp", "adaptive", "inverted"];
      const rawTexts = [];
      try {
        for (const v of variants) {
          if (cancelled) break;
          const prep = createRegionVariant(sourceCanvas, regionRect, v, 1200);
          try {
            const res = await activeWorker.recognize(prep.canvas);
            const txt = String(res?.data?.text || "").trim();
            if (txt) rawTexts.push(txt);
          } finally {
            releaseCanvas(prep.canvas);
          }
        }
      } finally {
        if (tempWorker) {
          try { await tempWorker.terminate(); } catch (_) {}
        }
      }

      const vMatch = visualMatchFromTexts(rawTexts, studentIndex, classHint);
      const normAllText = normalizeClass(rawTexts.join(" "));
      let extractedClass = "";
      if (normAllText) {
        const classTokens = new Set();
        rawTexts.forEach((t) => {
          String(t)
            .split(/[\s,;:|/()]+/)
            .forEach((tok) => {
              const n = normalizeClass(tok);
              if (n) classTokens.add(n);
            });
        });
        let bestScore = 0;
        for (const [classKey, canonical] of studentIndex.knownClassesMap) {
          if (!classKey) continue;
          let score = 0;
          if (normAllText.includes(classKey)) {
            score = 1000 + classKey.length;
          } else if (classKey.length >= 5) {
            for (const tok of classTokens) {
              if (tok.length < 4 || Math.abs(tok.length - classKey.length) > 1) continue;
              if (levenshtein(tok, classKey) <= 1) {
                score = Math.max(score, classKey.length);
              }
            }
          }
          if (score > bestScore) {
            bestScore = score;
            extractedClass = canonical;
          }
        }
      }
      return {
        extractedName: vMatch?.extractedName || "",
        extractedMssv: vMatch?.extractedMssv || "",
        extractedClass,
        match: vMatch
      };
    }

    async function runOcrForSingleItem(item, ocrWorker, full5Regions) {
      if (!item.file) throw new Error("Không có dữ liệu ảnh để OCR.");
      // Đọc lại ảnh từ file ngay lúc OCR rồi giải phóng sau khi xong → không giữ ảnh gốc cho cả hàng trăm file.
      const sourceCanvas = await loadOrientedImage(item.file);
      try {
        await processOcrForSingleItem(item, sourceCanvas, ocrWorker, full5Regions);
      } finally {
        releaseCanvas(sourceCanvas);
      }
    }

    async function processOcrForSingleItem(item, sourceCanvas, ocrWorker, full5Regions) {
      // Nếu người dùng đã khoanh vùng mẫu (Họ tên / MSSV / Lớp), chỉ quét đúng các vùng đó.
      if (templateRegions.name || templateRegions.mssv || templateRegions.lop) {
        let nameRes = null;
        let mssvRes = null;
        let lopRes = null;
        const hasIdentityRegion = Boolean(templateRegions.name || templateRegions.mssv);

        if (templateRegions.lop && !cancelled) {
          lopRes = await scanSingleNormRect(sourceCanvas, templateRegions.lop, ocrWorker, "Lớp");
        }
        const classHint = normalizeClass(lopRes?.extractedClass || "");
        if (templateRegions.mssv && !cancelled) {
          mssvRes = await scanSingleNormRect(sourceCanvas, templateRegions.mssv, ocrWorker, "MSSV", classHint);
        }
        if (templateRegions.name && !cancelled && !(mssvRes?.match?.autoEligible)) {
          nameRes = await scanSingleNormRect(sourceCanvas, templateRegions.name, ocrWorker, "Họ tên", classHint);
        }

        const chosen = !hasIdentityRegion
          ? null
          : (mssvRes?.match?.autoEligible ? mssvRes : null) ||
            (nameRes?.match?.autoEligible ? nameRes : null) ||
            mssvRes ||
            nameRes;

        const candidateClasses = new Set(
          (chosen?.match?.candidates || []).map((s) => normalizeClass(s.lop)).filter(Boolean)
        );
        const inferredClass =
          candidateClasses.size === 1
            ? (chosen.match.candidates.find((s) => normalizeClass(s.lop))?.lop || "")
            : "";

        item.agg = {
          bestName: (nameRes?.extractedName || chosen?.match?.matchedStudent?.name)
            ? { raw: nameRes?.extractedName || chosen?.match?.matchedStudent?.name }
            : null,
          bestMssv: (mssvRes?.extractedMssv || chosen?.match?.matchedStudent?.mssv)
            ? { raw: mssvRes?.extractedMssv || chosen?.match?.matchedStudent?.mssv }
            : null,
          bestClass: lopRes?.extractedClass
            ? { raw: lopRes.extractedClass }
            : chosen?.match?.matchedStudent?.lop
              ? { raw: chosen.match.matchedStudent.lop }
              : inferredClass
                ? { raw: inferredClass }
                : null
        };

        let resolvedMatch = chosen?.match || null;
        if (
          resolvedMatch &&
          !resolvedMatch.matchedStudent &&
          resolvedMatch.candidates?.length &&
          classHint
        ) {
          const byClass = resolvedMatch.candidates.filter((s) => normalizeClass(s.lop) === classHint);
          if (byClass.length === 1) {
            resolvedMatch = {
              ...resolvedMatch,
              autoEligible: true,
              status: "Khớp Họ tên + Lớp",
              method: "Ô mẫu (Họ tên + Lớp)",
              matchedStudent: byClass[0],
              candidates: byClass,
              reason: ""
            };
          }
        }

        const finalMatch = resolvedMatch || {
          autoEligible: false,
          status: lopRes?.extractedClass ? "Chờ xác nhận thủ công" : "Không tìm thấy sinh viên",
          method: "Ô mẫu",
          matchedStudent: null,
          candidates: [],
          reason: lopRes?.extractedClass
            ? `Đọc được lớp "${lopRes.extractedClass}" nhưng chưa đủ Họ tên/MSSV để tự động xác định.`
            : "Không đọc được thông tin từ ô mẫu đã chọn."
        };
        item.match = finalMatch;
        item.method = finalMatch.method;
        item.status = finalMatch.status;

        if (finalMatch.matchedStudent) {
          item.selectedMssv = finalMatch.matchedStudent.mssv;
        } else if (finalMatch.candidates && finalMatch.candidates.length === 1) {
          item.selectedMssv = finalMatch.candidates[0].mssv;
        }
        return;
      }

      // Nếu là giấy song ngữ (trái tiếng Anh, phải tiếng Việt) mà chưa khoanh ô mẫu -> chỉ lấy nửa bên phải (tiếng Việt)
      let ocrTargetCanvas = sourceCanvas;
      let ocrTargetFile = item.file;
      let croppedCanvas = null;
      if (item.rightHalfStartRatio && item.rightHalfStartRatio > 0) {
        const startX = Math.round(sourceCanvas.width * item.rightHalfStartRatio);
        croppedCanvas = cropCanvas(
          sourceCanvas,
          startX,
          0,
          Math.max(20, sourceCanvas.width - startX),
          sourceCanvas.height
        );
        ocrTargetCanvas = croppedCanvas;
        const rightBlob = await new Promise((resolve) => ocrTargetCanvas.toBlob(resolve, "image/jpeg", 0.92));
        if (rightBlob) {
          ocrTargetFile = new File([rightBlob], "vietnamese_right.jpg", { type: "image/jpeg" });
        }
      }

      let deskewedCanvas = null;
      try {
        const pyRes = await tryPythonCvScan(ocrTargetFile, students);
        if (pyRes && pyRes.match) {
          item.agg = {
            bestName: pyRes.extracted?.name ? { raw: pyRes.extracted.name } : null,
            bestMssv: pyRes.extracted?.mssv ? { raw: pyRes.extracted.mssv } : null,
            bestClass: pyRes.extracted?.lop ? { raw: pyRes.extracted.lop } : null
          };
          const match = {
            autoEligible: Boolean(pyRes.match.auto_eligible),
            status: pyRes.match.status || "",
            method: pyRes.match.method || "",
            matchedStudent: pyRes.match.matched_student || null,
            candidates: pyRes.match.candidates || [],
            reason: pyRes.match.reason || ""
          };
          item.match = match;
          item.method = match.method;
          item.status = match.status;

          if (match.matchedStudent) {
            item.selectedMssv = match.matchedStudent.mssv;
          } else if (match.candidates && match.candidates.length === 1) {
            item.selectedMssv = match.candidates[0].mssv;
          }
          return;
        }

        if (!ocrWorker) {
          throw new Error("Không kết nối được Python CV Server (port 5055) và chưa có Tesseract.js.");
        }

        const deskewResult = estimateAndDeskew(ocrTargetCanvas);
        deskewedCanvas = deskewResult.canvas;
        item.skewAngle = deskewResult.skewAngle;

        const regionResults = [];

        const primaryPlan = [
          { region: OCR_REGIONS[0], variant: "soft" },
          { region: OCR_REGIONS[1], variant: "sharp" }
        ];

        for (const step of primaryPlan) {
          if (cancelled) return;
          const prep = createRegionVariant(deskewedCanvas, step.region, step.variant);
          try {
            const res = await ocrWorker.recognize(prep.canvas);
            regionResults.push(
              extractStructuredFromRegion(res?.data, { ...step.region, width: prep.width, height: prep.height }, studentIndex)
            );
          } finally {
            releaseCanvas(prep.canvas);
          }
        }

        let agg = aggregateRegionResults(regionResults, studentIndex);
        let match = evaluateMatch(agg, studentIndex);

        if (full5Regions || !match.autoEligible) {
          const extraPlan = [
            { region: OCR_REGIONS[2], variant: "soft" },
            { region: OCR_REGIONS[3], variant: "sharp" },
            { region: OCR_REGIONS[4], variant: "soft" }
          ];
          for (const step of extraPlan) {
            if (cancelled) return;
            const prep = createRegionVariant(deskewedCanvas, step.region, step.variant);
            try {
              const res = await ocrWorker.recognize(prep.canvas);
              regionResults.push(
                extractStructuredFromRegion(res?.data, { ...step.region, width: prep.width, height: prep.height }, studentIndex)
              );
            } finally {
              releaseCanvas(prep.canvas);
            }
          }
          agg = aggregateRegionResults(regionResults, studentIndex);
          match = evaluateMatch(agg, studentIndex);
        }

        item.agg = agg;
        item.match = match;
        item.method = match.method;
        item.status = match.status;

        if (match.matchedStudent) {
          item.selectedMssv = match.matchedStudent.mssv;
        } else if (match.candidates && match.candidates.length === 1) {
          item.selectedMssv = match.candidates[0].mssv;
        }
      } finally {
        releaseCanvas(deskewedCanvas);
        releaseCanvas(croppedCanvas);
      }
    }

    function fixOcrConfusablesForMssv(rawToken) {
      return String(rawToken || "")
        .toUpperCase()
        .replace(/[OQĐD]/g, "0")
        .replace(/[IL|!]/g, "1")
        .replace(/\]/g, "1")
        .replace(/Z/g, "2")
        .replace(/S/g, "5")
        .replace(/G/g, "6")
        .replace(/B/g, "8")
        .replace(/[^A-Z0-9]/g, "");
    }

    function visualMatchFromTexts(rawTexts, studentIdx, classHint = "") {
      const { byMssv, indexed } = studentIdx;
      const combinedText = rawTexts.join("\n").trim();
      if (!combinedText) return null;
      const normClassHint = normalizeClass(classHint);

      const mssvResult = (key) => ({
        autoEligible: true,
        status: "Khớp vùng quét (MSSV)",
        method: "Khoanh vùng CV (MSSV)",
        matchedStudent: byMssv.get(key),
        candidates: [byMssv.get(key)],
        extractedName: "",
        extractedMssv: key,
        reason: ""
      });

      const mssvCandidates = new Set();
      const addMssvCandidate = (value) => {
        const digits = String(value || "").replace(/\D/g, "");
        if (digits.length >= 4) mssvCandidates.add(digits);
      };
      for (const tok of combinedText.split(/[\s,;:|/()]+/)) {
        addMssvCandidate(normalizeMSSV(tok));
        addMssvCandidate(fixOcrConfusablesForMssv(tok));
      }
      // Ghép các cụm số liền nhau trong cùng một dòng OCR (trường hợp số bị tách).
      for (const text of rawTexts) {
        const runs = String(text)
          .split(/[\s,;:|/()]+/)
          .map((tok) => String(fixOcrConfusablesForMssv(tok) || "").replace(/\D/g, ""))
          .filter((r) => r.length >= 1);
        for (let i = 0; i < runs.length; i++) {
          if (runs[i].length >= 4) addMssvCandidate(runs[i]);
          if (runs[i + 1]) addMssvCandidate(runs[i] + runs[i + 1]);
        }
      }

      const orderedCandidates = Array.from(mssvCandidates).sort((a, b) => b.length - a.length);
      // 1) Khớp chính xác trước (ưu tiên chuỗi dài nhất).
      for (const cand of orderedCandidates) {
        if (byMssv.has(cand)) return mssvResult(cand);
      }
      // 2) Bổ sung số bị thiếu nếu chuỗi là tiền tố duy nhất (ưu tiên đúng Lớp).
      for (const cand of orderedCandidates) {
        let matches = Array.from(byMssv.keys()).filter((k) => k.startsWith(cand));
        if (normClassHint) {
          const byClass = matches.filter((k) => normalizeClass(byMssv.get(k).lop) === normClassHint);
          if (byClass.length) matches = byClass;
        }
        if (matches.length === 1) return mssvResult(matches[0]);
      }
      // 3) Chấp nhận sai lệch nhỏ (1 ký tự, hoặc 2 ký tự nếu trùng Lớp).
      for (const cand of orderedCandidates.slice(0, 6)) {
        let best = [];
        let bestScore = Infinity;
        for (const [key, stu] of byMssv) {
          if (Math.abs(key.length - cand.length) > 2) continue;
          const dist = levenshtein(cand, key);
          if (dist > 2) continue;
          const sameClass = normClassHint && normalizeClass(stu.lop) === normClassHint;
          const score = dist - (sameClass ? 0.5 : 0);
          if (score < bestScore) {
            bestScore = score;
            best = [{ key, dist, sameClass }];
          } else if (score === bestScore) {
            best.push({ key, dist, sameClass });
          }
        }
        if (best.length === 1 && (best[0].dist <= 1 || (best[0].dist === 2 && best[0].sameClass))) {
          return mssvResult(best[0].key);
        }
        if (best.length > 1) {
          const byClass = best.filter((b) => b.sameClass);
          if (byClass.length === 1 && byClass[0].dist <= 2) return mssvResult(byClass[0].key);
        }
      }

      const normFull = ` ${normalizeName(combinedText.replace(/[\r\n]+/g, " "))} `;
      const foldedFull = ` ${foldNameNoAccents(combinedText.replace(/[\r\n]+/g, " "))} `;
      let exactHits = [];
      for (const entry of indexed) {
        if (entry.normName && normFull.includes(` ${entry.normName} `)) {
          exactHits.push(entry.student);
        } else if (entry.foldedName && entry.foldedName.includes(" ") && foldedFull.includes(` ${entry.foldedName} `)) {
          exactHits.push(entry.student);
        }
      }
      if (exactHits.length > 1 && normClassHint) {
        const byClass = exactHits.filter((s) => normalizeClass(s.lop) === normClassHint);
        if (byClass.length === 1) exactHits = byClass;
      }
      if (exactHits.length === 1) {
        return {
          autoEligible: true,
          status: "Khớp vùng quét (Họ tên)",
          method: "Khoanh vùng CV (Họ tên)",
          matchedStudent: exactHits[0],
          candidates: exactHits,
          extractedName: exactHits[0].name,
          extractedMssv: "",
          reason: ""
        };
      }
      if (exactHits.length > 1) {
        return {
          autoEligible: false,
          status: "Trùng họ tên",
          method: "Khoanh vùng CV (Trùng tên)",
          matchedStudent: null,
          candidates: exactHits,
          extractedName: exactHits[0].name,
          extractedMssv: "",
          reason: `Tìm thấy ${exactHits.length} sinh viên trùng họ tên trong vùng khoanh.`
        };
      }

      // OCR có thể cắt mất chữ cuối của Họ tên. Nếu chuỗi đọc được là tiền tố
      // của đúng 1 hồ sơ dài hơn thì bổ sung về đúng họ tên đầy đủ.
      if (exactHits.length === 0) {
        let prefixHits = [];
        const seenPrefix = new Set();
        for (const ln of combinedText.split(/[\r\n]+/)) {
          const cleanLn = stripNamePrefixes(ln);
          const normLn = normalizeName(cleanLn);
          const foldedLn = foldNameNoAccents(cleanLn);
          if (!normLn || normLn.length < 6) continue;
          for (const entry of indexed) {
            const isPrefix =
              (entry.normName && entry.normName.startsWith(normLn + " ")) ||
              (foldedLn && entry.foldedName && entry.foldedName.startsWith(foldedLn + " "));
            if (!isPrefix || seenPrefix.has(entry.student.mssv)) continue;
            seenPrefix.add(entry.student.mssv);
            prefixHits.push(entry.student);
          }
        }
        if (prefixHits.length > 1 && normClassHint) {
          const byClass = prefixHits.filter((s) => normalizeClass(s.lop) === normClassHint);
          if (byClass.length === 1) prefixHits = byClass;
        }
        if (prefixHits.length === 1) {
          return {
            autoEligible: true,
            status: "Khớp vùng quét (Họ tên đầy đủ)",
            method: "Khoanh vùng CV (Họ tên)",
            matchedStudent: prefixHits[0],
            candidates: prefixHits,
            extractedName: prefixHits[0].name,
            extractedMssv: "",
            reason: ""
          };
        }
        if (prefixHits.length > 1) {
          return {
            autoEligible: false,
            status: "Trùng họ tên",
            method: "Khoanh vùng CV (Trùng tên)",
            matchedStudent: null,
            candidates: prefixHits,
            extractedName: prefixHits[0].name,
            extractedMssv: "",
            reason: `Họ tên đọc được có thể là tiền tố của ${prefixHits.length} hồ sơ.`
          };
        }
      }

      const lines = combinedText.split(/[\r\n]+/).map((l) => stripNamePrefixes(l)).filter(Boolean);
      const scored = [];
      for (const ln of lines) {
        const fc = foldForFilterOnly(ln);
        if (!fc || fc.length < 4) continue;
        for (const entry of indexed) {
          if (Math.abs(entry.filterName.length - fc.length) > 6) continue;
          const sc = similarity(fc, entry.filterName);
          if (sc >= 0.72) {
            scored.push({ student: entry.student, score: sc, raw: ln });
          }
        }
        const digitTok = fixOcrConfusablesForMssv(ln);
        if (/^\d{7,13}$/.test(digitTok)) {
          for (const entry of indexed) {
            if (!entry.normMssv || Math.abs(entry.normMssv.length - digitTok.length) > 2) continue;
            const dist = levenshtein(digitTok, entry.normMssv);
            if (dist <= 1) {
              scored.push({ student: entry.student, score: 0.94, raw: digitTok });
            } else if (dist === 2 && entry.normMssv.length >= 8) {
              scored.push({ student: entry.student, score: 0.84, raw: digitTok });
            }
          }
        }
      }

      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        const unique = [];
        const seen = new Set();
        for (const s of scored) {
          if (!seen.has(s.student.mssv)) {
            seen.add(s.student.mssv);
            unique.push(s);
          }
          if (unique.length >= 6) break;
        }
        const top = unique[0];
        const second = unique[1];
        const clearLead = !second || top.score - second.score >= 0.06;
        if (top.score >= 0.78 && clearLead) {
          return {
            autoEligible: true,
            status: "Khớp vùng quét (CV)",
            method: `Khoanh vùng CV (${Math.round(top.score * 100)}%)`,
            matchedStudent: top.student,
            candidates: unique.map((u) => u.student),
            extractedName: top.raw,
            extractedMssv: "",
            reason: ""
          };
        }
        return {
          autoEligible: false,
          status: "Chờ xác nhận thủ công",
          method: "Khoanh vùng CV (Gợi ý)",
          matchedStudent: null,
          candidates: unique.map((u) => u.student),
          extractedName: top.raw,
          extractedMssv: "",
          reason: `Đã đọc "${top.raw}" — chọn đúng sinh viên bên dưới (${Math.round(top.score * 100)}% giống).`
        };
      }

      return {
        autoEligible: false,
        status: "Không tìm thấy sinh viên",
        method: "Khoanh vùng CV",
        matchedStudent: null,
        candidates: [],
        extractedName: lines[0] || combinedText.slice(0, 40),
        extractedMssv: "",
        reason: `Vùng khoanh đọc được: "${combinedText.slice(0, 60)}" nhưng chưa khớp hồ sơ.`
      };
    }

    async function scanCroppedRegionOnItem(item, normRect, autoUploadIfMatched) {
      if (!item || !item.file) return;
      const sourceCanvas = await loadOrientedImage(item.file);
      item.regionScanning = true;
      item.error = "";
      statusMessage = "🔍 Đang quét vùng đã khoanh (đa bộ lọc CV cho mọi font chữ)...";
      renderModal();

      try {
        const cropCanvasEl = cropCanvas(
          sourceCanvas,
          Math.round(sourceCanvas.width * normRect.x),
          Math.round(sourceCanvas.height * normRect.y),
          Math.max(12, Math.round(sourceCanvas.width * normRect.w)),
          Math.max(12, Math.round(sourceCanvas.height * normRect.h))
        );
        const cropBlob = await new Promise((resolve) => cropCanvasEl.toBlob(resolve, "image/png"));
        releaseCanvas(cropCanvasEl);
        if (cropBlob) {
          const pyRes = await tryPythonCvScan(new File([cropBlob], "crop.png", { type: "image/png" }), students);
          if (pyRes && pyRes.match && pyRes.match.auto_eligible && pyRes.match.matched_student) {
            const stu = pyRes.match.matched_student;
            item.agg = {
              bestName: pyRes.extracted?.name ? { raw: pyRes.extracted.name } : item.agg?.bestName || null,
              bestMssv: pyRes.extracted?.mssv ? { raw: pyRes.extracted.mssv } : item.agg?.bestMssv || null,
              bestClass: item.agg?.bestClass || null
            };
            item.match = {
              autoEligible: true,
              status: "Khớp vùng quét (Python CV)",
              method: pyRes.match.method || "Python CV",
              matchedStudent: stu,
              candidates: pyRes.match.candidates || [stu],
              reason: ""
            };
            item.method = item.match.method;
            item.status = item.match.status;
            item.selectedMssv = stu.mssv;
            if (autoUploadIfMatched) {
              await uploadWithRetry(item, stu.mssv, 2);
            }
            statusMessage = `✅ Đã nhận diện vùng khoanh: ${stu.name} (${stu.mssv})`;
            return;
          }
        }

        if (typeof window.Tesseract === "undefined") {
          throw new Error("Không tải được Tesseract.js và Python CV Server chưa bật.");
        }

        const regionRect = { key: "user_crop", label: "Vùng khoanh tay", ...normRect };
        const variants = ["soft", "sharp", "adaptive", "inverted"];
        const rawTexts = [];
        const tempWorker = await window.Tesseract.createWorker("vie+eng", 1);
        try {
          for (const v of variants) {
            const prep = createRegionVariant(sourceCanvas, regionRect, v, 1200);
            try {
              const res = await tempWorker.recognize(prep.canvas);
              const txt = String(res?.data?.text || "").trim();
              if (txt) rawTexts.push(txt);
            } finally {
              releaseCanvas(prep.canvas);
            }
          }
        } finally {
          try { await tempWorker.terminate(); } catch (_) {}
        }

        const vMatch = visualMatchFromTexts(rawTexts, studentIndex);
        if (vMatch) {
          item.agg = {
            bestName: vMatch.extractedName ? { raw: vMatch.extractedName } : item.agg?.bestName || null,
            bestMssv: vMatch.extractedMssv ? { raw: vMatch.extractedMssv } : item.agg?.bestMssv || null,
            bestClass: item.agg?.bestClass || null
          };
          item.match = vMatch;
          item.method = vMatch.method;
          item.status = vMatch.status;
          if (vMatch.matchedStudent) {
            item.selectedMssv = vMatch.matchedStudent.mssv;
            if (autoUploadIfMatched) {
              await uploadWithRetry(item, vMatch.matchedStudent.mssv, 2);
            }
            statusMessage = `✅ Đã nhận diện vùng khoanh: ${vMatch.matchedStudent.name} (${vMatch.matchedStudent.mssv})`;
          } else if (vMatch.candidates && vMatch.candidates.length > 0) {
            item.selectedMssv = vMatch.candidates[0].mssv;
            statusMessage = `⏳ ${vMatch.reason}`;
          } else {
            statusMessage = `⚠️ ${vMatch.reason}`;
          }
        }
      } catch (err) {
        item.error = err.message || "Lỗi quét vùng khoanh";
        statusMessage = "❌ " + item.error;
      } finally {
        releaseCanvas(sourceCanvas);
        item.regionScanning = false;
        renderModal();
        if (typeof onBatchDone === "function") onBatchDone();
      }
    }

    async function runOcrQueue() {
      if (isScanning) return;
      isScanning = true;
      isPaused = false;
      statusMessage = "Đang khởi tạo bộ quét CV AI (Python / Tesseract.js)...";
      renderModal();

      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const runWorkerLoop = async (wk) => {
        while (!cancelled) {
          if (isPaused) {
            statusMessage = "⏸ Đã tạm dừng xử lý. Nhấn Bắt đầu để chạy tiếp.";
            renderModalThrottled();
            await sleep(250);
            continue;
          }
          const nextItem = items.find((i) => i.status === "Chờ OCR" && !i._processing);
          if (!nextItem) break;
          nextItem._processing = true;
          statusMessage = `Đang phân tích ${processedCount + 1}/${items.length} (${nextItem.partLabel})...`;
          renderModalThrottled();
          try {
            await runOcrForSingleItem(nextItem, wk, debugMode);
          } catch (err) {
            nextItem.status = "OCR không đọc được thông tin";
            nextItem.method = "Lỗi OCR";
            nextItem.error = err.message || "Lỗi xử lý ảnh";
          } finally {
            nextItem._processing = false;
          }
          processedCount += 1;
          renderModalThrottled();
          await sleep(BATCH_YIELD_MS);
        }
      };

      try {
        const pendingCount = items.filter((i) => i.status === "Chờ OCR").length;
        const concurrency = Math.max(1, Math.min(3, pendingCount || 1));
        workerPool = [];
        if (typeof window.Tesseract !== "undefined") {
          for (let w = 0; w < concurrency; w++) {
            try {
              const wk = await window.Tesseract.createWorker("vie+eng", 1, {
                logger: (m) => {
                  if (cancelled) return;
                  if (m && m.status === "loading language traineddata") {
                    statusMessage = `Đang tải dữ liệu ngôn ngữ vie+eng (${Math.round((m.progress || 0) * 100)}%)...`;
                    const el = document.getElementById("ocr-status-text");
                    if (el) el.textContent = statusMessage;
                  }
                }
              });
              workerPool.push(wk);
            } catch (_) {}
          }
        }
        worker = workerPool[0] || null;

        const runners = workerPool.length
          ? workerPool.map((wk) => runWorkerLoop(wk))
          : [runWorkerLoop(null)];
        await Promise.all(runners);

        if (!cancelled) {
          statusMessage = "Hoàn tất nhận diện! Kiểm tra bảng kết quả bên dưới.";
        }
      } catch (err) {
        statusMessage = "❌ Lỗi khởi tạo OCR: " + (err.message || err);
      } finally {
        isScanning = false;
        isPaused = false;
        for (const wk of workerPool) {
          try { await wk.terminate(); } catch (_) {}
        }
        workerPool = [];
        worker = null;
        if (!cancelled) {
          renderModal();
          if (typeof onBatchDone === "function") onBatchDone();
        }
      }
    }

    function normalizeFolderKey(value) {
      return String(value || "")
        .normalize("NFC")
        .replace(/\s+/g, "")
        .toLocaleLowerCase("vi");
    }

    function existingFolderLabels() {
      const certs = window.SupabaseService.getState().certs || {};
      const labels = [];
      Object.values(certs).forEach((list) => {
        (list || []).forEach((c) => {
          const m = String(c.uploadedAt || "").match(/\[\[folder:([^\]]+)\]\]/);
          if (!m) return;
          try {
            const label = decodeURIComponent(m[1]).trim();
            if (label) labels.push(label);
          } catch (_) {}
        });
      });
      return labels;
    }

    // Gộp tên trùng nhau: không tính dấu cách, không phân biệt hoa/thường.
    function resolveFolderLabel(raw) {
      const clean = String(raw || "").normalize("NFC").replace(/\s+/g, " ").trim();
      const key = normalizeFolderKey(clean);
      if (!key) return "";
      const existing = existingFolderLabels().find((l) => normalizeFolderKey(l) === key);
      return existing || clean;
    }

    function formatNowFull(folderName) {
      const d = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const base = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      const label = String(folderName || "").trim();
      return label ? `${base} [[folder:${encodeURIComponent(label)}]]` : base;
    }

    async function uploadWithRetry(item, targetMssv, maxRetries) {
      if (!uploadFolderConfirmed || !uploadFolderName) {
        statusMessage = "⚠️ Hãy nhập tên thư mục năm và bấm dấu ✓ trước khi lưu giấy chứng nhận.";
        renderModalThrottled();
        return false;
      }
      item.uploading = true;
      item.error = "";
      renderModalThrottled();
      let lastErr = null;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          await window.SupabaseService.uploadCertificates(targetMssv, [item.file], formatNowFull(uploadFolderName));
          sessionHashes.add(`${targetMssv}::${item.fileHash}`);
          item.uploading = false;
          item.status = "Đã lưu thành công";
          item.selectedMssv = targetMssv;
          return true;
        } catch (err) {
          lastErr = err;
          if (attempt < maxRetries) await new Promise((r) => setTimeout(r, 800));
        }
      }
      item.uploading = false;
      item.status = "Upload thất bại";
      item.error = lastErr ? lastErr.message : "Mất kết nối khi tải ảnh lên.";
      return false;
    }

    async function saveItemsInParallel(list, concurrency = 3) {
      let idx = 0;
      const runners = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
        while (idx < list.length && !cancelled) {
          const it = list[idx++];
          if (it.status === "Đã lưu thành công") continue;
          const target = it.match?.matchedStudent?.mssv || it.selectedMssv;
          if (!target) continue;
          if (!it.fileHash) it.fileHash = await computeFileHash(it.file);
          if (isDuplicateCert(target, it.file, it.fileHash, sessionHashes)) {
            it.status = "Chờ xác nhận thủ công";
            it.error = "Ảnh trùng lặp với giấy chứng nhận đã có trên hồ sơ.";
            continue;
          }
          await uploadWithRetry(it, target, 2);
        }
      });
      await Promise.all(runners);
    }

    function getMatchDisplayHtml(item) {
      const st = item.status;
      if (st === "Đã lưu thành công") {
        return `<span class="badge-status badge-checked">✅ Đã lưu (${escapeHtml(item.method)})</span>`;
      }
      if (
        st === "Khớp Họ tên + MSSV" ||
        st === "Khớp Họ tên + Lớp" ||
        st === "Khớp MSSV" ||
        st === "Khớp Họ tên" ||
        st.startsWith("Khớp vùng quét") || st.startsWith("Khớp theo ánh xạ") || st.startsWith("Khớp dữ liệu Excel") || st.startsWith("Khớp")
      ) {
        return `<span class="badge-status" style="background:#dbeafe; color:#1d4ed8;">✔ ${escapeHtml(st)}</span>`;
      }
      if (st === "Upload thất bại" || st === "Thông tin mâu thuẫn") {
        return `<span class="badge-status" style="background:var(--danger-bg); color:var(--danger);">⚠️ ${escapeHtml(st)}</span>`;
      }
      if (st === "Chờ xác nhận thủ công" || st === "Trùng họ tên") {
        return `<span class="badge-status" style="background:var(--warning-bg); color:var(--warning);">⏳ ${escapeHtml(st)}</span>`;
      }
      if (st === "Không tìm thấy sinh viên" || st === "OCR không đọc được thông tin") {
        return `<span class="badge-status badge-pending">❌ Không tìm thấy</span>`;
      }
      return `<span class="badge-status badge-pending">${escapeHtml(st)}</span>`;
    }

    function renderDetailPanel(item) {
      if (!item) return "";
      const sq = foldForFilterOnly(item.searchFilter);
      const searchMatches = sq
        ? students
            .filter(
              (s) =>
                foldForFilterOnly(s.name).includes(sq) ||
                normalizeMSSV(s.mssv).includes(normalizeMSSV(item.searchFilter)) ||
                normalizeClass(s.lop).includes(normalizeClass(item.searchFilter))
            )
            .slice(0, 50)
        : item.match?.candidates || [];
      const optionList = searchMatches.length > 0 ? searchMatches : students.slice(0, 50);
      const chosenStu = students.find((s) => s.mssv === item.selectedMssv) || null;

      return `
        <div class="excel-card" style="margin-bottom:0; background:#f8fafc;">
          <div style="display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
            <div style="font-weight:700; font-size:13.5px; color:var(--excel-green-dark);">
              🔎 Khoanh vùng quét chữ trực tiếp (bất kể font) &amp; Xác nhận sinh viên
            </div>
            <label style="font-size:12px; display:flex; align-items:center; gap:5px; cursor:pointer;">
              <input id="ocr-auto-upload-crop" type="checkbox" ${item.autoUploadCrop !== false ? "checked" : ""} />
              Tự động upload khi khoanh vùng khớp
            </label>
          </div>
          <div class="ocr-pending-item" style="margin-bottom:0;">
            <div>
              <div id="ocr-crop-wrap" style="position:relative; display:inline-block; max-width:340px; border:2px solid var(--excel-green); border-radius:6px; overflow:hidden; cursor:crosshair; user-select:none; background:#fff;">
                <img id="ocr-detail-img" src="${item.thumbUrl}" alt="Giấy chứng nhận" style="display:block; max-width:340px; max-height:260px; width:auto; height:auto; pointer-events:none;" />
                <canvas id="ocr-crop-overlay" style="position:absolute; left:0; top:0; width:100%; height:100%;"></canvas>
              </div>
              <div style="font-size:11px; color:var(--text-muted); margin-top:4px; display:flex; justify-content:space-between; gap:8px;">
                <span>${item.regionScanning ? "⏳ Đang quét vùng khoanh..." : ""}</span>
                <a id="ocr-open-full-img" href="javascript:void(0)" style="color:var(--excel-green-dark); font-weight:600;">Xem cỡ lớn</a>
              </div>
            </div>
            <div style="display:flex; flex-direction:column; gap:6px; min-width:0;">
              <div style="font-size:12.5px;">
                <strong>Thông tin trên ảnh:</strong>
                Họ tên: <span style="color:var(--excel-green-dark); font-weight:700;">${escapeHtml(item.agg?.bestName?.raw || "(trống)")}</span> •
                MSSV: <strong>${escapeHtml(item.agg?.bestMssv?.raw || "(trống)")}</strong> •
                Lớp/Chi hội: <strong>${escapeHtml(item.agg?.bestClass?.raw || "(trống)")}</strong>
              </div>
              ${
                item.match?.reason
                  ? `<div style="font-size:12.5px; color:var(--danger); font-weight:600;">⚠️ ${escapeHtml(item.match.reason)}</div>`
                  : ""
              }
              ${
                item.error
                  ? `<div style="font-size:12.5px; color:var(--danger); font-weight:600;">❌ ${escapeHtml(item.error)}</div>`
                  : ""
              }

              <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:2px;">
                <input id="ocr-detail-search" type="text" class="excel-input" name="ocr-detail-search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" value="${escapeHtml(item.searchFilter)}" placeholder="Tìm tài khoản sinh viên (Tên, MSSV, Lớp)..." style="flex:1; min-width:170px; padding:5px 8px; font-size:12.5px;" />
                <select id="ocr-detail-select" class="excel-input" style="flex:1; min-width:220px; padding:5px 8px; font-size:12.5px;">
                  <option value="">-- Chọn tài khoản sinh viên --</option>
                  ${optionList
                    .map(
                      (s) =>
                        `<option value="${escapeHtml(s.mssv)}" ${item.selectedMssv === s.mssv ? "selected" : ""}>${escapeHtml(s.name)} | MSSV: ${escapeHtml(s.mssv)} | Lớp: ${escapeHtml(s.lop || "-")}</option>`
                    )
                    .join("")}
                </select>
              </div>

              ${
                chosenStu
                  ? `<div style="font-size:12.5px; padding:6px 8px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:4px;">
                      <strong>Tài khoản đối chiếu:</strong> ${escapeHtml(chosenStu.name)} — MSSV: <strong>${escapeHtml(chosenStu.mssv)}</strong> — Lớp: <strong>${escapeHtml(chosenStu.lop || "-")}</strong>
                    </div>`
                  : ""
              }

              <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:4px;">
                <button id="btn-ocr-confirm-one" type="button" class="btn-excel btn-excel-primary" style="padding:6px 12px; font-size:12.5px;" ${!chosenStu || item.uploading || item.status === "Đã lưu thành công" || !uploadFolderConfirmed ? "disabled" : ""}>
                  ${item.uploading ? "⏳ Đang tải lên..." : "XÁC NHẬN VÀ LƯU GIẤY CHỨNG NHẬN"}
                </button>
                <button id="btn-ocr-defer-one" type="button" class="btn-excel btn-excel-secondary" style="padding:6px 12px; font-size:12.5px;" ${item.uploading ? "disabled" : ""}>
                  Hủy chọn
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    function updateOcrStatusOnly() {
      const statusEl = document.getElementById("ocr-status-text");
      if (statusEl) statusEl.textContent = statusMessage;
      const total = items.length;
      const pct = total > 0 ? Math.round((processedCount / total) * 100) : 0;
      const cntEl = document.getElementById("ocr-progress-count");
      if (cntEl) cntEl.textContent = `${processedCount}/${total} (${pct}%)`;
      const fillEl = document.getElementById("ocr-progress-fill");
      if (fillEl) fillEl.style.width = pct + "%";
    }

    function renderModalThrottled() {
      if (renderTimer) return;
      renderTimer = setTimeout(() => {
        renderTimer = null;
        if (isScanning || isBatchSaving) updateOcrStatusOnly();
        else renderModal();
      }, 300);
    }

    function openFullImage(item) {
      if (!item?.file) return;
      const url = URL.createObjectURL(item.file);
      window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    function isNotFoundStatus(st) {
      return st === "Không tìm thấy sinh viên" || st === "OCR không đọc được thông tin";
    }

    function isFailedItem(it) {
      return it.status === "Upload thất bại" || it.status === "OCR không đọc được thông tin";
    }

    function matchesOcrStat(it, kind) {
      if (kind === "saved") return it.status === "Đã lưu thành công";
      if (kind === "recognized")
        return it.agg !== null && it.status !== "Đã lưu thành công" && !isNotFoundStatus(it.status);
      if (kind === "notfound") return isNotFoundStatus(it.status);
      return true;
    }

    function renderModal() {
      const totalCount = items.length;

      const savedCount = items.filter((i) => i.status === "Đã lưu thành công").length;
      const notFoundCount = items.filter((i) => isNotFoundStatus(i.status)).length;
      const recognizedCount = items.filter(
        (i) => i.agg !== null && i.status !== "Đã lưu thành công" && !isNotFoundStatus(i.status)
      ).length;

      const failedCount = items.filter(isFailedItem).length;
      const readyAutoCount = items.filter(
        (i) => i.match?.autoEligible && i.status !== "Đã lưu thành công" && !i.uploading
      ).length;

      const visibleItems =
        ocrTableFilter === "all" ? items : items.filter((it) => matchesOcrStat(it, ocrTableFilter));

      const pct = totalCount > 0 ? Math.round((processedCount / totalCount) * 100) : 0;
      const selectedItem = visibleItems.find((i) => i.id === selectedItemId) || visibleItems[0] || null;
      const hasAnyTemplate = Boolean(templateRegions.name || templateRegions.mssv || templateRegions.lop);
      const tplFieldLabel = (f) => (f === "name" ? "Họ và tên" : f === "mssv" ? "MSSV" : "Lớp");

      modalTitle.textContent = "☁ UPLOAD HÀNG LOẠT GIẤY CHỨNG NHẬN";
      modalContent.innerHTML = `
        <div style="display:flex; flex-direction:column; gap:12px;">
          ${
            !templateConfirmed
              ? `
            <div id="ocr-sample-drop-zone" class="ocr-drop-zone" style="border-color:#0284c7; background:#f0f9ff;">
              <div style="font-weight:700; font-size:14px; color:#0369a1;">
                🖼 Lần 1: Nhấn để chọn 1 hình ảnh mẫu (chỉ chọn 1 file)
              </div>
              <input id="ocr-sample-file-input" type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png" class="hidden" />
            </div>

            ${
              samplePreviewItem
                ? `
              <div class="excel-card" style="margin-bottom:0; background:#f0f9ff; border:1px solid #bae6fd;">
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
                  <div>
                    <strong style="font-size:13.5px; color:#0369a1;">
                      🎯 Khoanh ô mẫu trên ảnh (có thể khoanh Họ và tên, MSSV, Lớp — các ô được phép chồng lên nhau)
                    </strong>
                  </div>
                  <button id="btn-tpl-confirm" type="button" class="btn-excel btn-excel-primary" style="padding:7px 14px; font-size:12.5px; font-weight:700;" ${!hasAnyTemplate ? "disabled" : ""}>
                    ✅ Xác nhận vùng mẫu &amp; Sang Lần 2
                  </button>
                </div>

                <div style="display:flex; flex-wrap:wrap; gap:12px; align-items:flex-start;">
                  <div>
                    <div id="ocr-template-wrap" style="position:relative; display:inline-block; max-width:680px; border:2px solid #0284c7; border-radius:6px; overflow:hidden; cursor:crosshair; user-select:none; background:#fff;">
                      <img id="ocr-template-img" src="${samplePreviewItem.previewUrl || samplePreviewItem.thumbUrl}" alt="Ảnh mẫu" style="display:block; max-width:100%; max-height:460px; width:auto; height:auto; pointer-events:none;" />
                      <canvas id="ocr-template-overlay" style="position:absolute; left:0; top:0; width:100%; height:100%;"></canvas>
                    </div>
                  </div>

                  <div style="display:flex; flex-direction:column; gap:8px; flex:1; min-width:220px;">
                    <div style="display:flex; gap:8px; flex-wrap:wrap;">
                      <button id="btn-tpl-mode-name" type="button" class="btn-excel ${activeTemplateField === "name" ? "btn-excel-primary" : "btn-excel-secondary"}" style="font-size:12.5px; border-color:#2563eb; ${activeTemplateField === "name" ? "background:#2563eb; color:#fff;" : "color:#1d4ed8;"}">
                        🟦 Quét ô Họ và tên ${templateRegions.name ? "✓" : ""}
                      </button>
                      <button id="btn-tpl-mode-mssv" type="button" class="btn-excel ${activeTemplateField === "mssv" ? "btn-excel-primary" : "btn-excel-secondary"}" style="font-size:12.5px; border-color:#059669; ${activeTemplateField === "mssv" ? "background:#059669; color:#fff;" : "color:#047857;"}">
                        🟩 Quét ô MSSV ${templateRegions.mssv ? "✓" : ""}
                      </button>
                      <button id="btn-tpl-mode-lop" type="button" class="btn-excel ${activeTemplateField === "lop" ? "btn-excel-primary" : "btn-excel-secondary"}" style="font-size:12.5px; border-color:#d97706; ${activeTemplateField === "lop" ? "background:#d97706; color:#fff;" : "color:#b45309;"}">
                        🟨 Quét ô Lớp ${templateRegions.lop ? "✓" : ""}
                      </button>
                      ${
                        hasAnyTemplate
                          ? `<button id="btn-tpl-clear" type="button" class="btn-excel btn-excel-secondary" style="font-size:12px; color:#dc2626;">🗑 Xóa ô đã chọn</button>`
                          : ""
                      }
                    </div>

                    <div style="font-size:12.5px; padding:8px 10px; background:#fff; border:1px solid var(--border); border-radius:6px; line-height:1.5;">
                      <div><strong>Đang chọn vẽ:</strong> ${
                        activeTemplateField === "name"
                          ? '<span style="color:#2563eb; font-weight:700;">🟦 Ô Họ và tên</span>'
                          : activeTemplateField === "mssv"
                            ? '<span style="color:#059669; font-weight:700;">🟩 Ô MSSV</span>'
                            : '<span style="color:#d97706; font-weight:700;">🟨 Ô Lớp</span>'
                      }</div>
                      <div>• Ô Họ và tên: ${templateRegions.name ? '<span style="color:#059669; font-weight:700;">Đã khoanh ✓</span>' : '<span style="color:var(--text-muted);">Chưa khoanh</span>'}</div>
                      <div>• Ô MSSV: ${templateRegions.mssv ? '<span style="color:#059669; font-weight:700;">Đã khoanh ✓</span>' : '<span style="color:var(--text-muted);">Chưa khoanh</span>'}</div>
                      <div>• Ô Lớp: ${templateRegions.lop ? '<span style="color:#059669; font-weight:700;">Đã khoanh ✓</span>' : '<span style="color:var(--text-muted);">Chưa khoanh</span>'}</div>
                    </div>
                  </div>
                </div>
              </div>
            `
                : ""
            }
          `
              : `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding:8px 12px; background:#ecfdf5; border:1px solid #6ee7b7; border-radius:6px;">
              <div style="font-size:12.5px; color:#065f46;">
                ${syncDataMode
                  ? `🔗 <strong>Đã liên kết Ánh xạ cột Excel → Trường dữ liệu (Trang 4):</strong> Họ tên → MSSV → Lớp/Chi hội <span style="color:#0f766e;">(đã bỏ qua Lần 1 và Lần 2)</span>`
                  : `✅ <strong>Đã xác nhận vùng mẫu Lần 1:</strong> ${[templateRegions.name ? "🟦 Ô Họ và tên" : "", templateRegions.mssv ? "🟩 Ô MSSV" : "", templateRegions.lop ? "🟨 Ô Lớp" : ""].filter(Boolean).join(" + ")}`}
              </div>
              ${syncDataMode ? '' : `<button id="btn-tpl-reopen" type="button" class="btn-excel btn-excel-secondary" style="padding:4px 10px; font-size:12px;">↩ Đổi ảnh mẫu / Vẽ lại ô</button>`}
            </div>

            ${syncDataMode ? '' : `
            <div id="ocr-drop-zone" class="ocr-drop-zone">
              <div style="font-weight:700; font-size:14px; color:var(--excel-green-dark);">
                📂 Lần 2: Nhấn để tải hàng loạt hình ảnh khác (hoặc kéo thả vào đây) — Tổng giấy: ${totalCount}
              </div>
              <input id="ocr-modal-file-input" type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png" multiple class="hidden" />
            </div>`}
          `
          }

          <div class="stats-row" style="margin-bottom:0;">
            <div class="stat-cell" data-ocr-stat="all" style="cursor:pointer; ${ocrTableFilter === "all" ? "outline:2px solid #0284c7; background:#f0f9ff;" : ""}" title="Nhấn để xem tất cả các hàng">
              <div class="stat-cell-label">Tổng giấy</div><div class="stat-cell-value">${totalCount}</div>
            </div>
            <div class="stat-cell" data-ocr-stat="saved" style="cursor:pointer; ${ocrTableFilter === "saved" ? "outline:2px solid var(--excel-green); background:#f0fdf4;" : ""}" title="Nhấn để xem các hàng đã lưu">
              <div class="stat-cell-label">Đã lưu</div><div class="stat-cell-value" style="color:var(--excel-green);">${savedCount}</div>
            </div>
            <div class="stat-cell" data-ocr-stat="recognized" style="cursor:pointer; ${ocrTableFilter === "recognized" ? "outline:2px solid var(--warning); background:#fffbeb;" : ""}" title="Nhấn để xem các hàng đã nhận diện">
              <div class="stat-cell-label">Nhận diện</div><div class="stat-cell-value" style="color:var(--warning);">${recognizedCount}</div>
            </div>
            <div class="stat-cell" data-ocr-stat="notfound" style="cursor:pointer; ${ocrTableFilter === "notfound" ? "outline:2px solid var(--danger); background:#fef2f2;" : ""}" title="Nhấn để xem các hàng không tìm thấy">
              <div class="stat-cell-label">Không tìm thấy</div><div class="stat-cell-value" style="color:var(--danger);">${notFoundCount}</div>
            </div>
          </div>

          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; font-size:12.5px; font-weight:600;">
              <span id="ocr-status-text">${escapeHtml(statusMessage)}</span>
              <span id="ocr-progress-count">${processedCount}/${totalCount} (${pct}%)</span>
            </div>
            <div class="ocr-progress-bar-wrap">
              <div class="ocr-progress-bar-fill" id="ocr-progress-fill" style="width:${pct}%;"></div>
            </div>
            <div class="toolbar-row" style="margin-top:6px;">
              <button id="btn-ocr-start" type="button" class="btn-excel btn-excel-primary" style="padding:6px 10px; font-size:12px;" ${(isScanning && !isPaused) || items.every((i) => i.status !== "Chờ OCR") ? "disabled" : ""}>
                ▶ Bắt đầu
              </button>
              <button id="btn-ocr-pause" type="button" class="btn-excel btn-excel-secondary" style="padding:6px 10px; font-size:12px;" ${!isScanning ? "disabled" : ""}>
                ${isPaused ? "▶ Tiếp tục" : "⏸ Tạm dừng"}
              </button>
              <button id="btn-ocr-retry-failed" type="button" class="btn-excel btn-excel-warning" style="padding:6px 10px; font-size:12px;" ${isBatchSaving || isScanning || failedCount === 0 || !uploadFolderConfirmed ? "disabled" : ""}>
                🔄 Thử lại (${failedCount})
              </button>
              <span style="display:inline-flex; align-items:center; gap:6px; padding:4px 8px; border:1.5px solid ${uploadFolderConfirmed ? "#16a34a" : uploadFolderEditing ? "#0284c7" : "#cbd5e1"}; border-radius:6px; background:${uploadFolderConfirmed ? "#f0fdf4" : uploadFolderEditing ? "#e0f2fe" : "#fff"}; font-size:12px; font-weight:700;">
                <span style="color:#0369a1;">Thư mục năm:</span>
                ${
                  uploadFolderConfirmed
                    ? `<span style="color:#15803d;">✓ ${escapeHtml(uploadFolderName)}</span>
                       <button id="ocr-upload-folder-change" type="button" class="btn-excel btn-excel-secondary" style="padding:2px 8px; font-size:12px;" title="Đổi thư mục năm">＋</button>`
                    : uploadFolderEditing
                      ? `<button id="ocr-upload-folder-confirm" type="button" class="btn-excel btn-excel-primary" style="padding:3px 9px; font-size:13px;" title="Xác nhận thư mục">✓</button>
                         <input id="ocr-upload-folder-input" class="excel-input" type="text" placeholder="Nhập" value="${escapeHtml(uploadFolderDraft)}" style="width:110px; padding:3px 7px; font-size:12px;" />`
                      : `<button id="ocr-upload-folder-add" type="button" class="btn-excel btn-excel-primary" style="padding:3px 10px; font-size:13px;" title="Thêm thư mục năm">＋</button>`
                }
              </span>
            </div>
          </div>

          ${
            ocrTableFilter !== "all"
              ? `<div style="display:flex; align-items:center; gap:8px; font-size:12.5px; padding:6px 10px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:6px;">
                  Đang xem: <strong>${ocrTableFilter === "saved" ? "Đã lưu" : ocrTableFilter === "recognized" ? "Nhận diện" : "Không tìm thấy"}</strong> (${visibleItems.length} hàng)
                  <button id="ocr-clear-table-filter" type="button" class="btn-excel btn-excel-secondary" style="padding:2px 8px; font-size:11.5px;">✕ Bỏ lọc</button>
                </div>`
              : ""
          }

          <div class="bulk-table-scroll" id="ocr-bulk-table-scroll" style="max-height:250px;">
            <table class="excel-table">
              <thead>
                <tr class="col-headers">
                  <th style="width:46px; text-align:center;">STT</th>
                  <th style="width:82px; text-align:center;">Hình ảnh</th>
                  <th>Họ tên</th>
                  <th>MSSV</th>
                  <th>Lớp/Chi hội</th>
                  <th>Đối chiếu</th>
                </tr>
              </thead>
              <tbody>
                ${
                  visibleItems.length === 0
                    ? `<tr><td colspan="6" style="text-align:center; padding:18px; color:var(--text-muted);">${items.length === 0 ? "Chưa có hình ảnh nào được chọn." : "Không có hàng nào phù hợp bộ lọc đang chọn."}</td></tr>`
                    : visibleItems
                        .map(
                          (it, idx) => `
                        <tr class="ocr-result-row ${selectedItem && selectedItem.id === it.id ? "ocr-row-selected" : ""}" data-id="${escapeHtml(it.id)}" style="cursor:pointer;">
                          <td class="row-num-cell">${idx + 1}</td>
                          <td style="text-align:center;">
                            <img src="${it.thumbUrl}" alt="Giấy chứng nhận ${idx + 1}" class="ocr-table-thumb" data-id="${escapeHtml(it.id)}" loading="lazy" decoding="async" title="Nhấn để mở xem ảnh kích thước lớn" />
                          </td>
                          <td>${escapeHtml(it.agg?.bestName?.raw || "-")}</td>
                          <td><strong>${escapeHtml(it.agg?.bestMssv?.raw || "-")}</strong></td>
                          <td>${escapeHtml(it.agg?.bestClass?.raw || "-")}</td>
                          <td>${getMatchDisplayHtml(it)}</td>
                        </tr>
                      `
                        )
                        .join("")
                }
              </tbody>
            </table>
          </div>

          ${renderDetailPanel(selectedItem)}

          <div style="display:flex; justify-content:flex-end; align-items:center; gap:10px; padding-top:8px; border-top:1px solid var(--border);">
            <span style="font-size:12.5px; color:var(--text-muted);">Sẵn sàng lưu: <strong>${readyAutoCount}</strong></span>
            ${!uploadFolderConfirmed ? `<span style="font-size:12.5px; color:var(--danger); font-weight:700;">⚠️ Nhập tên thư mục năm và bấm ✓ để lưu</span>` : ""}
            <button id="btn-ocr-save-eligible" type="button" class="btn-excel btn-excel-primary" style="padding:10px 22px; font-size:14px; font-weight:700;" ${isBatchSaving || readyAutoCount === 0 || !uploadFolderConfirmed ? "disabled" : ""}>
              ✅ XÁC NHẬN &amp; LƯU TẤT CẢ (${readyAutoCount})
            </button>
          </div>
        </div>
      `;

      bindEvents(selectedItem);
    }

    function bindEvents(selectedItem) {
      const sampleDropZone = document.getElementById("ocr-sample-drop-zone");
      const sampleFileInp = document.getElementById("ocr-sample-file-input");
      if (sampleDropZone && sampleFileInp) {
        sampleDropZone.addEventListener("click", () => sampleFileInp.click());
        sampleDropZone.addEventListener("dragover", (e) => {
          e.preventDefault();
          sampleDropZone.classList.add("dragover");
        });
        sampleDropZone.addEventListener("dragleave", () => sampleDropZone.classList.remove("dragover"));
        sampleDropZone.addEventListener("drop", async (e) => {
          e.preventDefault();
          sampleDropZone.classList.remove("dragover");
          const firstFile = e.dataTransfer?.files?.[0];
          if (firstFile && (await loadSingleSampleFile(firstFile))) {
            renderModal();
          }
        });
        sampleFileInp.addEventListener("change", async (e) => {
          const firstFile = e.target.files?.[0];
          e.target.value = "";
          if (firstFile && (await loadSingleSampleFile(firstFile))) {
            renderModal();
          }
        });
      }

      document.getElementById("btn-tpl-confirm")?.addEventListener("click", () => {
        if (!templateRegions.name && !templateRegions.mssv && !templateRegions.lop) return;
        templateConfirmed = true;
        statusMessage = "Lần 2: Đã xác nhận vùng mẫu! Hãy chọn hàng loạt hình ảnh để tự động quét & tải lên.";
        renderModal();
      });

      document.getElementById("btn-tpl-reopen")?.addEventListener("click", () => {
        templateConfirmed = false;
        statusMessage = "Lần 1: Chọn lại ảnh mẫu hoặc vẽ lại ô Họ và tên / MSSV / Lớp rồi nhấn Xác nhận.";
        renderModal();
      });

      const dropZone = document.getElementById("ocr-drop-zone");
      const fileInp = document.getElementById("ocr-modal-file-input");

      if (dropZone && fileInp) {
        dropZone.addEventListener("click", () => fileInp.click());
        dropZone.addEventListener("dragover", (e) => {
          e.preventDefault();
          dropZone.classList.add("dragover");
        });
        dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
        dropZone.addEventListener("drop", async (e) => {
          e.preventDefault();
          dropZone.classList.remove("dragover");
          const added = await addFilesAndSplit(e.dataTransfer?.files);
          if (added > 0) {
            if (templateRegions.name || templateRegions.mssv || templateRegions.lop) {
              statusMessage = `Đã thêm ${added} ảnh mới — đang tự động quét & upload theo ô mẫu đã chọn...`;
              renderModal();
              runOcrQueue();
            } else {
              statusMessage = `Đã tải ${items.length} ảnh. Hãy chọn 'Họ và tên', 'MSSV' hoặc 'Lớp', khoanh 1 ô trên ảnh mẫu rồi nhấn 'Bắt đầu quét hàng loạt'.`;
              renderModal();
            }
          }
        });
        fileInp.addEventListener("change", async (e) => {
          const files = e.target.files;
          const added = await addFilesAndSplit(files);
          e.target.value = "";
          if (added > 0) {
            if (templateRegions.name || templateRegions.mssv || templateRegions.lop) {
              statusMessage = `Đã thêm ${added} ảnh mới — đang tự động quét & upload theo ô mẫu đã chọn...`;
              renderModal();
              runOcrQueue();
            } else {
              statusMessage = `Đã tải ${items.length} ảnh. Hãy chọn 'Họ và tên', 'MSSV' hoặc 'Lớp', khoanh 1 ô trên ảnh mẫu rồi nhấn 'Bắt đầu quét hàng loạt'.`;
              renderModal();
            }
          }
        });
      }

      document.getElementById("btn-tpl-mode-name")?.addEventListener("click", () => {
        activeTemplateField = "name";
        renderModal();
      });
      document.getElementById("btn-tpl-mode-mssv")?.addEventListener("click", () => {
        activeTemplateField = "mssv";
        renderModal();
      });
      document.getElementById("btn-tpl-mode-lop")?.addEventListener("click", () => {
        activeTemplateField = "lop";
        renderModal();
      });
      document.getElementById("btn-tpl-clear")?.addEventListener("click", () => {
        templateRegions.name = null;
        templateRegions.mssv = null;
        templateRegions.lop = null;
        renderModal();
      });
      document.getElementById("btn-ocr-run-template")?.addEventListener("click", () => runOcrQueue());

      const tplWrap = document.getElementById("ocr-template-wrap");
      const tplCanvas = document.getElementById("ocr-template-overlay");
      const tplImg = document.getElementById("ocr-template-img");
      if (tplWrap && tplCanvas) {
        let tplDragging = false;
        let tStartX = 0;
        let tStartY = 0;
        let tCurX = 0;
        let tCurY = 0;

        const drawSavedTemplateBoxes = () => {
          const rect = tplWrap.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          tplCanvas.width = Math.round(rect.width);
          tplCanvas.height = Math.round(rect.height);
          const ctx = tplCanvas.getContext("2d");
          ctx.clearRect(0, 0, tplCanvas.width, tplCanvas.height);

          const drawNorm = (nr, stroke, fill, label) => {
            if (!nr) return;
            const x = nr.x * tplCanvas.width;
            const y = nr.y * tplCanvas.height;
            const w = nr.w * tplCanvas.width;
            const h = nr.h * tplCanvas.height;
            ctx.fillStyle = fill;
            ctx.fillRect(x, y, w, h);
            ctx.strokeStyle = stroke;
            ctx.lineWidth = 2;
            ctx.strokeRect(x, y, w, h);
            ctx.fillStyle = stroke;
            ctx.font = "bold 11px sans-serif";
            ctx.fillText(label, x + 3, Math.max(12, y - 4));
          };

          drawNorm(templateRegions.name, "#2563eb", "rgba(37, 99, 235, 0.16)", "Họ và tên");
          drawNorm(templateRegions.mssv, "#059669", "rgba(5, 150, 105, 0.16)", "MSSV");
          drawNorm(templateRegions.lop, "#d97706", "rgba(217, 119, 6, 0.16)", "Lớp");

          if (tplDragging) {
            const x = Math.min(tStartX, tCurX);
            const y = Math.min(tStartY, tCurY);
            const w = Math.abs(tCurX - tStartX);
            const h = Math.abs(tCurY - tStartY);
            if (w >= 4 && h >= 4) {
              const dragStroke = activeTemplateField === "name" ? "#2563eb" : activeTemplateField === "mssv" ? "#059669" : "#d97706";
              const dragFill = activeTemplateField === "name" ? "rgba(37, 99, 235, 0.22)" : activeTemplateField === "mssv" ? "rgba(5, 150, 105, 0.22)" : "rgba(217, 119, 6, 0.22)";
              ctx.fillStyle = dragFill;
              ctx.fillRect(x, y, w, h);
              ctx.strokeStyle = dragStroke;
              ctx.lineWidth = 2;
              ctx.strokeRect(x, y, w, h);
            }
          }
        };

        if (tplImg && !tplImg.complete) {
          tplImg.addEventListener("load", drawSavedTemplateBoxes, { once: true });
        }
        setTimeout(drawSavedTemplateBoxes, 30);

        tplWrap.addEventListener("mousedown", (e) => {
          if (isScanning) return;
          const rect = tplWrap.getBoundingClientRect();
          tStartX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
          tStartY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
          tCurX = tStartX;
          tCurY = tStartY;
          tplDragging = true;
        });

        if (tplMoveHandler) window.removeEventListener("mousemove", tplMoveHandler);
        if (tplUpHandler) window.removeEventListener("mouseup", tplUpHandler);
        tplMoveHandler = (e) => {
          if (!tplDragging) return;
          const rect = tplWrap.getBoundingClientRect();
          tCurX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
          tCurY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
          drawSavedTemplateBoxes();
        };
        window.addEventListener("mousemove", tplMoveHandler);

        tplUpHandler = () => {
          if (!tplDragging) return;
          tplDragging = false;
          const cw = tplCanvas.width || 1;
          const ch = tplCanvas.height || 1;
          const x = Math.min(tStartX, tCurX);
          const y = Math.min(tStartY, tCurY);
          const w = Math.abs(tCurX - tStartX);
          const h = Math.abs(tCurY - tStartY);
          if (w >= 14 && h >= 10) {
            templateRegions[activeTemplateField] = {
              x: Math.max(0, x / cw),
              y: Math.max(0, y / ch),
              w: Math.min(1, w / cw),
              h: Math.min(1, h / ch)
            };
            const _fieldLabel = activeTemplateField === "name" ? "Họ và tên" : activeTemplateField === "mssv" ? "MSSV" : "Lớp";
            if (autoLinkAllFields) {
              const order = ["name", "mssv", "lop"];
              const next = order.find((k) => !templateRegions[k]);
              if (next) {
                activeTemplateField = next;
                const nextLabel = next === "name" ? "Họ và tên" : next === "mssv" ? "MSSV" : "Lớp";
                statusMessage = `Đã liên kết ô ${_fieldLabel}. Tiếp tục khoanh ô ${nextLabel} (tự động chuyển để liên kết đủ 3 ô).`;
              } else {
                statusMessage = "Đã liên kết đủ 3 ô Họ và tên, MSSV, Lớp. Bạn có thể nhấn \"Xác nhận vùng mẫu & Sang Lần 2\".";
              }
            } else {
              statusMessage = `Đã chọn ô ${_fieldLabel}! Bạn có thể thêm ảnh khác hoặc nhấn 'Bắt đầu quét hàng loạt'.`;
            }
            renderModal();
          } else {
            drawSavedTemplateBoxes();
          }
        };
        window.addEventListener("mouseup", tplUpHandler);
      }

      document.getElementById("btn-ocr-start")?.addEventListener("click", () => {
        if (isScanning) {
          if (isPaused) {
            isPaused = false;
            statusMessage = "▶ Tiếp tục quét...";
            renderModal();
          }
          return;
        }
        runOcrQueue();
      });
      document.getElementById("btn-ocr-pause")?.addEventListener("click", () => {
        isPaused = !isPaused;
        renderModal();
      });
      const confirmUploadFolder = () => {
        const label = resolveFolderLabel(uploadFolderDraft);
        if (!label) {
          statusMessage = "⚠️ Hãy nhập tên thư mục năm vào ô 'Nhập' trước khi xác nhận.";
          renderModal();
          return;
        }
        uploadFolderName = label;
        uploadFolderConfirmed = true;
        uploadFolderEditing = false;
        statusMessage = `✅ Đã chọn thư mục năm ${label}: giấy chứng nhận sẽ được lưu vào thư mục này.`;
        if (isScanning) updateOcrStatusOnly();
        else renderModal();
      };
      document.getElementById("ocr-upload-folder-add")?.addEventListener("click", () => {
        uploadFolderEditing = true;
        uploadFolderDraft = "";
        renderModal();
        setTimeout(() => document.getElementById("ocr-upload-folder-input")?.focus(), 0);
      });
      document.getElementById("ocr-upload-folder-change")?.addEventListener("click", () => {
        uploadFolderEditing = true;
        uploadFolderDraft = uploadFolderName;
        uploadFolderConfirmed = false;
        renderModal();
        setTimeout(() => {
          const input = document.getElementById("ocr-upload-folder-input");
          input?.focus();
          input?.select();
        }, 0);
      });
      document.getElementById("ocr-upload-folder-input")?.addEventListener("input", (e) => {
        uploadFolderDraft = e.target.value;
      });
      document.getElementById("ocr-upload-folder-input")?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          confirmUploadFolder();
        }
      });
      document.getElementById("ocr-upload-folder-confirm")?.addEventListener("click", confirmUploadFolder);
      document.getElementById("btn-ocr-toggle-debug")?.addEventListener("click", () => {
        debugMode = !debugMode;
        renderModal();
      });

      document.getElementById("btn-ocr-save-eligible")?.addEventListener("click", async () => {
        isBatchSaving = true;
        renderModal();
        const eligible = items.filter(
          (i) => i.match?.autoEligible && i.status !== "Đã lưu thành công" && !i.uploading
        );
        await saveItemsInParallel(eligible, 3);
        isBatchSaving = false;
        renderModal();
        if (typeof onBatchDone === "function") onBatchDone();
      });

      document.getElementById("btn-ocr-retry-failed")?.addEventListener("click", async () => {
        if (isScanning) return;
        const failed = items.filter(isFailedItem);
        if (!failed.length) return;
        failed.forEach((it) => {
          it.status = "Chờ OCR";
          it.method = "Chờ OCR";
          it.error = "";
          it.match = null;
          it.agg = null;
          it.uploading = false;
          it._processing = false;
        });
        processedCount = items.filter((i) => i.status !== "Chờ OCR").length;
        ocrTableFilter = "all";
        statusMessage = `Đã đặt lại ${failed.length} giấy lỗi. Bắt đầu quét lại...`;
        renderModal();
        runOcrQueue();
      });

      modalContent.querySelectorAll("[data-ocr-stat]").forEach((el) => {
        el.addEventListener("click", () => {
          const kind = el.dataset.ocrStat;
          ocrTableFilter = kind;
          const first = kind === "all" ? items[0] : items.find((it) => matchesOcrStat(it, kind));
          if (first) selectedItemId = first.id;
          renderModal();
          setTimeout(() => {
            document.getElementById("ocr-bulk-table-scroll")?.scrollIntoView({ block: "nearest" });
          }, 0);
        });
      });

      document.getElementById("ocr-clear-table-filter")?.addEventListener("click", () => {
        ocrTableFilter = "all";
        renderModal();
      });

      modalContent.querySelectorAll(".ocr-table-thumb").forEach((imgEl) => {
        imgEl.addEventListener("click", (e) => {
          e.stopPropagation();
          const it = items.find((x) => x.id === imgEl.dataset.id);
          openFullImage(it);
        });
      });

      modalContent.querySelectorAll(".ocr-result-row").forEach((row) => {
        row.addEventListener("click", () => {
          selectedItemId = row.dataset.id;
          renderModal();
        });
      });

      if (selectedItem) {
        document.getElementById("ocr-open-full-img")?.addEventListener("click", () => {
          openFullImage(selectedItem);
        });

        document.getElementById("ocr-auto-upload-crop")?.addEventListener("change", (e) => {
          selectedItem.autoUploadCrop = Boolean(e.target.checked);
        });

        const cropWrap = document.getElementById("ocr-crop-wrap");
        const cropCanvasEl = document.getElementById("ocr-crop-overlay");
        if (cropWrap && cropCanvasEl) {
          let dragging = false;
          let startX = 0;
          let startY = 0;
          let curX = 0;
          let curY = 0;

          const syncOverlaySize = () => {
            const rect = cropWrap.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              cropCanvasEl.width = Math.round(rect.width);
              cropCanvasEl.height = Math.round(rect.height);
            }
          };

          const drawBox = () => {
            const ctx = cropCanvasEl.getContext("2d");
            ctx.clearRect(0, 0, cropCanvasEl.width, cropCanvasEl.height);
            const x = Math.min(startX, curX);
            const y = Math.min(startY, curY);
            const w = Math.abs(curX - startX);
            const h = Math.abs(curY - startY);
            if (w < 4 || h < 4) return;
            ctx.fillStyle = "rgba(16, 185, 129, 0.18)";
            ctx.fillRect(x, y, w, h);
            ctx.strokeStyle = "#059669";
            ctx.lineWidth = 2;
            ctx.strokeRect(x, y, w, h);
          };

          cropWrap.addEventListener("mousedown", (e) => {
            if (selectedItem.regionScanning) return;
            syncOverlaySize();
            const rect = cropWrap.getBoundingClientRect();
            startX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
            startY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
            curX = startX;
            curY = startY;
            dragging = true;
          });

          if (cropMoveHandler) window.removeEventListener("mousemove", cropMoveHandler);
          if (cropUpHandler) window.removeEventListener("mouseup", cropUpHandler);
          cropMoveHandler = (e) => {
            if (!dragging) return;
            const rect = cropWrap.getBoundingClientRect();
            curX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
            curY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
            drawBox();
          };
          window.addEventListener("mousemove", cropMoveHandler);

          cropUpHandler = () => {
            if (!dragging) return;
            dragging = false;
            const cw = cropCanvasEl.width || 1;
            const ch = cropCanvasEl.height || 1;
            const x = Math.min(startX, curX);
            const y = Math.min(startY, curY);
            const w = Math.abs(curX - startX);
            const h = Math.abs(curY - startY);
            if (w >= 14 && h >= 10) {
              const normRect = {
                x: Math.max(0, x / cw),
                y: Math.max(0, y / ch),
                w: Math.min(1, w / cw),
                h: Math.min(1, h / ch)
              };
              const autoUp = selectedItem.autoUploadCrop !== false;
              scanCroppedRegionOnItem(selectedItem, normRect, autoUp);
            }
          };
          window.addEventListener("mouseup", cropUpHandler);
        }

        document.getElementById("ocr-detail-search")?.addEventListener("input", (e) => {
          selectedItem.searchFilter = e.target.value;
          const sq = foldForFilterOnly(selectedItem.searchFilter);
          if (sq) {
            const first = students.find(
              (s) =>
                foldForFilterOnly(s.name).includes(sq) ||
                normalizeMSSV(s.mssv).includes(normalizeMSSV(selectedItem.searchFilter)) ||
                normalizeClass(s.lop).includes(normalizeClass(selectedItem.searchFilter))
            );
            if (first) selectedItem.selectedMssv = first.mssv;
          }
          renderModal();
          const reInp = document.getElementById("ocr-detail-search");
          if (reInp) {
            reInp.focus();
            reInp.setSelectionRange(reInp.value.length, reInp.value.length);
          }
        });

        document.getElementById("ocr-detail-select")?.addEventListener("change", (e) => {
          selectedItem.selectedMssv = e.target.value;
          renderModal();
        });

        document.getElementById("btn-ocr-confirm-one")?.addEventListener("click", async () => {
          if (!selectedItem.selectedMssv) return;
          if (!selectedItem.fileHash) selectedItem.fileHash = await computeFileHash(selectedItem.file);
          if (isDuplicateCert(selectedItem.selectedMssv, selectedItem.file, selectedItem.fileHash, sessionHashes)) {
            selectedItem.error = "Ảnh này đã tồn tại trên hồ sơ sinh viên đã chọn.";
            renderModal();
            return;
          }
          await uploadWithRetry(selectedItem, selectedItem.selectedMssv, 2);
          renderModal();
          if (typeof onBatchDone === "function") onBatchDone();
        });

        document.getElementById("btn-ocr-defer-one")?.addEventListener("click", () => {
          selectedItem.selectedMssv = "";
          selectedItem.status = "Chờ xác nhận thủ công";
          selectedItem.error = "";
          renderModal();
        });
      }
    }

    const closeBtn = document.getElementById("modal-close");
    const onCloseCleanup = () => {
      cancelled = true;
      for (const wk of workerPool) {
        try { wk.terminate(); } catch (e) {}
      }
      workerPool = [];
      if (worker) {
        try { worker.terminate(); } catch (e) {}
        worker = null;
      }
      if (tplMoveHandler) { window.removeEventListener("mousemove", tplMoveHandler); tplMoveHandler = null; }
      if (tplUpHandler) { window.removeEventListener("mouseup", tplUpHandler); tplUpHandler = null; }
      if (cropMoveHandler) { window.removeEventListener("mousemove", cropMoveHandler); cropMoveHandler = null; }
      if (cropUpHandler) { window.removeEventListener("mouseup", cropUpHandler); cropUpHandler = null; }
      closeBtn?.removeEventListener("click", onCloseCleanup);
    };
    closeBtn?.addEventListener("click", onCloseCleanup);

    modal.classList.remove("hidden");
    async function loadImagesFromPendingJobSource() {
      let src = window.__PENDING_UPLOAD_JOB_SOURCE__;
      if (!src || !src.jobId || !src.agent) {
        try {
          const p = new URLSearchParams(window.location.search || '');
          const jobId = String(p.get('jobId') || '').trim();
          const agent = String(p.get('agent') || (window.DESIGN_AGENT_BASE || '') || 'http://127.0.0.1:8765').trim();
          if (jobId && agent) src = { jobId, agent };
        } catch (_) {}
      }
      const hasJob = !!(src && src.jobId && src.agent);
      const hasRecord = !!(src && src.recordId && src.agent);
      const hasInline = !!(src && Array.isArray(src.inlineFiles) && src.inlineFiles.length);
      if (!hasJob && !hasRecord && !hasInline) return 0;
      statusMessage = hasInline ? "Đang nạp ảnh từ Trang 4..." : (hasRecord ? "Đang tải ảnh xem trước từ Trang 4..." : "Đang tải ảnh từ thư mục PNG/output vừa xuất...");
      renderModal();
      try {
        if (hasInline) {
          const dataUrlToBlob = async (dataUrl) => {
            try {
              const res = await fetch(dataUrl);
              return await res.blob();
            } catch (_) {
              // fallback thủ công cho data URL
              const m = String(dataUrl || '').match(/^data:([^;,]+)?(?:;base64)?,(.*)$/i);
              if (!m) throw new Error('Invalid data URL');
              const mime = m[1] || 'image/png';
              const isB64 = /;base64,/i.test(String(dataUrl));
              if (isB64) {
                const bin = atob(m[2] || '');
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                return new Blob([bytes], { type: mime });
              }
              return new Blob([decodeURIComponent(m[2] || '')], { type: mime });
            }
          };
          const downloaded = [];
          let failCount = 0;
          for (const f of src.inlineFiles) {
            try {
              let blob = f.blob || null;
              if (!blob && f.dataUrl) blob = await dataUrlToBlob(f.dataUrl);
              if (!blob && f.buffer) blob = new Blob([f.buffer], { type: f.type || 'image/png' });
              if (!blob) { failCount++; continue; }
              const file = new File([blob], f.name || 'image.png', { type: blob.type || f.type || 'image/png' });
              try { file.__abcJobLog = f.log || null; } catch (_) {}
              downloaded.push(file);
            } catch (e) {
              failCount++;
              console.warn('Không đọc được ảnh inline từ Trang 4:', f?.name, e);
            }
          }
          if (downloaded.length) {
            await addFilesAndSplit(downloaded);
            let preMatched = 0;
            for (const item of items) {
              const log = item?.file?.__abcJobLog;
              if (!log) continue;
              const mssv = normalizeMSSV(log.mssv || '');
              const name = String(log.student_name || '').trim();
              const lop = String(log.lop || log.class_name || log.className || '').trim();
              let stu = null;
              if (mssv) stu = students.find((s) => normalizeMSSV(s.mssv) === mssv) || null;
              if (!stu && name) {
                const nName = normalizeName(name);
                const nameMatches = students.filter((s) => normalizeName(s.name) === nName);
                if (nameMatches.length === 1) stu = nameMatches[0];
                else if (lop) stu = nameMatches.find((s) => normalizeClass(s.className || s.lop) === normalizeClass(lop)) || null;
                if (!stu) stu = nameMatches[0] || null;
              }
              if (stu) {
                item.match = { autoEligible: true, status: 'Khớp dữ liệu Excel (tài khoản con)', method: 'Ánh xạ Excel (Họ tên/MSSV/Lớp)', matchedStudent: stu, candidates: [stu], reason: `Đối chiếu theo ánh xạ Excel Trang 4: ${stu.name || name}${(stu.mssv || mssv) ? ' (' + (stu.mssv || mssv) + ')' : ''}` };
                item.selectedMssv = stu.mssv; item.method = item.match.method; item.status = item.match.status;
                item.agg = { bestName: { raw: stu.name || name || '' }, bestMssv: { raw: stu.mssv || mssv || '' }, bestClass: { raw: stu.className || stu.lop || lop || '' } };
                item.searchFilter = stu.mssv || stu.name || item.searchFilter || '';
                preMatched++;
              } else if (mssv || name) {
                item.status = 'Không tìm thấy sinh viên';
                item.method = 'Ánh xạ Excel (Họ tên/MSSV/Lớp)';
                item.match = { autoEligible: false, status: item.status, method: item.method, matchedStudent: null, candidates: [], reason: `Có dữ liệu từ Excel (${name || ''}${mssv ? ' - ' + mssv : ''}) nhưng chưa có sinh viên khớp trong danh sách tra cứu.` };
                item.agg = { bestName: { raw: name || '' }, bestMssv: { raw: mssv || '' }, bestClass: { raw: lop || '' } };
              }
            }
            statusMessage = preMatched > 0
              ? `Đã nạp ${downloaded.length} ảnh và khớp sẵn ${preMatched}/${downloaded.length} ảnh theo ánh xạ Excel (Họ tên/MSSV/Lớp). Bạn kiểm tra rồi bấm Xác nhận/Lưu.`
              : `Đã nạp ${downloaded.length} ảnh từ Trang 4. Bạn kiểm tra rồi bấm Xác nhận/Lưu.`;
            renderModal();
            return downloaded.length;
          }
          statusMessage = `Không nhận được ảnh từ Trang 4 (nhận ${src.inlineFiles.length} mục, lỗi ${failCount}). Bạn có thể chọn ảnh thủ công.`;
          renderModal();
          return 0;
        }
        const base = String(src.agent || (window.DESIGN_AGENT_BASE || 'http://127.0.0.1:8765')).replace(/\/+$/, '');
        if (typeof location !== 'undefined' && location.protocol === 'https:' && /^http:\/\//i.test(base)) {
          statusMessage = 'Trang đang mở trên HTTPS (GitHub Pages) nên không thể gọi Local Agent http://127.0.0.1:8765 (trình duyệt chặn mixed-content). Hãy mở DiemdanhTKT bản local http://127.0.0.1:5500/index.html rồi bấm Upload GCN lại để tự tải ảnh.';
          renderModal();
          return 0;
        }

        // Lấy token Local Agent (API cần auth)
        let authHeaders = {};
        try {
          const s = await fetch(base + '/api/session', { cache: 'no-store' });
          if (s.ok) {
            const session = await s.json();
            if (session?.token) authHeaders = { 'X-Agent-Token': session.token };
          }
        } catch (_) {}

        // Trường hợp 1 dòng (ảnh xem trước + Họ tên/MSSV/Lớp từ ánh xạ Excel)
        if (hasRecord) {
          const previewUrl = base + '/api/excel/records/' + encodeURIComponent(src.recordId) + '/preview';
          const imgRes = await fetch(previewUrl, { cache: 'no-store', headers: authHeaders });
          if (!imgRes.ok) throw new Error('Không tải được ảnh xem trước.');
          const blob = await imgRes.blob();
          const safeName = (String(src.mssv || src.hoTen || 'record').replace(/[^a-zA-Z0-9_-]+/g, '_') || 'record') + '.png';
          const file = new File([blob], safeName, { type: blob.type || 'image/png' });
          file.__abcJobLog = { filename: safeName, student_name: src.hoTen || '', mssv: src.mssv || '', lop: src.lop || '' };
          await addFilesAndSplit([file]);
          // pre-match
          for (const item of items) {
            const log = item?.file?.__abcJobLog;
            if (!log) continue;
            const mssv = normalizeMSSV(log.mssv || '');
            const name = String(log.student_name || '').trim();
            const lop = String(log.lop || log.class_name || log.className || log['Lớp'] || '').trim();
            let stu = null;
            if (mssv) stu = students.find((s) => normalizeMSSV(s.mssv) === mssv) || null;
            if (!stu && name) { const nName = normalizeName(name); stu = students.find((s) => normalizeName(s.name) === nName) || null; }
            if (stu) {
              item.match = { autoEligible: true, status: 'Khớp dữ liệu Excel (tài khoản con)', method: 'Ánh xạ Excel (Họ tên/MSSV/Lớp)', matchedStudent: stu, candidates: [stu], reason: 'Đối chiếu theo ánh xạ cột Excel từ Trang 4 với tài khoản sinh viên.' };
              item.selectedMssv = stu.mssv; item.method = item.match.method; item.status = item.match.status;
              item.agg = { bestName: { raw: stu.name || '' }, bestMssv: { raw: stu.mssv || '' }, bestClass: { raw: stu.className || '' } };
              item.searchFilter = stu.mssv || stu.name || item.searchFilter || '';
            }
          }
          templateConfirmed = true;
          autoLinkEnabled = true;
          await resolveBatchFolderName(src.folderName || '', { preferJobSource: true });
          statusMessage = `Đã tải ảnh xem trước và liên kết Họ tên/MSSV/Lớp từ ánh xạ Excel. Bạn kiểm tra rồi bấm Xác nhận/Lưu.`;
          renderModal();
          return 1;
        }

        // Lấy log ánh xạ từ job (Họ tên/MSSV/Lớp theo cột Excel đã map ở trang 4) để đối chiếu chính xác.
        let logsByFilename = new Map();
        try {
          const jobRes = await fetch(base + '/api/jobs/' + encodeURIComponent(src.jobId), { cache: 'no-store', headers: authHeaders });
          if (jobRes.ok) {
            const job = await jobRes.json();
            const logs = Array.isArray(job?.result?.logs) ? job.result.logs : [];
            for (const log of logs) {
              const fn = String(log?.filename || '').trim().toLowerCase();
              if (!fn) continue;
              logsByFilename.set(fn, log);
            }
          }
        } catch (_) {}

        const listRes = await fetch(base + '/api/jobs/' + encodeURIComponent(src.jobId) + '/outputs', { cache: 'no-store', headers: authHeaders });
        if (!listRes.ok) {
          let detail = '';
          try { const e = await listRes.json(); detail = e?.detail || e?.message || ''; } catch (_) { try { detail = await listRes.text(); } catch (_) {} }
          throw new Error(`Không lấy được danh sách ảnh output (${listRes.status})${detail ? ': ' + detail : ''}`);
        }
        const data = await listRes.json();
        const files = Array.isArray(data.files) ? data.files : [];
        const downloaded = new Array(files.length).fill(null);
        let doneCount = 0;
        let lastRender = 0;
        const renderProgress = (force) => {
          const now = Date.now();
          if (!force && now - lastRender < 250) return;
          lastRender = now;
          statusMessage = `Đang tải ảnh ${doneCount}/${files.length} từ thư mục PNG/output...`;
          renderModal();
        };
        renderProgress(true);
        const worker = async (idx) => {
          const f = files[idx];
          const fileUrl = f?.url ? (/^https?:\/\//i.test(f.url) ? f.url : (base + f.url)) : '';
          if (!fileUrl) { doneCount++; return; }
          try {
            const imgRes = await fetch(fileUrl, { cache: 'no-store', headers: authHeaders });
            if (!imgRes.ok) { doneCount++; return; }
            const blob = await imgRes.blob();
            const file = new File([blob], f.name || 'image.png', { type: blob.type || 'image/png' });
            try { file.__abcJobLog = logsByFilename.get(String(f.name || '').trim().toLowerCase()) || null; } catch (_) {}
            downloaded[idx] = file;
          } catch (_) {}
          doneCount++;
          renderProgress(false);
        };
        const concurrency = Math.min(6, Math.max(1, files.length));
        let cursor = 0;
        await Promise.all(Array.from({ length: concurrency }, async () => {
          while (cursor < files.length) {
            const idx = cursor++;
            await worker(idx);
          }
        }));
        const downloadedFiles = downloaded.filter(Boolean);
        if (downloadedFiles.length) {
          await addFilesAndSplit(downloadedFiles);

          // Pre-match theo ánh xạ cột Excel (MSSV/Họ tên/Lớp) từ job Trang 4 -> sinh viên trong danh sách.
          let preMatched = 0;
          for (const item of items) {
            const log = item?.file?.__abcJobLog;
            if (!log) continue;
            const mssv = normalizeMSSV(log.mssv || '');
            const name = String(log.student_name || '').trim();
            const lop = String(log.lop || log.class_name || log.className || '').trim();
            let stu = null;
            if (mssv) stu = students.find((s) => normalizeMSSV(s.mssv) === mssv) || null;
            if (!stu && name) {
              const nName = normalizeName(name);
              const nameMatches = students.filter((s) => normalizeName(s.name) === nName);
              if (nameMatches.length === 1) stu = nameMatches[0];
              else if (lop) stu = nameMatches.find((s) => normalizeClass(s.className) === normalizeClass(lop)) || null;
              if (!stu) stu = nameMatches[0] || null;
            }
            if (stu) {
              item.match = {
                autoEligible: true,
                status: 'Khớp dữ liệu Excel (tài khoản con)',
                method: 'Ánh xạ Excel (Họ tên/MSSV/Lớp)',
                matchedStudent: stu,
                candidates: [stu],
                reason: `Đối chiếu theo ánh xạ Excel Trang 4: ${stu.name || name}${(stu.mssv || mssv) ? ' (' + (stu.mssv || mssv) + ')' : ''}`
              };
              item.selectedMssv = stu.mssv;
              item.method = item.match.method;
              item.status = item.match.status;
              item.agg = { bestName: { raw: stu.name || name || '' }, bestMssv: { raw: stu.mssv || mssv || '' }, bestClass: { raw: stu.className || lop || '' } };
              item.searchFilter = stu.mssv || stu.name || item.searchFilter || '';
              preMatched++;
            } else if (mssv || name) {
              item.status = 'Không tìm thấy sinh viên';
              item.method = 'Ánh xạ Excel (Họ tên/MSSV/Lớp)';
              item.match = {
                autoEligible: false,
                status: 'Không tìm thấy sinh viên',
                method: 'Ánh xạ Excel (Họ tên/MSSV/Lớp)',
                matchedStudent: null,
                candidates: [],
                reason: `Có dữ liệu từ Excel (${name || ''}${mssv ? ' - ' + mssv : ''}) nhưng chưa có sinh viên khớp trong danh sách tra cứu.`
              };
              item.agg = { bestName: { raw: name || '' }, bestMssv: { raw: mssv || '' }, bestClass: { raw: lop || '' } };
            }
          }

          statusMessage = preMatched > 0
            ? `Đã tải ${downloadedFiles.length} ảnh và khớp sẵn ${preMatched}/${downloadedFiles.length} ảnh theo ánh xạ Excel (Họ tên/MSSV/Lớp). Bạn kiểm tra rồi bấm Xác nhận/Lưu.`
            : `Đã tải ${downloadedFiles.length} ảnh từ Trang 4. Chưa khớp tự động được tài khoản con.`;
          renderModal();
          return downloadedFiles.length;
        }
        statusMessage = 'Không tìm thấy ảnh output để tải.';
        renderModal();
        return 0;
      } catch (err) {
        console.warn('Không thể tải ảnh từ job source:', err);
        const agentBase = String((src && src.agent) || (window.DESIGN_AGENT_BASE || 'http://127.0.0.1:8765'));
        const isMixed = (typeof location !== 'undefined' && location.protocol === 'https:' && /^http:\/\//i.test(agentBase));
        const errMsg = (err && err.message) ? err.message : 'lỗi kết nối Local Agent';
        statusMessage = isMixed
          ? 'Không tự tải được ảnh vì trang đang mở trên HTTPS (GitHub Pages) nhưng Local Agent là http://127.0.0.1:8765 nên bị trình duyệt chặn (mixed-content). Hãy mở DiemdanhTKT bản local http://127.0.0.1:5500/index.html rồi bấm Upload GCN lại để tự tải ảnh.'
          : `Không tự tải được ảnh từ output Local Agent (${errMsg}). Hãy kiểm tra Local Agent (127.0.0.1:8765) đang chạy, rồi thử lại hoặc chọn ảnh thủ công.`;
        renderModal();
        return 0;
      }
    }

    if (initialFiles && initialFiles.length > 0) {
      await addFilesAndSplit(initialFiles);
    } else if (syncDataMode && window.__PENDING_UPLOAD_JOB_SOURCE__ && (window.__PENDING_UPLOAD_JOB_SOURCE__.jobId || window.__PENDING_UPLOAD_JOB_SOURCE__.recordId || (Array.isArray(window.__PENDING_UPLOAD_JOB_SOURCE__.inlineFiles) && window.__PENDING_UPLOAD_JOB_SOURCE__.inlineFiles.length))) {
      await loadImagesFromPendingJobSource();
    }
    renderModal();
    // Ở chế độ từ Trang 4 (syncDataMode) ảnh đã có ánh xạ Excel -> không chạy OCR lại.
    if (!syncDataMode && items.length > 0) runOcrQueue();
  }

  window.OcrBatchUpload = {
    openBatchOcrModal,
    normalizeName,
    normalizeMSSV,
    normalizeClass,
    detectAndSplitCertificates,
    parseLabeledSegments
  };
})();
