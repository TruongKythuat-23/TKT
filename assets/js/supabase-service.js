/**
 * SUPABASE SERVICE LAYER FOR DIEMDANHTKT
 * Quản lý Auth, Database CRUD, Storage (Private + Signed URLs), Realtime & Reconnect Sync.
 */
(function () {
  "use strict";

  const PAGE_SIZE = 1000;
  const BATCH_SIZE = 500;
  const SIGNED_URL_TTL_SEC = 3600; // 60 phút
  const SIGNED_URL_REFRESH_MS = 50 * 60 * 1000; // Refresh trước khi hết hạn

  let supabaseClient = null;
  let realtimeChannel = null;
  let currentSessionUser = null; // { id, role, mssv, name, lop, mustChangePassword }
  let hasDisconnectedOnce = false;
  let syncInProgress = false;
  let pendingResync = false;
  let renderDebounceTimer = null;

  const signedUrlCache = new Map(); // storage_path -> { url, expiresAt }

  const state = {
    students: [],
    activeSession: null, // { id, title, use_custom_list, custom_students }
    attendance: {}, // { [mssv]: { mssv, name, lop, date, time, full } }
    archives: [], // [{ id, fileName, createdDate, createdTime, createdFull, totalCheckedIn, records }]
    certs: {}, // { [mssv]: [{ id, mssv, name, storage_path, mime_type, file_size, uploadedAt, dataUrl }] }
    chats: {}, // { [mssv]: [{ id, sender, senderName, text, time, created_at }] }
    connectionStatus: "offline" // 'connected' | 'connecting' | 'disconnected'
  };

  let callbacks = {
    onDataChange: () => {},
    onConnectionChange: () => {}
  };

  function normalizeText(str) {
    return String(str || "")
      .trim()
      .replace(/\s+/g, " ")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function getClassPrefixNumber(lop) {
    const str = String(lop || "").trim();
    const match = str.match(/^(\d{2})/);
    if (match) return Number(match[1]);
    const anyDigits = str.match(/(\d{1,2})/);
    return anyDigits ? Number(anyDigits[1]) : Number.MAX_SAFE_INTEGER;
  }

  function sortStudentsByClass(list) {
    return [...list].sort((a, b) => {
      const lopA = String(a.lop || "").trim();
      const lopB = String(b.lop || "").trim();
      if (!lopA && lopB) return 1;
      if (lopA && !lopB) return -1;

      const numA = getClassPrefixNumber(lopA);
      const numB = getClassPrefixNumber(lopB);
      if (numA !== numB) return numA - numB;

      const cmpLop = lopA.localeCompare(lopB, "vi", { numeric: true, sensitivity: "base" });
      if (cmpLop !== 0) return cmpLop;

      return String(a.mssv || "").localeCompare(String(b.mssv || ""), "vi", { numeric: true });
    });
  }

  function getClient() {
    if (supabaseClient) return supabaseClient;
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Không tải được thư viện @supabase/supabase-js. Vui lòng kiểm tra kết nối mạng.");
    }
    if (!window.isSupabaseConfigured || !window.isSupabaseConfigured()) {
      throw new Error("Chưa cấu hình SUPABASE_URL và SUPABASE_ANON_KEY trong assets/js/supabase-config.js.");
    }
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    supabaseClient = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      },
      realtime: {
        params: {
          eventsPerSecond: 10
        }
      }
    });
    return supabaseClient;
  }

  function studentEmailFromMssv(mssv) {
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const clean = String(mssv || "").trim().toLowerCase();
    return `${clean}@${cfg.STUDENT_EMAIL_DOMAIN}`;
  }

  function setConnectionStatus(status) {
    state.connectionStatus = status;
    try {
      callbacks.onConnectionChange(status);
    } catch (e) {
      console.error(e);
    }
  }

  function scheduleUiRefresh() {
    if (renderDebounceTimer) clearTimeout(renderDebounceTimer);
    renderDebounceTimer = setTimeout(() => {
      renderDebounceTimer = null;
      try {
        callbacks.onDataChange();
      } catch (e) {
        console.error(e);
      }
    }, 120);
  }

  // === AUTHENTICATION ===

  async function loadUserProfile(client, authUser) {
    const { data: profile, error } = await client
      .from("profiles")
      .select("id, role, mssv, full_name, must_change_password")
      .eq("id", authUser.id)
      .single();

    if (error || !profile) {
      throw new Error("Không tìm thấy hồ sơ phân quyền (profiles) cho tài khoản này.");
    }

    let lop = profile.role === "admin" ? "Quản trị viên BCH" : "";
    if (profile.role === "student" && profile.mssv) {
      const { data: stu } = await client
        .from("students")
        .select("name, lop")
        .eq("mssv", profile.mssv)
        .maybeSingle();
      if (stu) {
        lop = stu.lop || "";
      }
    }

    currentSessionUser = {
      id: authUser.id,
      role: profile.role,
      name: profile.full_name,
      mssv: profile.mssv || "",
      lop,
      mustChangePassword: Boolean(profile.must_change_password)
    };
    return currentSessionUser;
  }

  async function loginWithForm(rawName, rawPass) {
    enforceLoginCooldown();
    try {
      const user = await performLogin(rawName, rawPass);
      clearLoginFailures();
      return user;
    } catch (err) {
      registerLoginFailure();
      throw err;
    }
  }

  // Giới hạn số lần thử đăng nhập trên thiết bị (lớp bảo vệ bổ sung phía client;
  // giới hạn thật nằm ở Supabase Auth + RPC phía database).
  const LOGIN_GUARD_KEY = "dd_login_guard_v1";
  const LOGIN_MAX_FREE_ATTEMPTS = 3;

  function readLoginGuard() {
    try {
      const parsed = JSON.parse(localStorage.getItem(LOGIN_GUARD_KEY) || "{}");
      return { failures: Number(parsed.failures) || 0, lastAt: Number(parsed.lastAt) || 0 };
    } catch (e) {
      return { failures: 0, lastAt: 0 };
    }
  }

  function writeLoginGuard(guard) {
    try {
      localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(guard));
    } catch (e) {}
  }

  function enforceLoginCooldown() {
    const guard = readLoginGuard();
    if (guard.failures < LOGIN_MAX_FREE_ATTEMPTS) return;
    const delayMs = Math.min(60000, 2000 * Math.pow(2, guard.failures - LOGIN_MAX_FREE_ATTEMPTS));
    const remaining = guard.lastAt + delayMs - Date.now();
    if (remaining > 0) {
      throw new Error(
        `Quá nhiều lần đăng nhập sai. Vui lòng thử lại sau ${Math.ceil(remaining / 1000)} giây.`
      );
    }
  }

  function registerLoginFailure() {
    const guard = readLoginGuard();
    writeLoginGuard({ failures: guard.failures + 1, lastAt: Date.now() });
  }

  function clearLoginFailures() {
    try {
      localStorage.removeItem(LOGIN_GUARD_KEY);
    } catch (e) {}
  }

  async function performLogin(rawName, rawPass) {
    const client = getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const cleanName = String(rawName || "").trim().replace(/\s+/g, " ");
    const cleanPass = String(rawPass || "").trim();

    if (!cleanName || !cleanPass) {
      throw new Error("Vui lòng nhập đầy đủ Họ và tên và Mật khẩu (MSSV)!");
    }

    // 1. Đăng nhập Quản trị viên: nhập trực tiếp email quản trị.
    //    Không còn email/alias admin nào được nhúng trong mã nguồn công khai.
    const looksLikeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanName);
    const studentEmailSuffix = "@" + String(cfg.STUDENT_EMAIL_DOMAIN || "student.diemdanh.tkt").toLowerCase();
    const isStudentEmail = looksLikeEmail && cleanName.toLowerCase().endsWith(studentEmailSuffix);
    const adminAliases = Array.isArray(cfg.ADMIN_ALIASES) ? cfg.ADMIN_ALIASES : [];
    const isAdminAlias = adminAliases.some(
      (alias) => normalizeText(alias) === normalizeText(cleanName)
    );
    const adminEmail =
      looksLikeEmail && !isStudentEmail
        ? cleanName
        : isAdminAlias
          ? String(cfg.ADMIN_EMAIL || "").trim()
          : "";

    if (adminEmail) {
      const { data, error } = await client.auth.signInWithPassword({
        email: adminEmail,
        password: cleanPass
      });
      if (error || !data?.user) {
        throw new Error("Email hoặc mật khẩu không chính xác!");
      }
      const user = await loadUserProfile(client, data.user);
      if (user.role !== "admin") {
        await client.auth.signOut();
        currentSessionUser = null;
        throw new Error("Tài khoản này chưa được cấp quyền Quản trị viên phía server!");
      }
      await logActivity("login", "admin", { name: user.name });
      return user;
    }

    // 2. Đăng nhập Sinh viên (giữ nguyên giao diện Họ tên + MSSV)
    // Hỗ trợ:
    // - Nhập Họ tên + MSSV (mật khẩu ban đầu = MSSV)
    // - Hoặc nếu đã đổi mật khẩu: nhập MSSV ở ô đầu + mật khẩu mới, hoặc Họ tên (dùng hint MSSV đã lưu trên thiết bị)
    const isMssvLike = (v) => /^\d{6,15}$/.test(String(v || "").trim());
    let rememberedMssv = "";
    try {
      rememberedMssv = localStorage.getItem("dd_last_student_mssv_v1") || "";
    } catch (e) {
      rememberedMssv = "";
    }
    const candidates = [];
    const pushCandidate = (m) => {
      const v = String(m || "").trim();
      if (v && !candidates.includes(v)) candidates.push(v);
    };
    if (isMssvLike(cleanName)) {
      // Người dùng nhập MSSV trực tiếp ở ô đầu tiên.
      pushCandidate(cleanName);
    } else {
      // Ưu tiên MSSV đã lưu trên thiết bị: khi đó ô mật khẩu có thể là mật khẩu mới
      // (không còn bị hiểu nhầm là MSSV như trước).
      pushCandidate(rememberedMssv);
      if (isMssvLike(cleanPass)) pushCandidate(cleanPass);
    }

    if (!candidates.length) {
      throw new Error(
        "Không xác định được MSSV. Vui lòng nhập MSSV vào ô Họ và tên khi đăng nhập trên thiết bị mới."
      );
    }

    let candidateMssv = candidates[0];
    let authResult = null;
    for (const m of candidates.slice(0, 2)) {
      const attempt = await client.auth.signInWithPassword({
        email: studentEmailFromMssv(m),
        password: cleanPass
      });
      authResult = attempt;
      if (!attempt.error) {
        candidateMssv = m;
        break;
      }
    }

    // Nếu chưa có tài khoản Supabase Auth -> đối chiếu Họ tên + MSSV qua RPC bảo mật để cấp tài khoản lần đầu
    if (authResult.error) {
      const verifyMssv = isMssvLike(cleanPass) ? cleanPass.trim() : candidateMssv;
      const { data: verifyData, error: verifyErr } = await client.rpc("verify_student_identity", {
        p_full_name: cleanName,
        p_mssv: verifyMssv
      });

      if (!verifyErr && verifyData && verifyData.exists) {
        if (verifyData.has_auth_account) {
          throw new Error("Mật khẩu không chính xác (nếu bạn đã đổi mật khẩu, vui lòng nhập mật khẩu mới)!");
        }

        const { data: signUpData, error: signUpErr } = await client.auth.signUp({
          email: studentEmailFromMssv(verifyData.mssv),
          password: cleanPass,
          options: {
            data: {
              full_name: verifyData.canonical_name,
              mssv: verifyData.mssv
            }
          }
        });

        if (signUpErr) {
          const msg = String(signUpErr.message || "");
          if (/rate\s*limit/i.test(msg)) {
            throw new Error(
              "Không thể kích hoạt tài khoản sinh viên: Hệ thống Supabase đang bật xác nhận email nên bị giới hạn gửi email (email rate limit exceeded). Quản trị viên vui lòng vào Supabase Dashboard -> Authentication -> Providers -> Email và tắt 'Confirm email'."
            );
          }
          throw new Error("Không thể kích hoạt tài khoản sinh viên: " + msg);
        }
        if (!signUpData?.session) {
          throw new Error(
            "Tài khoản đã tạo nhưng Supabase đang bật 'Confirm email'. Vui lòng tắt Confirm email trong Authentication -> Providers -> Email."
          );
        }
        authResult = { data: signUpData, error: null };
      } else {
        throw new Error(
          "Thông tin Họ và tên hoặc Mật khẩu (MSSV) không chính xác!" +
            (isMssvLike(cleanPass) ? "" : " Nếu quên mật khẩu, hãy liên hệ Zalo 0868 305 877.")
        );
      }
    }

    const user = await loadUserProfile(client, authResult.data.user);

    // Đối chiếu lại họ tên với hồ sơ đã xác thực (trừ trường hợp nhập trực tiếp MSSV ở ô đầu)
    if (!/^\d{6,15}$/.test(cleanName) && normalizeText(user.name) !== normalizeText(cleanName)) {
      await client.auth.signOut();
      currentSessionUser = null;
      throw new Error("Họ và tên không khớp với hồ sơ MSSV đã xác thực!");
    }

    if (user.mssv) {
      try {
        localStorage.setItem("dd_last_student_mssv_v1", user.mssv);
      } catch (e) {}
    }

    await logActivity("login", "student", { mssv: user.mssv });
    return user;
  }

  async function restoreSession() {
    if (!window.isSupabaseConfigured || !window.isSupabaseConfigured()) return null;
    const client = getClient();
    const { data, error } = await client.auth.getSession();
    if (error || !data?.session?.user) return null;
    try {
      return await loadUserProfile(client, data.session.user);
    } catch (e) {
      await client.auth.signOut();
      return null;
    }
  }

  async function logout() {
    cleanupRealtime();
    currentSessionUser = null;
    clearState();
    try {
      const client = getClient();
      await client.auth.signOut();
    } catch (e) {
      console.warn("SignOut warning:", e);
    }
  }

  async function changePassword(newPassword) {
    const client = getClient();
    const clean = String(newPassword || "").trim();
    if (clean.length < 8) {
      throw new Error("Mật khẩu mới phải có ít nhất 8 ký tự.");
    }
    const { error } = await client.auth.updateUser({ password: clean });
    if (error) throw new Error(error.message);

    await client.rpc("mark_password_changed");
    if (currentSessionUser) {
      currentSessionUser.mustChangePassword = false;
    }
    await logActivity("change_password", currentSessionUser?.mssv || "user", {});
  }

  function clearState() {
    state.students = [];
    state.activeSession = null;
    state.attendance = {};
    state.archives = [];
    state.certs = {};
    state.chats = {};
    signedUrlCache.clear();
  }

  // === DATA LOADING (PAGINATED FOR 4.324+ STUDENTS) ===

  async function fetchAllStudents() {
    const client = getClient();
    const { count, error: countErr } = await client
      .from("students")
      .select("id", { count: "exact", head: true });
    if (countErr) throw new Error("Lỗi tải danh sách sinh viên: " + countErr.message);

    const total = Number(count) || 0;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const pages = await Promise.all(
      Array.from({ length: pageCount }, (_, i) =>
        client
          .from("students")
          .select("id, mssv, name, lop, dob")
          .order("id", { ascending: true })
          .range(i * PAGE_SIZE, i * PAGE_SIZE + PAGE_SIZE - 1)
      )
    );

    const all = [];
    for (const { data, error } of pages) {
      if (error) throw new Error("Lỗi tải danh sách sinh viên: " + error.message);
      for (const row of data || []) {
        all.push({
          id: row.id,
          mssv: row.mssv,
          name: row.name,
          lop: row.lop || "",
          dob: row.dob || ""
        });
      }
    }

    state.students = sortStudentsByClass(all);
    return state.students;
  }

  async function ensureActiveSession() {
    const client = getClient();
    const { data, error } = await client
      .from("attendance_sessions")
      .select("id, title, use_custom_list, custom_students")
      .eq("is_active", true)
      .maybeSingle();

    if (error) throw new Error("Lỗi tải phiên điểm danh: " + error.message);

    if (data) {
      state.activeSession = data;
      return data;
    }

    const { data: created, error: createErr } = await client
      .from("attendance_sessions")
      .insert({
        title: "Điểm danh",
        is_active: true,
        use_custom_list: false,
        custom_students: [],
        created_by: currentSessionUser?.id || null
      })
      .select("id, title, use_custom_list, custom_students")
      .single();

    if (createErr) throw new Error("Lỗi khởi tạo phiên điểm danh: " + createErr.message);
    state.activeSession = created;
    return created;
  }

  async function fetchAttendanceRecords(sessionId) {
    if (!sessionId) {
      state.attendance = {};
      return state.attendance;
    }
    const client = getClient();
    const all = [];
    let from = 0;

    while (true) {
      const { data, error } = await client
        .from("attendance_records")
        .select("id, session_id, mssv, student_name, lop, checked_date, checked_time, checked_full")
        .eq("session_id", sessionId)
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) throw new Error("Lỗi tải dữ liệu điểm danh: " + error.message);
      if (!data || data.length === 0) break;
      all.push(...data);
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }

    const map = {};
    for (const r of all) {
      map[r.mssv] = {
        id: r.id,
        mssv: r.mssv,
        name: r.student_name,
        lop: r.lop || "",
        date: r.checked_date,
        time: r.checked_time,
        full: r.checked_full
      };
    }
    state.attendance = map;
    return map;
  }

  async function fetchArchives() {
    const client = getClient();
    const { data, error } = await client
      .from("attendance_archives")
      .select("id, legacy_id, file_name, created_date, created_time, created_full, total_checked_in, records, created_at")
      .order("created_at", { ascending: false });

    if (error) throw new Error("Lỗi tải lưu trữ: " + error.message);

    state.archives = (data || []).map((row) => ({
      id: row.id,
      legacyId: row.legacy_id,
      fileName: row.file_name,
      createdDate: row.created_date,
      createdTime: row.created_time,
      createdFull: row.created_full,
      totalCheckedIn: row.total_checked_in,
      records: Array.isArray(row.records) ? row.records : []
    }));
    return state.archives;
  }

  async function getCertSignedUrl(storagePath) {
    if (!storagePath) return "";
    const cached = signedUrlCache.get(storagePath);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.url;
    }
    const client = getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const { data, error } = await client.storage
      .from(cfg.CERT_BUCKET)
      .createSignedUrl(storagePath, SIGNED_URL_TTL_SEC);

    if (error || !data?.signedUrl) {
      console.warn("Không tạo được signed URL:", error?.message);
      return "";
    }
    signedUrlCache.set(storagePath, {
      url: data.signedUrl,
      expiresAt: Date.now() + SIGNED_URL_REFRESH_MS
    });
    return data.signedUrl;
  }

  async function hydrateCertUrls(certRows) {
    const rows = certRows || [];
    const results = new Array(rows.length);
    let next = 0;
    const concurrency = Math.max(1, Math.min(10, rows.length));
    const runners = Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = next++;
        if (i >= rows.length) return;
        const row = rows[i];
        results[i] = { row, signedUrl: await getCertSignedUrl(row.storage_path) };
      }
    });
    await Promise.all(runners);

    const map = {};
    for (const item of results) {
      if (!item) continue;
      const row = item.row;
      if (!map[row.mssv]) map[row.mssv] = [];
      map[row.mssv].push({
        id: row.id,
        mssv: row.mssv,
        name: row.file_name,
        storage_path: row.storage_path,
        mime_type: row.mime_type,
        file_size: row.file_size,
        uploadedAt: row.uploaded_at_text,
        dataUrl: item.signedUrl
      });
    }
    return map;
  }

  async function fetchCertificates() {
    const client = getClient();
    let query = client
      .from("certificates")
      .select("id, mssv, file_name, storage_path, mime_type, file_size, uploaded_at_text, created_at")
      .order("created_at", { ascending: true });

    if (currentSessionUser?.role === "student") {
      query = query.eq("mssv", currentSessionUser.mssv);
    }

    const { data, error } = await query;
    if (error) throw new Error("Lỗi tải giấy chứng nhận: " + error.message);

    state.certs = await hydrateCertUrls(data || []);
    return state.certs;
  }

  // Cột mới của migration (is_pinned, recalled_original_text) có thể chưa tồn tại
  // nếu database/supabase-support-menu-migration.sql chưa được chạy.
  let supportSchemaHasExtras = true;

  function isMissingColumnError(err) {
    const msg = String((err && err.message) || "");
    return /in the schema cache|Could not find the '.+' column/i.test(msg);
  }

  const CHAT_BASE_COLUMNS = "id, mssv, sender, sender_name, message_text, sent_at_text, created_at";
  const CHAT_FULL_COLUMNS = CHAT_BASE_COLUMNS + ", recalled_original_text, is_pinned";

  const MIGRATION_HINT =
    "Hãy mở Supabase Dashboard → SQL Editor → chạy file database/supabase-support-menu-migration.sql rồi tải lại trang (F5).";

  async function fetchChats() {
    const client = getClient();
    const all = [];
    let from = 0;
    let selectCols = supportSchemaHasExtras ? CHAT_FULL_COLUMNS : CHAT_BASE_COLUMNS;

    while (true) {
      let query = client
        .from("support_messages")
        .select(selectCols)
        .order("created_at", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (currentSessionUser?.role === "student") {
        query = query.eq("mssv", currentSessionUser.mssv);
      }

      const { data, error } = await query;
      if (error) {
        // Migration chưa chạy -> tải bằng cột cơ bản để hội thoại vẫn hiển thị được.
        if (selectCols !== CHAT_BASE_COLUMNS && isMissingColumnError(error)) {
          supportSchemaHasExtras = false;
          selectCols = CHAT_BASE_COLUMNS;
          continue;
        }
        throw new Error("Lỗi tải tin nhắn hỗ trợ: " + error.message);
      }
      if (!data || data.length === 0) break;
      all.push(...data);
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }

    const map = {};
    for (const m of all) {
      if (!map[m.mssv]) map[m.mssv] = [];
      map[m.mssv].push({
        id: m.id,
        sender: m.sender,
        senderName: m.sender_name,
        text: m.message_text,
        time: m.sent_at_text,
        created_at: m.created_at,
        originalText: m.recalled_original_text || null,
        isPinned: Boolean(m.is_pinned)
      });
    }
    state.chats = map;
    return map;
  }

  async function syncAllData() {
    if (!currentSessionUser) return;
    if (syncInProgress) {
      pendingResync = true;
      return;
    }
    syncInProgress = true;
    try {
      const studentsPromise = fetchAllStudents();
      if (currentSessionUser.role === "admin") {
        const session = await ensureActiveSession();
        await Promise.all([
          studentsPromise,
          fetchAttendanceRecords(session.id),
          fetchArchives(),
          fetchCertificates(),
          fetchChats()
        ]);
      } else {
        await Promise.all([studentsPromise, fetchCertificates(), fetchChats()]);
      }
      scheduleUiRefresh();
    } finally {
      syncInProgress = false;
      if (pendingResync) {
        pendingResync = false;
        await syncAllData();
      }
    }
  }

  // === WRITE OPERATIONS ===

  async function upsertStudents(list) {
    const client = getClient();
    const uniqMap = new Map();
    for (const item of list) {
      const mssv = String(item.mssv || "").trim();
      const name = String(item.name || "").trim();
      if (!mssv || !name) continue;
      uniqMap.set(mssv, {
        mssv,
        name,
        lop: String(item.lop || "").trim(),
        dob: String(item.dob || "").trim()
      });
    }
    const payload = Array.from(uniqMap.values());
    for (let i = 0; i < payload.length; i += BATCH_SIZE) {
      const chunk = payload.slice(i, i + BATCH_SIZE);
      const { error } = await client.from("students").upsert(chunk, { onConflict: "mssv" });
      if (error) throw new Error("Lỗi lưu sinh viên: " + error.message);
    }
    await fetchAllStudents();
    await logActivity("upsert_students", "students", { count: payload.length });
    scheduleUiRefresh();
    return payload.length;
  }

  async function updateStudent(mssv, patch) {
    const client = getClient();
    const { error } = await client
      .from("students")
      .update({
        name: String(patch.name || "").trim(),
        lop: String(patch.lop || "").trim(),
        dob: String(patch.dob || "").trim()
      })
      .eq("mssv", mssv);

    if (error) throw new Error("Lỗi cập nhật sinh viên: " + error.message);
    await fetchAllStudents();
    await logActivity("update_student", mssv, patch);
    scheduleUiRefresh();
  }

  async function deleteStudentsByMssvs(mssvs) {
    const client = getClient();
    const list = Array.from(mssvs);
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const chunk = list.slice(i, i + BATCH_SIZE);
      const { error } = await client.from("students").delete().in("mssv", chunk);
      if (error) throw new Error("Lỗi xóa sinh viên: " + error.message);
    }
    await fetchAllStudents();
    await logActivity("delete_students", "students", { count: list.length });
    scheduleUiRefresh();
  }

  async function resetStudentPassword(mssv) {
    const client = getClient();
    const clean = String(mssv || "").trim();
    if (!clean) throw new Error("MSSV không hợp lệ.");

    // Đảm bảo phiên Supabase Auth (JWT authenticated) còn hiệu lực trước khi gọi RPC.
    let { data: sessData } = await client.auth.getSession();
    let session = sessData?.session || null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!session || (session.expires_at && session.expires_at - nowSec < 60)) {
      const { data: refreshed } = await client.auth.refreshSession();
      session = refreshed?.session || null;
    }
    if (!session) {
      throw new Error("Phiên đăng nhập quản trị đã hết hạn. Vui lòng đăng xuất và đăng nhập lại bằng tài khoản Admin.");
    }

    let { data, error } = await client.rpc("admin_reset_student_password", { p_mssv: clean });
    if (error && /permission denied/i.test(String(error.message || ""))) {
      const { data: refreshed2 } = await client.auth.refreshSession();
      if (refreshed2?.session) {
        ({ data, error } = await client.rpc("admin_reset_student_password", { p_mssv: clean }));
      }
    }
    if (error) throw new Error("Lỗi khôi phục mật khẩu: " + error.message);
    if (!data || data.ok === false) {
      throw new Error(data?.reason || "Không thể khôi phục mật khẩu.");
    }
    scheduleUiRefresh();
    return data;
  }

  async function deleteAllStudents() {
    const client = getClient();
    const { error } = await client.from("students").delete().neq("mssv", "");
    if (error) throw new Error("Lỗi xóa toàn bộ sinh viên: " + error.message);
    state.students = [];
    await logActivity("delete_all_students", "students", {});
    scheduleUiRefresh();
  }

  async function setCustomAttendanceList(newList) {
    const client = getClient();
    const session = await ensureActiveSession();

    // Xóa các check-in cũ của phiên hiện tại khi thay danh sách mới
    const { error: delErr } = await client
      .from("attendance_records")
      .delete()
      .eq("session_id", session.id);
    if (delErr) throw new Error("Lỗi làm mới phiên điểm danh: " + delErr.message);

    const { data, error } = await client
      .from("attendance_sessions")
      .update({
        use_custom_list: true,
        custom_students: newList
      })
      .eq("id", session.id)
      .select("id, title, use_custom_list, custom_students")
      .single();

    if (error) throw new Error("Lỗi cập nhật danh sách điểm danh: " + error.message);
    state.activeSession = data;
    state.attendance = {};
    await logActivity("upload_attendance_list", session.id, { count: newList.length });
    scheduleUiRefresh();
  }

  async function restoreDefaultAttendanceList() {
    const client = getClient();
    const session = await ensureActiveSession();

    const { error: delErr } = await client
      .from("attendance_records")
      .delete()
      .eq("session_id", session.id);
    if (delErr) throw new Error("Lỗi làm mới phiên điểm danh: " + delErr.message);

    const { data, error } = await client
      .from("attendance_sessions")
      .update({
        use_custom_list: false,
        custom_students: []
      })
      .eq("id", session.id)
      .select("id, title, use_custom_list, custom_students")
      .single();

    if (error) throw new Error("Lỗi khôi phục danh sách mặc định: " + error.message);
    state.activeSession = data;
    state.attendance = {};
    await logActivity("restore_default_attendance_list", session.id, {});
    scheduleUiRefresh();
  }

  async function checkinStudent(stu, nowObj) {
    const client = getClient();
    const session = await ensureActiveSession();

    const record = {
      session_id: session.id,
      mssv: stu.mssv,
      student_name: stu.name,
      lop: stu.lop || "",
      checked_date: nowObj.date,
      checked_time: nowObj.time,
      checked_full: nowObj.full
    };

    const { data, error } = await client
      .from("attendance_records")
      .upsert(record, { onConflict: "session_id,mssv" })
      .select("id, mssv, student_name, lop, checked_date, checked_time, checked_full")
      .single();

    if (error) throw new Error("Lỗi ghi nhận điểm danh: " + error.message);

    state.attendance[stu.mssv] = {
      id: data.id,
      mssv: data.mssv,
      name: data.student_name,
      lop: data.lop || "",
      date: data.checked_date,
      time: data.checked_time,
      full: data.checked_full
    };
    await logActivity("checkin", stu.mssv, { full: nowObj.full });
    scheduleUiRefresh();
    return state.attendance[stu.mssv];
  }

  async function resetAndSaveArchive(finalFileName, nowObj) {
    const client = getClient();
    const session = await ensureActiveSession();
    const records = Object.values(state.attendance);

    const { data: arc, error: arcErr } = await client
      .from("attendance_archives")
      .insert({
        file_name: finalFileName,
        created_date: nowObj.date,
        created_time: nowObj.time,
        created_full: nowObj.full,
        total_checked_in: records.length,
        records,
        created_by: currentSessionUser?.id || null
      })
      .select("id, file_name, created_date, created_time, created_full, total_checked_in, records")
      .single();

    if (arcErr) throw new Error("Lỗi lưu bản sao: " + arcErr.message);

    const { error: delErr } = await client
      .from("attendance_records")
      .delete()
      .eq("session_id", session.id);

    if (delErr) throw new Error("Lỗi reset danh sách điểm danh: " + delErr.message);

    state.attendance = {};
    state.archives.unshift({
      id: arc.id,
      fileName: arc.file_name,
      createdDate: arc.created_date,
      createdTime: arc.created_time,
      createdFull: arc.created_full,
      totalCheckedIn: arc.total_checked_in,
      records: Array.isArray(arc.records) ? arc.records : []
    });

    await logActivity("reset_archive", arc.id, { fileName: finalFileName, count: records.length });
    scheduleUiRefresh();
    return arc;
  }

  async function deleteArchivesByIds(ids) {
    const client = getClient();
    const arr = Array.from(ids);
    const { error } = await client.from("attendance_archives").delete().in("id", arr);
    if (error) throw new Error("Lỗi xóa bản sao: " + error.message);

    state.archives = state.archives.filter((a) => !ids.has(a.id));
    await logActivity("delete_archives", "archives", { count: arr.length });
    scheduleUiRefresh();
  }

  // === STORAGE & CERTIFICATES ===

  function sanitizeStorageFileName(name) {
    return String(name || "image.jpg")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9._-]/g, "_");
  }

  function validateCertFile(file) {
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    if (!cfg.ALLOWED_CERT_MIME_TYPES.includes(file.type)) {
      throw new Error(`Định dạng không hỗ trợ (${file.type || "unknown"}). Chỉ chấp nhận JPG, PNG, WEBP, GIF.`);
    }
    if (file.size > cfg.MAX_CERT_SIZE_BYTES) {
      const mb = (cfg.MAX_CERT_SIZE_BYTES / (1024 * 1024)).toFixed(1);
      throw new Error(`File "${file.name}" vượt quá giới hạn ${mb}MB.`);
    }
  }

  // === ẢNH HỖ TRỢ: chấp nhận MỌI file ảnh ===
  const SUPPORT_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10MB (giới hạn bucket support-images)
  const SUPPORT_IMAGE_EXTS = [
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "avif",
    "tif", "tiff", "svg", "ico", "jfif"
  ];

  function inferImageMime(file) {
    const type = (file.type || "").toLowerCase();
    if (type.startsWith("image/")) return type;
    const ext = String(file.name || "").split(".").pop().toLowerCase();
    const map = {
      jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg",
      png: "image/png", webp: "image/webp", gif: "image/gif",
      bmp: "image/bmp", heic: "image/heic", heif: "image/heif",
      avif: "image/avif", tif: "image/tiff", tiff: "image/tiff",
      svg: "image/svg+xml", ico: "image/x-icon"
    };
    return map[ext] || "application/octet-stream";
  }

  function validateSupportImageFile(file) {
    const type = (file.type || "").toLowerCase();
    const ext = String(file.name || "").split(".").pop().toLowerCase();
    const isImage = type.startsWith("image/") || SUPPORT_IMAGE_EXTS.includes(ext);
    if (!isImage) {
      throw new Error(`"${file.name}" không phải file ảnh. Chỉ chấp nhận file ảnh (JPG, PNG, WEBP, GIF, BMP, HEIC, AVIF...).`);
    }
    if (file.size > SUPPORT_IMAGE_MAX_BYTES) {
      throw new Error(`File "${file.name}" vượt quá giới hạn 10MB.`);
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Không đọc được file ảnh."));
      reader.readAsDataURL(blob);
    });
  }

  async function compressImageToBlob(file, maxDim = 1400, quality = 0.85, validateFn = validateCertFile) {
    validateFn(file);
    if (file.size <= 250 * 1024) {
      return { blob: file, mimeType: inferImageMime(file) };
    }
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          canvas.toBlob(
            (outBlob) => {
              if (outBlob && outBlob.size < file.size) {
                resolve({ blob: outBlob, mimeType: "image/jpeg" });
              } else {
                resolve({ blob: file, mimeType: inferImageMime(file) });
              }
            },
            "image/jpeg",
            quality
          );
        };
        img.onerror = () => resolve({ blob: file, mimeType: inferImageMime(file) });
        img.src = reader.result;
      };
      reader.onerror = () => resolve({ blob: file, mimeType: inferImageMime(file) });
      reader.readAsDataURL(file);
    });
  }

  function formatNowFullFallback() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  async function uploadCertificates(mssv, files, nowFull) {
    const client = getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const uploadedAtText = String(nowFull || "").trim() || formatNowFullFallback();
    if (!state.certs[mssv]) state.certs[mssv] = [];

    for (const f of files) {
      const { blob, mimeType } = await compressImageToBlob(f);
      const safeName = sanitizeStorageFileName(f.name);
      const storagePath = `${mssv}/${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`;

      const { error: upErr } = await client.storage
        .from(cfg.CERT_BUCKET)
        .upload(storagePath, blob, {
          contentType: mimeType,
          upsert: false
        });

      if (upErr) throw new Error("Lỗi tải ảnh lên Storage: " + upErr.message);

      const { data: meta, error: dbErr } = await client
        .from("certificates")
        .insert({
          mssv,
          file_name: f.name,
          storage_path: storagePath,
          mime_type: mimeType,
          file_size: blob.size,
          uploaded_at_text: uploadedAtText,
          uploaded_by: currentSessionUser?.id || null
        })
        .select("id, mssv, file_name, storage_path, mime_type, file_size, uploaded_at_text")
        .single();

      if (dbErr) {
        // Rollback file trên Storage nếu ghi DB thất bại
        await client.storage.from(cfg.CERT_BUCKET).remove([storagePath]);
        throw new Error("Lỗi lưu metadata giấy chứng nhận: " + dbErr.message);
      }

      const signedUrl = await getCertSignedUrl(meta.storage_path);
      if (!state.certs[mssv].some((c) => c.id === meta.id)) {
        state.certs[mssv].push({
          id: meta.id,
          mssv: meta.mssv,
          name: meta.file_name,
          storage_path: meta.storage_path,
          mime_type: meta.mime_type,
          file_size: meta.file_size,
          uploadedAt: meta.uploaded_at_text,
          dataUrl: signedUrl
        });
      }
    }

    await logActivity("upload_certificates", mssv, { count: files.length });
    scheduleUiRefresh();
  }

  async function deleteCertificate(certObj) {
    const client = getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;

    const { error: dbErr } = await client.from("certificates").delete().eq("id", certObj.id);
    if (dbErr) throw new Error("Lỗi xóa metadata chứng nhận: " + dbErr.message);

    if (certObj.storage_path) {
      await client.storage.from(cfg.CERT_BUCKET).remove([certObj.storage_path]);
      signedUrlCache.delete(certObj.storage_path);
    }

    if (state.certs[certObj.mssv]) {
      const arr = state.certs[certObj.mssv];
      const idx = arr.findIndex((c) => String(c.id) === String(certObj.id));
      if (idx >= 0) arr.splice(idx, 1);
    }
    await logActivity("delete_certificate", certObj.mssv, { id: certObj.id });
    scheduleUiRefresh();
  }

  // Xóa nhiều ảnh cùng lúc: 1 lần xóa metadata, 1 lần xóa file Storage.
  async function deleteCertificatesBatch(certObjs) {
    const list = (certObjs || []).filter(Boolean);
    if (!list.length) return { deleted: 0 };
    const client = getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const ids = Array.from(new Set(list.map((c) => String(c.id)).filter(Boolean)));
    if (!ids.length) return { deleted: 0 };

    const { error: dbErr } = await client.from("certificates").delete().in("id", ids);
    if (dbErr) throw new Error("Lỗi xóa metadata chứng nhận: " + dbErr.message);

    const paths = Array.from(new Set(list.map((c) => c.storage_path).filter(Boolean)));
    if (paths.length) {
      const { error: stErr } = await client.storage.from(cfg.CERT_BUCKET).remove(paths);
      if (stErr) console.warn("Không xóa được file Storage:", stErr.message);
      paths.forEach((p) => signedUrlCache.delete(p));
    }

    const removed = new Set(ids);
    const touched = new Set(list.map((c) => c.mssv).filter(Boolean));
    for (const mssv of touched) {
      if (state.certs[mssv]) {
        state.certs[mssv] = state.certs[mssv].filter((c) => !removed.has(String(c.id)));
      }
    }
    await logActivity("delete_certificates", "certificates", { count: ids.length });
    scheduleUiRefresh();
    return { deleted: ids.length };
  }

  async function downloadCertificateFile(certObj) {
    const url = await getCertSignedUrl(certObj.storage_path);
    if (!url) throw new Error("Không lấy được liên kết tải xuống an toàn.");
    const res = await fetch(url);
    if (!res.ok) throw new Error("Không tải được file từ Storage.");
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = certObj.name || "giay_chung_nhan.jpg";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
  }

  // === SUPPORT MESSAGES ===

  async function sendSupportMessage(mssv, sender, senderName, text, nowFull) {
    const client = getClient();
    const { data, error } = await client
      .from("support_messages")
      .insert({
        mssv,
        sender,
        sender_name: senderName,
        message_text: text,
        sent_at_text: nowFull,
        sender_user_id: currentSessionUser?.id || null
      })
      .select("id, mssv, sender, sender_name, message_text, sent_at_text, created_at")
      .single();

    if (error) throw new Error("Lỗi gửi tin nhắn: " + error.message);

    if (!state.chats[mssv]) state.chats[mssv] = [];
    if (!state.chats[mssv].some((m) => m.id === data.id)) {
      state.chats[mssv].push({
        id: data.id,
        sender: data.sender,
        senderName: data.sender_name,
        text: data.message_text,
        time: data.sent_at_text,
        created_at: data.created_at
      });
    }
    scheduleUiRefresh();
    return data;
  }

  async function sendBulkSupportMessages(mssvList, senderName, text, nowFull) {
    const client = getClient();
    const cleanMssvs = Array.from(
      new Set((mssvList || []).map((m) => String(m || "").trim()).filter(Boolean))
    );
    if (cleanMssvs.length === 0) return 0;

    const insertedRows = [];
    for (let i = 0; i < cleanMssvs.length; i += BATCH_SIZE) {
      const chunk = cleanMssvs.slice(i, i + BATCH_SIZE).map((mssv) => ({
        mssv,
        sender: "admin",
        sender_name: senderName,
        message_text: text,
        sent_at_text: nowFull,
        sender_user_id: currentSessionUser?.id || null
      }));
      const { data, error } = await client
        .from("support_messages")
        .insert(chunk)
        .select("id, mssv, sender, sender_name, message_text, sent_at_text, created_at");

      if (error) throw new Error("Lỗi gửi thông báo hàng loạt: " + error.message);
      if (data) insertedRows.push(...data);
    }

    for (const row of insertedRows) {
      if (!state.chats[row.mssv]) state.chats[row.mssv] = [];
      if (!state.chats[row.mssv].some((m) => m.id === row.id)) {
        state.chats[row.mssv].push({
          id: row.id,
          sender: row.sender,
          senderName: row.sender_name,
          text: row.message_text,
          time: row.sent_at_text,
          created_at: row.created_at
        });
      }
    }
    scheduleUiRefresh();
    return insertedRows.length;
  }

  async function recallSupportMessage(messageId, mssv) {
    const client = getClient();
    // Lấy nội dung gốc trước khi thu hồi để admin có thể xem lại qua icon mắt.
    const { data: existing } = await client
      .from("support_messages")
      .select("message_text, mssv")
      .eq("id", messageId)
      .maybeSingle();
    const originalText = existing ? existing.message_text : null;
    const targetMssv = (existing && existing.mssv) || mssv;

    // Dùng .select() dạng mảng (không .single()) để nhận diện rõ
    // "UPDATE khớp 0 dòng" = RLS chặn quyền, thay vì lỗi JSON khó hiểu.
    const doUpdate = (payload, cols) =>
      client.from("support_messages").update(payload).eq("id", messageId).select(cols);

    let res = null;
    let usedFullColumns = false;

    if (supportSchemaHasExtras) {
      // Thu hồi có lưu nội dung gốc (cần cột recalled_original_text của migration).
      res = await doUpdate({ message_text: "Đã thu hồi", recalled_original_text: originalText }, CHAT_FULL_COLUMNS);
      if (res.error && isMissingColumnError(res.error)) {
        supportSchemaHasExtras = false;
        res = null;
      } else {
        usedFullColumns = true;
      }
    }

    if (!res) {
      // Chưa chạy migration => thu hồi không lưu nội dung gốc (vẫn hoạt động bình thường).
      res = await doUpdate({ message_text: "Đã thu hồi" }, CHAT_BASE_COLUMNS);
    }

    const error = res.error;
    const rows = res.data || [];

    if (error) throw new Error("Lỗi thu hồi tin nhắn: " + error.message);
    if (rows.length === 0) {
      // UPDATE chạy thành công nhưng không dòng nào được phép sửa => thiếu policy của migration.
      throw new Error(
        "Không thu hồi được tin nhắn: tài khoản này chưa có quyền thu hồi trên Supabase. " + MIGRATION_HINT
      );
    }

    const savedOriginal = usedFullColumns;

    if (targetMssv && state.chats[targetMssv]) {
      const idx = state.chats[targetMssv].findIndex((m) => m.id === messageId);
      if (idx >= 0) {
        state.chats[targetMssv][idx].text = "Đã thu hồi";
        state.chats[targetMssv][idx].originalText = savedOriginal ? originalText : null;
      }
    }
    scheduleUiRefresh();
    return rows[0];
  }

  async function deleteSupportMessage(messageId, mssv) {
    const client = getClient();
    const { data, error } = await client
      .from("support_messages")
      .delete()
      .eq("id", messageId)
      .select("id");

    if (error) throw new Error("Lỗi xóa tin nhắn: " + error.message);
    if (!data || data.length === 0) {
      throw new Error("Không xóa được tin nhắn (bạn không có quyền). " + MIGRATION_HINT);
    }

    if (state.chats[mssv]) {
      state.chats[mssv] = state.chats[mssv].filter((m) => m.id !== messageId);
    }
    scheduleUiRefresh();
    return { deleted: messageId };
  }

  async function togglePinSupportMessage(messageId, mssv) {
    const client = getClient();

    if (!supportSchemaHasExtras) {
      throw new Error(
        "Chức năng ghim tin nhắn cần chạy file database/supabase-support-menu-migration.sql (thiếu cột is_pinned)."
      );
    }

    const { data: existing, error: fetchErr } = await client
      .from("support_messages")
      .select("is_pinned")
      .eq("id", messageId)
      .maybeSingle();

    if (fetchErr && isMissingColumnError(fetchErr)) {
      supportSchemaHasExtras = false;
      throw new Error(
        "Chức năng ghim tin nhắn cần chạy file database/supabase-support-menu-migration.sql (thiếu cột is_pinned)."
      );
    }

    const next = !Boolean(existing && existing.is_pinned);

    const { data: rows, error } = await client
      .from("support_messages")
      .update({ is_pinned: next })
      .eq("id", messageId)
      .select("id, is_pinned");

    if (error) throw new Error("Lỗi ghim tin nhắn: " + error.message);
    if (!rows || rows.length === 0) {
      throw new Error("Không ghim được tin nhắn (bạn không có quyền). " + MIGRATION_HINT);
    }

    if (state.chats[mssv]) {
      const idx = state.chats[mssv].findIndex((m) => m.id === messageId);
      if (idx >= 0) state.chats[mssv][idx].isPinned = next;
    }
    scheduleUiRefresh();
    return rows[0];
  }

  // Tải ảnh trong hỗ trợ. Ưu tiên lên bucket support-images; nếu bucket chưa tồn tại
  // (chưa chạy migration) hoặc bị chính sách chặn thì nhúng ảnh vào tin nhắn (Data URL).
  async function uploadSupportImage(mssv, file) {
    const client = getClient();
    const bucket = "support-images";
    const { blob, mimeType } = await compressImageToBlob(file, 1600, 0.85, validateSupportImageFile);
    const safeName = sanitizeStorageFileName(file.name);
    const storagePath = `${mssv}/support/${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`;

    const { error: upErr } = await client.storage.from(bucket).upload(storagePath, blob, {
      contentType: mimeType,
      upsert: false
    });

    // Thành công => trả về đường dẫn storage (link tạm tạo lúc hiển thị).
    if (!upErr) return storagePath;

    // Bucket "support-images" chưa được tạo (chưa chạy migration) => nhúng ảnh vào tin nhắn.
    console.warn("[support-images] Upload lỗi, chuyển sang nhúng ảnh vào tin nhắn:", upErr.message);
    const dataUrl = await blobToDataUrl(blob);
    if (dataUrl.length > 6 * 1024 * 1024) {
      throw new Error(
        `Ảnh "${file.name}" quá lớn để gửi kèm tin nhắn. Hãy nén ảnh nhỏ hơn hoặc chạy file ` +
          `database/supabase-support-menu-migration.sql để tạo bucket support-images (giới hạn 10MB).`
      );
    }
    return dataUrl;
  }

  // Lấy link hiển thị ảnh: Data URL trả về nguyên bản; đường dẫn storage => signed URL (có cache).
  const supportImageUrlCache = new Map(); // storagePath -> { url, expiresAt }

  async function getSupportImageUrl(token) {
    if (!token) return null;
    if (typeof token === "string" && token.startsWith("data:")) return token;

    const cached = supportImageUrlCache.get(token);
    if (cached && cached.expiresAt - Date.now() > 60 * 1000) return cached.url;

    const client = getClient();
    const { data, error } = await client.storage.from("support-images").createSignedUrl(token, 3600);
    if (error || !data?.signedUrl) return null;

    supportImageUrlCache.set(token, {
      url: data.signedUrl,
      expiresAt: Date.now() + 3600 * 1000
    });
    return data.signedUrl;
  }

  // Xóa toàn bộ hội thoại hỗ trợ của một sinh viên (chỉ admin).
  async function deleteSupportThread(mssv) {
    const client = getClient();
    const { data, error } = await client
      .from("support_messages")
      .delete()
      .eq("mssv", mssv)
      .select("mssv");
    if (error) throw new Error("Lỗi xóa hội thoại: " + error.message);
    if (!data || data.length === 0) {
      throw new Error("Không xóa được hội thoại (bạn không có quyền). " + MIGRATION_HINT);
    }
    state.chats[mssv] = [];
    scheduleUiRefresh();
    return { deleted: mssv };
  }

  async function logActivity(action, target, details) {
    try {
      if (!currentSessionUser) return;
      const client = getClient();
      await client.from("activity_logs").insert({
        actor_user_id: currentSessionUser.id,
        actor_role: currentSessionUser.role,
        actor_mssv: currentSessionUser.mssv || null,
        action,
        target: target ? String(target) : null,
        details: details || {}
      });
    } catch (e) {
      // Không làm gián đoạn luồng chính nếu ghi log thất bại
    }
  }

  // === REALTIME SUBSCRIPTIONS (WITH DEDUP & RECONNECT SYNC) ===

  function handleStudentRealtime(payload) {
    const { eventType, new: newRow, old: oldRow } = payload;
    if (eventType === "DELETE") {
      const targetMssv = oldRow?.mssv;
      const targetId = oldRow?.id;
      state.students = state.students.filter((s) =>
        targetMssv ? s.mssv !== targetMssv : s.id !== targetId
      );
    } else if (newRow) {
      const mapped = {
        id: newRow.id,
        mssv: newRow.mssv,
        name: newRow.name,
        lop: newRow.lop || "",
        dob: newRow.dob || ""
      };
      const idx = state.students.findIndex((s) => s.mssv === mapped.mssv || s.id === mapped.id);
      if (idx >= 0) state.students[idx] = mapped;
      else state.students.push(mapped);
      state.students = sortStudentsByClass(state.students);
    }
    scheduleUiRefresh();
  }

  function handleSessionRealtime(payload) {
    const { eventType, new: newRow } = payload;
    if (eventType !== "DELETE" && newRow && newRow.is_active) {
      state.activeSession = {
        id: newRow.id,
        title: newRow.title,
        use_custom_list: newRow.use_custom_list,
        custom_students: newRow.custom_students || []
      };
      scheduleUiRefresh();
    }
  }

  function handleAttendanceRecordRealtime(payload) {
    const { eventType, new: newRow, old: oldRow } = payload;
    if (eventType === "DELETE") {
      if (oldRow?.mssv) {
        delete state.attendance[oldRow.mssv];
      } else if (oldRow?.id) {
        for (const k of Object.keys(state.attendance)) {
          if (state.attendance[k].id === oldRow.id) delete state.attendance[k];
        }
      }
    } else if (newRow && (!state.activeSession || newRow.session_id === state.activeSession.id)) {
      state.attendance[newRow.mssv] = {
        id: newRow.id,
        mssv: newRow.mssv,
        name: newRow.student_name,
        lop: newRow.lop || "",
        date: newRow.checked_date,
        time: newRow.checked_time,
        full: newRow.checked_full
      };
    }
    scheduleUiRefresh();
  }

  function handleArchiveRealtime(payload) {
    const { eventType, new: newRow, old: oldRow } = payload;
    if (eventType === "DELETE") {
      state.archives = state.archives.filter((a) => a.id !== oldRow?.id);
    } else if (newRow) {
      const mapped = {
        id: newRow.id,
        legacyId: newRow.legacy_id,
        fileName: newRow.file_name,
        createdDate: newRow.created_date,
        createdTime: newRow.created_time,
        createdFull: newRow.created_full,
        totalCheckedIn: newRow.total_checked_in,
        records: Array.isArray(newRow.records) ? newRow.records : []
      };
      const idx = state.archives.findIndex((a) => a.id === mapped.id);
      if (idx >= 0) state.archives[idx] = mapped;
      else state.archives.unshift(mapped);
    }
    scheduleUiRefresh();
  }

  async function handleCertificateRealtime(payload) {
    const { eventType, new: newRow, old: oldRow } = payload;
    if (eventType === "DELETE") {
      const id = oldRow?.id;
      for (const mssv of Object.keys(state.certs)) {
        state.certs[mssv] = state.certs[mssv].filter((c) => c.id !== id);
      }
      scheduleUiRefresh();
    } else if (newRow) {
      if (currentSessionUser?.role === "student" && newRow.mssv !== currentSessionUser.mssv) return;
      const signedUrl = await getCertSignedUrl(newRow.storage_path);
      if (!state.certs[newRow.mssv]) state.certs[newRow.mssv] = [];
      const item = {
        id: newRow.id,
        mssv: newRow.mssv,
        name: newRow.file_name,
        storage_path: newRow.storage_path,
        mime_type: newRow.mime_type,
        file_size: newRow.file_size,
        uploadedAt: newRow.uploaded_at_text,
        dataUrl: signedUrl
      };
      const idx = state.certs[newRow.mssv].findIndex((c) => c.id === item.id);
      if (idx >= 0) state.certs[newRow.mssv][idx] = item;
      else state.certs[newRow.mssv].push(item);
      scheduleUiRefresh();
    }
  }

  function handleMessageRealtime(payload) {
    const { eventType, new: newRow, old: oldRow } = payload;
    if (eventType === "DELETE") {
      const id = oldRow?.id;
      for (const mssv of Object.keys(state.chats)) {
        state.chats[mssv] = state.chats[mssv].filter((m) => m.id !== id);
      }
    } else if (newRow) {
      if (currentSessionUser?.role === "student" && newRow.mssv !== currentSessionUser.mssv) return;
      if (!state.chats[newRow.mssv]) state.chats[newRow.mssv] = [];
      const msg = {
        id: newRow.id,
        sender: newRow.sender,
        senderName: newRow.sender_name,
        text: newRow.message_text,
        time: newRow.sent_at_text,
        created_at: newRow.created_at,
        originalText: newRow.recalled_original_text || null,
        isPinned: Boolean(newRow.is_pinned)
      };
      const idx = state.chats[newRow.mssv].findIndex((m) => m.id === msg.id);
      if (idx >= 0) state.chats[newRow.mssv][idx] = msg;
      else state.chats[newRow.mssv].push(msg);
    }
    scheduleUiRefresh();
  }

  function subscribeRealtime(userCallbacks) {
    if (userCallbacks) {
      callbacks = { ...callbacks, ...userCallbacks };
    }
    cleanupRealtime();
    if (!currentSessionUser) return;

    const cfg = window.DIEMDANH_SUPABASE_CONFIG || {};
    if (!cfg.ENABLE_REALTIME) {
      setConnectionStatus("offline");
      return;
    }

    const client = getClient();
    const isStudent = currentSessionUser.role === "student";
    const stuFilter = isStudent ? `mssv=eq.${currentSessionUser.mssv}` : undefined;

    setConnectionStatus("connecting");
    hasDisconnectedOnce = false;

    const channelName = isStudent
      ? `diemdanh-student-${currentSessionUser.mssv}`
      : "diemdanh-admin-all";

    let ch = client.channel(channelName);

    ch = ch.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "students", filter: stuFilter },
      handleStudentRealtime
    );

    ch = ch.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "certificates", filter: stuFilter },
      handleCertificateRealtime
    );

    ch = ch.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "support_messages", filter: stuFilter },
      handleMessageRealtime
    );

    if (!isStudent) {
      ch = ch
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "attendance_sessions" },
          handleSessionRealtime
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "attendance_records" },
          handleAttendanceRecordRealtime
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "attendance_archives" },
          handleArchiveRealtime
        );
    }

    ch.subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        setConnectionStatus("connected");
        if (hasDisconnectedOnce) {
          hasDisconnectedOnce = false;
          try {
            await syncAllData();
          } catch (e) {
            console.error("Reconnect sync failed:", e);
          }
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        hasDisconnectedOnce = true;
        setConnectionStatus("disconnected");
      }
    });

    realtimeChannel = ch;
  }

  function cleanupRealtime() {
    if (realtimeChannel && supabaseClient) {
      try {
        supabaseClient.removeChannel(realtimeChannel);
      } catch (e) {}
      realtimeChannel = null;
    }
    setConnectionStatus("offline");
  }

  window.addEventListener("online", async () => {
    if (currentSessionUser) {
      hasDisconnectedOnce = true;
      await syncAllData();
      subscribeRealtime();
    }
  });

  window.addEventListener("offline", () => {
    hasDisconnectedOnce = true;
    setConnectionStatus("disconnected");
  });

  window.SupabaseService = {
    getClient,
    getState: () => state,
    getCurrentUser: () => currentSessionUser,
    setCallbacks: (cb) => {
      callbacks = { ...callbacks, ...cb };
    },
    loginWithForm,
    restoreSession,
    logout,
    changePassword,
    syncAllData,
    upsertStudents,
    updateStudent,
    deleteStudentsByMssvs,
    deleteAllStudents,
    resetStudentPassword,
    setCustomAttendanceList,
    restoreDefaultAttendanceList,
    checkinStudent,
    resetAndSaveArchive,
    deleteArchivesByIds,
    uploadCertificates,
    deleteCertificate,
    deleteCertificatesBatch,
    downloadCertificateFile,
    getCertSignedUrl,
    sendSupportMessage,
    sendBulkSupportMessages,
    recallSupportMessage,
    deleteSupportMessage,
    togglePinSupportMessage,
    deleteSupportThread,
    getSupportImageUrl,
    hasSupportExtras: () => supportSchemaHasExtras,
    uploadSupportImage,
    subscribeRealtime,
    cleanupRealtime
  };
})();
