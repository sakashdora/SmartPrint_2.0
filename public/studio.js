// SmartPrint Studio: Live A4 Print Layout Engine, ID Card Studio,
// Photo Collage Composer, Multi-Page PDF Editor Bridge, and Visual Page Picker.

import { A4_PT, buildPdfFromJpegPages, fileToJpegBytes } from './pdf-pack.js';

let _applyFilterPromise;
const loadApplyFilter = () => (_applyFilterPromise ??= import('./crop.js').then(m => m.applyFilterToImageData));

export const CR80_PT = Object.freeze({ width: 242.65, height: 153.07 }); // 85.6 x 54.0 mm

/**
 * Computes exact CR80 card placement rectangles (top-left origin) on an A4 portrait page.
 * Returns boxes in page pixel/point space matching A4_PT (595.28 x 841.89).
 */
export function computeIdCardBoxes({
  arrangement = 'stacked', // 'stacked' | 'side-by-side' | 'single-side'
  repeatCount = 1,         // 1 | 2 | 4
  hasBack = true,
  pageWidth = A4_PT.width,
  pageHeight = A4_PT.height
} = {}) {
  const cardW = (CR80_PT.width / A4_PT.width) * pageWidth;
  const cardH = (CR80_PT.height / A4_PT.height) * pageHeight;
  const gapX = (22 / A4_PT.width) * pageWidth;
  const gapY = (20 / A4_PT.height) * pageHeight;
  const marginTop = (48 / A4_PT.height) * pageHeight;
  const marginX = (42 / A4_PT.width) * pageWidth;
  const boxes = [];

  const sets = Math.max(1, Math.min(4, Number(repeatCount) || 1));

  if (arrangement === 'single-side' || !hasBack) {
    // Up to 4 single-side cards in 2x2 or 1xN grid cleanly centered
    const cols = sets >= 2 ? 2 : 1;
    const totalW = cols * cardW + (cols - 1) * gapX;
    const startX = (pageWidth - totalW) / 2;
    for (let i = 0; i < sets; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      boxes.push({
        slot: 'front',
        setIndex: i,
        x: startX + col * (cardW + gapX),
        y: marginTop + row * (cardH + gapY),
        w: cardW,
        h: cardH
      });
    }
    return boxes;
  }

  if (arrangement === 'side-by-side') {
    const rowW = 2 * cardW + gapX;
    const startX = (pageWidth - rowW) / 2;
    for (let s = 0; s < sets; s++) {
      const y = marginTop + s * (cardH + gapY);
      boxes.push({ slot: 'front', setIndex: s, x: startX, y, w: cardW, h: cardH });
      boxes.push({ slot: 'back', setIndex: s, x: startX + cardW + gapX, y, w: cardW, h: cardH });
    }
    return boxes;
  }

  // Default: 'stacked' (Front above Back; 2+ sets arrange in 2 columns)
  if (sets === 1) {
    const x = marginX;
    boxes.push({ slot: 'front', setIndex: 0, x, y: marginTop, w: cardW, h: cardH });
    boxes.push({ slot: 'back', setIndex: 0, x, y: marginTop + cardH + gapY * 1.4, w: cardW, h: cardH });
  } else {
    const pairW = 2 * cardW + gapX;
    const startX = (pageWidth - pairW) / 2;
    for (let s = 0; s < sets; s++) {
      const col = s % 2;
      const groupRow = Math.floor(s / 2);
      const x = startX + col * (cardW + gapX);
      const baseY = marginTop + groupRow * (2 * cardH + gapY * 2.2);
      boxes.push({ slot: 'front', setIndex: s, x, y: baseY, w: cardW, h: cardH });
      boxes.push({ slot: 'back', setIndex: s, x, y: baseY + cardH + gapY * 0.8, w: cardW, h: cardH });
    }
  }
  return boxes;
}

/**
 * Computes collage / N-up cell coordinates (top-left origin) for an A4 sheet.
 */
export function computeCollageBoxes({
  perSheet = 4, // 1 | 2 | 4 | 6 | 9
  orientation = 'portrait', // 'portrait' | 'landscape'
  marginMode = 'normal',    // 'normal' | 'tight'
  baseWidth = 1240,
  baseHeight = 1754
} = {}) {
  const isLand = orientation === 'landscape';
  const pageWidth = isLand ? baseHeight : baseWidth;
  const pageHeight = isLand ? baseWidth : baseHeight;
  const margin = Math.round((marginMode === 'tight' ? 0.02 : 0.04) * Math.min(pageWidth, pageHeight));
  const gap = Math.round((marginMode === 'tight' ? 0.012 : 0.022) * Math.min(pageWidth, pageHeight));

  let cols = 1, rows = 1;
  if (perSheet === 2) {
    cols = isLand ? 2 : 1;
    rows = isLand ? 1 : 2;
  } else if (perSheet === 4) {
    cols = 2; rows = 2;
  } else if (perSheet === 6) {
    cols = isLand ? 3 : 2;
    rows = isLand ? 2 : 3;
  } else if (perSheet === 9) {
    cols = 3; rows = 3;
  }

  const availW = pageWidth - 2 * margin - (cols - 1) * gap;
  const availH = pageHeight - 2 * margin - (rows - 1) * gap;
  const cellW = availW / cols;
  const cellH = availH / rows;
  const boxes = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      boxes.push({
        x: margin + c * (cellW + gap),
        y: margin + r * (cellH + gap),
        w: cellW,
        h: cellH
      });
    }
  }
  return { pageWidth, pageHeight, boxes };
}

/**
 * Converts a Set of 1-based page numbers into a compact range string (e.g. "1-3, 5"),
 * or "" when every page from 1..totalPages is selected.
 */
export function pagesToRangeString(selectedSet, totalPages) {
  if (!totalPages || totalPages < 1) return '';
  const sorted = [...selectedSet]
    .map(Number)
    .filter(n => Number.isInteger(n) && n >= 1 && n <= totalPages)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  if (sorted.length === totalPages) return '';

  const parts = [];
  let start = sorted[0], prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = cur;
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(', ');
}

/**
 * Parses a SmartPrint page range string into a Set of 1-based page numbers.
 */
export function parseRangeToSet(range, totalPages) {
  const total = Math.max(0, Number(totalPages) || 0);
  const word = String(range ?? '').trim().toLowerCase();
  if (!total) return new Set();
  if (!word || word === 'all') {
    return new Set(Array.from({ length: total }, (_, i) => i + 1));
  }
  if (word === 'odd') {
    const s = new Set();
    for (let i = 1; i <= total; i += 2) s.add(i);
    return s;
  }
  if (word === 'even') {
    const s = new Set();
    for (let i = 2; i <= total; i += 2) s.add(i);
    return s;
  }
  const s = new Set();
  for (const part of word.split(',')) {
    const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) return null;
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (first < 1 || last > total || first > last) return null;
    for (let n = first; n <= last; n++) s.add(n);
  }
  return s;
}

/**
 * Helper: decodes a File/Blob into an HTMLImageElement cleanly.
 */
export async function loadImageFromFile(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Draws an image into a target box using either 'contain' (fit whole image) or 'fill' (center crop).
 */
export function drawImageInBox(ctx, img, box, { fit = 'contain', rotation = 0, border = false } = {}) {
  const iw = img.naturalWidth || img.width || 1;
  const ih = img.naturalHeight || img.height || 1;
  const swapped = rotation === 90 || rotation === 270;
  const effW = swapped ? ih : iw;
  const effH = swapped ? iw : ih;

  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();

  const scale = fit === 'fill'
    ? Math.max(box.w / effW, box.h / effH)
    : Math.min(box.w / effW, box.h / effH);
  const drawW = iw * scale;
  const drawH = ih * scale;

  ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
  if (rotation) ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  if (border) {
    ctx.save();
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 2;
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    ctx.restore();
  }
}

/**
 * Applies a quick rotation (90 deg step) and/or document scan filter directly to an image File.
 */
export async function applyQuickTransformToFile(file, { rotation = 0, filter = 'original', maxDim = 1800 } = {}) {
  if (!rotation && filter === 'original') return file;
  const img = await loadImageFromFile(file);
  const origW = img.naturalWidth || 1;
  const origH = img.naturalHeight || 1;
  const rot = ((rotation % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  let outW = swapped ? origH : origW;
  let outH = swapped ? origW : origH;
  if (outW > maxDim || outH > maxDim) {
    const s = Math.min(maxDim / outW, maxDim / outH);
    outW = Math.max(10, Math.round(outW * s));
    outH = Math.max(10, Math.round(outH * s));
  }

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.save();
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate((rot * Math.PI) / 180);
  const drawW = swapped ? outH : outW;
  const drawH = swapped ? outW : outH;
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  if (filter !== 'original') {
    const applyFilterToImageData = await loadApplyFilter();
    const imgData = ctx.getImageData(0, 0, outW, outH);
    applyFilterToImageData(imgData, filter);
    ctx.putImageData(imgData, 0, 0);
  }

  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.89));
  canvas.width = canvas.height = 1;
  if (!blob) throw new Error('Failed to transform image.');
  const baseName = file.name.replace(/\.[^.]+$/, '');
  return new File([blob], `${baseName}-adj.jpg`, { type: 'image/jpeg' });
}

/**
 * Extracts pages of a PDF file into high-DPI JPEG File objects + low-res thumbnails
 * so multi-page PDFs can be visually picked and edited page-by-page without losing pages.
 */
export async function renderPdfPages(pdfFile, { scale = 1.6, maxPages = 40 } = {}) {
  const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  const buf = await pdfFile.arrayBuffer();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf),
    isEvalSupported: false,
    maxImageSize: 20_000_000,
    standardFontDataUrl: '/vendor/pdfjs-fonts/',
    wasmUrl: '/vendor/pdfjs-wasm/'
  });
  const pdf = await task.promise;
  const count = Math.min(pdf.numPages, maxPages);
  const pages = [];
  const baseName = pdfFile.name.replace(/\.[^.]+$/, '');
  for (let i = 1; i <= count; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.90));
    canvas.width = canvas.height = 1;
    pages.push(new File([blob], `${baseName}-p${i}.jpg`, { type: 'image/jpeg' }));
  }
  await task.destroy();
  return { pages, totalPages: pdf.numPages, truncated: pdf.numPages > maxPages };
}

/**
 * Packs an array of image Files into one multi-page PDF File (1 image per A4 page).
 */
export async function composeMultiPagePdf(imageFiles, { fileName = 'scanned-document.pdf' } = {}) {
  const pageDescriptors = [];
  for (const f of imageFiles) {
    const { jpegBytes, width, height } = await fileToJpegBytes(f, { maxDim: 1800, quality: 0.88 });
    const isLandscape = width > height * 1.15;
    pageDescriptors.push({
      jpegBytes,
      pageWidth: isLandscape ? A4_PT.height : A4_PT.width,
      pageHeight: isLandscape ? A4_PT.width : A4_PT.height,
      fit: 'contain'
    });
  }
  const pdfBytes = buildPdfFromJpegPages(pageDescriptors);
  return new File([pdfBytes], fileName.endsWith('.pdf') ? fileName : `${fileName}.pdf`, { type: 'application/pdf' });
}

/**
 * Composes a print-ready A4 ID Card Sheet PDF with exact CR80 sizing and optional cut guides.
 */
export async function composeIdCardPdf({
  frontFile,
  backFile = null,
  arrangement = 'stacked',
  repeatCount = 1,
  cutGuides = true,
  fit = 'contain',
  fileName = 'id-card-sheet.pdf'
}) {
  if (!frontFile) throw new Error('Front side of ID card is required.');
  const W = 1240; // ~150 DPI A4 width (crisp & fast)
  const H = 1754;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  const frontImg = await loadImageFromFile(frontFile);
  const backImg = backFile ? await loadImageFromFile(backFile) : null;
  const boxes = computeIdCardBoxes({
    arrangement,
    repeatCount,
    hasBack: Boolean(backImg),
    pageWidth: W,
    pageHeight: H
  });

  for (const box of boxes) {
    const img = box.slot === 'back' && backImg ? backImg : frontImg;
    drawImageInBox(ctx, img, box, { fit, border: false });
    if (cutGuides) {
      ctx.save();
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(box.x, box.y, box.w, box.h);
      ctx.restore();
    }
  }

  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.91));
  canvas.width = canvas.height = 1;
  if (!blob) throw new Error('Failed to build ID card sheet.');
  const jpegBytes = new Uint8Array(await blob.arrayBuffer());
  const pdfBytes = buildPdfFromJpegPages([{ jpegBytes, pageWidth: A4_PT.width, pageHeight: A4_PT.height, fit: 'fill' }]);
  return new File([pdfBytes], fileName, { type: 'application/pdf' });
}

/**
 * Composes multiple photos into A4 Photo Collage PDF sheets (2/4/6/9-up).
 */
export async function composeCollagePdf({
  files,
  perSheet = 4,
  fit = 'contain',
  orientation = 'portrait',
  marginMode = 'normal',
  showBorders = true,
  fileName = 'photo-collage.pdf'
}) {
  if (!Array.isArray(files) || !files.length) throw new Error('Select at least one photo for collage.');
  const imgs = [];
  for (const f of files) imgs.push(await loadImageFromFile(f));

  const { pageWidth, pageHeight, boxes } = computeCollageBoxes({
    perSheet,
    orientation,
    marginMode,
    baseWidth: 1240,
    baseHeight: 1754
  });

  const sheets = [];
  for (let i = 0; i < imgs.length; i += boxes.length) {
    const canvas = document.createElement('canvas');
    canvas.width = pageWidth;
    canvas.height = pageHeight;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pageWidth, pageHeight);

    for (let j = 0; j < boxes.length && i + j < imgs.length; j++) {
      drawImageInBox(ctx, imgs[i + j], boxes[j], { fit, border: showBorders });
    }

    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.90));
    canvas.width = canvas.height = 1;
    if (!blob) throw new Error('Failed to render collage sheet.');
    const jpegBytes = new Uint8Array(await blob.arrayBuffer());
    sheets.push({
      jpegBytes,
      pageWidth: orientation === 'landscape' ? A4_PT.height : A4_PT.width,
      pageHeight: orientation === 'landscape' ? A4_PT.width : A4_PT.height,
      fit: 'fill'
    });
  }

  const pdfBytes = buildPdfFromJpegPages(sheets);
  return new File([pdfBytes], fileName, { type: 'application/pdf' });
}

/**
 * Renders a fast, accurate client-side WYSIWYG A4 Print Sheet Preview onto a target <canvas>.
 * Mirrors the exact server / studio placement and applies grayscale if color === 'bw'.
 */
export async function renderLiveSheetPreview(canvas, {
  pageSources = [], // Array of HTMLImageElement / HTMLCanvasElement
  layout = 'single', // 'single' | 'two' | 'four' | 'card' | 'collage'
  color = 'bw',
  sheetIndex = 0,
  idCardConfig = {},
  collageConfig = {}
} = {}) {
  if (!canvas || !pageSources.length) return { totalSheets: 0 };

  let sheetWidth = 420;
  let sheetHeight = 594;
  let totalSheets = 1;
  let slots = []; // { source, box, fit, border, dashed }

  if (layout === 'card') {
    const boxes = computeIdCardBoxes({
      arrangement: idCardConfig.arrangement || 'stacked',
      repeatCount: idCardConfig.repeatCount || 1,
      hasBack: pageSources.length > 1,
      pageWidth: sheetWidth,
      pageHeight: sheetHeight
    });
    totalSheets = 1;
    slots = boxes.map(b => ({
      source: (b.slot === 'back' && pageSources[1]) ? pageSources[1] : pageSources[0],
      box: b,
      fit: idCardConfig.fit || 'contain',
      dashed: idCardConfig.cutGuides !== false
    }));
  } else if (layout === 'collage') {
    const perSheet = collageConfig.perSheet || 4;
    const orientation = collageConfig.orientation || 'portrait';
    const layoutInfo = computeCollageBoxes({
      perSheet,
      orientation,
      marginMode: collageConfig.marginMode || 'normal',
      baseWidth: 420,
      baseHeight: 594
    });
    sheetWidth = layoutInfo.pageWidth;
    sheetHeight = layoutInfo.pageHeight;
    totalSheets = Math.max(1, Math.ceil(pageSources.length / perSheet));
    const safeSheet = Math.max(0, Math.min(totalSheets - 1, sheetIndex));
    const offset = safeSheet * perSheet;
    slots = layoutInfo.boxes
      .map((box, j) => pageSources[offset + j] ? {
        source: pageSources[offset + j],
        box,
        fit: collageConfig.fit || 'contain',
        border: collageConfig.showBorders !== false
      } : null)
      .filter(Boolean);
  } else {
    const perSide = layout === 'four' ? 4 : layout === 'two' ? 2 : 1;
    totalSheets = Math.max(1, Math.ceil(pageSources.length / perSide));
    const safeSheet = Math.max(0, Math.min(totalSheets - 1, sheetIndex));
    const offset = safeSheet * perSide;
    const margin = 17;
    const gutter = 9;
    if (perSide === 1) {
      slots = [{
        source: pageSources[offset],
        box: { x: margin, y: margin, w: sheetWidth - 2 * margin, h: sheetHeight - 2 * margin },
        fit: 'contain'
      }];
    } else if (perSide === 2) {
      const boxH = (sheetHeight - 2 * margin - gutter) / 2;
      for (let j = 0; j < 2 && pageSources[offset + j]; j++) {
        slots.push({
          source: pageSources[offset + j],
          box: { x: margin, y: margin + j * (boxH + gutter), w: sheetWidth - 2 * margin, h: boxH },
          fit: 'contain'
        });
      }
    } else {
      const cellW = (sheetWidth - 2 * margin - gutter) / 2;
      const cellH = (sheetHeight - 2 * margin - gutter) / 2;
      for (let j = 0; j < 4 && pageSources[offset + j]; j++) {
        const col = j % 2;
        const row = Math.floor(j / 2);
        slots.push({
          source: pageSources[offset + j],
          box: { x: margin + col * (cellW + gutter), y: margin + row * (cellH + gutter), w: cellW, h: cellH },
          fit: 'contain'
        });
      }
    }
  }

  canvas.width = sheetWidth;
  canvas.height = sheetHeight;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sheetWidth, sheetHeight);

  for (const slot of slots) {
    if (!slot.source) continue;
    drawImageInBox(ctx, slot.source, slot.box, { fit: slot.fit, border: slot.border });
    if (slot.dashed) {
      ctx.save();
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(slot.box.x, slot.box.y, slot.box.w, slot.box.h);
      ctx.restore();
    }
  }

  if (color === 'bw') {
    const applyFilterToImageData = await loadApplyFilter();
    const imgData = ctx.getImageData(0, 0, sheetWidth, sheetHeight);
    applyFilterToImageData(imgData, 'grayscale');
    ctx.putImageData(imgData, 0, 0);
  }

  return { totalSheets };
}
