/**
 * TRANG QUÉT QR ĐIỂM DANH (qr-checkin.html)
 * ---------------------------------------------------------------------------
 * Sinh viên quét mã QR do quản trị viên tạo, mở trang này và nhập
 * Họ và tên, MSSV, Lớp. Dữ liệu được gửi qua RPC an toàn (Supabase).
 */
(function () {
  "use strict";

  let client = null;
  let token = "";
  let expiresAtMs = 0;
  let tickTimer = null;
  let submitting = false;
  let formLocked = false;
  let submitted = false;

  function getClient() {
    if (client) return client;
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Không tải được thư viện Supabase. Vui lòng kiểm tra kết nối mạng.");
    }
    if (!window.isSupabaseConfigured || !window.isSupabaseConfigured()) {
      throw new Error("Hệ thống chưa được cấu hình Supabase.");
    }
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    return client;
  }

  function setInfo(type, html) {
    const el = document.getElementById("qr-checkin-info");
    if (!el) return;
    el.className = `qr-status ${type}`;
    el.innerHTML = html;
    el.classList.remove("hidden");
  }

  function setError(message) {
    const el = document.getElementById("qr-checkin-error");
    if (!el) return;
    if (!message) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.classList.remove("hidden");
    el.textContent = message;
  }

  function setFormVisible(visible) {
    document.getElementById("qr-checkin-form")?.classList.toggle("hidden", !visible);
  }

  function setFormEnabled(enabled) {
    formLocked = !enabled;
    const form = document.getElementById("qr-checkin-form");
    if (!form) return;
    form.querySelectorAll("input").forEach((inp) => {
      inp.disabled = !enabled;
    });
    const btn = document.getElementById("qr-checkin-submit");
    if (btn) {
      btn.disabled = !enabled;
      btn.textContent = enabled ? "XÁC NHẬN ĐIỂM DANH" : "MÃ QR ĐÃ HẾT HẠN";
    }
  }

  function formatClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function startCountdown() {
    const wrap = document.getElementById("qr-checkin-countdown");
    const remainEl = document.getElementById("qr-checkin-remaining");
    if (!wrap || !remainEl) return;
    wrap.classList.remove("hidden");

    const render = () => {
      const remaining = expiresAtMs - Date.now();
      remainEl.textContent = formatClock(remaining);
      wrap.classList.toggle("danger", remaining <= 20000);
      if (remaining <= 0) {
        wrap.classList.add("hidden");
        if (tickTimer) clearInterval(tickTimer);
        tickTimer = null;
        if (!formLocked && !submitted) {
          setFormEnabled(false);
          setInfo("error", "⌛ Mã QR đã hết hạn. Vui lòng quét mã QR mới do quản trị viên tạo.");
        }
      }
    };
    render();
    tickTimer = setInterval(render, 1000);
  }

  function reasonMessage(reason) {
    switch (reason) {
      case "locked":
        return "🔒 Mã QR đã bị khóa. Quản trị viên đã xác nhận danh sách điểm danh.";
      case "expired":
        return "⌛ Mã QR đã hết hạn. Vui lòng quét mã QR mới do quản trị viên tạo.";
      case "missing":
        return "Vui lòng nhập Họ và tên và MSSV.";
      case "too_long":
        return "Thông tin nhập vào quá dài. Vui lòng kiểm tra lại.";
      case "full":
        return "Phiên QR đã nhận đủ số lượt quét. Vui lòng báo quản trị viên.";
      default:
        return "❌ Mã QR không hợp lệ. Vui lòng quét lại mã mới.";
    }
  }

  async function loadInfo() {
    if (!token) {
      setInfo("error", "❌ Thiếu mã QR. Hãy quét mã QR do quản trị viên hiển thị.");
      return false;
    }
    try {
      const { data, error } = await getClient().rpc("qr_checkin_info", { p_token: token });
      if (error) throw error;
      if (!data || data.ok !== true) {
        setInfo("error", reasonMessage(data?.reason));
        return false;
      }
      expiresAtMs = new Date(data.expires_at).getTime();
      // Mã hợp lệ: ẩn thông báo, chỉ hiện biểu mẫu nhập thông tin.
      document.getElementById("qr-checkin-info")?.classList.add("hidden");
      setFormVisible(true);
      setFormEnabled(true);
      startCountdown();
      return true;
    } catch (err) {
      const msg = String(err.message || err);
      if (/could not find the function|does not exist|schema cache/i.test(msg)) {
        setInfo(
          "error",
          "❌ Hệ thống chưa cài đặt chức năng điểm danh QR. Quản trị viên cần chạy file <code>database/supabase-qr-attendance.sql</code> trong Supabase."
        );
      } else {
        setInfo("error", `❌ Không kiểm tra được mã QR: ${escapeText(msg)}`);
      }
      return false;
    }
  }

  function escapeText(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async function submitForm(e) {
    e.preventDefault();
    if (submitting || formLocked) return;

    const name = document.getElementById("qr-input-name")?.value.trim().replace(/\s+/g, " ") || "";
    const mssv = document.getElementById("qr-input-mssv")?.value.trim() || "";
    const lop = document.getElementById("qr-input-lop")?.value.trim().replace(/\s+/g, " ") || "";

    if (!name || !mssv) {
      setError("Vui lòng nhập đầy đủ Họ và tên và MSSV.");
      return;
    }

    setError("");
    submitting = true;
    const btn = document.getElementById("qr-checkin-submit");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "ĐANG GỬI...";
    }

    try {
      const { data, error } = await getClient().rpc("qr_checkin_submit", {
        p_token: token,
        p_full_name: name,
        p_mssv: mssv,
        p_lop: lop
      });
      if (error) throw error;
      if (!data || data.ok !== true) {
        const reason = data?.reason;
        setError(reasonMessage(reason));
        if (reason === "expired" || reason === "locked") {
          setFormEnabled(false);
          if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
          }
          document.getElementById("qr-checkin-countdown")?.classList.add("hidden");
        }
        return;
      }

      const now = new Date();
      submitted = true;
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      const timeText = now.toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
      const canonicalName = data.canonical_name || name;
      const canonicalLop = data.canonical_lop || lop;

      document.getElementById("qr-checkin-form")?.classList.add("hidden");
      document.getElementById("qr-checkin-countdown")?.classList.add("hidden");
      setInfo("success", "✅ Đã gửi thông tin điểm danh thành công!");
      const resultEl = document.getElementById("qr-checkin-result");
      if (resultEl) {
        resultEl.classList.remove("hidden");
        resultEl.innerHTML = `
          <div class="qr-status success" style="text-align:left;">
            <div class="qr-done-icon">✅</div>
            <div style="text-align:center; font-size:15px; font-weight:800; margin-bottom:8px;">HOÀN TẤT GỬI ĐIỂM DANH</div>
            <div>Họ và tên: <strong>${escapeText(canonicalName)}</strong></div>
            <div>MSSV: <strong>${escapeText(mssv)}</strong></div>
            ${canonicalLop ? `<div>Lớp: <strong>${escapeText(canonicalLop)}</strong></div>` : ""}
            <div>Thời gian gửi: <strong>${escapeText(timeText)}</strong></div>
          </div>`;
      }
    } catch (err) {
      setError(`❌ Lỗi gửi điểm danh: ${err.message || err}`);
    } finally {
      submitting = false;
      const btnEl = document.getElementById("qr-checkin-submit");
      if (btnEl && !formLocked && !submitted) {
        btnEl.disabled = false;
        btnEl.textContent = "XÁC NHẬN ĐIỂM DANH";
      }
    }
  }

  document.addEventListener("DOMContentLoaded", async () => {
    const params = new URLSearchParams(window.location.search);
    token = (params.get("t") || "").trim();

    document.getElementById("qr-checkin-form")?.addEventListener("submit", submitForm);

    const ok = await loadInfo();
    if (ok) {
      document.getElementById("qr-input-name")?.focus();
    }
  });
})();
