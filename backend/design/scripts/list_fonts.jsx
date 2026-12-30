#include "common.jsxinc"

(function () {
    try {
        var names = [];
        var fonts = app.textFonts;
        var n = fonts.length;
        for (var i = 0; i < n; i++) {
            try {
                names.push(String(fonts[i].name));
            } catch (e) {}
        }
        return jsonStringify({ ok: true, names: names });
    } catch (e) {
        return jsonStringify({
            ok: false,
            errorCode: "FONTS_ERROR",
            message: "Không đọc được danh sách font từ Illustrator: " + String(e)
        });
    }
})();
