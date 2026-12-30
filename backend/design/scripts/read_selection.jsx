#include "common.jsxinc"

(function () {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    var sel = doc.selection;

    if (!sel || sel.length === 0) {
        return jsonStringify({
            ok: false,
            errorCode: "NO_SELECTION",
            message: "Chưa chọn đối tượng nào trong Illustrator. Vui lòng chọn một TextFrame bằng Selection Tool (V)."
        });
    }

    var target = null;
    if (sel instanceof Array) {
        if (sel.length === 0) {
            return jsonStringify({ ok: false, errorCode: "NO_SELECTION", message: "Chưa chọn đối tượng nào." });
        }
        target = sel[0];
    } else {
        target = sel;
    }

    // Handle TextRange (highlighted text with Type Tool)
    if (target.typename === "TextRange") {
        try {
            if (target.story && target.story.textFrames && target.story.textFrames.length > 0) {
                target = target.story.textFrames[0];
            } else {
                return jsonStringify({
                    ok: false,
                    errorCode: "NEED_SELECTION_TOOL",
                    message: "Không lấy được vùng chữ bôi đen. Vui lòng chọn toàn bộ TextFrame bằng Selection Tool (V)."
                });
            }
        } catch (e) {
            return jsonStringify({
                ok: false,
                errorCode: "NEED_SELECTION_TOOL",
                message: "Không lấy được vùng chữ bôi đen. Vui lòng chọn toàn bộ TextFrame bằng Selection Tool (V)."
            });
        }
    }

    if (target.typename !== "TextFrame") {
        return jsonStringify({
            ok: false,
            errorCode: "OUTLINED_OR_NOT_TEXT",
            message: "Đối tượng đang chọn (" + target.typename + ") không phải TextFrame gốc (có thể đã bị Create Outlines). Vui lòng chọn đối tượng Text gốc."
        });
    }

    var idx = getTextFrameIndex(doc, target);
    var info = extractTextFrameInfo(doc, target, idx);

    return jsonStringify({
        ok: true,
        textFrame: info
    });
})();
