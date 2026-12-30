#include "common.jsxinc"

(function (scriptArgs) {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    if (!scriptArgs || scriptArgs.length === 0) {
        return jsonStringify({ ok: false, errorCode: "INVALID_ARGS", message: "Thiếu tham số đầu vào." });
    }

    var payload = jsonParse(scriptArgs[0]);
    var tf = findTextFrameByRef(doc, payload.ref);
    if (!tf) {
        return jsonStringify({
            ok: false,
            errorCode: "TEXTFRAME_NOT_FOUND",
            message: "Không tìm thấy TextFrame đã liên kết trong tài liệu."
        });
    }

    var wasLocked = tf.locked;
    if (wasLocked) tf.locked = false;

    try {
        applyTextProperties(tf, payload.props);
    } catch (e) {
        if (wasLocked) tf.locked = true;
        return jsonStringify({
            ok: false,
            errorCode: "UPDATE_FAILED",
            message: "Lỗi khi cập nhật TextFrame: " + e.message
        });
    }

    if (wasLocked) tf.locked = true;
    app.redraw();

    var idx = getTextFrameIndex(doc, tf);
    return jsonStringify({
        ok: true,
        textFrame: extractTextFrameInfo(doc, tf, idx)
    });
})(typeof arguments !== "undefined" ? arguments : []);
