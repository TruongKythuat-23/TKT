/**
 * CẤU HÌNH SUPABASE CHO DIEMDANHTKT
 * ---------------------------------------------------------------------------
 * Lưu ý bảo mật:
 * - CHỈ điền SUPABASE_URL và SUPABASE_ANON_KEY (public anon key).
 * - TUYỆT ĐỐI KHÔNG đưa service_role key hoặc mật khẩu admin vào file này!
 * - File này an toàn để deploy lên GitHub Pages cùng mã nguồn tĩnh.
 */
(function () {
  "use strict";

  const DEFAULT_CONFIG = {
    // Thay bằng Project URL và Publishable/Anon Key trong Supabase Dashboard -> Project Settings -> API
    SUPABASE_URL: "https://mgcfuzkwnmadaevbzsow.supabase.co",
    SUPABASE_ANON_KEY: "sb_publishable_Dd1vNOcm5qUi7aeTkpJa4Q_KMM3sosd",

    // Email của tài khoản Quản trị viên duy nhất đã tạo trong Supabase Auth
    ADMIN_EMAIL: "admin@diemdanh.tkt",
    ADMIN_DISPLAY_NAME: "Phan Văn Thiệt",
    // Các tên đăng nhập hợp lệ ở ô "Họ và tên" để ánh xạ sang ADMIN_EMAIL
    ADMIN_ALIASES: ["PhanVanThiet", "Phan Văn Thiệt", "admin@diemdanh.tkt"],

    // Tên miền nội bộ dùng để ánh xạ MSSV -> Email Supabase Auth (<mssv>@student.diemdanh.tkt)
    STUDENT_EMAIL_DOMAIN: "student.diemdanh.tkt",

    // Bật/tắt Supabase Realtime (false = tắt Realtime, giữ trạng thái Offline và tải dữ liệu trực tiếp)
    ENABLE_REALTIME: false,

    // Tên Storage Bucket lưu giấy chứng nhận (Private)
    CERT_BUCKET: "certificates",
    MAX_CERT_SIZE_BYTES: 5 * 1024 * 1024, // 5MB
    ALLOWED_CERT_MIME_TYPES: ["image/jpeg", "image/png", "image/webp", "image/gif"]
  };

  // Chỉ dùng override từ localStorage khi file cấu hình mặc định chưa được điền
  const isDefaultConfigured =
    Boolean(DEFAULT_CONFIG.SUPABASE_URL) &&
    Boolean(DEFAULT_CONFIG.SUPABASE_ANON_KEY) &&
    DEFAULT_CONFIG.SUPABASE_URL.startsWith("https://") &&
    !DEFAULT_CONFIG.SUPABASE_URL.includes("YOUR_PROJECT_ID") &&
    !DEFAULT_CONFIG.SUPABASE_ANON_KEY.includes("YOUR_SUPABASE_ANON_KEY") &&
    !DEFAULT_CONFIG.SUPABASE_ANON_KEY.startsWith("sb_secret_");

  let overrides = {};
  if (isDefaultConfigured) {
    try {
      localStorage.removeItem("dd_supabase_config_override_v1");
    } catch (e) {}
  } else {
    try {
      const saved = localStorage.getItem("dd_supabase_config_override_v1");
      if (saved) overrides = JSON.parse(saved);
    } catch (e) {
      overrides = {};
    }
  }

  window.DIEMDANH_SUPABASE_CONFIG = Object.assign({}, DEFAULT_CONFIG, overrides);

  window.isSupabaseConfigured = function () {
    const cfg = window.DIEMDANH_SUPABASE_CONFIG;
    return (
      Boolean(cfg.SUPABASE_URL) &&
      Boolean(cfg.SUPABASE_ANON_KEY) &&
      cfg.SUPABASE_URL.startsWith("https://") &&
      !cfg.SUPABASE_URL.includes("YOUR_PROJECT_ID") &&
      !cfg.SUPABASE_ANON_KEY.includes("YOUR_SUPABASE_ANON_KEY") &&
      !cfg.SUPABASE_ANON_KEY.startsWith("sb_secret_")
    );
  };
})();
