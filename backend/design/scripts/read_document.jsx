#include "common.jsxinc"

(function () {
    if (app.documents.length === 0) {
        return jsonStringify({ ok: false, errorCode: "NO_DOCUMENT", message: "Không có tài liệu Illustrator nào đang mở." });
    }
    var doc = app.activeDocument;
    var abIdx = doc.artboards.getActiveArtboardIndex();
    var abRect = doc.artboards[abIdx].artboardRect;

    var layers = [];
    for (var i = 0; i < doc.layers.length; i++) {
        var l = doc.layers[i];
        layers.push({
            name: l.name,
            visible: l.visible,
            locked: l.locked
        });
    }

    var textFrames = [];
    for (var j = 0; j < doc.textFrames.length; j++) {
        textFrames.push(extractTextFrameInfo(doc, doc.textFrames[j], j));
    }

    var artboards = [];
    for (var k = 0; k < doc.artboards.length; k++) {
        var r = doc.artboards[k].artboardRect;
        artboards.push({
            index: k,
            name: doc.artboards[k].name,
            rect: [r[0], r[1], r[2], r[3]],
            width: r[2] - r[0],
            height: r[1] - r[3]
        });
    }

    return jsonStringify({
        ok: true,
        documentName: doc.name,
        fullName: doc.fullName ? doc.fullName.fsName : "",
        activeArtboardIndex: abIdx,
        artboardRect: [abRect[0], abRect[1], abRect[2], abRect[3]],
        artboards: artboards,
        layers: layers,
        textFrames: textFrames
    });
})();
