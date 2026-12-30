#include "common.jsxinc"

(function (scriptArgs) {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    if (!scriptArgs || scriptArgs.length === 0) {
        return jsonStringify({ ok: false, errorCode: "INVALID_ARGS", message: "Thiếu cấu hình xuất PNG." });
    }

    var payload = jsonParse(scriptArgs[0]);
    var outPath = payload.outputPath;
    var ppi = Number(payload.ppi || 300);

    try {
        var outFile = new File(outPath);
        var opts = new ExportOptionsPNG24();
        opts.antiAliasing = true;
        opts.transparency = false;
        opts.artBoardClipping = true;
        var scale = (ppi / 72.0) * 100.0;
        opts.horizontalScale = scale;
        opts.verticalScale = scale;
        doc.exportFile(outFile, ExportType.PNG24, opts);

        return jsonStringify({
            ok: true,
            outputPath: outFile.fsName
        });
    } catch (e) {
        return jsonStringify({
            ok: false,
            errorCode: "EXPORT_PNG_FAILED",
            message: "Xuất PNG thất bại: " + e.message
        });
    }
})(typeof arguments !== "undefined" ? arguments : []);
