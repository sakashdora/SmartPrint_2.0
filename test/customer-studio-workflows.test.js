import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { parseJpegInfo, buildPdfFromJpegPages, A4_PT } from '../public/pdf-pack.js';
import {
  applyShadowRemoval,
  applyBrightnessContrast,
  applyFilterToImageData,
  mapBoxToCroppedSpace
} from '../public/crop.js';
import {
  computeIdCardBoxes,
  computeCollageBoxes,
  pagesToRangeString,
  parseRangeToSet
} from '../public/studio.js';
import { prepare } from '../server/printing.js';
import { validateOptions } from '../server/print-options.js';

test('pdf-pack: parses JPEG headers and packs multi-page JPEG PDF compatible with pdf-lib and server prepare()', async () => {
  const img1 = await sharp({ create: { width: 800, height: 1100, channels: 3, background: '#f8fafc' } }).jpeg({ quality: 88 }).toBuffer();
  const img2 = await sharp({ create: { width: 1000, height: 700, channels: 3, background: '#dbeafe' } }).jpeg({ quality: 88 }).toBuffer();

  const info1 = parseJpegInfo(new Uint8Array(img1));
  assert.deepEqual(info1, { width: 800, height: 1100, components: 3 });
  const info2 = parseJpegInfo(new Uint8Array(img2));
  assert.deepEqual(info2, { width: 1000, height: 700, components: 3 });

  const pdfBytes = buildPdfFromJpegPages([
    { jpegBytes: new Uint8Array(img1), pageWidth: A4_PT.width, pageHeight: A4_PT.height },
    { jpegBytes: new Uint8Array(img2), pageWidth: A4_PT.height, pageHeight: A4_PT.width }
  ]);

  // Verify pdf-lib parses it cleanly
  const loaded = await PDFDocument.load(pdfBytes);
  assert.equal(loaded.getPageCount(), 2);
  assert.ok(Math.abs(loaded.getPage(0).getWidth() - A4_PT.width) < 0.1);
  assert.ok(Math.abs(loaded.getPage(1).getWidth() - A4_PT.height) < 0.1);

  // Verify SmartPrint server prepare() handles the client-packed multi-page PDF across 1-up and 2-up
  const b64 = Buffer.from(pdfBytes).toString('base64');
  const prepSingle = await prepare([{ data: b64 }], validateOptions({ layout: 'single' }));
  assert.equal(prepSingle.pages, 2);
  assert.equal(prepSingle.outputPages, 2);

  const prepTwo = await prepare([{ data: b64 }], validateOptions({ layout: 'two' }));
  assert.equal(prepTwo.pages, 2);
  assert.equal(prepTwo.outputPages, 1);
});

test('crop: shadow removal, magic scan, brightness/contrast, and post-crop redaction coordinate mapping', () => {
  // 1. Shadowed paper photo: left half illuminated (220), right half shadowed (110) with dark ink text (35)
  const W = 64, H = 64;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      const isInk = (x === 48 && y >= 20 && y <= 40);
      const val = isInk ? 35 : (x < 32 ? 220 : 110);
      data[idx] = val; data[idx + 1] = val; data[idx + 2] = val; data[idx + 3] = 255;
    }
  }
  applyShadowRemoval({ data }, W, H, 0.9);
  const shadowedPaperAfter = data[(10 * W + 56) * 4];
  const shadowedInkAfter = data[(30 * W + 48) * 4];
  assert.ok(shadowedPaperAfter > 200, `Shadowed paper should whiten toward >200, got ${shadowedPaperAfter}`);
  assert.ok(shadowedInkAfter < 130, `Ink must remain clearly darker than paper, got ${shadowedInkAfter}`);

  // 2. Magic filter + brightness/contrast
  const magicData = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < magicData.length; i += 4) {
    magicData[i] = 225; magicData[i + 1] = 225; magicData[i + 2] = 225; magicData[i + 3] = 255;
  }
  applyFilterToImageData({ width: W, height: H, data: magicData }, 'magic');
  assert.ok(magicData[0] >= 240);
  applyBrightnessContrast({ data: magicData }, -20, 20);
  assert.ok(magicData[0] <= 255);

  // 3. Redaction mapping after rectangular crop
  const mappedRect = mapBoxToCroppedSpace(
    { left: 150, top: 200, width: 80, height: 30, mode: 'solid' },
    { cropType: 'rect', rectBox: { left: 100, top: 100, width: 300, height: 400 }, outW: 300, outH: 400 }
  );
  assert.deepEqual(mappedRect, { left: 50, top: 100, width: 80, height: 30, mode: 'solid', radius: undefined });

  // 4. Redaction mapping outside crop returns null
  const outOfBounds = mapBoxToCroppedSpace(
    { left: 10, top: 10, width: 30, height: 30 },
    { cropType: 'rect', rectBox: { left: 100, top: 100, width: 200, height: 200 }, outW: 200, outH: 200 }
  );
  assert.equal(outOfBounds, null);

  // 5. Redaction mapping through 4-corner perspective homography
  const mappedPersp = mapBoxToCroppedSpace(
    { left: 100, top: 100, width: 40, height: 20, mode: 'blur', radius: 12 },
    {
      cropType: 'perspective',
      corners: { p0: { x: 50, y: 50 }, p1: { x: 450, y: 50 }, p2: { x: 450, y: 350 }, p3: { x: 50, y: 350 } },
      srcWidth: 500,
      srcHeight: 400,
      outW: 400,
      outH: 300
    }
  );
  assert.ok(mappedPersp);
  assert.ok(Math.abs(mappedPersp.left - 50) <= 1);
  assert.ok(Math.abs(mappedPersp.top - 50) <= 1);
  assert.ok(Math.abs(mappedPersp.width - 40) <= 1);
});

test('studio: ID card CR80 boxes, photo collage grids, and visual page picker round-trip', () => {
  // ID card stacked 1 set
  const stacked1 = computeIdCardBoxes({ arrangement: 'stacked', repeatCount: 1, hasBack: true });
  assert.equal(stacked1.length, 2);
  assert.equal(stacked1[0].slot, 'front');
  assert.equal(stacked1[1].slot, 'back');
  assert.ok(Math.abs((stacked1[0].w / stacked1[0].h) - 1.585) < 0.02);

  // ID card side-by-side 2 sets (4 cards total) within A4 bounds
  const side2 = computeIdCardBoxes({ arrangement: 'side-by-side', repeatCount: 2, hasBack: true });
  assert.equal(side2.length, 4);
  for (const b of side2) {
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= A4_PT.width && b.y + b.h <= A4_PT.height);
  }

  // ID card single-side 4 copies
  const single4 = computeIdCardBoxes({ arrangement: 'single-side', repeatCount: 4, hasBack: false });
  assert.equal(single4.length, 4);
  assert.ok(single4.every(b => b.slot === 'front'));

  // Photo collage 2, 4, 6, 9-up grids
  for (const perSheet of [2, 4, 6, 9]) {
    for (const orientation of ['portrait', 'landscape']) {
      const grid = computeCollageBoxes({ perSheet, orientation });
      assert.equal(grid.boxes.length, perSheet);
      for (const b of grid.boxes) {
        assert.ok(b.w > 100 && b.h > 100);
        assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= grid.pageWidth + 1 && b.y + b.h <= grid.pageHeight + 1);
      }
    }
  }

  // Visual page picker round-trip
  assert.equal(pagesToRangeString(new Set([1, 2, 3, 5]), 6), '1-3, 5');
  assert.equal(pagesToRangeString(new Set([1, 2, 3, 4]), 4), '');
  assert.deepEqual([...parseRangeToSet('1-3, 5', 6)], [1, 2, 3, 5]);
  assert.deepEqual([...parseRangeToSet('odd', 5)], [1, 3, 5]);
  assert.deepEqual([...parseRangeToSet('even', 5)], [2, 4]);
});
