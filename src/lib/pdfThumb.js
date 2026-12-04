// A picture of a PDF's first page, for the flyer cards (Jessica 2026-12-04:
// "would it be hard to have a preview showing instead of just the 'pdf'").
//
// Drawn in the browser from the file itself, so every flyer already uploaded
// gets one with nothing re-uploaded. The PDF reader (pdf.js) loads only when a
// PDF card first comes into view, never with the rest of the app.
//
// Never throws: a file it can't read resolves null and the card keeps its
// "PDF" tile.

import { runLimited } from "./limit.js";

let readerPromise = null;
function loadReader() {
  // The legacy build reads on older phones' browsers (iOS 15/16 Safari) too.
  readerPromise ??= Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    // One background reader for every card, not one started per flyer. A
    // document handed a worker leaves it running when it is destroyed.
    return { pdfjs, worker: new pdfjs.PDFWorker({ name: "flyer-previews" }) };
  }).catch((err) => {
    readerPromise = null; // a dropped connection: try again next time
    throw err;
  });
  return readerPromise;
}

/**
 * Draw page 1 of the PDF at `url` about `width` CSS pixels wide.
 * Resolves an object URL for a JPEG (the caller revokes it) or null.
 * At most two are drawn at once, so a term of 30 flyers doesn't stall a phone.
 */
export function pdfFirstPage(url, width = 240) {
  return runLimited(async () => {
    let doc = null;
    try {
      const { pdfjs, worker } = await loadReader();
      doc = await pdfjs.getDocument({ url, worker, disableAutoFetch: true, isEvalSupported: false }).promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: (width * ratio) / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; // a PDF with no background would draw on black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      // JPEG: a third of a PNG's size, and the page is already on white.
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
      return blob ? URL.createObjectURL(blob) : null;
    } catch {
      return null;
    } finally {
      doc?.destroy();
    }
  });
}
