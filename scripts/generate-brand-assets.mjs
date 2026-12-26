import { writeFileSync } from 'node:fs';
import sharp from 'sharp';

const ORANGE = '#F18B00';
const SLATE = '#2A2F3A';
const WHITE = '#FFFFFF';
const PAPER_LINE = '#9CA3AF';

const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" fill="none">
  <rect x="16" y="16" width="480" height="480" rx="108" fill="${SLATE}"/>
  <!-- Top-right pixel squares -->
  <rect x="352" y="88" width="38" height="38" rx="7" fill="${ORANGE}"/>
  <rect x="404" y="114" width="28" height="28" rx="5" fill="${ORANGE}"/>
  <rect x="364" y="142" width="32" height="32" rx="6" fill="${ORANGE}"/>
  <!-- Orange swoosh -->
  <path d="M132 192 C78 242 82 320 156 348 C118 310 120 246 164 210 Z" fill="${ORANGE}"/>
  <!-- Printer top handle/tray -->
  <path d="M174 168 C174 140 194 124 220 124 L292 124 C318 124 338 140 338 168 L338 192 L310 192 L310 170 C310 156 300 148 286 148 L226 148 C212 148 202 156 202 170 L202 192 L174 192 Z" fill="${WHITE}"/>
  <!-- Printer body -->
  <rect x="128" y="186" width="256" height="124" rx="28" fill="${WHITE}"/>
  <!-- Status LED -->
  <circle cx="344" cy="222" r="10" fill="${SLATE}"/>
  <!-- Output slot -->
  <rect x="176" y="256" width="160" height="18" rx="8" fill="${SLATE}"/>
  <!-- Emerging printed paper -->
  <path d="M188 266 L324 266 L354 374 L158 374 Z" fill="${WHITE}" stroke="${SLATE}" stroke-width="10" stroke-linejoin="round"/>
  <!-- Paper text lines -->
  <rect x="206" y="294" width="100" height="14" rx="5" fill="${PAPER_LINE}"/>
  <rect x="196" y="324" width="120" height="14" rx="5" fill="${PAPER_LINE}"/>
</svg>`;

const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="128" viewBox="0 0 512 128" fill="none">
  <!-- Printer mark -->
  <g transform="translate(8, 8)">
    <!-- Pixel squares -->
    <rect x="86" y="6" width="11" height="11" rx="2.5" fill="${ORANGE}"/>
    <rect x="101" y="14" width="8" height="8" rx="2" fill="${ORANGE}"/>
    <rect x="89" y="22" width="9" height="9" rx="2" fill="${ORANGE}"/>
    <!-- Swoosh -->
    <path d="M26 34 C4 52 8 82 34 92 C18 78 18 54 36 40 Z" fill="${ORANGE}"/>
    <!-- Top handle -->
    <path d="M36 32 C36 22 44 16 54 16 L76 16 C86 16 94 22 94 32 L94 38 L84 38 L84 32 C84 27 80 24 74 24 L56 24 C50 24 46 27 46 32 L46 38 L36 38 Z" fill="${SLATE}"/>
    <!-- Printer body -->
    <rect x="22" y="36" width="86" height="42" rx="10" fill="${SLATE}"/>
    <circle cx="94" cy="49" r="3.5" fill="${WHITE}"/>
    <rect x="38" y="61" width="54" height="7" rx="3" fill="${WHITE}"/>
    <!-- Paper -->
    <path d="M41 64 L89 64 L98 98 L32 98 Z" fill="${WHITE}" stroke="${SLATE}" stroke-width="3.5" stroke-linejoin="round"/>
    <rect x="48" y="73" width="34" height="5" rx="2" fill="${PAPER_LINE}"/>
    <rect x="45" y="83" width="40" height="5" rx="2" fill="${PAPER_LINE}"/>
  </g>

  <!-- Wordmark: PrintFlow -->
  <text x="134" y="62" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="50" font-weight="800" letter-spacing="-1.5" fill="${SLATE}">Print<tspan fill="${ORANGE}">Fl</tspan></text>
  <!-- Custom 'o' with paper-plane inside -->
  <circle cx="304" cy="46" r="16.5" fill="${ORANGE}"/>
  <path d="M295 46.5 L312 39 L307 55 L303 48 Z" fill="${WHITE}"/>
  <text x="325" y="62" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="50" font-weight="800" letter-spacing="-1.5" fill="${ORANGE}">w</text>
  <text x="370" y="32" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="11" font-weight="700" fill="${SLATE}">TM</text>

  <!-- Tagline -->
  <text x="138" y="85" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="14" font-weight="600" letter-spacing="1.4" fill="${SLATE}">Upload</text>
  <circle cx="206" cy="80.5" r="2.8" fill="${ORANGE}"/>
  <text x="216" y="85" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="14" font-weight="600" letter-spacing="1.4" fill="${SLATE}">Customize</text>
  <circle cx="310" cy="80.5" r="2.8" fill="${ORANGE}"/>
  <text x="320" y="85" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="14" font-weight="600" letter-spacing="1.4" fill="${SLATE}">Print</text>

  <!-- ASSETMAGNETS endorsement -->
  <line x1="138" y1="106" x2="196" y2="106" stroke="#CBD5E1" stroke-width="1.2"/>
  <text x="204" y="110" font-family="Inter, 'Segoe UI', Arial, sans-serif" font-size="12.5" font-weight="600" fill="${SLATE}">
    <tspan font-style="italic" font-weight="500">by&#160;</tspan><tspan font-weight="800" letter-spacing="0.4">ASSET</tspan><tspan font-weight="800" letter-spacing="0.4" fill="${ORANGE}">MAGNETS</tspan>
  </text>
  <line x1="348" y1="106" x2="406" y2="106" stroke="#CBD5E1" stroke-width="1.2"/>
</svg>`;

function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, buf } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += buf.length;
  }
  return Buffer.concat([header, ...dirEntries, ...pngBuffers.map(p => p.buf)]);
}

const iconMaster = Buffer.from(faviconSvg);
const logoMaster = Buffer.from(logoSvg);

const [ico16, ico32, png48, png180, png192, png512, logoPng] = await Promise.all([
  sharp(iconMaster).resize(16, 16).png().toBuffer(),
  sharp(iconMaster).resize(32, 32).png().toBuffer(),
  sharp(iconMaster).resize(48, 48).png().toBuffer(),
  sharp(iconMaster).resize(180, 180).png().toBuffer(),
  sharp(iconMaster).resize(192, 192).png().toBuffer(),
  sharp(iconMaster).resize(512, 512).png().toBuffer(),
  sharp(logoMaster).resize(512, 128).png().toBuffer()
]);

writeFileSync('public/favicon.ico', buildIco([{ size: 16, buf: ico16 }, { size: 32, buf: ico32 }]));
writeFileSync('public/favicon.png', png48);
writeFileSync('public/apple-touch-icon.png', png180);
writeFileSync('public/icon-192.png', png192);
writeFileSync('public/icon-512.png', png512);
writeFileSync('public/logo.png', logoPng);
writeFileSync('public/logo.svg', logoSvg);

console.log('Generated PrintFlow brand assets in public/ (favicon.ico, favicon.png, apple-touch-icon.png, icon-192.png, icon-512.png, logo.png, logo.svg)');
