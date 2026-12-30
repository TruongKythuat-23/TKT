/**
 * CÔNG CỤ SAO LƯU & CHUYỂN DỮ LIỆU (MIGRATION) TỪ LOCALSTORAGE LÊN SUPABASE
 * - Sao lưu toàn bộ 6 nhóm localStorage thành file JSON trước khi chuyển.
 * - Nhập 4.324 hồ sơ sinh viên (kiểm tra trùng MSSV, KHÔNG ghi đè dữ liệu đã có trên Supabase).
 * - Chuyển: STUDENTS, ATTENDANCE_LIST, ATTENDANCE, ARCHIVES, CERTS (Data URL -> Storage), CHATS.
 * - An toàn khi chạy lại nhiều lần (Idempotent): không tạo bản ghi trùng.
 * - KHÔNG tự động xóa localStorage cũ sau khi chuyển.
 */
(function () {
  "use strict";

  const STORAGE_KEYS = {
    STUDENTS: "dd_excel_students_v1",
    ATTENDANCE_LIST: "dd_excel_attendance_list_v1",
    ATTENDANCE: "dd_excel_attendance_v1",
    ARCHIVES: "dd_excel_archives_v1",
    CERTS: "dd_excel_certs_v1",
    CHATS: "dd_excel_chats_v1"
  };

  function readLocal(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function exportLocalBackup() {
    const backup = {
      exportedAt: new Date().toISOString(),
      version: 1,
      data: {
        STUDENTS: readLocal(STORAGE_KEYS.STUDENTS, null),
        ATTENDANCE_LIST: readLocal(STORAGE_KEYS.ATTENDANCE_LIST, null),
        ATTENDANCE: readLocal(STORAGE_KEYS.ATTENDANCE, {}),
        ARCHIVES: readLocal(STORAGE_KEYS.ARCHIVES, []),
        CERTS: readLocal(STORAGE_KEYS.CERTS, {}),
        CHATS: readLocal(STORAGE_KEYS.CHATS, {})
      }
    };

    const now = new Date();
    const tag = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
      now.getDate()
    ).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}-${String(
      now.getMinutes()
    ).padStart(2, "0")}`;

    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `diemdanh_localStorage_backup_${tag}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return backup;
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl || "").split(",");
    if (parts.length < 2) throw new Error("Data URL không hợp lệ");
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : "image/jpeg";
    const bstr = atob(parts[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) u8arr[n] = bstr.charCodeAt(n);
    return { blob: new Blob([u8arr], { type: mime }), mime };
  }

  async function fetchExistingMssvSet(client) {
    const set = new Set();
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data, error } = await client
        .from("students")
        .select("mssv")
        .range(from, from + pageSize - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      for (const row of data) set.add(row.mssv);
      if (data.length < pageSize) break;
      from += pageSize;
    }
    return set;
  }

  /**
   * Chạy migration toàn bộ dữ liệu từ localStorage (+ assets/js/students_data.js nếu chọn) lên Supabase.
   * @param {Object} options
   * @param {boolean} options.includeDefaultStudents - Có nhập danh sách mặc định 4.324 SV nếu chưa có trên Supabase không
   * @param {function} options.onProgress - Callback (percent, message)
   */
  async function runMigration({ includeDefaultStudents = false, onProgress = () => {} } = {}) {
    const svc = window.SupabaseService;
    if (!svc) throw new Error("SupabaseService chưa được nạp.");
    const user = svc.getCurrentUser();
    if (!user || user.role !== "admin") {
      throw new Error("Chỉ Quản trị viên mới có quyền chạy Migration!");
    }

    const client = svc.getClient();
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    const report = {
      studentsFound: 0,
      studentsDuplicateInSource: 0,
      studentsAlreadyInDb: 0,
      studentsInserted: 0,
      attendanceRecordsMigrated: 0,
      archivesMigrated: 0,
      certsMigrated: 0,
      certsSkipped: 0,
      chatsMigrated: 0,
      errors: []
    };

    // Bước 1: Chuẩn bị danh sách sinh viên (từ localStorage hoặc DEFAULT_EXCEL_STUDENTS)
    onProgress(5, "Đang kiểm tra danh sách sinh viên hiện có trên Supabase...");
    const existingMssvs = await fetchExistingMssvSet(client);

    const localStudents = readLocal(STORAGE_KEYS.STUDENTS, null);
    let sourceStudents = Array.isArray(localStudents) && localStudents.length > 0 ? localStudents : [];
    if (sourceStudents.length === 0 && includeDefaultStudents && Array.isArray(window.DEFAULT_EXCEL_STUDENTS)) {
      sourceStudents = window.DEFAULT_EXCEL_STUDENTS;
    }

    report.studentsFound = sourceStudents.length;

    // Kiểm tra trùng MSSV trong nguồn & loại bỏ các MSSV đã tồn tại trên Supabase (không ghi đè)
    const uniqSource = new Map();
    for (const s of sourceStudents) {
      const mssv = String(s.mssv || "").trim();
      const name = String(s.name || "").trim();
      if (!mssv || !name) continue;
      if (uniqSource.has(mssv)) {
        report.studentsDuplicateInSource++;
        continue;
      }
      uniqSource.set(mssv, {
        mssv,
        name,
        lop: String(s.lop || "").trim(),
        dob: String(s.dob || "").trim()
      });
    }

    const toInsertStudents = [];
    for (const [mssv, stu] of uniqSource.entries()) {
      if (existingMssvs.has(mssv)) {
        report.studentsAlreadyInDb++;
      } else {
        toInsertStudents.push(stu);
      }
    }

    // Nhập từng batch 500 sinh viên
    const BATCH = 500;
    for (let i = 0; i < toInsertStudents.length; i += BATCH) {
      const chunk = toInsertStudents.slice(i, i + BATCH);
      const { error } = await client
        .from("students")
        .upsert(chunk, { onConflict: "mssv", ignoreDuplicates: true });
      if (error) throw new Error("Lỗi nhập sinh viên: " + error.message);
      report.studentsInserted += chunk.length;
      const pct = 10 + Math.round(((i + chunk.length) / Math.max(1, toInsertStudents.length)) * 30);
      onProgress(pct, `Đã nhập ${report.studentsInserted}/${toInsertStudents.length} sinh viên mới...`);
    }

    // Bước 2: Chuyển ATTENDANCE_LIST & ATTENDANCE
    onProgress(45, "Đang chuyển danh sách điểm danh & check-in hiện tại...");
    const localAttList = readLocal(STORAGE_KEYS.ATTENDANCE_LIST, null);
    const localAtt = readLocal(STORAGE_KEYS.ATTENDANCE, {});

    const { data: sessionData, error: sessErr } = await client
      .from("attendance_sessions")
      .select("id, use_custom_list, custom_students")
      .eq("is_active", true)
      .maybeSingle();
    if (sessErr) throw new Error("Lỗi kiểm tra phiên điểm danh: " + sessErr.message);

    let activeSession = sessionData;
    if (!activeSession) {
      const { data: created, error: cErr } = await client
        .from("attendance_sessions")
        .insert({
          title: "Điểm danh",
          is_active: true,
          use_custom_list: Array.isArray(localAttList) && localAttList.length > 0,
          custom_students: Array.isArray(localAttList) ? localAttList : [],
          created_by: user.id
        })
        .select("id, use_custom_list, custom_students")
        .single();
      if (cErr) throw new Error("Lỗi tạo phiên điểm danh: " + cErr.message);
      activeSession = created;
    } else if (
      Array.isArray(localAttList) &&
      localAttList.length > 0 &&
      !activeSession.use_custom_list
    ) {
      await client
        .from("attendance_sessions")
        .update({ use_custom_list: true, custom_students: localAttList })
        .eq("id", activeSession.id);
    }

    const attEntries = Object.values(localAtt || {});
    if (attEntries.length > 0) {
      const attPayload = attEntries.map((r) => ({
        session_id: activeSession.id,
        mssv: String(r.mssv || "").trim(),
        student_name: String(r.name || "").trim(),
        lop: String(r.lop || "").trim(),
        checked_date: String(r.date || ""),
        checked_time: String(r.time || ""),
        checked_full: String(r.full || "")
      }));

      const { error: attErr } = await client
        .from("attendance_records")
        .upsert(attPayload, { onConflict: "session_id,mssv", ignoreDuplicates: true });
      if (attErr) throw new Error("Lỗi chuyển dữ liệu điểm danh: " + attErr.message);
      report.attendanceRecordsMigrated = attPayload.length;
    }

    // Bước 3: Chuyển ARCHIVES (lịch sử bản sao)
    onProgress(60, "Đang chuyển lịch sử bản sao điểm danh (ARCHIVES)...");
    const localArchives = readLocal(STORAGE_KEYS.ARCHIVES, []);
    if (Array.isArray(localArchives) && localArchives.length > 0) {
      const arcPayload = localArchives.map((a, idx) => ({
        legacy_id: String(a.id || `legacy_arc_${idx}_${a.fileName || ""}`),
        file_name: String(a.fileName || "Điểm danh.csv"),
        created_date: String(a.createdDate || ""),
        created_time: String(a.createdTime || ""),
        created_full: String(a.createdFull || ""),
        total_checked_in: Number(a.totalCheckedIn || (Array.isArray(a.records) ? a.records.length : 0)),
        records: Array.isArray(a.records) ? a.records : [],
        created_by: user.id
      }));

      const { error: arcErr } = await client
        .from("attendance_archives")
        .upsert(arcPayload, { onConflict: "legacy_id", ignoreDuplicates: true });
      if (arcErr) throw new Error("Lỗi chuyển bản sao lưu trữ: " + arcErr.message);
      report.archivesMigrated = arcPayload.length;
    }

    // Bước 4: Chuyển CERTS (Data URL -> Supabase Storage + bảng certificates)
    onProgress(75, "Đang chuyển hình ảnh giấy chứng nhận lên Supabase Storage...");
    const localCerts = readLocal(STORAGE_KEYS.CERTS, {});
    const { data: existingCertKeys } = await client
      .from("certificates")
      .select("legacy_key")
      .not("legacy_key", "is", null);
    const certKeySet = new Set((existingCertKeys || []).map((x) => x.legacy_key));
    const currentDbMssvs = await fetchExistingMssvSet(client);

    for (const [mssv, arr] of Object.entries(localCerts || {})) {
      if (!Array.isArray(arr) || !currentDbMssvs.has(mssv)) continue;
      for (let i = 0; i < arr.length; i++) {
        const cert = arr[i];
        const legacyKey = `${mssv}::${cert.name || "img"}::${cert.uploadedAt || ""}::${i}`;
        if (certKeySet.has(legacyKey)) {
          report.certsSkipped++;
          continue;
        }
        try {
          if (!cert.dataUrl || !String(cert.dataUrl).startsWith("data:")) {
            report.certsSkipped++;
            continue;
          }
          const { blob, mime } = dataUrlToBlob(cert.dataUrl);
          if (blob.size > cfg.MAX_CERT_SIZE_BYTES) {
            report.errors.push(`Ảnh ${cert.name} (${mssv}) vượt quá 5MB, bỏ qua.`);
            report.certsSkipped++;
            continue;
          }
          const safeName = String(cert.name || "cert.jpg")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-zA-Z0-9._-]/g, "_");
          const storagePath = `${mssv}/migrated_${Date.now()}_${i}_${safeName}`;

          const { error: upErr } = await client.storage
            .from(cfg.CERT_BUCKET)
            .upload(storagePath, blob, { contentType: mime, upsert: false });
          if (upErr) throw upErr;

          const { error: insErr } = await client.from("certificates").insert({
            mssv,
            file_name: cert.name || "giay_chung_nhan.jpg",
            storage_path: storagePath,
            mime_type: mime,
            file_size: blob.size,
            uploaded_at_text: cert.uploadedAt || "",
            legacy_key: legacyKey,
            uploaded_by: user.id
          });
          if (insErr) {
            await client.storage.from(cfg.CERT_BUCKET).remove([storagePath]);
            throw insErr;
          }
          certKeySet.add(legacyKey);
          report.certsMigrated++;
        } catch (err) {
          report.errors.push(`Chứng nhận ${mssv}/${cert.name}: ${err.message}`);
        }
      }
    }

    // Bước 5: Chuyển CHATS (tin nhắn hỗ trợ)
    onProgress(90, "Đang chuyển tin nhắn hỗ trợ (CHATS)...");
    const localChats = readLocal(STORAGE_KEYS.CHATS, {});
    const chatPayload = [];
    for (const [mssv, msgs] of Object.entries(localChats || {})) {
      if (!Array.isArray(msgs) || !currentDbMssvs.has(mssv)) continue;
      msgs.forEach((m, idx) => {
        chatPayload.push({
          mssv,
          sender: m.sender === "admin" ? "admin" : "student",
          sender_name: String(m.senderName || mssv),
          message_text: String(m.text || ""),
          sent_at_text: String(m.time || ""),
          legacy_key: `${mssv}::${idx}::${m.sender || "student"}::${m.time || ""}`
        });
      });
    }

    for (let i = 0; i < chatPayload.length; i += BATCH) {
      const chunk = chatPayload.slice(i, i + BATCH);
      const { error: chatErr } = await client
        .from("support_messages")
        .upsert(chunk, { onConflict: "legacy_key", ignoreDuplicates: true });
      if (chatErr) throw new Error("Lỗi chuyển tin nhắn: " + chatErr.message);
      report.chatsMigrated += chunk.length;
    }

    onProgress(97, "Đang đồng bộ lại dữ liệu chuẩn từ Supabase...");
    await svc.syncAllData();
    onProgress(100, "Hoàn tất chuyển dữ liệu!");

    return report;
  }

  window.DiemdanhMigration = {
    STORAGE_KEYS,
    exportLocalBackup,
    runMigration
  };
})();
