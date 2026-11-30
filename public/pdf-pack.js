// Lightweight, zero-dependency client-side JPEG-to-PDF 1.4 builder.
// Packs one or more JPEG images (scanned pages, ID card sheets, photo collages)
// into a crisp A4 or exact-aspect PDF ready for SmartPrint's upload & print pipeline.

const encoder = new TextEncoder();

export const A4_PT = Object.freeze({ width: 595.28, height: 841.89 });

/**
 * Parses JPEG SOF marker to read pixel width, height, and color components.
 * Supports baseline, progressive, and extended sequential JPEG frames.
 */
export function parseJpegInfo(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('Expected a valid JPEG image.');
  }
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 1 >= bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) break;

    const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 8) {
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const components = bytes[offset + 7];
      if (width > 0 && height > 0) {
        return { width, height, components: components || 3 };
      }
    }
    offset += segLen;
  }
  throw new Error('Could not read JPEG dimensions.');
}

/**
 * Builds a valid PDF 1.4 Uint8Array from an array of JPEG page descriptors.
 * Each page: { jpegBytes: Uint8Array, pageWidth?: number, pageHeight?: number, fit?: 'contain'|'fill' }
 */
export function buildPdfFromJpegPages(pages, { defaultWidth = A4_PT.width, defaultHeight = A4_PT.height } = {}) {
  if (!Array.isArray(pages) || !pages.length) {
    throw new Error('At least one page is required to create a PDF.');
  }

  const chunks = [];
  let byteLength = 0;
  const pushBytes = arr => {
    chunks.push(arr);
    byteLength += arr.length;
  };
  const pushStr = str => pushBytes(encoder.encode(str));

  // Header with binary comment per PDF 1.4 spec
  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Object allocation:
  // 1: Catalog
  // 2: Pages
  // Per page i (0..N-1):
  //   3 + i*3 + 0: Page object
  //   3 + i*3 + 1: Content stream
  //   3 + i*3 + 2: Image XObject
  const offsets = new Map();
  const pageCount = pages.length;
  const pageObjIds = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjIds.push(3 + i * 3);
  }

  const startObj = id => {
    offsets.set(id, byteLength);
    pushStr(`${id} 0 obj\n`);
  };

  startObj(1);
  pushStr('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  startObj(2);
  pushStr(`<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`);

  for (let i = 0; i < pageCount; i++) {
    const item = pages[i];
    const jpegBytes = item.jpegBytes instanceof Uint8Array ? item.jpegBytes : new Uint8Array(item.jpegBytes);
    const info = parseJpegInfo(jpegBytes);
    const pageW = Number.isFinite(item.pageWidth) && item.pageWidth > 0 ? item.pageWidth : defaultWidth;
    const pageH = Number.isFinite(item.pageHeight) && item.pageHeight > 0 ? item.pageHeight : defaultHeight;

    // Preserve image aspect inside the target PDF page box (or fill exact page when A4 sheet already composed)
    const scale = item.fit === 'fill'
      ? Math.max(pageW / info.width, pageH / info.height)
      : Math.min(pageW / info.width, pageH / info.height);
    const drawW = info.width * scale;
    const drawH = info.height * scale;
    const drawX = (pageW - drawW) / 2;
    const drawY = (pageH - drawH) / 2;

    const pageId = 3 + i * 3;
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const imgName = `Im${i + 1}`;

    const contentStream = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm\n/${imgName} Do\nQ\n`;
    const contentBytes = encoder.encode(contentStream);

    startObj(pageId);
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
      `/Resources << /XObject << /${imgName} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );

    startObj(contentId);
    pushStr(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushStr('\nendstream\nendobj\n');

    const colorSpace = info.components === 1 ? '/DeviceGray' : info.components === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    startObj(imageId);
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} ` +
      `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`
    );
    pushBytes(jpegBytes);
    pushStr('\nendstream\nendobj\n');
  }

  const totalObjs = 2 + pageCount * 3;
  const xrefOffset = byteLength;
  pushStr(`xref\n0 ${totalObjs + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjs; id++) {
    const off = offsets.get(id) ?? 0;
    pushStr(`${String(off).padStart(10, '0')} 00000 n \n`);
  }

  pushStr(`trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(byteLength);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

/**
 * Converts a File / Blob JPEG (or PNG/image via canvas fallback) into { jpegBytes, width, height }.
 */
export async function fileToJpegBytes(file, { maxDim = 2000, quality = 0.88 } = {}) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
  if (isJpeg && typeof document === 'undefined') {
    const info = parseJpegInfo(buf);
    return { jpegBytes: buf, width: info.width, height: info.height };
  }
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    if (isJpeg) {
      const info = parseJpegInfo(buf);
      return { jpegBytes: buf, width: info.width, height: info.height };
    }
    throw new Error('Image conversion requires a browser canvas.');
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  let w = img.naturalWidth || 1;
  let h = img.naturalHeight || 1;
  if (isJpeg && w <= maxDim && h <= maxDim) {
    return { jpegBytes: buf, width: w, height: h };
  }
  if (w > maxDim || h > maxDim) {
    const s = Math.min(maxDim / w, maxDim / h);
    w = Math.max(1, Math.round(w * s));
    h = Math.max(1, Math.round(h * s));
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', quality));
  canvas.width = canvas.height = 1;
  if (!blob) throw new Error('Failed to encode image.');
  return { jpegBytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
}
