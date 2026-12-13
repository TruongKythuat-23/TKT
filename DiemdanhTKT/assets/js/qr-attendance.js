/**
 * QR CODE CAMERA ATTENDANCE SCANNER (DiemdanhTKT)
 * - Quét mã QR trên thẻ sinh viên tương ứng với MSSV.
 * - Hiển thị ô thông tin: Họ và tên, MSSV, Ngày giờ phút ngay khi quét.
 * - Có nút "Xác nhận" ở góc bên phải trên để tắt camera và quay lại menu Điểm danh.
 */
(function () {
  "use strict";

  let activeScanner = null;
  let isScanningActive = false;
  let lastScannedKey = "";
  let lastScannedAt = 0;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function playBeep(success = true) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = success ? 880 : 320;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => {
        osc.stop();
        ctx.close().catch(() => {});
      }, success ? 120 : 220);
    } catch (_e) {}
  }

  function extractMssvFromQr(decodedText, students) {
    const raw = String(decodedText || "").trim();
    if (!raw) return "";

    // 1. Khớp trực tiếp toàn bộ chuỗi QR
    const direct = students.find((s) => String(s.mssv || "").trim().toLowerCase() === raw.toLowerCase());
    if (direct) return direct.mssv;

    // 2. Tìm chuỗi 8-12 chữ số trong nội dung QR (URL, JSON, text trên thẻ SV)
    const matches = raw.match(/\d{8,12}/g) || [];
    for (const candidate of matches) {
      const found = students.find((s) => String(s.mssv || "").trim() === candidate);
      if (found) return found.mssv;
    }

    // 3. Fallback: trả về chuỗi số đầu tiên nếu có, hoặc raw
    return matches[0] || raw;
  }

  async function stop() {
    isScanningActive = false;
    if (activeScanner) {
      try {
        if (activeScanner.isScanning) {
          await activeScanner.stop();
        }
      } catch (_e) {}
      try {
        activeScanner.clear();
      } catch (_e) {}
      activeScanner = null;
    }
  }

  async function startQrScannerView({ ws, getStudents, getAttendance, formatDateTimeNow, onExit }) {
    if (!ws) return;
    await stop();
    isScanningActive = true;
    lastScannedKey = "";
    lastScannedAt = 0;

    let selectedCameraId = "";
    let cameras = [];
    let scanHistoryCount = 0;

    ws.innerHTML = `
      <div class="panel-header" style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="panel-title" style="margin:0;">📷 Quét Mã QR Điểm Danh</h2>
          <div id="qr-camera-status" style="font-size:12.5px; color:var(--text-muted); margin-top:4px;">
            Đang khởi động camera... Đưa mã QR trên thẻ sinh viên vào khung hình.
          </div>
        </div>
        <button id="btn-qr-exit" class="btn-excel btn-excel-primary" type="button" style="margin-left:auto; padding:8px 18px; font-weight:700; font-size:13.5px;">
          ✅ Xác nhận
        </button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:14px; align-items:start;">
        <div class="excel-card" style="margin-bottom:0;">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px; flex-wrap:wrap;">
            <strong style="font-size:13.5px; color:var(--excel-green-dark);">Khung quét Camera</strong>
            <select id="qr-camera-select" class="excel-input" style="font-size:12px; padding:4px 8px; max-width:220px; display:none;"></select>
          </div>
          <div id="qr-reader-container" style="width:100%; min-height:280px; background:#0f172a; border-radius:6px; overflow:hidden; border:1px solid var(--border);"></div>
          <div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <input id="qr-manual-fallback" class="excel-input" type="text" placeholder="Hoặc nhập/dán nội dung QR thủ công..." style="flex:1; min-width:180px; font-size:12.5px;" />
            <button id="btn-qr-manual-submit" class="btn-excel btn-excel-secondary" type="button" style="font-size:12.5px;">Kiểm tra</button>
          </div>
        </div>

        <div class="excel-card" style="margin-bottom:0;">
          <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
            <strong style="font-size:14px; color:var(--excel-green-dark);">Thông Tin Sinh Viên Vừa Quét</strong>
            <span id="qr-scan-counter" class="status-pill status-pending">Đã quét: 0</span>
          </div>

          <div class="excel-form-grid" style="margin-bottom:12px;">
            <div class="excel-form-row">
              <label class="excel-cell-label" for="qr-result-name">Họ và tên</label>
              <div class="excel-cell-input">
                <input id="qr-result-name" type="text" readonly value="" placeholder="Chờ quét mã QR..." style="font-weight:700; color:var(--excel-green-dark);" />
              </div>
            </div>
            <div class="excel-form-row">
              <label class="excel-cell-label" for="qr-result-mssv">MSSV</label>
              <div class="excel-cell-input">
                <input id="qr-result-mssv" type="text" readonly value="" placeholder="Chờ quét mã QR..." style="font-weight:700;" />
              </div>
            </div>
            <div class="excel-form-row">
              <label class="excel-cell-label" for="qr-result-datetime">Ngày giờ phút</label>
              <div class="excel-cell-input">
                <input id="qr-result-datetime" type="text" readonly value="" placeholder="dd/mm/yyyy HH:MM:SS" />
              </div>
            </div>
          </div>

          <div id="qr-scan-feedback" class="checkin-result-banner banner-info" style="margin-top:0;">
            <span>📷 Sẵn sàng quét mã QR trên thẻ sinh viên...</span>
          </div>
        </div>
      </div>
    `;

    const statusEl = document.getElementById("qr-camera-status");
    const camSelect = document.getElementById("qr-camera-select");
    const nameEl = document.getElementById("qr-result-name");
    const mssvEl = document.getElementById("qr-result-mssv");
    const dtEl = document.getElementById("qr-result-datetime");
    const feedbackEl = document.getElementById("qr-scan-feedback");
    const counterEl = document.getElementById("qr-scan-counter");

    async function handleDecodedQr(decodedText) {
      if (!isScanningActive) return;
      const nowMs = Date.now();
      const students = getStudents();
      const extractedMssv = extractMssvFromQr(decodedText, students);

      if (!extractedMssv) return;
      if (extractedMssv === lastScannedKey && nowMs - lastScannedAt < 2500) {
        return; // Chống quét lặp liên tục cùng 1 thẻ trong 2.5 giây
      }
      lastScannedKey = extractedMssv;
      lastScannedAt = nowMs;

      const now = formatDateTimeNow();
      const stu = students.find(
        (s) => String(s.mssv || "").trim().toLowerCase() === String(extractedMssv).trim().toLowerCase()
      );

      if (!stu) {
        playBeep(false);
        if (nameEl) nameEl.value = "Không tìm thấy sinh viên";
        if (mssvEl) mssvEl.value = extractedMssv;
        if (dtEl) dtEl.value = `${now.date} ${now.time}`;
        if (feedbackEl) {
          feedbackEl.className = "checkin-result-banner banner-error";
          feedbackEl.innerHTML = `<span>❌ Không tìm thấy MSSV <strong>${escapeHtml(extractedMssv)}</strong> trong danh sách điểm danh.</span>`;
        }
        return;
      }

      if (nameEl) nameEl.value = stu.name || "";
      if (mssvEl) mssvEl.value = stu.mssv || "";
      if (dtEl) dtEl.value = `${now.date} ${now.time}`;

      const attendance = getAttendance();
      const alreadyChecked = Boolean(attendance[stu.mssv]);

      try {
        await window.SupabaseService.checkinStudent(stu, now);
        playBeep(true);
        scanHistoryCount++;
        if (counterEl) {
          counterEl.className = "status-pill status-ok";
          counterEl.textContent = `Đã quét: ${scanHistoryCount}`;
        }
        if (feedbackEl) {
          feedbackEl.className = "checkin-result-banner banner-success";
          feedbackEl.innerHTML = alreadyChecked
            ? `<span>✅ Cập nhật điểm danh: <strong>${escapeHtml(stu.name)}</strong> (${escapeHtml(stu.mssv)}) lúc <strong>${now.date} ${now.time}</strong></span>`
            : `<span>✅ Điểm danh thành công: <strong>${escapeHtml(stu.name)}</strong> (${escapeHtml(stu.mssv)}) lúc <strong>${now.date} ${now.time}</strong></span>`;
        }
      } catch (err) {
        playBeep(false);
        if (feedbackEl) {
          feedbackEl.className = "checkin-result-banner banner-error";
          feedbackEl.innerHTML = `<span>❌ Lỗi lưu điểm danh: ${escapeHtml(err.message || err)}</span>`;
        }
      }
    }

    async function startCameraWithId(camIdOrConfig) {
      if (!window.Html5Qrcode) {
        if (statusEl) {
          statusEl.textContent = "⚠️ Không tải được thư viện quét QR (kiểm tra kết nối mạng).";
        }
        return;
      }
      if (activeScanner) {
        try {
          if (activeScanner.isScanning) await activeScanner.stop();
        } catch (_e) {}
      } else {
        activeScanner = new window.Html5Qrcode("qr-reader-container");
      }

      try {
        await activeScanner.start(
          camIdOrConfig,
          { fps: 10, qrbox: { width: 230, height: 230 }, aspectRatio: 1.333 },
          (decodedText) => {
            handleDecodedQr(decodedText);
          },
          () => {}
        );
        if (statusEl) {
          statusEl.textContent = "🟢 Camera đang hoạt động. Đưa mã QR thẻ sinh viên vào ô vuông.";
        }
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = `❌ Không mở được camera: ${err?.message || err}. Hãy cấp quyền Camera hoặc dùng ô nhập thủ công bên dưới.`;
        }
      }
    }

    document.getElementById("btn-qr-exit")?.addEventListener("click", async () => {
      await stop();
      if (typeof onExit === "function") onExit();
    });

    document.getElementById("btn-qr-manual-submit")?.addEventListener("click", () => {
      const val = document.getElementById("qr-manual-fallback")?.value || "";
      if (val.trim()) handleDecodedQr(val.trim());
    });
    document.getElementById("qr-manual-fallback")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const val = e.target.value || "";
        if (val.trim()) handleDecodedQr(val.trim());
      }
    });

    if (window.Html5Qrcode) {
      try {
        cameras = await window.Html5Qrcode.getCameras();
        if (cameras && cameras.length > 0) {
          const backCam = cameras.find((c) => /back|rear|environment/i.test(c.label || ""));
          selectedCameraId = (backCam || cameras[0]).id;
          if (cameras.length > 1 && camSelect) {
            camSelect.innerHTML = cameras
              .map(
                (c, i) =>
                  `<option value="${escapeHtml(c.id)}" ${c.id === selectedCameraId ? "selected" : ""}>${escapeHtml(c.label || `Camera ${i + 1}`)}</option>`
              )
              .join("");
            camSelect.style.display = "inline-block";
            camSelect.addEventListener("change", (e) => {
              selectedCameraId = e.target.value;
              startCameraWithId(selectedCameraId);
            });
          }
          await startCameraWithId(selectedCameraId);
        } else {
          await startCameraWithId({ facingMode: "environment" });
        }
      } catch (_err) {
        await startCameraWithId({ facingMode: "environment" });
      }
    } else if (statusEl) {
      statusEl.textContent = "⚠️ Thư viện Html5Qrcode chưa sẵn sàng.";
    }
  }

  window.QrAttendance = {
    startQrScannerView,
    stop,
    extractMssvFromQr
  };
})();
