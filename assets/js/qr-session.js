/**
 * QR ATTENDANCE SESSION (DiemdanhTKT)
 * ---------------------------------------------------------------------------
 * Quản trị viên tạo mã QR cho phiên điểm danh:
 *  - Mã QR trỏ tới trang qr-checkin.html?t=<token> để sinh viên quét bằng điện thoại.
 *  - Mã chỉ có hiệu lực 2 phút và tự làm mới sau mỗi 2 phút.
 *  - Danh sách người đã quét được theo dõi trực tiếp (polling) và có thể
 *    "Khóa và xác nhận" để ghi điểm danh cho tất cả người đã quét.
 */
(function () {
  "use strict";

  const TOKEN_TTL_MS = 2 * 60 * 1000; // 2 phút
  const POLL_INTERVAL_MS = 2000;

  let active = false;
  let session = null; // dòng qr_attendance_sessions
  let renewCounter = 0; // tăng mỗi lần làm mới token, chống ghi đè bởi kết quả poll cũ
  let submissions = [];
  let pollTimer = null;
  let tickTimer = null;
  let expiresAtMs = 0;
  let locked = false;
  let renewing = false;
  let confirmBusy = false;
  let onExitCallback = null;
  let lastError = "";
  let baseUrl = "";
  let getAttendanceFn = () => ({});
  let getStudentsFn = () => [];
  let formatNowFn = null;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getClient() {
    return window.SupabaseService.getClient();
  }

  function generateToken() {
    const bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function defaultBaseUrl() {
    try {
      return new URL("qr-checkin.html", window.location.href).href;
    } catch (_e) {
      return "qr-checkin.html";
    }
  }

  function buildCheckinUrl(token) {
    try {
      const u = new URL(baseUrl);
      u.searchParams.set("t", token);
      return u.href;
    } catch (_e) {
      const sep = baseUrl.includes("?") ? "&" : "?";
      return `${baseUrl}${sep}t=${encodeURIComponent(token)}`;
    }
  }

  function qrImageUrl(text) {
    if (typeof window.qrcode !== "function") return "";
    try {
      const qr = window.qrcode(0, "M");
      qr.addData(text);
      qr.make();
      return qr.createDataURL(7, 3);
    } catch (_e) {
      return "";
    }
  }

  function formatClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function formatSubmittedAt(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function normalizeForCompare(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function migrationNoticeHtml(detail) {
    return `
      <div class="checkin-result-banner banner-error" style="display:block;">
        <div style="font-weight:700; margin-bottom:4px;">❌ Chưa thể dùng chức năng QR</div>
        <div style="font-weight:500; font-size:13px;">
          Hãy mở Supabase Dashboard → SQL Editor và chạy (lại) file
          <code>database/supabase-qr-attendance.sql</code>, sau đó tải lại trang.
          ${detail ? `<div style="margin-top:6px; font-size:12px;">Chi tiết: ${escapeHtml(detail)}</div>` : ""}
          <div style="margin-top:10px;">
            <button id="btn-qr-session-retry" type="button" class="btn-excel btn-excel-secondary" style="font-size:12.5px;">🔄 Thử lại</button>
          </div>
        </div>
      </div>`;
  }

  function renderShell(ws) {
    ws.innerHTML = `
      <div class="panel-header" style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="panel-title" style="margin:0;">🧾 Mã QR Điểm Danh</h2>
          <div style="font-size:12.5px; color:var(--text-muted); margin-top:4px;">
            Sinh viên quét mã bằng điện thoại, nhập Họ và tên, MSSV, Lớp rồi gửi xác nhận.
            Mã QR có hiệu lực 2 phút và tự làm mới.
          </div>
        </div>
        <button id="btn-qr-session-exit" class="btn-excel btn-excel-primary" type="button" style="margin-left:auto; padding:8px 18px; font-weight:700; font-size:13.5px;">
          ✅ Xác nhận
        </button>
      </div>

      <div id="qr-session-migration" class="hidden" style="margin-bottom:14px;"></div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:14px; align-items:start;">
        <div class="excel-card" style="margin-bottom:0; text-align:center;">
          <div style="font-weight:700; font-size:14px; color:var(--excel-green-dark); margin-bottom:10px;">
            Mã QR phiên điểm danh
          </div>

          <div id="qr-session-code-box" style="min-height:280px; display:flex; align-items:center; justify-content:center; background:#fff; border:1px dashed var(--excel-border); border-radius:8px; padding:10px;">
            <span style="color:var(--text-muted); font-size:13px;">Đang tạo mã QR...</span>
          </div>

          <div id="qr-session-countdown" style="margin-top:12px; font-size:26px; font-weight:800; color:var(--excel-green-dark); letter-spacing:1px;">
            --:--
          </div>
          <div id="qr-session-status-text" style="font-size:12.5px; color:var(--text-muted); margin-bottom:10px;">
            Đang khởi tạo phiên QR...
          </div>

          <div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap; margin-bottom:10px;">
            <button id="btn-qr-session-renew" class="btn-excel btn-excel-secondary" type="button" style="font-size:12.5px;">🔄 Tạo mã mới</button>
            <button id="btn-qr-session-copy" class="btn-excel btn-excel-secondary" type="button" style="font-size:12.5px;">📋 Sao chép đường dẫn</button>
          </div>
        </div>

        <div class="excel-card" style="margin-bottom:0;">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px;">
            <strong style="font-size:14px; color:var(--excel-green-dark);">Danh sách đã quét</strong>
            <span id="qr-session-count" class="status-pill status-pending">0 người</span>
          </div>

          <div id="qr-session-list" style="max-height:420px; overflow:auto; border:1px solid var(--excel-border); border-radius:6px; background:#fff; min-height:120px;">
            <div style="padding:18px; text-align:center; color:var(--text-muted); font-size:13px;">Chưa có ai quét mã.</div>
          </div>

          <div id="qr-session-feedback" style="margin-top:10px;"></div>

          <button id="btn-qr-session-confirm" class="btn-excel btn-excel-primary" type="button" style="width:100%; margin-top:10px; padding:11px; font-weight:800;" disabled>
            🔒 Khóa và xác nhận (0)
          </button>
        </div>
      </div>
    `;

    document.getElementById("btn-qr-session-exit")?.addEventListener("click", () => {
      const pendingCount = submissions.filter((s) => s.status === "pending").length;
      if (
        !locked &&
        pendingCount > 0 &&
        !window.confirm(
          `Có ${pendingCount} người đã quét mã QR nhưng chưa được xác nhận điểm danh. Vẫn thoát?`
        )
      ) {
        return;
      }
      const cb = onExitCallback;
      stop();
      if (typeof cb === "function") cb();
    });

    document.getElementById("btn-qr-session-renew")?.addEventListener("click", () => {
      renewToken();
    });

    document.getElementById("btn-qr-session-copy")?.addEventListener("click", async () => {
      if (!session) return;
      const url = buildCheckinUrl(session.token);
      try {
        await navigator.clipboard.writeText(url);
        setFeedback("success", "📋 Đã sao chép đường dẫn trang quét QR.");
      } catch (_e) {
        window.prompt("Sao chép đường dẫn:", url);
      }
    });

    document.getElementById("btn-qr-session-confirm")?.addEventListener("click", () => {
      confirmAll();
    });
  }

  function setFeedback(type, html) {
    const el = document.getElementById("qr-session-feedback");
    if (!el) return;
    el.innerHTML = `<div class="checkin-result-banner banner-${type}" style="margin-top:0; display:block;">${html}</div>`;
  }

  function clearFeedback() {
    const el = document.getElementById("qr-session-feedback");
    if (el) el.innerHTML = "";
  }

  function renderQrCode() {
    const box = document.getElementById("qr-session-code-box");
    if (!box) return;
    if (!session) {
      box.innerHTML = `<span style="color:var(--text-muted); font-size:13px;">Đang tạo mã QR...</span>`;
      return;
    }
    if (locked) {
      box.innerHTML = `
        <div style="color:var(--excel-green-dark);">
          <div style="font-size:44px; line-height:1;">🔒</div>
          <div style="font-weight:700; margin-top:8px;">Mã QR đã khóa</div>
          <div style="font-size:12.5px; color:var(--text-muted);">Không nhận thêm lượt quét.</div>
        </div>`;
      return;
    }
    if (expiresAtMs <= Date.now()) {
      box.innerHTML = `
        <div style="color:var(--danger);">
          <div style="font-size:40px; line-height:1;">⌛</div>
          <div style="font-weight:700; margin-top:6px;">Mã QR đã hết hạn</div>
          <div style="font-size:12.5px; color:var(--text-muted);">Nhấn “Tạo mã mới” để tiếp tục.</div>
        </div>`;
      return;
    }

    const url = buildCheckinUrl(session.token);
    const dataUrl = qrImageUrl(url);
    if (!dataUrl) {
      box.innerHTML = `
        <div style="text-align:left; font-size:12.5px; color:var(--danger);">
          Không tải được thư viện tạo QR (cần kết nối mạng).<br />
          Đường dẫn trang quét: <code style="word-break:break-all;">${escapeHtml(url)}</code>
        </div>`;
      return;
    }
    box.innerHTML = `
      <div>
        <img src="${dataUrl}" alt="Mã QR điểm danh" style="width:min(260px, 100%); height:auto; image-rendering:pixelated;" />
        <div style="font-size:11.5px; color:var(--text-muted); word-break:break-all; margin-top:6px;">${escapeHtml(url)}</div>
      </div>`;
  }

  function renderCountdown() {
    const cdEl = document.getElementById("qr-session-countdown");
    const stEl = document.getElementById("qr-session-status-text");
    const renewBtn = document.getElementById("btn-qr-session-renew");
    if (!cdEl) return;

    if (locked) {
      cdEl.textContent = "ĐÃ KHÓA";
      cdEl.style.color = "var(--excel-green-dark)";
      if (stEl) stEl.textContent = "Phiên QR đã được xác nhận, không nhận thêm lượt quét.";
      if (renewBtn) renewBtn.disabled = true;
      return;
    }

    const remaining = expiresAtMs - Date.now();
    if (remaining > 0) {
      cdEl.textContent = formatClock(remaining);
      cdEl.style.color = remaining <= 20000 ? "var(--danger)" : "var(--excel-green-dark)";
      if (stEl) {
        stEl.textContent = renewing
          ? "Đang tạo mã QR mới..."
          : "Mã còn hiệu lực. Hết thời gian sẽ tự tạo mã mới.";
      }
      if (renewBtn) renewBtn.disabled = renewing;
    } else {
      cdEl.textContent = "00:00";
      cdEl.style.color = "var(--danger)";
      if (stEl) stEl.textContent = renewing ? "Đang tạo mã QR mới..." : "Mã đã hết hạn.";
      if (renewBtn) renewBtn.disabled = renewing;
    }
  }

  function renderList() {
    const listEl = document.getElementById("qr-session-list");
    const countEl = document.getElementById("qr-session-count");
    const confirmBtn = document.getElementById("btn-qr-session-confirm");
    if (!listEl) return;

    const attendance = getAttendanceFn() || {};
    if (countEl) {
      countEl.className = submissions.length ? "status-pill status-ok" : "status-pill status-pending";
      countEl.textContent = `${submissions.length} người`;
    }
    if (confirmBtn) {
      const pendingCount = submissions.filter((s) => s.status === "pending").length;
      confirmBtn.textContent = locked
        ? "✅ Đã khóa và xác nhận"
        : `🔒 Khóa và xác nhận (${pendingCount})`;
      confirmBtn.disabled = locked || pendingCount === 0 || confirmBusy;
    }

    if (!submissions.length) {
      listEl.innerHTML = `<div style="padding:18px; text-align:center; color:var(--text-muted); font-size:13px;">Chưa có ai quét mã.</div>`;
      return;
    }

    listEl.innerHTML = submissions
      .map((s) => {
        const already = Boolean(attendance[s.mssv]);
        const studentMatch = getStudentsFn().find(
          (st) => String(st.mssv || "").trim() === String(s.mssv || "").trim()
        );
        const displayName = studentMatch?.name || s.full_name;
        const displayLop = studentMatch?.lop || s.lop;
        const nameDiff =
          studentMatch && normalizeForCompare(studentMatch.name) !== normalizeForCompare(s.full_name);
        const statusText =
          s.status === "confirmed"
            ? "Đã xác nhận"
            : !studentMatch
              ? "Không có trong danh sách"
              : already
                ? "Đã điểm danh"
                : "Chờ xác nhận";
        const statusClass = s.status === "confirmed" || already ? "status-ok" : "status-pending";
        return `
          <div style="display:flex; gap:10px; align-items:flex-start; padding:10px 12px; border-bottom:1px solid var(--excel-grid);">
            <div style="flex:1; min-width:0;">
              <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
                <strong style="font-size:13.5px;">${escapeHtml(displayName)}</strong>
                <span class="status-pill ${statusClass}" style="font-size:11px;">${statusText}</span>
              </div>
              <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                MSSV: <strong>${escapeHtml(s.mssv)}</strong>
                ${displayLop ? ` • Lớp: ${escapeHtml(displayLop)}` : ""}
                • ${escapeHtml(formatSubmittedAt(s.submitted_at))}
              </div>
              ${
                nameDiff
                  ? `<div style="font-size:11.5px; color:var(--warning); margin-top:2px;">Tên sinh viên nhập: ${escapeHtml(s.full_name)}</div>`
                  : ""
              }
            </div>
            ${
              !locked && s.status === "pending"
                ? `<button type="button" class="btn-qr-remove-sub" data-id="${s.id}" title="Xóa lượt quét này" style="border:0; background:transparent; color:var(--danger); cursor:pointer; font-size:16px; padding:2px 6px;">✕</button>`
                : ""
            }
          </div>`;
      })
      .join("");

    listEl.querySelectorAll(".btn-qr-remove-sub").forEach((btn) => {
      btn.addEventListener("click", () => removeSubmission(btn.dataset.id));
    });
  }

  async function pollSession() {
    if (!active || !session) return;
    const seqAtStart = renewCounter;
    try {
      const client = getClient();
      const [{ data: sessRow, error: sessErr }, { data: subs, error: subsErr }] = await Promise.all([
        client
          .from("qr_attendance_sessions")
          .select("id, token, expires_at, is_locked, confirmed_at")
          .eq("id", session.id)
          .maybeSingle(),
        client
          .from("qr_attendance_submissions")
          .select("id, mssv, full_name, lop, status, submitted_at")
          .eq("qr_session_id", session.id)
          .order("submitted_at", { ascending: true })
      ]);
      if (sessErr) throw sessErr;
      if (subsErr) throw subsErr;
      if (!active) return;

      // Bỏ qua dữ liệu phiên cũ nếu token vừa được làm mới trong lúc chờ phản hồi.
      if (sessRow && seqAtStart === renewCounter) {
        const tokenChanged = sessRow.token !== session.token;
        const wasLocked = locked;
        session = { ...session, ...sessRow };
        locked = Boolean(sessRow.is_locked);
        expiresAtMs = new Date(sessRow.expires_at).getTime();
        if (tokenChanged || wasLocked !== locked) renderQrCode();
      }
      submissions = subs || [];
      lastError = "";
      renderCountdown();
      renderList();
    } catch (err) {
      if (!active) return;
      lastError = err.message || String(err);
      const statusEl = document.getElementById("qr-session-status-text");
      if (statusEl) statusEl.textContent = `⚠️ Không tải được dữ liệu QR: ${lastError}`;
    }
  }

  async function renewToken() {
    if (!active || !session || locked || renewing) return;
    renewing = true;
    renderCountdown();
    try {
      const token = generateToken();
      const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
      const { data, error } = await getClient()
        .from("qr_attendance_sessions")
        .update({ token, expires_at: expiresAt })
        .eq("id", session.id)
        .select("id, token, expires_at, is_locked")
        .single();
      if (error) throw error;
      if (!active) return;
      renewCounter += 1;
      session = { ...session, ...data };
      expiresAtMs = new Date(data.expires_at).getTime();
      locked = Boolean(data.is_locked);
      clearFeedback();
      renderQrCode();
    } catch (err) {
      setFeedback("error", `❌ Không tạo được mã QR mới: ${escapeHtml(err.message || err)}`);
    } finally {
      renewing = false;
      renderCountdown();
    }
  }

  async function removeSubmission(id) {
    if (!active || locked) return;
    try {
      const { error } = await getClient().from("qr_attendance_submissions").delete().eq("id", id);
      if (error) throw error;
      submissions = submissions.filter((s) => String(s.id) !== String(id));
      renderList();
    } catch (err) {
      setFeedback("error", `❌ Không xóa được lượt quét: ${escapeHtml(err.message || err)}`);
    }
  }

  async function confirmAll() {
    if (!active || !session || locked || confirmBusy) return;
    const pending = submissions.filter((s) => s.status === "pending");
    if (!pending.length) return;

    const ok = window.confirm(
      `Khóa mã QR và xác nhận điểm danh cho ${pending.length} người đã quét?\nSau khi khóa sẽ không nhận thêm lượt quét mới.`
    );
    if (!ok) return;

    confirmBusy = true;
    renderList();
    try {
      const now = typeof formatNowFn === "function" ? formatNowFn() : null;
      const rpcArgs = {
        p_qr_session_id: session.id,
        p_date: now?.date || "",
        p_time: now?.time || "",
        p_full: now?.full || ""
      };
      const { data, error } = await getClient().rpc("qr_confirm_session", rpcArgs);
      if (error) throw error;
      if (!data || data.ok === false) {
        throw new Error(
          data?.reason === "locked"
            ? "Phiên QR đã bị khóa trước đó."
            : data?.reason === "no_session"
              ? "Chưa có phiên điểm danh đang hoạt động."
              : "Không xác nhận được phiên QR."
        );
      }
      locked = true;
      renderQrCode();
      setFeedback("success", `✅ Đã khóa mã QR và xác nhận điểm danh cho <strong>${data.confirmed}</strong> người.`);
      try {
        await window.SupabaseService.syncAllData();
      } catch (_e) {}
      if (active) await pollSession();
    } catch (err) {
      setFeedback("error", `❌ Lỗi xác nhận QR: ${escapeHtml(err.message || err)}`);
    } finally {
      confirmBusy = false;
      if (active) renderList();
    }
  }

  async function createSession() {
    const user = window.SupabaseService.getCurrentUser?.();
    const token = generateToken();
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
    const { data, error } = await getClient()
      .from("qr_attendance_sessions")
      .insert({
        token,
        title: "Điểm danh QR",
        expires_at: expiresAt,
        created_by: user?.id || null
      })
      .select("id, token, expires_at, is_locked")
      .single();
    if (error) throw error;
    return data;
  }

  async function startQrSessionView({ ws, onExit, getAttendance, getStudents, formatDateTimeNow }) {
    if (!ws) return;
    stopTimers();
    active = true;
    session = null;
    submissions = [];
    locked = false;
    renewing = false;
    confirmBusy = false;
    lastError = "";
    baseUrl = defaultBaseUrl();
    onExitCallback = typeof onExit === "function" ? onExit : null;
    getAttendanceFn = typeof getAttendance === "function" ? getAttendance : () => ({});
    getStudentsFn = typeof getStudents === "function" ? getStudents : () => [];
    formatNowFn = typeof formatDateTimeNow === "function" ? formatDateTimeNow : null;

    renderShell(ws);

    try {
      session = await createSession();
      if (!active) return;
      expiresAtMs = new Date(session.expires_at).getTime();
      locked = Boolean(session.is_locked);
      renderQrCode();
      renderCountdown();
      renderList();
      await pollSession();

      pollTimer = setInterval(pollSession, POLL_INTERVAL_MS);
      tickTimer = setInterval(() => {
        if (!active || locked) {
          renderCountdown();
          return;
        }
        renderCountdown();
        if (expiresAtMs - Date.now() <= 0 && !renewing) {
          renewToken();
        }
      }, 1000);
    } catch (err) {
      const msg = String(err.message || err);
      const setupIssue = /does not exist|42P01|schema cache|permission denied|42501|row-level security/i.test(msg);
      const noticeEl = document.getElementById("qr-session-migration");
      if (setupIssue) {
        if (noticeEl) {
          noticeEl.classList.remove("hidden");
          noticeEl.innerHTML = migrationNoticeHtml(msg);
          document.getElementById("btn-qr-session-retry")?.addEventListener("click", () => {
            startQrSessionView({
              ws,
              onExit: onExitCallback,
              getAttendance: getAttendanceFn,
              getStudents: getStudentsFn,
              formatDateTimeNow: formatNowFn
            });
          });
        }
        const box = document.getElementById("qr-session-code-box");
        if (box) box.innerHTML = `<span style="color:var(--text-muted); font-size:13px;">Chưa thể tạo mã QR.</span>`;
      } else {
        setFeedback("error", `❌ Không tạo được phiên QR: ${escapeHtml(msg)}`);
      }
      const st = document.getElementById("qr-session-status-text");
      if (st) st.textContent = "Không thể khởi tạo phiên QR.";
      const renewBtn = document.getElementById("btn-qr-session-renew");
      if (renewBtn) renewBtn.disabled = true;
    }
  }

  function stopTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (tickTimer) clearInterval(tickTimer);
    pollTimer = null;
    tickTimer = null;
  }

  function stop() {
    active = false;
    stopTimers();
    // Khi rời màn hình, vô hiệu hóa mã đang hiển thị để không ai quét tiếp.
    if (session && !locked) {
      try {
        getClient()
          .from("qr_attendance_sessions")
          .update({ expires_at: new Date().toISOString() })
          .eq("id", session.id)
          .then(
            () => {},
            () => {}
          );
      } catch (_e) {}
    }
    session = null;
    submissions = [];
    onExitCallback = null;
  }

  window.QrSessionAttendance = {
    startQrSessionView,
    stop
  };
})();
