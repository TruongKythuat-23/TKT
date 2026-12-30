#include "common.jsxinc"

(function (scriptArgs) {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    if (!scriptArgs || scriptArgs.length === 0) {
        return jsonStringify({ ok: false, errorCode: "INVALID_ARGS", message: "Thiếu đường dẫn ảnh xem trước." });
    }

    var payload = jsonParse(scriptArgs[0]);
    var outPath = payload.outputPath || "";
    var exportDir = payload.exportDir || "";
    var ppi = Number(payload.ppi || 120);

    try {
        var exportedFile = null;
        var lastError = "";

        // Fast path: Export for Screens into an ASCII scratch folder (~0.8s at 120 PPI).
        if (exportDir) {
            try {
                var folder = new Folder(exportDir);
                if (!folder.exists) {
                    folder.create();
                }
                if (typeof doc.exportForScreens === "function" &&
                    typeof ExportForScreensOptionsPNG24 !== "undefined" &&
                    typeof ExportForScreensType !== "undefined") {
                    var screenOpts = new ExportForScreensOptionsPNG24();
                    screenOpts.transparency = false;
                    try {
                        screenOpts.antiAliasing = AntiAliasingMethod.TYPEOPTIMIZED;
                    } catch (aaErr) {}
                    screenOpts.scaleType = ExportForScreensScaleType.SCALEBYFACTOR;
                    screenOpts.scaleTypeValue = ppi / 72.0;
                    var item = new ExportForScreensItemToExport();
                    var abNumber = 1;
                    try {
                        abNumber = doc.artboards.getActiveArtboardIndex() + 1;
                    } catch (abErr) {}
                    item.artboards = String(abNumber);
                    item.document = false;
                    doc.exportForScreens(folder, ExportForScreensType.SE_PNG24, screenOpts, item);
                    exportedFile = findNonEmptyPngInFolder(folder);
                }
            } catch (efsErr) {
                lastError = efsErr && efsErr.message ? String(efsErr.message) : String(efsErr);
                exportedFile = null;
            }
        }

        // Fallback: classic exportFile to an ASCII path.
        if (!exportedFile) {
            if (!outPath) {
                throw new Error(lastError || "Thiếu đường dẫn ảnh xem trước.");
            }
            var outFile = new File(outPath);
            var opts = new ExportOptionsPNG24();
            opts.antiAliasing = true;
            opts.transparency = false;
            opts.artBoardClipping = true;
            var scale = (ppi / 72.0) * 100.0;
            opts.horizontalScale = scale;
            opts.verticalScale = scale;
            app.redraw();
            doc.exportFile(outFile, ExportType.PNG24, opts);
            var checkFile = new File(outPath);
            if (!checkFile.exists || checkFile.length <= 0) {
                throw new Error("Xuất ảnh xem trước thất bại: file rỗng hoặc không tồn tại.");
            }
            exportedFile = checkFile;
        }

        return jsonStringify({
            ok: true,
            outputPath: exportedFile.fsName
        });
    } catch (e) {
        return jsonStringify({
            ok: false,
            errorCode: "EXPORT_PREVIEW_FAILED",
            message: "Xuất ảnh xem trước thất bại: " + (e && e.message ? e.message : String(e))
        });
    }
})(typeof arguments !== "undefined" ? arguments : []);
