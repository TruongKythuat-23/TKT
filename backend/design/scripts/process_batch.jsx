#include "common.jsxinc"

(function (scriptArgs) {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    if (!scriptArgs || scriptArgs.length === 0) {
        return jsonStringify({ ok: false, errorCode: "INVALID_ARGS", message: "Thiếu dữ liệu nhóm." });
    }

    var payload = jsonParse(scriptArgs[0]);
    var mappings = payload.mappings; // { name: ref+orig, mssv: ref+orig, lop: ref+orig }
    var records = payload.records;   // array of { rowIndex, name, mssv, lop, outputPath, ppi, autoShrinkName, minFontSize }
    var doExport = payload.doExport === true;

    // Locate the 3 linked TextFrames once for the whole batch!
    var tfName = mappings.name ? findTextFrameByRef(doc, mappings.name) : null;
    var tfMssv = mappings.mssv ? findTextFrameByRef(doc, mappings.mssv) : null;
    var tfLop = mappings.lop ? findTextFrameByRef(doc, mappings.lop) : null;

    if (mappings.name && !tfName) {
        return jsonStringify({ ok: false, errorCode: "TEXTFRAME_NOT_FOUND", message: "Không tìm thấy TextFrame cho trường Họ và tên." });
    }
    if (mappings.mssv && !tfMssv) {
        return jsonStringify({ ok: false, errorCode: "TEXTFRAME_NOT_FOUND", message: "Không tìm thấy TextFrame cho trường MSSV." });
    }
    if (mappings.lop && !tfLop) {
        return jsonStringify({ ok: false, errorCode: "TEXTFRAME_NOT_FOUND", message: "Không tìm thấy TextFrame cho trường Lớp." });
    }

    var MIN_STEP_PT = 0.5;
    // Long names may expand moderately beyond the placeholder width before
    // shrinking, so they stay large without colliding with side borders.
    var MAX_WIDTH_FACTOR = 1.65;
    // Comfortable lower bound for normal fitting (fraction of original font size).
    var MIN_FONT_RATIO = 0.65;
    // Subtle horizontal compression is preferred over shrinking text too far.
    var MIN_SMOOTH_SCALE = 85;

    var docArtboard = null;
    try {
        var abIndex = doc.artboards.getActiveArtboardIndex();
        docArtboard = doc.artboards[abIndex].artboardRect;
    } catch (e) {
        docArtboard = null;
    }

    function measureTextWidth(tf) {
        try {
            var gb = tf.geometricBounds;
            if (gb && gb.length === 4) {
                var w = Number(gb[2]) - Number(gb[0]);
                if (w > 0) return w;
            }
        } catch (e) {}
        try {
            return Number(tf.width) || 0;
        } catch (e2) {
            return 0;
        }
    }

    function measureTextHeight(tf) {
        try {
            var gb = tf.geometricBounds;
            if (gb && gb.length === 4) {
                var h = Number(gb[1]) - Number(gb[3]);
                if (h > 0) return h;
            }
        } catch (e) {}
        try {
            return Number(tf.height) || 0;
        } catch (e2) {
            return 0;
        }
    }

    function applyJustification(tf, justStr) {
        if (!justStr) return;
        try {
            // Must be set AFTER assigning tf.contents, otherwise Illustrator may reset it.
            tf.textRange.paragraphAttributes.justification = stringToJustification(justStr);
        } catch (e) {}
    }

    function computeAvailableWidth(ref) {
        var origLeft = Number(ref.origLeft);
        var origWidth = Number(ref.origWidth);
        var fallback = (origWidth > 0 ? origWidth : 0) * MAX_WIDTH_FACTOR;
        if (!(origWidth > 0)) return fallback;
        if (!docArtboard) return fallback;

        var abLeft = Number(docArtboard[0]);
        var abRight = Number(docArtboard[2]);
        var abWidth = abRight - abLeft;
        if (!(abWidth > 0)) return fallback;

        var margin = abWidth * 0.02;
        var just = String(ref.origJustification || "LEFT").toUpperCase();
        var avail = 0;
        if (just === "CENTER") {
            var centerX = isFinite(origLeft) ? origLeft + origWidth / 2 : abLeft + abWidth / 2;
            var leftSpace = centerX - (abLeft + margin);
            var rightSpace = (abRight - margin) - centerX;
            avail = 2 * Math.min(leftSpace, rightSpace);
        } else if (just === "RIGHT") {
            avail = (origLeft + origWidth) - (abLeft + margin);
        } else {
            avail = (abRight - margin) - origLeft;
        }
        if (!(avail > 0) || !isFinite(avail)) avail = fallback;
        return avail;
    }

    function fitInsideScanBox(tf, ref, justStr, minSize) {
        var sb = ref.scanBounds;
        if (!sb || sb.length !== 4 || !docArtboard) return false;
        var abLeft = Number(docArtboard[0]);
        var abTop = Number(docArtboard[1]);
        var abRight = Number(docArtboard[2]);
        var abBottom = Number(docArtboard[3]);
        var abW = abRight - abLeft;
        var abH = abTop - abBottom;
        if (!(abW > 0) || !(abH > 0)) return false;

        var nx0 = Math.min(Number(sb[0]), Number(sb[2]));
        var ny0 = Math.min(Number(sb[1]), Number(sb[3]));
        var nx1 = Math.max(Number(sb[0]), Number(sb[2]));
        var ny1 = Math.max(Number(sb[1]), Number(sb[3]));

        var boxLeft = abLeft + nx0 * abW;
        var boxTop = abTop - ny0 * abH;
        var boxWidth = (nx1 - nx0) * abW;
        var boxHeight = (ny1 - ny0) * abH;
        if (!(boxWidth > 0) || !(boxHeight > 0)) return false;

        var minPt = (minSize && minSize > 0) ? Math.min(Number(minSize), 6.0) : 6.0;
        var maxPt = Math.max(minPt + 1.0, boxHeight * 0.92);
        var targetW = boxWidth * 0.96;
        var targetH = boxHeight * 0.92;
        var totalSteps = Math.max(1, Math.floor((maxPt - minPt) / MIN_STEP_PT));

        var lo = 0;
        var hi = totalSteps;
        var best = 0;
        while (lo <= hi) {
            var mid = Math.floor((lo + hi) / 2);
            var testSize = minPt + mid * MIN_STEP_PT;
            tf.textRange.characterAttributes.size = testSize;
            if (measureTextWidth(tf) <= targetW && measureTextHeight(tf) <= targetH) {
                best = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        var finalPt = minPt + best * MIN_STEP_PT;
        tf.textRange.characterAttributes.size = finalPt;
        applyJustification(tf, justStr);

        // If width still exceeds boxWidth at minPt, gently compress horizontalScale so it stays inside the box.
        var curMeasW = measureTextWidth(tf);
        if (curMeasW > boxWidth * 0.98 && curMeasW > 0) {
            var hScale = Math.max(60, Math.floor((boxWidth * 0.96 / curMeasW) * 100));
            tf.textRange.characterAttributes.horizontalScale = hScale;
        }

        // Position using geometricBounds (actual glyphs, ignoring Outer Glow / Drop Shadow).
        try {
            var gb = tf.geometricBounds;
            var curW = (gb && gb.length === 4) ? (Number(gb[2]) - Number(gb[0])) : measureTextWidth(tf);
            var curH = (gb && gb.length === 4) ? (Number(gb[1]) - Number(gb[3])) : measureTextHeight(tf);
            var gLeft = (gb && gb.length === 4) ? Number(gb[0]) : Number(tf.left);
            var gTop = (gb && gb.length === 4) ? Number(gb[1]) : Number(tf.top);

            var just = String(justStr || "").toUpperCase();
            if (!just) {
                try { just = justificationToString(tf.textRange.paragraphAttributes.justification); } catch (e0) { just = "LEFT"; }
            }
            var targetGLeft = boxLeft + (boxWidth - curW) * 0.02;
            if (just === "CENTER" || just === "FULLJUSTIFYLASTLINECENTER") {
                targetGLeft = boxLeft + (boxWidth - curW) / 2;
            } else if (just === "RIGHT" || just === "FULLJUSTIFYLASTLINERIGHT") {
                targetGLeft = boxLeft + boxWidth - curW - (boxWidth - curW) * 0.02;
            }
            var effectiveH = curH > 0 ? curH : finalPt * 1.2;
            var targetGTop = boxTop - (boxHeight - effectiveH) / 2;

            tf.left = Number(tf.left) + (targetGLeft - gLeft);
            tf.top = Number(tf.top) + (targetGTop - gTop);
        } catch (e) {}
        return true;
    }

    function fitTextFrame(tf, textValue, ref, autoFit, minSize) {
        if (!tf) return;
        var origSize = Number(ref.origFontSize);
        var origWidth = Number(ref.origWidth);
        var origLeft = Number(ref.origLeft);
        var justStr = ref.origJustification || "";
        var textStr = (textValue === null || textValue === undefined) ? "" : String(textValue);

        tf.contents = textStr;
        if (textStr.length === 0) {
            return;
        }

        // Always reset baseline attributes: the working copy keeps modifications
        // from previous previews/exports in the same session.
        var attr = tf.textRange.characterAttributes;
        if (origSize > 0) {
            attr.size = origSize;
        }
        attr.horizontalScale = 100;
        attr.verticalScale = 100;

        if (ref.scanBounds && ref.scanBounds.length === 4) {
            if (fitInsideScanBox(tf, ref, justStr, minSize)) {
                return;
            }
        }

        if (!autoFit || !(origSize > 0) || !(origWidth > 0)) {
            applyJustification(tf, justStr);
            alignTextFrame(tf, origLeft, origWidth, justStr);
            return;
        }

        var absFloor = (minSize && minSize > 0) ? Number(minSize) : 0;
        var floorSize = Math.min(origSize, Math.max(absFloor, origSize * MIN_FONT_RATIO));
        var hardFloor = Math.max(absFloor > 0 ? absFloor : 0, origSize * 0.50);

        var availableWidth = computeAvailableWidth(ref);
        var comfortableWidth = Math.max(origWidth * MAX_WIDTH_FACTOR, availableWidth * 0.72);
        var targetWidth = Math.max(origWidth, Math.min(availableWidth * 0.90, comfortableWidth));
        var hardMaxWidth = Math.max(origWidth, availableWidth);

        if (measureTextWidth(tf) <= targetWidth) {
            applyJustification(tf, justStr);
            alignTextFrame(tf, origLeft, origWidth, justStr);
            return;
        }

        // Binary search the largest font size (0.5pt steps) >= floorSize that fits targetWidth.
        var finalSize = origSize;
        var maxSteps = Math.ceil((origSize - floorSize) / MIN_STEP_PT);
        if (maxSteps >= 1) {
            var lo = 1;
            var hi = maxSteps;
            var best = maxSteps;
            while (lo <= hi) {
                var mid = Math.floor((lo + hi) / 2);
                var testSize = Math.max(floorSize, origSize - mid * MIN_STEP_PT);
                tf.textRange.characterAttributes.size = testSize;
                if (measureTextWidth(tf) <= targetWidth) {
                    best = mid;
                    hi = mid - 1;
                } else {
                    lo = mid + 1;
                }
            }
            finalSize = Math.max(floorSize, origSize - best * MIN_STEP_PT);
            tf.textRange.characterAttributes.size = finalSize;
        }

        // If the text is still wider than the comfortable target, first let it
        // use the remaining room on the artboard. Only when it would overflow the
        // artboard do we compress slightly or reduce the font a bit further.
        var widthNow = measureTextWidth(tf);
        if (widthNow > hardMaxWidth) {
            var smoothScale = 100 * hardMaxWidth / widthNow;
            if (smoothScale >= MIN_SMOOTH_SCALE) {
                tf.textRange.characterAttributes.horizontalScale = Math.max(MIN_SMOOTH_SCALE, smoothScale);
            } else {
                var neededSize = finalSize * hardMaxWidth / widthNow;
                neededSize = Math.max(neededSize, Math.min(finalSize, hardFloor));
                tf.textRange.characterAttributes.size = Math.min(finalSize, neededSize);
                tf.textRange.characterAttributes.horizontalScale = 100;
                var widthAfter = measureTextWidth(tf);
                if (widthAfter > hardMaxWidth) {
                    tf.textRange.characterAttributes.horizontalScale = Math.max(80, 100 * hardMaxWidth / widthAfter);
                }
            }
        }
        applyJustification(tf, justStr);
        alignTextFrame(tf, origLeft, origWidth, justStr);
    }

    function alignTextFrame(tf, origLeft, origWidth, justStr) {
        try {
            var just = String(justStr || "LEFT").toUpperCase();
            var curW = measureTextWidth(tf);
            if (just === "CENTER" || just === "FULLJUSTIFYLASTLINECENTER") {
                if (isFinite(origLeft) && isFinite(origWidth) && origWidth > 0 && curW > 0) {
                    tf.left = origLeft + (origWidth - curW) / 2;
                }
            } else if (just === "RIGHT" || just === "FULLJUSTIFYLASTLINERIGHT") {
                if (isFinite(origLeft) && isFinite(origWidth) && origWidth > 0 && curW > 0) {
                    tf.left = origLeft + origWidth - curW;
                }
            } else {
                if (isFinite(origLeft)) {
                    tf.left = origLeft;
                }
            }
        } catch (e) {}
    }

    var results = [];
    for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        try {
            if (tfName) {
                fitTextFrame(
                    tfName,
                    rec.name,
                    mappings.name,
                    rec.autoShrinkName,
                    rec.minFontSize
                );
            }
            if (tfMssv) {
                fitTextFrame(
                    tfMssv,
                    rec.mssv,
                    mappings.mssv,
                    true,
                    rec.minFontSize
                );
            }
            if (tfLop) {
                fitTextFrame(
                    tfLop,
                    rec.lop,
                    mappings.lop,
                    true,
                    rec.minFontSize
                );
            }

            if (doExport) {
                // IMPORTANT: ExtendScript File/Folder mangles Vietnamese characters in
                // paths (e.g. "Nguyễn" -> "Nguy-n"), so JSX only ever receives ASCII
                // scratch folders (rec.exportDir). Python renames the produced PNG to
                // the real Unicode "Họ và tên_MSSV.png" afterwards.
                if (!rec.exportDir) {
                    throw new Error("Thiếu thư mục xuất tạm ASCII cho ảnh PNG.");
                }
                var folder = new Folder(rec.exportDir);
                if (!folder.exists) {
                    if (!folder.create()) {
                        throw new Error("Không tạo được thư mục xuất tạm: " + rec.exportDir);
                    }
                }
                var scaleFactor = Number(rec.ppi || 300) / 72.0;
                var exportedFile = null;
                var lastError = "";

                // Fast path: Export for Screens (single active artboard). Verified ~2.3s
                // per 4500x4500 PNG at 300 PPI vs ~20s for Document.exportFile.
                try {
                    if (typeof doc.exportForScreens === "function" &&
                        typeof ExportForScreensOptionsPNG24 !== "undefined" &&
                        typeof ExportForScreensType !== "undefined") {
                        var screenOpts = new ExportForScreensOptionsPNG24();
                        screenOpts.transparency = false;
                        try {
                            // TYPEOPTIMIZED (~2.3s) vs ARTOPTIMIZED (~5.5s) at 300 PPI;
                            // visual quality is equivalent for the certificate artwork.
                            screenOpts.antiAliasing = AntiAliasingMethod.TYPEOPTIMIZED;
                        } catch (aaErr) {}
                        screenOpts.scaleType = ExportForScreensScaleType.SCALEBYFACTOR;
                        screenOpts.scaleTypeValue = scaleFactor;
                        var item = new ExportForScreensItemToExport();
                        var abNumber = 1;
                        try {
                            abNumber = doc.artboards.getActiveArtboardIndex() + 1;
                        } catch (abErr) {}
                        item.artboards = String(abNumber);
                        item.document = false;
                        app.redraw();
                        doc.exportForScreens(folder, ExportForScreensType.SE_PNG24, screenOpts, item);
                        exportedFile = findNonEmptyPngInFolder(folder);
                        if (!exportedFile) {
                            lastError = "Export for Screens không tạo được file PNG.";
                        }
                    }
                } catch (efsErr) {
                    lastError = efsErr && efsErr.message ? String(efsErr.message) : String(efsErr);
                    exportedFile = null;
                }

                // Fallback for older Illustrator versions: classic exportFile to an
                // ASCII path only (slower on large artboards, but correct and verifiable).
                if (!exportedFile) {
                    try {
                        var fallbackPath = rec.exportDir + "/export.png";
                        var outFile = new File(fallbackPath);
                        if (outFile.exists) {
                            outFile.remove();
                        }
                        var pngOpts = new ExportOptionsPNG24();
                        pngOpts.antiAliasing = true;
                        pngOpts.transparency = false;
                        pngOpts.artBoardClipping = true;
                        var classicScale = scaleFactor * 100.0;
                        pngOpts.horizontalScale = classicScale;
                        pngOpts.verticalScale = classicScale;
                        app.redraw();
                        doc.exportFile(outFile, ExportType.PNG24, pngOpts);
                        var checkFile = new File(fallbackPath);
                        if (checkFile.exists && checkFile.length > 0) {
                            exportedFile = checkFile;
                        } else {
                            lastError = "Illustrator không tạo được file PNG (file rỗng hoặc không tồn tại).";
                        }
                    } catch (classicErr) {
                        lastError = classicErr && classicErr.message ? String(classicErr.message) : String(classicErr);
                    }
                }

                if (!exportedFile) {
                    throw new Error(lastError || "Xuất PNG thất bại.");
                }
            }

            results.push({
                rowIndex: rec.rowIndex,
                ok: true,
                outputPath: rec.outputPath || ""
            });
        } catch (e) {
            results.push({
                rowIndex: rec.rowIndex,
                ok: false,
                outputPath: rec.outputPath || "",
                error: e.message
            });
        }
    }

    return jsonStringify({
        ok: true,
        results: results
    });
})(typeof arguments !== "undefined" ? arguments : []);
