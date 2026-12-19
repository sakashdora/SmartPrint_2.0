import { icon } from './ui.js';
import { waitForQuote } from './preparation.js';

let _viewerPromise, _cropPromise, _studioPromise, studioMod = null;
const loadViewer = () => (_viewerPromise ??= import('./viewer.js'));
const loadCrop = () => (_cropPromise ??= import('./crop.js'));
const loadStudio = () => (_studioPromise ??= import('./studio.js').then(m => (studioMod = m)));

const pdfPreviewPagesCache = new WeakMap();
const imageElementCache = new WeakMap();
async function loadCachedImage(file) {
  if (!file) return null;
  let promise = imageElementCache.get(file);
  if (!promise) {
    promise = loadStudio().then(s => s.loadImageFromFile(file)).catch(err => {
      imageElementCache.delete(file);
      throw err;
    });
    imageElementCache.set(file, promise);
  }
  return promise;
}
async function renderCachedPdfPages(file) {
  let promise = pdfPreviewPagesCache.get(file);
  if (!promise) {
    promise = loadStudio().then(s => s.renderPdfPages(file, { scale: 0.85, maxPages: 12 })).catch(err => {
      pdfPreviewPagesCache.delete(file);
      throw err;
    });
    pdfPreviewPagesCache.set(file, promise);
  }
  return promise;
}

// Same rules as the server's print-options.js, so the on-screen page count and price match what is charged.
export const PAGES_PER_SIDE = { single: 1, two: 2, four: 4, card: 1 };
export const LAYOUT_NAMES = { single: 'Standard', two: '2 pages on 1', four: '4 pages on 1', card: 'ID Card (Fit)' };
// range: "" / "all", "odd", "even" or a list like "1-3, 5". total: pages in the source document (null when unknown).
export function countSelectedPages(range, total) {
  const word = String(range ?? '').trim().toLowerCase();
  if (!total) return { count: null, error: null };
  if (!word || word === 'all') return { count: total, error: null };
  if (word === 'odd') return { count: Math.ceil(total / 2), error: null };
  if (word === 'even') return total < 2 ? { count: 0, error: 'This document has only one page, so it has no even pages.' } : { count: Math.floor(total / 2), error: null };
  const pages = new Set();
  for (const part of word.split(',')) {
    const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) return { count: 0, error: 'Type pages like 1-3, 5 — or tap All, Odd or Even.' };
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (first < 1 || last > total || first > last) return { count: 0, error: `Choose pages between 1 and ${total}.` };
    for (let n = first; n <= last; n++) pages.add(n);
  }
  return { count: pages.size, error: null };
}
export function estimatePrint(selected, { layout, duplex, copies, color }, rates) {
  const sidesPerCopy = layout === 'card' ? 1 : Math.ceil(selected / (PAGES_PER_SIDE[layout] || 1));
  const sides = sidesPerCopy * copies;
  const sheets = Math.ceil(sidesPerCopy / (duplex ? 2 : 1)) * copies;
  return { sides, sheets, amount: sides * (color === 'color' ? rates.color : rates.bw) };
}

export async function renderCustomer({ api, mount, money, escape, health, notify, onOrder }) {
  let slug = new URLSearchParams(location.search).get('shop');
  if (!slug) {
    mount(`<main class="home-master-shell">
      <!-- HERO SECTION -->
      <section class="home-hero-section">
        <div class="home-hero-inner">
          <!-- Left Column -->
          <div class="home-hero-left">
            <div class="home-eyebrow-pill">
              CONTACTLESS &bull; FAST &bull; SECURE &mdash;
            </div>

            <h1 class="home-hero-title">
              Print your documents<br>
              <span class="gradient-text-anytime">anytime,</span> <span class="gradient-text-anywhere">anywhere</span>
            </h1>

            <p class="home-hero-sub">
              Scan the QR code at a SmartPrint shop, upload your document, choose print options, pay and collect. Simple, secure and reliable.
            </p>

            <!-- 3-Step Process Cards -->
            <div class="home-three-steps-row">
              <div class="process-step-card">
                <div class="step-card-top">
                  <span class="step-num-badge step-blue">01</span>
                  <span class="step-icon-corner">${icon('qr')}</span>
                </div>
                <strong class="step-title">Scan at Counter</strong>
                <p class="step-desc">Use your phone to scan your shop's QR code.</p>
              </div>

              <div class="process-step-card">
                <div class="step-card-top">
                  <span class="step-num-badge step-purple">02</span>
                  <span class="step-icon-corner">${icon('file')}</span>
                </div>
                <strong class="step-title">Upload & Options</strong>
                <p class="step-desc">Upload your file, choose B&W or colour, set pages and copies.</p>
              </div>

              <div class="process-step-card">
                <div class="step-card-top">
                  <span class="step-num-badge step-orange">03</span>
                  <span class="step-icon-corner">${icon('printer')}</span>
                </div>
                <strong class="step-title">Pay & Collect</strong>
                <p class="step-desc">Pay online with Razorpay or pay cash at the shop, then collect your print.</p>
              </div>
            </div>

            <!-- Hero Action Buttons -->
            <div class="home-hero-cta-box">
              <button type="button" class="btn-hero-primary-wide" id="hero-find-shop-btn">
                ${icon('shop')} <span>Get Started &mdash; Find a Shop &rarr;</span>
              </button>
              <div class="hero-shop-owner-sub">
                <span class="pin-icon">${icon('pin')}</span> Or <a href="#register" class="sub-register-link">register your shop and start accepting print orders</a>
              </div>
            </div>
          </div>

          <!-- Right Column / Hero Composition -->
          <div class="home-hero-right">
            <div class="hero-image-wrapper">
              <img class="hero-main-photo" src="/hero-scanner.jpg" alt="SmartPrint Counter QR Scanner Stand and Customer Phone" width="1280" height="720">
            </div>
          </div>
        </div>
      </section>

      <!-- AUDIENCE CATEGORY CARDS SECTION -->
      <section class="home-audience-section">
        <div class="home-container">
          <div class="audience-cards-grid">
            <!-- Card 1: For Customers -->
            <div class="audience-card blue-theme" id="audience-card-customers" role="button" tabindex="0" style="cursor: pointer;" title="Choose a print shop">
              <div class="audience-card-top">
                <div class="audience-icon-circle blue">
                  ${icon('users')}
                </div>
                <div class="audience-content-block">
                  <h3 class="audience-title">For Customers</h3>
                  <p class="audience-desc">Quick and easy document printing at your local shop.</p>
                </div>
                <span class="audience-arrow">&rarr;</span>
              </div>
              <div class="audience-benefits-strip">
                <span class="benefit-item">${icon('check')} No account needed</span>
                <span class="benefit-item">${icon('check')} Secure upload</span>
                <span class="benefit-item">${icon('check')} Pay at shop</span>
              </div>
            </div>

            <!-- Card 2: For Shop Owners -->
            <a href="#register" class="audience-card green-theme">
              <div class="audience-card-top">
                <div class="audience-icon-circle green">
                  ${icon('shop')}
                </div>
                <div class="audience-content-block">
                  <h3 class="audience-title">For Shop Owners</h3>
                  <p class="audience-desc">Register your shop, get your QR code and start accepting orders.</p>
                </div>
                <span class="audience-arrow">&rarr;</span>
              </div>
              <div class="audience-benefits-strip">
                <span class="benefit-item">${icon('check')} Free to register</span>
                <span class="benefit-item">${icon('check')} Manage print queue</span>
                <span class="benefit-item">${icon('check')} Track payments</span>
              </div>
            </a>

            <!-- Card 3: Enterprise & Security -->
            <a href="#how-it-works" class="audience-card purple-theme">
              <div class="audience-card-top">
                <div class="audience-icon-circle purple">
                  ${icon('shield')}
                </div>
                <div class="audience-content-block">
                  <h3 class="audience-title">Enterprise Security</h3>
                  <p class="audience-desc">Bank-grade encryption, private processing, and zero retention guarantee.</p>
                </div>
                <span class="audience-arrow">&rarr;</span>
              </div>
              <div class="audience-benefits-strip">
                <span class="benefit-item">${icon('check')} End-to-end TLS</span>
                <span class="benefit-item">${icon('check')} Auto-purge files</span>
                <span class="benefit-item">${icon('check')} Zero data leaks</span>
              </div>
            </a>
          </div>
        </div>
      </section>

      <!-- WHY CHOOSE SMARTPRINT SECTION -->
      <section class="home-why-section" id="how-it-works">
        <div class="home-container">
          <div class="why-choose-card">
            <div class="why-choose-grid">
              <!-- Left heading & intro -->
              <div class="why-left-intro">
                <h2 class="why-title">Why choose SmartPrint?</h2>
                <p class="why-subtitle">
                  A simple, secure and reliable way to print your documents at local shops. Built for students, professionals and businesses.
                </p>
              </div>

              <!-- Right 4 benefits items -->
              <div class="why-four-features-grid">
                <div class="why-feature-item">
                  <div class="feature-icon-circle green">
                    ${icon('lightning')}
                  </div>
                  <div class="feature-text-block">
                    <strong class="feature-name">Fast & Easy</strong>
                    <p class="feature-detail">Upload and submit in minutes.</p>
                  </div>
                </div>

                <div class="why-feature-item">
                  <div class="feature-icon-circle blue">
                    ${icon('shield')}
                  </div>
                  <div class="feature-text-block">
                    <strong class="feature-name">Secure & Private</strong>
                    <p class="feature-detail">Your files are automatically deleted.</p>
                  </div>
                </div>

                <div class="why-feature-item">
                  <div class="feature-icon-circle orange">
                    ${icon('pin')}
                  </div>
                  <div class="feature-text-block">
                    <strong class="feature-name">Wide Network</strong>
                    <p class="feature-detail">Print at authorized local shops.</p>
                  </div>
                </div>

                <div class="why-feature-item">
                  <div class="feature-icon-circle purple">
                    ${icon('creditcard')}
                  </div>
                  <div class="feature-text-block">
                    <strong class="feature-name">Flexible Payment</strong>
                    <p class="feature-detail">Pay with Razorpay or cash at the shop.</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- FINAL CALL TO ACTION SECTION -->
      <section class="home-bottom-cta-section" id="for-shop-owners">
        <div class="home-container">
          <div class="bottom-cta-inner">
            <div class="bottom-cta-text">
              <h2 class="bottom-cta-heading">Get started with SmartPrint today</h2>
              <p class="bottom-cta-sub">Find a nearby shop, scan the QR code and print your documents in minutes.</p>
            </div>
            <div class="bottom-cta-actions">
              <button type="button" class="btn-bottom-find-shop" id="bottom-find-shop-btn">
                ${icon('shop')} <span>Find a Shop &rarr;</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- SUPPORT & HELP SECTION -->
      <section class="home-why-section" id="support">
        <div class="home-container">
          <div class="why-choose-card support-shell">
            <div class="support-header">
              <span class="support-eyebrow">HELP &amp; SUPPORT</span>
              <h2 class="support-title">Need help with your print order?</h2>
              <p class="support-sub">Fast answers for customers and print shop partners.</p>
            </div>
            <div class="support-grid">
              <article class="support-card">
                <div class="support-icon blue">${icon('file')}</div>
                <h3 class="support-card-title">Supported Documents</h3>
                <p class="support-card-desc">Upload PDF documents or camera images (JPG/PNG). Multi-page and ID cards supported up to 20 MB.</p>
              </article>
              <article class="support-card">
                <div class="support-icon green">${icon('shield')}</div>
                <h3 class="support-card-title">End-to-End Privacy</h3>
                <p class="support-card-desc">All files are encrypted in flight and at rest with AES-256-GCM. Files are auto-purged after printing.</p>
              </article>
              <article class="support-card">
                <div class="support-icon amber">${icon('shop')}</div>
                <h3 class="support-card-title">Flexible Shop Payments</h3>
                <p class="support-card-desc">Pay by UPI or card in Razorpay Checkout where available, or pay cash at the counter.</p>
              </article>
            </div>
            <div class="support-footer">
              <p class="support-footer-text">Have questions or want to partner your shop with SmartPrint?</p>
              <a href="#register" class="support-cta-btn">Register your shop &rarr;</a>
            </div>
          </div>
        </div>
      </section>

      <!-- SERVICES & PRICING SECTION -->
      <section class="home-why-section" id="services-pricing">
        <div class="home-container">
          <div class="why-choose-card support-shell">
            <div class="support-header">
              <span class="support-eyebrow">SERVICES &amp; PRICING</span>
              <h2 class="support-title">Transparent per-page document printing</h2>
              <p class="support-sub">Self-service cloud printing at local partner shops. Exact total is calculated and shown in INR before you pay.</p>
            </div>
            <div class="support-grid">
              <article class="support-card">
                <div class="support-icon blue">${icon('file')}</div>
                <h3 class="support-card-title">B&amp;W Document Print &middot; From &#8377;2/page</h3>
                <p class="support-card-desc">A4 single-sided or duplex monochrome printing for PDFs, notes, assignments, resumes, and official forms.</p>
              </article>
              <article class="support-card">
                <div class="support-icon green">${icon('print')}</div>
                <h3 class="support-card-title">Color Document Print &middot; From &#8377;10/page</h3>
                <p class="support-card-desc">High-resolution color printing for presentations, certificates, charts, and project reports.</p>
              </article>
              <article class="support-card">
                <div class="support-icon amber">${icon('crop')}</div>
                <h3 class="support-card-title">ID Card &amp; Photo Sheets &middot; &#8377;10&ndash;&#8377;20/sheet</h3>
                <p class="support-card-desc">Front-and-back ID card layout and 2/4/6/9-up photo collage sheets with instant layout preview before checkout.</p>
              </article>
            </div>
          </div>
        </div>
      </section>

      <footer class="home-why-section" style="padding-top:16px;padding-bottom:36px;">
        <div class="home-container">
          <div class="why-choose-card" style="padding:20px 24px;display:flex;flex-wrap:wrap;gap:14px 24px;align-items:center;justify-content:space-between;">
            <div>
              <strong>SmartPrint</strong> <span class="muted">by AssetMagnets &middot; Self-Service Cloud Printing</span>
              <div class="muted" style="font-size:0.88rem;margin-top:4px;">Support: <a href="mailto:assetmagnets@gmail.com">assetmagnets@gmail.com</a></div>
            </div>
            <nav aria-label="Legal and support" style="display:flex;flex-wrap:wrap;gap:14px 18px;font-size:0.92rem;">
              <a href="#services-pricing">Pricing</a>
              <a href="/contact">Contact Us</a>
              <a href="/privacy">Privacy Policy</a>
              <a href="/terms">Terms &amp; Conditions</a>
              <a href="/refund-policy">Refund &amp; Cancellation Policy</a>
            </nav>
          </div>
        </div>
      </footer>

      <!-- Shop Finder Dialog -->
      <dialog class="crop-dialog shop-finder-dialog" id="shop-finder-modal">
        <div class="shop-finder-modal-content">
          <div class="shop-finder-header">
            <div>
              <h3>Choose a SmartPrint Partner Shop</h3>
              <p class="muted">Select an active print shop to open the document upload portal:</p>
            </div>
            <button type="button" class="icon-button modal-close-btn" id="close-shop-finder">&times;</button>
          </div>
          <div class="shop-finder-list" id="shop-finder-list">
            <p class="muted">Loading available shops...</p>
          </div>
        </div>
      </dialog>
    </main>`);

    const openShopModal = async () => {
      const modal = document.querySelector('#shop-finder-modal');
      const listContainer = document.querySelector('#shop-finder-list');
      if (!modal) return;
      modal.showModal();
      try {
        const shops = await api('/api/shops');
        if (!shops || !shops.length) {
          listContainer.innerHTML = `<div class="empty"><strong>No active shops available.</strong><span class="muted">Register your shop to begin accepting customer prints.</span><div style="margin-top:12px;"><a href="#register" class="primary">Register Shop →</a></div></div>`;
          return;
        }
        listContainer.innerHTML = shops.map(s => `
          <a class="shop-finder-item" href="/?shop=${encodeURIComponent(s.slug)}">
            <div class="shop-finder-item-left">
              <div class="shop-finder-icon">${icon('shop')}</div>
              <div>
                <strong>${escape(s.name)}</strong>
                <small class="muted" style="display:block;">${escape(s.location)}</small>
              </div>
            </div>
            <div class="shop-finder-rates">
              <span class="rate-pill">₹${(s.bw / 100).toFixed(2)} B&W</span>
              <span class="rate-pill color">₹${(s.color / 100).toFixed(2)} Colour</span>
              <span class="finder-arrow">→</span>
            </div>
          </a>
        `).join('');
      } catch (err) {
        listContainer.innerHTML = `<p class="error">Unable to load shops: ${escape(err.message)}</p>`;
      }
    };

    document.querySelector('#hero-find-shop-btn')?.addEventListener('click', openShopModal);
    document.querySelector('#bottom-find-shop-btn')?.addEventListener('click', openShopModal);
    document.querySelector('#audience-card-customers')?.addEventListener('click', openShopModal);
    document.querySelector('#close-shop-finder')?.addEventListener('click', () => {
      document.querySelector('#shop-finder-modal')?.close();
    });
    return;
  }

  let shop;
  try {
    shop = await api(`/api/shops/${encodeURIComponent(slug)}`);
  } catch (err) {
    mount(`<main class="welcome">
      <div class="welcome-icon">${icon('alert')}</div>
      <span class="eyebrow">SHOP NOT FOUND</span>
      <h1>Unable to open this print shop</h1>
      <p class="muted">${escape(err.message || 'This shop is currently unavailable or pending approval.')}</p>
      <div class="landing-portal-actions">
        <a class="primary" href="/">Return to Home</a>
        <a class="secondary" href="#register">Register Your Shop</a>
      </div>
    </main>`);
    return;
  }

  const isImage = file => /\.(png|jpe?g)$/i.test(file?.name || '');
  const isPdfFile = file => /\.pdf$/i.test(file?.name || '');
  const viewerMod = await loadViewer();
  void loadStudio().catch(() => {});

  const onlinePayments = shop.onlinePayments ?? health.payments;
  let razorpayWarmStarted = false;
  const warmCheckoutAssets = () => {
    if (razorpayWarmStarted || !(shop.onlinePayments ?? health?.payments)) return;
    razorpayWarmStarted = true;
    import('./workspaces.js').catch(() => {});
    if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.Razorpay && !document.querySelector('script[src="https://checkout.razorpay.com/v1/checkout.js"]')) {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.async = true;
      s.onerror = () => {};
      document.head?.appendChild?.(s);
    }
  };
  // Core order state
  let files = [], originalFiles = [], editedFiles = [], activeDocumentMode = 'original';
  let quote = null, isCalculating = false, isOrdering = false, knownPageCount = null, pageTotalKnown = false;
  let revision = 0, calculateTimer, preview, pendingPreparation, sourceRevision = 0;
  let localPreviews = [];
  let preparedQuote;
  const uploadsByFile = new WeakMap();

  // Studio state: supports Document (1 PDF/Office OR 1..N scanned images), ID Card (Front + Back), and Photo Collage (2/4/6/9-up)
  let studioMode = 'document'; // 'document' | 'idcard' | 'collage'
  let imageItems = [];         // [{ id, origFile, editedFile, isEdited }] for multi-image scans / collage
  let pdfPageItems = [];       // [{ pageNum, origFile, editedFile, isEdited }] when editing a multi-page PDF
  let idCardState = {
    frontOrig: null,
    frontEdited: null,
    backOrig: null,
    backEdited: null,
    arrangement: 'stacked',   // 'stacked' | 'side-by-side' | 'single-side'
    repeatCount: 1,           // 1 | 2 | 4
    cutGuides: true,
    fit: 'contain'
  };
  let collageState = {
    perSheet: 4,              // 2 | 4 | 6 | 9
    fit: 'contain',           // 'contain' | 'fill'
    orientation: 'portrait',  // 'portrait' | 'landscape'
    marginMode: 'normal',     // 'normal' | 'tight'
    showBorders: true
  };
  let activePreviewTab = 'live'; // 'live' | 'original'
  let liveSheetIndex = 0;
  let livePageSources = [];      // Cached HTMLImageElement / HTMLCanvasElement per source page for instant WYSIWYG rendering
  let composeGeneration = 0;

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }

  mount(`<main class="customer-shell">
    <!-- Shop Information Card -->
    <div class="shop-context-card">
      <div class="shop-context-left">
        <div class="shop-store-icon">${icon('shop')}</div>
        <div class="shop-context-info">
          <div class="shop-name-row">
            <strong class="shop-name">${escape(shop.name)}</strong>
            <span class="badge badge-open">Open</span>
          </div>
          <div class="shop-location-row">
            ${icon('pin')} <span>${escape(shop.location || 'Local Store')}</span>
          </div>
        </div>
      </div>
      <div class="shop-rates-row">
        <span class="rate-badge rate-bw">${money(shop.bw)} B&amp;W / page</span>
        <span class="rate-badge rate-color">${money(shop.color)} Colour / page</span>
      </div>
    </div>

    <!-- Hero Header -->
    <div class="customer-hero-header">
      <h1 class="customer-hero-title">Print your document</h1>
      <p class="customer-hero-sub">Scan or upload documents, Aadhaar/ID cards, or photo collages. Adjust cleanly, preview exact A4 sheets, and print.</p>

      <!-- 3-Step Indicator -->
      <div class="customer-stepper" aria-label="Order progress">
        <div class="step-item is-active" id="step-1">
          <span class="step-circle"><span class="step-circle-num">1</span><span class="step-circle-check">✓</span></span>
          <span class="step-name">Upload &amp; Adjust</span>
        </div>
        <div class="step-line" id="line-1"></div>
        <div class="step-item" id="step-2">
          <span class="step-circle"><span class="step-circle-num">2</span><span class="step-circle-check">✓</span></span>
          <span class="step-name">Layout &amp; Options</span>
        </div>
        <div class="step-line" id="line-2"></div>
        <div class="step-item" id="step-3">
          <span class="step-circle"><span class="step-circle-num">3</span><span class="step-circle-check">✓</span></span>
          <span class="step-name">Pay &amp; Print</span>
        </div>
      </div>
    </div>

    <!-- Two-Column Order Layout -->
    <div class="customer-order-layout">
      <!-- Left Column: Step 1 (Document & Studio) & Step 2 (Print Options) -->
      <div class="customer-steps-column">

        <!-- Step 1 Card: Select Document / Studio -->
        <section class="panel customer-card select-document-card" id="drop-panel">
          <div class="customer-card-header">
            <div class="card-step-title">
              <span class="step-num-bubble">1</span>
              <h2 id="step-1-card-heading">1. Select Document</h2>
            </div>
            <div class="card-header-actions">
              <span class="badge" id="file-count-badge">No file chosen</span>
              <label class="secondary small btn-change-header" for="files" id="btn-change-header" hidden>
                ${icon('refresh')} <span>Change Document</span>
              </label>
            </div>
          </div>

          <!-- Intent Switcher: Document, ID Card, Photo Collage -->
          <div class="studio-mode-bar" id="studio-mode-bar" role="tablist" aria-label="Print type">
            <button type="button" class="studio-mode-btn is-active" data-studio="document" id="tab-studio-document" role="tab" aria-selected="true">
              ${icon('file')} <span>Document / Scan</span>
            </button>
            <button type="button" class="studio-mode-btn" data-studio="idcard" id="tab-studio-idcard" role="tab" aria-selected="false">
              ${icon('idcard')} <span>ID Card (Front &amp; Back)</span>
            </button>
            <button type="button" class="studio-mode-btn" data-studio="collage" id="tab-studio-collage" role="tab" aria-selected="false">
              ${icon('collage')} <span>Photo Collage</span>
            </button>
          </div>

          <div class="document-section-content">
            <!-- State 1: Upload Dropzone (visible before upload in Document / Collage mode) -->
            <div class="direct-dropzone" id="direct-dropzone">
              <div class="dropzone-icon-circle">
                ${icon('upload')}
              </div>
              <strong class="dropzone-main-text" id="dropzone-main-title">
                <span class="only-pointer">Drag &amp; drop your document or photos here</span>
                <span class="only-touch">Upload a document or scan pages with your camera</span>
              </strong>
              <span class="dropzone-or-divider only-pointer">or</span>
              <div class="dropzone-cta-row">
                <label class="primary btn-browse-files" for="files">
                  ${icon('file')} <span id="dropzone-choose-label">Choose file(s)</span>
                </label>
                <label class="secondary btn-take-photo" for="camera">
                  ${icon('crop')} <span>Scan with Camera</span>
                </label>
              </div>
              <input id="camera" class="visually-hidden" type="file" accept="image/*" capture="environment">
              <p class="dropzone-sub-text" id="dropzone-sub-text">PDF, JPG, PNG${health.office ? ', Word, PowerPoint, Excel' : ''} &bull; Single or multi-page scans up to 20 MB</p>
              <input id="files" class="visually-hidden" type="file" accept=".pdf,.jpg,.jpeg,.png${health.office ? ',.docx,.pptx,.xlsx' : ''}" multiple>
              <input id="add-more-files" class="visually-hidden" type="file" accept=".jpg,.jpeg,.png" multiple>
              <input id="id-front-input" class="visually-hidden" type="file" accept=".jpg,.jpeg,.png,image/*">
              <input id="id-back-input" class="visually-hidden" type="file" accept=".jpg,.jpeg,.png,image/*">
            </div>

            <!-- Guided ID Card Studio Slots (shown when ID Card mode is selected) -->
            <div class="idcard-studio-panel" id="idcard-studio-panel" hidden>
              <div class="idcard-slots-grid">
                <div class="idcard-slot-card" id="idcard-slot-front">
                  <div class="idcard-slot-head">
                    <strong>Front Side</strong>
                    <span class="badge" id="idcard-front-badge">Empty</span>
                  </div>
                  <div class="idcard-slot-preview" id="idcard-front-preview">
                    <span class="muted small">Upload or snap Front of Aadhaar / PAN / ID</span>
                  </div>
                  <div class="idcard-slot-actions">
                    <label class="secondary small" for="id-front-input">${icon('upload')} <span>Upload / Snap</span></label>
                    <button type="button" class="secondary small" id="btn-id-crop-front" disabled>${icon('crop')} <span>Crop CR80</span></button>
                    <button type="button" class="secondary small" id="btn-id-rot-front" disabled title="Rotate 90°">${icon('rotate')}</button>
                  </div>
                </div>

                <div class="idcard-slot-card" id="idcard-slot-back">
                  <div class="idcard-slot-head">
                    <strong>Back Side <span class="muted small">(optional)</span></strong>
                    <span class="badge" id="idcard-back-badge">Empty</span>
                  </div>
                  <div class="idcard-slot-preview" id="idcard-back-preview">
                    <span class="muted small">Upload or snap Back side (or leave blank for 1-side)</span>
                  </div>
                  <div class="idcard-slot-actions">
                    <label class="secondary small" for="id-back-input">${icon('upload')} <span>Upload / Snap</span></label>
                    <button type="button" class="secondary small" id="btn-id-crop-back" disabled>${icon('crop')} <span>Crop CR80</span></button>
                    <button type="button" class="secondary small" id="btn-id-rot-back" disabled title="Rotate 90°">${icon('rotate')}</button>
                  </div>
                </div>
              </div>

              <div class="idcard-studio-controls">
                <div class="studio-control-row">
                  <span class="studio-ctrl-label">ID Placement:</span>
                  <div class="studio-chip-group" id="idcard-arrangement-group">
                    <button type="button" class="studio-chip is-active" data-arr="stacked">Stacked (Standard)</button>
                    <button type="button" class="studio-chip" data-arr="side-by-side">Side-by-Side</button>
                    <button type="button" class="studio-chip" data-arr="single-side">Front Only</button>
                  </div>
                </div>
                <div class="studio-control-row">
                  <span class="studio-ctrl-label">Copies on Sheet:</span>
                  <div class="studio-chip-group" id="idcard-repeat-group">
                    <button type="button" class="studio-chip is-active" data-rep="1">1 Set</button>
                    <button type="button" class="studio-chip" data-rep="2">2 Sets</button>
                    <button type="button" class="studio-chip" data-rep="4">4 Sets</button>
                  </div>
                  <label class="studio-toggle-inline">
                    <input type="checkbox" id="chk-id-cutguides" checked> Cut guides
                  </label>
                  <button type="button" class="secondary small" id="btn-id-swap" title="Swap Front & Back">${icon('refresh')} Swap</button>
                </div>
              </div>
            </div>

            <!-- Empty Preview Placeholder (visible before upload) -->
            <div class="preview-empty-card" id="preview-empty-state">
              <div class="preview-empty-icon">${icon('file')}</div>
              <div class="preview-empty-text">
                <strong>Live A4 Print Preview</strong>
                <p>Upload a document, ID card, or photos to crop, remove shadows, arrange layouts, and inspect the exact printable sheet.</p>
              </div>
            </div>

            <!-- State 2: Uploaded File Summary (revealed after upload) -->
            <div class="selected-files-display" id="selected-files-display" hidden>
              <div class="selected-file-item">
                <div class="file-icon-wrap" id="file-icon-wrap">
                  <span class="file-badge-pdf" id="file-type-badge">PDF</span>
                </div>
                <div class="file-meta-wrap">
                  <div class="file-name-row">
                    <strong id="display-file-name" class="file-name-text">filename.pdf</strong>
                  </div>
                  <div class="file-meta-sub-row">
                    <span class="file-size-sub" id="display-file-size">0 KB</span>
                    <span class="file-uploading-badge" id="file-success-badge">
                      <span class="badge-loading-spinner"></span> Preparing document...
                    </span>
                  </div>
                </div>
                <div class="file-actions-wrap">
                  <button type="button" class="secondary small btn-crop-doc" id="btn-crop-doc" style="display:none;" title="Scan & crop document">
                    ${icon('crop')} <span>Edit / Scan</span>
                  </button>
                  <label class="secondary small btn-change-file" for="files" id="btn-change-file" title="Change file">
                    ${icon('refresh')} <span>Change Document</span>
                  </label>
                  <button type="button" class="btn-remove-file" id="btn-remove-file" title="Remove document" aria-label="Remove document">
                    ✕
                  </button>
                </div>
              </div>
            </div>

            <!-- Incremental Multi-Page / Collage Photo Tray -->
            <div class="scan-pages-tray" id="scan-pages-tray" hidden>
              <div class="scan-tray-header">
                <strong id="scan-tray-title">Scanned Pages &amp; Photos</strong>
                <div class="scan-tray-actions">
                  <label class="secondary small" for="add-more-files">${icon('plus')} <span>Add Photo / Page</span></label>
                  <button type="button" class="secondary small" id="btn-tray-camera">${icon('crop')} <span>Camera Scan</span></button>
                </div>
              </div>
              <div class="scan-tray-grid" id="scan-tray-grid"></div>
            </div>

            <!-- Collage Studio Controls (visible when Photo Collage mode is active and photos are loaded) -->
            <div class="collage-studio-panel" id="collage-studio-panel" hidden>
              <div class="studio-control-row">
                <span class="studio-ctrl-label">Grid per Sheet:</span>
                <div class="studio-chip-group" id="collage-persheet-group">
                  <button type="button" class="studio-chip" data-per="2">2 Photos</button>
                  <button type="button" class="studio-chip is-active" data-per="4">4 Photos (2×2)</button>
                  <button type="button" class="studio-chip" data-per="6">6 Photos</button>
                  <button type="button" class="studio-chip" data-per="9">9 Photos (3×3)</button>
                </div>
              </div>
              <div class="studio-control-row">
                <span class="studio-ctrl-label">Photo Fit:</span>
                <div class="studio-chip-group" id="collage-fit-group">
                  <button type="button" class="studio-chip is-active" data-fit="contain">Fit Whole Photo</button>
                  <button type="button" class="studio-chip" data-fit="fill">Fill Frame</button>
                </div>
                <span class="studio-ctrl-label">Orientation:</span>
                <div class="studio-chip-group" id="collage-orient-group">
                  <button type="button" class="studio-chip is-active" data-orient="portrait">Portrait</button>
                  <button type="button" class="studio-chip" data-orient="landscape">Landscape</button>
                </div>
                <label class="studio-toggle-inline">
                  <input type="checkbox" id="chk-collage-borders" checked> Frame borders
                </label>
              </div>
            </div>

            <!-- State 2: Dedicated Document Editor Section -->
            <div class="document-editor-card" id="document-editor-card" hidden>
              <div class="doc-editor-section-header">
                <div class="doc-editor-title-group">
                  <strong class="doc-editor-title">Document Scan &amp; Adjustment</strong>
                  <span class="doc-editor-sub">Straighten corners, remove shadows, redact private info, or rotate before printing.</span>
                </div>
                <span class="badge active" id="doc-editor-status-badge">Original (Unedited)</span>
              </div>

              <!-- Mode Selector Tabs -->
              <div class="doc-editor-mode-selector">
                <button type="button" class="doc-mode-toggle is-active" id="btn-choice-original" data-choice="original">
                  Print Original
                </button>
                <button type="button" class="doc-mode-toggle" id="btn-choice-edit" data-choice="edit">
                  Edit / Scan Document
                </button>
              </div>

              <!-- Quick Action Toolbar -->
              <div class="doc-editor-toolbar" id="doc-editor-toolbar">
                <button type="button" class="action-chip-btn" id="chip-doc-rotate" title="Rotate document 90°">
                  ${icon('rotate')} <span>Rotate</span>
                </button>
                <button type="button" class="action-chip-btn" id="chip-doc-autocrop" title="Automatically detect corners and crop">
                  ${icon('crop')} <span>Auto Crop</span>
                </button>
                <button type="button" class="action-chip-btn" id="chip-doc-corners" title="Adjust 4 independent corners">
                  📐 <span>4-Corner</span>
                </button>
                <button type="button" class="action-chip-btn" id="chip-doc-enhance" title="Remove shadows and sharpen text">
                  ✨ <span>Scan Enhance</span>
                </button>
                <button type="button" class="action-chip-btn" id="chip-doc-blur" title="Redact private personal details">
                  🔒 <span>Redact</span>
                </button>
                <button type="button" class="action-chip-btn" id="chip-doc-filters" title="Magic Scan, Grayscale or Clean B&amp;W">
                  🎨 <span>Filters</span>
                </button>
                <button type="button" class="action-chip-btn" id="btn-revert-original" title="Reset all changes to original">
                  ↺ <span>Reset</span>
                </button>
              </div>

              <!-- Active Edit Banner -->
              <div class="doc-edit-active-banner" id="doc-edit-active-banner" hidden>
                <div class="active-banner-info">
                  <span class="active-banner-pill">✓ Document Adjusted</span>
                  <span class="active-banner-text" id="doc-edit-active-text">Scanner enhancements applied. Ready for printing.</span>
                </div>
                <div class="active-banner-actions">
                  <button type="button" class="secondary small" id="btn-revert-banner">Revert to Original</button>
                  <button type="button" class="primary small" id="btn-adjust-edits">Adjust Edits</button>
                </div>
              </div>
            </div>

            <!-- State 2: Controlled Document Preview Viewport -->
            <div class="document-preview-pane" id="document-preview-pane" hidden>
              <div class="preview-box-header">
                <div class="preview-header-left">
                  <span class="preview-title">Document preview</span>
                  <span class="preview-pill" id="preview-pill">No file chosen</span>
                </div>
                <div class="preview-header-right">
                  <div class="preview-mode-pills" id="preview-mode-pills" hidden>
                    <button type="button" class="preview-tab-btn is-active" id="btn-preview-live">A4 Sheet Preview</button>
                    <button type="button" class="preview-tab-btn" id="btn-preview-source">Source File</button>
                  </div>
                  <button type="button" class="secondary small btn-view-layout" id="show-preview" disabled>
                    View print layout
                  </button>
                </div>
              </div>
              <div class="preview-box-content" id="preview-viewport">
                <!-- Live WYSIWYG A4 Sheet Canvas -->
                <div id="live-sheet-wrap" class="live-sheet-wrap" hidden>
                  <div class="paper-frame live-paper-frame">
                    <canvas id="live-sheet-canvas" aria-label="Live A4 print sheet preview"></canvas>
                  </div>
                  <div class="preview-toolbar live-sheet-toolbar" id="live-sheet-toolbar">
                    <button type="button" class="secondary" id="btn-live-prev">← Prev Sheet</button>
                    <span id="live-sheet-label" aria-live="polite">Sheet 1 of 1</span>
                    <button type="button" class="secondary" id="btn-live-next">Next Sheet →</button>
                  </div>
                </div>
                <!-- Actual rendered source & server PDF previews -->
                <div id="source-preview" class="source-preview-container"></div>
                <div id="document-preview" class="document-preview-container"></div>
              </div>
              <div class="preview-box-footer" id="preview-footer" hidden>
                <span class="preview-help-text" id="preview-help"></span>
              </div>
            </div>
          </div>
        </section>

        <!-- Step 2 Card: Print Options -->
        <form id="print-form" class="panel customer-card print-options-card">
          <div class="customer-card-header">
            <div class="card-step-title">
              <span class="step-num-bubble">2</span>
              <h2>2. Print Options</h2>
            </div>
          </div>

          <div class="options-controls-grid">
            <!-- Colour selection -->
            <div class="option-group option-color-group">
              <label class="option-group-label">Colour</label>
              <div class="option-cards-two">
                <label class="option-card choice-card-active">
                  <input type="radio" name="color" value="bw" checked class="visually-hidden">
                  <div class="option-card-inner">
                    <span class="option-radio-dot"></span>
                    <div class="option-card-content">
                      <strong class="option-title">Black &amp; White</strong>
                      <span class="option-price">(${money(shop.bw)})</span>
                    </div>
                  </div>
                </label>
                <label class="option-card">
                  <input type="radio" name="color" value="color" class="visually-hidden">
                  <div class="option-card-inner">
                    <span class="option-radio-dot"></span>
                    <div class="option-card-content">
                      <strong class="option-title">Colour</strong>
                      <span class="option-price">(${money(shop.color)})</span>
                    </div>
                  </div>
                </label>
              </div>
            </div>

            <!-- Sides selection -->
            <div class="option-group option-sides-group">
              <label class="option-group-label">Sides</label>
              <div class="segmented-control segments-two">
                <label class="segment-btn is-active">
                  <input type="radio" name="duplex" value="false" checked class="visually-hidden">
                  <span>One-sided</span>
                </label>
                <label class="segment-btn">
                  <input type="radio" name="duplex" value="true" class="visually-hidden">
                  <span>Both sides (Duplex)</span>
                </label>
              </div>
            </div>

            <!-- Layout selection -->
            <div class="option-group option-layout-group">
              <label class="option-group-label">Layout</label>
              <div class="segmented-control segments-four">
                <label class="segment-btn is-active">
                  <input type="radio" name="layout" value="single" checked class="visually-hidden">
                  <span>Standard</span>
                </label>
                <label class="segment-btn">
                  <input type="radio" name="layout" value="two" class="visually-hidden">
                  <span>2 pages on 1</span>
                </label>
                <label class="segment-btn">
                  <input type="radio" name="layout" value="four" class="visually-hidden">
                  <span>4 pages on 1</span>
                </label>
                <label class="segment-btn">
                  <input type="radio" name="layout" value="card" class="visually-hidden">
                  <span>ID Card (Fit)</span>
                </label>
              </div>
            </div>

            <!-- Pages to print: visual picker + one-tap chips + custom input -->
            <div class="option-group option-pages-group">
              <label class="option-group-label" for="print-range-input">Pages to print</label>
              <div class="page-chips" role="group" aria-label="Choose which pages to print">
                <button type="button" class="page-chip is-active" data-range="">All pages</button>
                <button type="button" class="page-chip" data-range="1">First page</button>
                <button type="button" class="page-chip" data-range="1-2">First 2 pages</button>
                <button type="button" class="page-chip" data-range="odd">Odd pages</button>
                <button type="button" class="page-chip" data-range="even">Even pages</button>
              </div>
              <div class="visual-page-picker" id="visual-page-picker" hidden></div>
              <div class="input-with-icon">
                <input id="print-range-input" name="range" placeholder="Or type pages, e.g. 1-3, 5" autocomplete="off" maxlength="200">
              </div>
              <small class="range-hint" id="range-hint" aria-live="polite">Choose a document to see its page count.</small>
            </div>

            <!-- Row: Copies, Format -->
            <div class="options-two-col-row">
              <!-- Copies Stepper -->
              <div class="option-group option-copies-group">
                <label class="option-group-label" for="copies">Copies</label>
                <div class="stepper-box">
                  <button type="button" class="stepper-btn" data-copy="-1" aria-label="Fewer copies">−</button>
                  <input id="copies" name="copies" type="number" min="1" max="100" value="1" required class="stepper-input">
                  <button type="button" class="stepper-btn" data-copy="1" aria-label="More copies">+</button>
                </div>
              </div>

              <!-- Paper format -->
              <div class="option-group option-paper-group">
                <label class="option-group-label">Paper format</label>
                <div class="paper-format-box">
                  <span class="paper-name">A4 standard</span>
                  <small class="paper-dims">(210 × 297 mm)</small>
                </div>
              </div>
            </div>
          </div>
        </form>
      </div>

      <!-- Right Column: Order Summary Card -->
      <aside class="customer-summary-column">
        <section class="panel customer-card customer-order-summary-card">
          <div class="summary-card-header">
            <span class="summary-header-icon">${icon('file')}</span>
            <h2>Order Summary</h2>
          </div>

          <div class="summary-specs-list" id="summary-specs">
            <div class="summary-spec-row">
              <span>Status</span>
              <strong id="order-status-text" class="badge badge-awaiting" aria-live="polite">Awaiting Document</strong>
            </div>
            <div class="summary-spec-row">
              <span>Pages</span>
              <strong id="spec-pages">—</strong>
            </div>
            <div class="summary-spec-row">
              <span>Paper sheets</span>
              <strong id="spec-sheets">—</strong>
            </div>
            <div class="summary-spec-row">
              <span>Copies</span>
              <strong id="spec-copies">1</strong>
            </div>
            <div class="summary-spec-row">
              <span>Colour</span>
              <strong id="summary-spec-color">Black &amp; White</strong>
            </div>
            <div class="summary-spec-row">
              <span>Sides</span>
              <strong id="summary-spec-sides">One-sided</strong>
            </div>
            <div class="summary-spec-row">
              <span>Layout</span>
              <strong id="summary-spec-layout">Standard</strong>
            </div>
            <div class="summary-spec-row">
              <span>Paper size</span>
              <strong id="summary-spec-paper">A4 (210 × 297 mm)</strong>
            </div>
            <div class="summary-spec-row" id="summary-doc-mode-row">
              <span>Document</span>
              <strong id="summary-doc-mode-text" class="badge">Original</strong>
            </div>
          </div>

          <div class="summary-total-section">
            <span class="total-label-caps">TOTAL AMOUNT</span>
            <strong id="total-amount" class="total-price-large">—</strong>
            <small class="total-price-sub" id="price-subnote">Select a document to calculate price</small>
          </div>

          <div class="summary-payment-section">
            <label class="field payment-select-field">
              <span class="payment-label">Payment Method</span>
              <div class="payment-select-wrap">
                <span class="payment-select-icon">${icon('wallet')}</span>
                <select id="method">
                  ${onlinePayments ? `<option value="online">${health.paymentMode === 'test' ? 'Razorpay UPI / Card (Test Mode)' : 'Razorpay UPI (GPay, PhonePe, Paytm) / Card'}</option>` : ''}
                  <option value="cash">Cash at counter</option>
                </select>
              </div>
            </label>
            <div class="payment-instruction-box">
              ${icon('info')}
              <span id="payment-note"></span>
            </div>
          </div>

          <button id="place-order-btn" class="primary wide btn-place-order" disabled>
            ${icon('lock')} <span>Place Print Order →</span>
          </button>

          <p class="inline-error" id="order-error" role="alert"></p>
          <button type="button" class="secondary wide btn-retry-quote" id="retry-quote" hidden>Retry preparation</button>

          <div class="summary-security-footer">
            <div class="security-lock-icon">${icon('shield')}</div>
            <p>Your file is encrypted and deleted from our servers after it prints.</p>
          </div>
        </section>
      </aside>
    </div>

    <div class="mobile-checkout-bar" id="mobile-checkout-bar" hidden>
      <div class="mobile-checkout-total"><small>Total</small><strong id="mobile-total">—</strong></div>
      <button type="button" class="primary" id="mobile-place-order" disabled>Place order →</button>
    </div>
  </main>`);

  const form = document.querySelector('#print-form');
  const qsa = (root, sel) => (typeof root?.querySelectorAll === 'function' ? [...root.querySelectorAll(sel)] : []);
  const setNote = (selector, groupSelector, key, message, { disable = false } = {}) => {
    const input = form.querySelector(selector);
    if (!input) return;
    const label = input.closest('label'), group = form.querySelector(groupSelector);
    const note = group?.querySelector(`.ability-note[data-note="${key}"]`);
    if (disable) {
      input.disabled = true; label?.classList.add('is-disabled'); label?.setAttribute('title', message.replace(/&amp;/g, '&'));
    } else if (key === 'can') { input.disabled = false; label?.classList.remove('is-disabled'); label?.removeAttribute('title'); }
    if (message && group && !note) group.insertAdjacentHTML('beforeend', `<p class="muted small ability-note" data-note="${key}" style="margin:6px 0 0">${message}</p>`);
    else if (message && note) note.innerHTML = message;
    else if (!message && note) note.remove();
  };

  let capabilitiesApplied = false;
  let userChoseMethod = false;
  function syncPaymentOptions() {
    const sel = document.querySelector('#method');
    if (!sel || typeof sel.querySelector !== 'function' || typeof document?.createElement !== 'function') return;
    const allowed = Boolean(shop.onlinePayments ?? health?.payments);
    const prevValue = sel.value;
    const hasOnline = Boolean(sel.querySelector('option[value="online"]'));
    if (allowed && !hasOnline) {
      const opt = document.createElement('option');
      opt.value = 'online';
      opt.textContent = health?.paymentMode === 'test'
        ? 'Razorpay UPI / Card (Test Mode)'
        : 'Razorpay UPI (GPay, PhonePe, Paytm) / Card';
      sel.prepend(opt);
      if (!userChoseMethod) sel.value = 'online';
      warmCheckoutAssets();
    } else if (!allowed && hasOnline) {
      sel.querySelector('option[value="online"]')?.remove();
      sel.value = 'cash';
    } else if (allowed && !userChoseMethod && prevValue !== 'online') {
      sel.value = 'online';
    }
    if (allowed) warmCheckoutAssets();
  }
  function applyShopCapabilities() {
    syncPaymentOptions();
    const onlineAllowed = Boolean(shop.onlinePayments ?? health?.payments);
    const has = shop.printerCount > 0;
    if (has || capabilitiesApplied) {
      capabilitiesApplied = true;
      setNote('[name=color][value=color]', '.option-color-group', 'can', has && shop.colorAvailable === false ? 'This shop prints in black &amp; white only.' : '', { disable: has && shop.colorAvailable === false });
      setNote('[name=duplex][value=true]', '.option-sides-group', 'can', has && shop.duplexAvailable === false ? 'This shop prints one-sided only.' : '', { disable: has && shop.duplexAvailable === false });
      setNote('[name=color][value=color]', '.option-color-group', 'ready', has && shop.colorAvailable !== false && shop.colorReady === false ? 'The shop\'s colour printer is not ready right now. Colour orders wait until it is back; pay at the counter if you order now.' : '');
      setNote('[name=duplex][value=true]', '.option-sides-group', 'ready', has && shop.duplexAvailable !== false && shop.duplexReady === false ? 'The shop\'s two-sided printer is not ready right now.' : '');
    }
    let banner = document.querySelector('#shop-ready-note');
    const message = has && shop.printersReady === 0
      ? 'The shop’s printer is unavailable. You can prepare your order and pay cash at the counter. Online checkout resumes when the printer is ready.'
      : (!has && health?.payments && !onlineAllowed
        ? 'Online payment appears automatically once the shop’s Auto-Print Station or printer is online. You can still prepare your order and pay cash at the counter.'
        : '');
    if (message && !banner) { form.insertAdjacentHTML('afterbegin', '<p class="notice-inline" id="shop-ready-note" role="status"></p>'); banner = document.querySelector('#shop-ready-note'); }
    if (banner) { banner.textContent = message; banner.hidden = !message; }
    if (typeof updatePaymentHelp === 'function') updatePaymentHelp();
  }
  let mobileBarObservers = [];
  const capabilityTimer = setInterval(async () => {
    if (!form.isConnected) {
      clearInterval(capabilityTimer);
      mobileBarObservers.forEach(o => o.disconnect());
      mobileBarObservers = [];
      return;
    }
    try { Object.assign(shop, await api(`/api/shops/${encodeURIComponent(slug)}`)); applyShopCapabilities(); } catch {}
  }, 20000);
  capabilityTimer.unref?.();

  const dropPanel = document.querySelector('#drop-panel');
  const fileInput = document.querySelector('#files');
  const addMoreInput = document.querySelector('#add-more-files');
  const idFrontInput = document.querySelector('#id-front-input');
  const idBackInput = document.querySelector('#id-back-input');
  const cameraInput = document.querySelector('#camera');
  const dropzone = document.querySelector('#direct-dropzone');
  const fileDisplay = document.querySelector('#selected-files-display');
  const placeBtn = document.querySelector('#place-order-btn');
  const methodSelect = document.querySelector('#method');
  const errorEl = document.querySelector('#order-error');
  const statusBadge = document.querySelector('#file-count-badge');
  const orderStatusText = document.querySelector('#order-status-text');
  const previewButton = document.querySelector('#show-preview');
  const retryButton = document.querySelector('#retry-quote');

  // Helper: sync visual .is-active / .choice-card-active classes with actual radio input state
  function syncOptionCardStyles() {
    form.querySelectorAll('input[type=radio]').forEach(r => {
      const cardParent = r.closest('.option-card');
      const segParent = r.closest('.segment-btn');
      if (cardParent) cardParent.classList.toggle('choice-card-active', r.checked);
      if (segParent) segParent.classList.toggle('is-active', r.checked);
    });
  }

  function setRadioValue(name, value) {
    const target = form.querySelector(`input[name="${name}"][value="${value}"]`);
    if (target) target.checked = true;
    if (form.elements?.[name]) form.elements[name].value = value;
    syncOptionCardStyles();
  }

  // Phone checkout bar sync
  {
    const bar = document.querySelector('#mobile-checkout-bar'), real = document.querySelector('#place-order-btn'), total = document.querySelector('#total-amount');
    const sync = () => {
      document.querySelector('#mobile-total').textContent = total.textContent;
      document.querySelector('#mobile-place-order').disabled = real.disabled;
      bar.hidden = real.disabled && !/\d/.test(total.textContent);
    };
    if (bar && real && total && typeof MutationObserver === 'function') {
      const obs1 = new MutationObserver(sync);
      const obs2 = new MutationObserver(sync);
      obs1.observe(total, { childList: true, characterData: true, subtree: true });
      obs2.observe(real, { attributes: true, attributeFilter: ['disabled'] });
      mobileBarObservers.push(obs1, obs2);
      document.querySelector('#mobile-place-order').onclick = () => real.click();
      sync();
    }
  }

  function isUsingComposedPdf() {
    if (studioMode === 'collage' && imageItems.length > 0) return true;
    if (studioMode === 'idcard') {
      const front = idCardState.frontEdited || idCardState.frontOrig;
      const back = idCardState.backEdited || idCardState.backOrig;
      if (!front) return false;
      const needsCustomSheet = !back || idCardState.arrangement !== 'stacked' || idCardState.repeatCount > 1 || idCardState.cutGuides;
      return needsCustomSheet;
    }
    if (studioMode === 'document' && imageItems.length > 1) return true;
    return false;
  }

  function effectiveClientLayout() {
    if (studioMode === 'collage') return 'single';
    if (studioMode === 'idcard') return isUsingComposedPdf() ? 'single' : 'card';
    return readOptions().layout;
  }

  function updateInstantPriceDisplay() {
    const total = knownPageCount ?? quote?.pages;
    if (!total || !files.length) { syncPageChoices(null); renderVisualPagePicker(null); return; }
    const settings = readOptions();
    const effectiveLayout = isUsingComposedPdf() ? 'single' : settings.layout;
    const chosen = pageTotalKnown ? countSelectedPages(settings.range, total) : { count: null, error: null };
    syncPageChoices(pageTotalKnown ? total : null, chosen);
    renderVisualPagePicker(pageTotalKnown ? total : null);
    const pCount = chosen.count ? chosen.count : total;
    const { sides, sheets, amount } = estimatePrint(pCount, { ...settings, layout: effectiveLayout }, { color: shop.color ?? 1000, bw: shop.bw ?? 200 });

    const specPages = document.querySelector('#spec-pages');
    if (specPages) specPages.textContent = String(pCount);
    const specSheets = document.querySelector('#spec-sheets');
    if (specSheets) specSheets.textContent = String(sheets);
    const specCopies = document.querySelector('#spec-copies');
    if (specCopies) specCopies.textContent = String(settings.copies);
    const totalAmount = document.querySelector('#total-amount');
    if (totalAmount) totalAmount.textContent = money(amount);
    const priceSubnote = document.querySelector('#price-subnote');
    if (priceSubnote) priceSubnote.textContent = `${pCount} page${pCount === 1 ? '' : 's'} · ${sides} side${sides === 1 ? '' : 's'} · ${sheets} sheet${sheets === 1 ? '' : 's'}`;
    updateFileMetaDisplay(pCount);
  }

  function updateSummarySpecs() {
    const options = readOptions();
    const colorEl = document.querySelector('#summary-spec-color');
    if (colorEl) colorEl.textContent = options.color === 'color' ? 'Colour' : 'Black & White';
    const sidesEl = document.querySelector('#summary-spec-sides');
    if (sidesEl) sidesEl.textContent = options.duplex ? 'Both sides (Duplex)' : 'One-sided';
    const layoutEl = document.querySelector('#summary-spec-layout');
    if (layoutEl) {
      if (studioMode === 'collage') layoutEl.textContent = `Collage (${collageState.perSheet}/sheet)`;
      else if (studioMode === 'idcard') layoutEl.textContent = `ID Card (${idCardState.arrangement === 'side-by-side' ? 'Side-by-Side' : idCardState.arrangement === 'single-side' ? 'Front Only' : 'Stacked'})`;
      else layoutEl.textContent = LAYOUT_NAMES[options.layout] || 'Standard';
    }
    const copiesEl = document.querySelector('#spec-copies');
    if (copiesEl) copiesEl.textContent = String(options.copies);
    updateInstantPriceDisplay();
    void refreshLiveSheetPreview();
  }

  function updateFileMetaDisplay(pageCount) {
    const activeList = files.length ? files : (activeDocumentMode === 'original' ? originalFiles : editedFiles);
    if (!activeList.length) return;
    let names = activeList.map(f => f.name).join(' + ');
    if (studioMode === 'collage' && imageItems.length) {
      names = `Photo Collage (${imageItems.length} photo${imageItems.length === 1 ? '' : 's'})`;
    } else if (studioMode === 'idcard') {
      const hasFront = Boolean(idCardState.frontEdited || idCardState.frontOrig);
      const hasBack = Boolean(idCardState.backEdited || idCardState.backOrig);
      names = hasFront && hasBack ? 'ID Card (Front + Back)' : hasFront ? 'ID Card (Front)' : names;
    } else if (imageItems.length > 1) {
      names = `Scanned Document (${imageItems.length} pages)`;
    }
    const totalSize = activeList.reduce((sum, f) => sum + f.size, 0);
    const nameEl = document.querySelector('#display-file-name');
    const sizeEl = document.querySelector('#display-file-size');
    if (nameEl) nameEl.textContent = names;
    if (sizeEl) {
      const pageNum = pageCount ?? quote?.pages;
      const pageStr = pageNum ? ` • ${pageNum} page${pageNum === 1 ? '' : 's'}` : (activeList.length === 1 ? ' • 1 file' : ` • ${activeList.length} files`);
      sizeEl.textContent = `${formatBytes(totalSize)}${pageStr}`;
    }
    const badgeEl = document.querySelector('#file-type-badge');
    if (badgeEl && activeList[0]) {
      const isPdf = /\.pdf$/i.test(activeList[0].name);
      const isImg = /\.(png|jpe?g)$/i.test(activeList[0].name);
      badgeEl.textContent = studioMode === 'idcard' ? 'ID' : studioMode === 'collage' ? 'GRID' : isPdf ? 'PDF' : isImg ? 'IMG' : 'DOC';
      badgeEl.className = isPdf ? 'file-badge-pdf' : isImg ? 'file-badge-img' : 'file-badge-doc';
    }
  }

  // Visual clickable page picker for multi-page PDFs / scans
  function renderVisualPagePicker(total) {
    const picker = document.querySelector('#visual-page-picker');
    if (!picker) return;
    if (!total || total < 2 || studioMode !== 'document') {
      picker.hidden = true;
      if (picker.dataset) picker.dataset.total = '';
      picker.innerHTML = '';
      return;
    }
    const maxButtons = Math.min(total, 30);
    const currentSet = studioMod ? studioMod.parseRangeToSet(form.elements.range?.value ?? '', total) : null;
    picker.hidden = false;
    if (picker.dataset?.total === String(total) && picker.querySelector?.('[data-page-pick]')) {
      picker.querySelectorAll('[data-page-pick]').forEach(btn => {
        const p = Number(btn.dataset.pagePick);
        const active = currentSet ? currentSet.has(p) : true;
        btn.classList.toggle('is-selected', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      return;
    }
    if (picker.dataset) picker.dataset.total = String(total);
    picker.innerHTML = `<span class="visual-picker-label">Tap pages:</span>` +
      Array.from({ length: maxButtons }, (_, idx) => {
        const p = idx + 1;
        const active = currentSet ? currentSet.has(p) : true;
        return `<button type="button" class="visual-page-pill ${active ? 'is-selected' : ''}" data-page-pick="${p}" aria-pressed="${active}">${p}</button>`;
      }).join('') +
      (total > maxButtons ? `<span class="muted small">+${total - maxButtons} more (use range box)</span>` : '');

    picker.querySelectorAll('[data-page-pick]').forEach(btn => {
      btn.onclick = async () => {
        const studio = await loadStudio();
        const p = Number(btn.dataset.pagePick);
        const set = studio.parseRangeToSet(form.elements.range?.value ?? '', total) || new Set(Array.from({ length: total }, (_, i) => i + 1));
        if (set.has(p)) {
          if (set.size <= 1) { notify('At least 1 page must stay selected.'); return; }
          set.delete(p);
        } else {
          set.add(p);
        }
        form.elements.range.value = studio.pagesToRangeString(set, total);
        form.elements.range.dispatchEvent(new Event('input', { bubbles: true }));
      };
    });
  }

  let liveSourceSeq = 0;
  let pendingLiveRaf = null;
  // Load image elements for live WYSIWYG A4 sheet rendering (memoized per File object)
  async function rebuildLivePageSources() {
    const mySeq = ++liveSourceSeq;
    const nextSources = [];
    if (typeof Image === 'undefined' || typeof URL?.createObjectURL !== 'function') return;
    try {
      if (studioMode === 'idcard') {
        const front = idCardState.frontEdited || idCardState.frontOrig;
        const back = idCardState.backEdited || idCardState.backOrig;
        if (front) nextSources.push(await loadCachedImage(front));
        if (back) nextSources.push(await loadCachedImage(back));
      } else if (imageItems.length) {
        const loaded = await Promise.all(imageItems.map(item => loadCachedImage(item.editedFile || item.origFile)));
        nextSources.push(...loaded);
      } else if (pdfPageItems.length) {
        const loaded = await Promise.all(pdfPageItems.map(item => loadCachedImage(item.editedFile || item.origFile)));
        nextSources.push(...loaded);
      } else if (files.length === 1 && isImage(files[0])) {
        nextSources.push(await loadCachedImage(files[0]));
      } else if (files.length === 1 && isPdfFile(files[0])) {
        const rendered = await renderCachedPdfPages(files[0]);
        if (mySeq !== liveSourceSeq) return;
        const loaded = await Promise.all(rendered.pages.map(pf => loadCachedImage(pf)));
        nextSources.push(...loaded);
      }
    } catch {
      if (mySeq === liveSourceSeq) livePageSources = [];
      return;
    }
    if (mySeq !== liveSourceSeq) return;
    livePageSources = nextSources.filter(Boolean);
    liveSheetIndex = 0;
    await refreshLiveSheetPreview();
  }

  async function refreshLiveSheetPreview() {
    if (typeof requestAnimationFrame === 'function') {
      if (pendingLiveRaf) cancelAnimationFrame(pendingLiveRaf);
      await new Promise(resolve => { pendingLiveRaf = requestAnimationFrame(() => { pendingLiveRaf = null; resolve(); }); });
    }
    const wrap = document.querySelector('#live-sheet-wrap');
    const canvas = document.querySelector('#live-sheet-canvas');
    const pills = document.querySelector('#preview-mode-pills');
    const sourceEl = document.querySelector('#source-preview');
    const docEl = document.querySelector('#document-preview');
    if (!wrap || !canvas || typeof canvas.getContext !== 'function') return;

    if (!livePageSources.length || !files.length) {
      wrap.hidden = true;
      if (pills) pills.hidden = true;
      return;
    }

    if (pills) pills.hidden = false;
    const studio = await loadStudio();
    const options = readOptions();
    let selectedSources = livePageSources;
    if (studioMode === 'document' && livePageSources.length > 1) {
      const set = studio.parseRangeToSet(options.range, livePageSources.length);
      if (set && set.size) {
        selectedSources = [...set].sort((a, b) => a - b).map(n => livePageSources[n - 1]).filter(Boolean);
      }
    }

    const layoutType = studioMode === 'collage' ? 'collage' : studioMode === 'idcard' ? 'card' : options.layout;
    const { totalSheets } = await studio.renderLiveSheetPreview(canvas, {
      pageSources: selectedSources,
      layout: layoutType,
      color: options.color,
      sheetIndex: liveSheetIndex,
      idCardConfig: idCardState,
      collageConfig: collageState
    });

    if (liveSheetIndex >= totalSheets) liveSheetIndex = Math.max(0, totalSheets - 1);
    const label = document.querySelector('#live-sheet-label');
    const prevBtn = document.querySelector('#btn-live-prev');
    const nextBtn = document.querySelector('#btn-live-next');
    if (label) {
      const duplexSide = options.duplex && totalSheets > 1 ? ` · ${liveSheetIndex % 2 === 0 ? 'Front' : 'Back'}` : '';
      label.textContent = `Sheet ${liveSheetIndex + 1} of ${totalSheets}${duplexSide}`;
    }
    if (prevBtn) prevBtn.disabled = liveSheetIndex <= 0;
    if (nextBtn) nextBtn.disabled = liveSheetIndex >= totalSheets - 1;

    const showLive = activePreviewTab === 'live' && (!docEl || docEl.hidden !== false);
    wrap.hidden = !showLive;
    if (sourceEl && pills && !pills.hidden) {
      sourceEl.hidden = showLive;
    }
  }

  function renderStudioPanels() {
    const idPanel = document.querySelector('#idcard-studio-panel');
    const collagePanel = document.querySelector('#collage-studio-panel');
    const tray = document.querySelector('#scan-pages-tray');
    const trayGrid = document.querySelector('#scan-tray-grid');
    const trayTitle = document.querySelector('#scan-tray-title');
    const dzTitle = document.querySelector('#dropzone-main-title');
    const dzChoose = document.querySelector('#dropzone-choose-label');

    qsa(document, '.studio-mode-btn').forEach(btn => {
      const isAct = btn.dataset.studio === studioMode;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });

    if (dzTitle && dzChoose) {
      if (studioMode === 'collage') {
        dzChoose.textContent = 'Choose Photos';
      } else {
        dzChoose.textContent = 'Choose a file';
      }
    }

    if (idPanel) idPanel.hidden = studioMode !== 'idcard';
    if (collagePanel) collagePanel.hidden = !(studioMode === 'collage' && imageItems.length > 0);
    if (dropzone) {
      if (studioMode === 'idcard') dropzone.hidden = true;
      else dropzone.hidden = files.length > 0;
    }

    // Update ID card slot previews
    if (studioMode === 'idcard') {
      const frontFile = idCardState.frontEdited || idCardState.frontOrig;
      const backFile = idCardState.backEdited || idCardState.backOrig;
      const fBadge = document.querySelector('#idcard-front-badge');
      const bBadge = document.querySelector('#idcard-back-badge');
      const fPrev = document.querySelector('#idcard-front-preview');
      const bPrev = document.querySelector('#idcard-back-preview');
      const cropF = document.querySelector('#btn-id-crop-front');
      const rotF = document.querySelector('#btn-id-rot-front');
      const cropB = document.querySelector('#btn-id-crop-back');
      const rotB = document.querySelector('#btn-id-rot-back');

      if (fBadge) { fBadge.textContent = frontFile ? (idCardState.frontEdited ? 'Cropped' : 'Ready') : 'Empty'; fBadge.className = frontFile ? 'badge active' : 'badge'; }
      if (bBadge) { bBadge.textContent = backFile ? (idCardState.backEdited ? 'Cropped' : 'Ready') : 'Optional'; bBadge.className = backFile ? 'badge active' : 'badge'; }
      if (cropF) cropF.disabled = !frontFile;
      if (rotF) rotF.disabled = !frontFile;
      if (cropB) cropB.disabled = !backFile;
      if (rotB) rotB.disabled = !backFile;

      const mountThumb = (el, file, emptyText) => {
        if (!el) return;
        if (!file) { el.innerHTML = `<span class="muted small">${emptyText}</span>`; return; }
        if (typeof URL?.createObjectURL === 'function') {
          const img = document.createElement('img');
          img.className = 'idcard-slot-thumb';
          img.alt = file.name;
          const u = URL.createObjectURL(file);
          img.src = u;
          img.onload = () => URL.revokeObjectURL(u);
          el.replaceChildren(img);
        } else {
          el.textContent = file.name;
        }
      };
      mountThumb(fPrev, frontFile, 'Upload or snap Front of Aadhaar / PAN / ID');
      mountThumb(bPrev, backFile, 'Upload or snap Back side (or leave blank for 1-side)');
    }

    // Update incremental scan / photo tray
    if (tray && trayGrid) {
      const items = studioMode === 'collage' ? imageItems : (studioMode === 'document' && imageItems.length ? imageItems : []);
      if (!items.length || studioMode === 'idcard') {
        tray.hidden = true;
        trayGrid.innerHTML = '';
      } else {
        tray.hidden = false;
        if (trayTitle) trayTitle.textContent = studioMode === 'collage' ? `Collage Photos (${items.length})` : `Scanned Pages (${items.length})`;
        trayGrid.replaceChildren();
        items.forEach((item, idx) => {
          const activeF = item.editedFile || item.origFile;
          const card = document.createElement('div');
          card.className = 'scan-tray-card';
          const thumbWrap = document.createElement('div');
          thumbWrap.className = 'scan-tray-thumb';
          if (typeof URL?.createObjectURL === 'function') {
            const img = document.createElement('img');
            img.alt = activeF.name;
            const u = URL.createObjectURL(activeF);
            img.src = u;
            img.onload = () => URL.revokeObjectURL(u);
            thumbWrap.append(img);
          }
          const badgeNum = document.createElement('span');
          badgeNum.className = 'scan-tray-num';
          badgeNum.textContent = `${idx + 1}${item.isEdited ? ' ✓' : ''}`;
          thumbWrap.append(badgeNum);

          const actions = document.createElement('div');
          actions.className = 'scan-tray-btns';
          actions.innerHTML = `
            <button type="button" class="tray-mini-btn" data-act="left" title="Move earlier" ${idx === 0 ? 'disabled' : ''}>◀</button>
            <button type="button" class="tray-mini-btn" data-act="rotate" title="Rotate 90°">↻</button>
            <button type="button" class="tray-mini-btn" data-act="edit" title="Crop & Enhance">✂️</button>
            <button type="button" class="tray-mini-btn" data-act="right" title="Move later" ${idx === items.length - 1 ? 'disabled' : ''}>▶</button>
            <button type="button" class="tray-mini-btn danger-mini" data-act="del" title="Remove page">✕</button>
          `;
          actions.querySelector('[data-act="left"]').onclick = () => moveTrayItem(idx, -1);
          actions.querySelector('[data-act="right"]').onclick = () => moveTrayItem(idx, 1);
          actions.querySelector('[data-act="rotate"]').onclick = () => quickRotateTrayItem(idx);
          actions.querySelector('[data-act="edit"]').onclick = () => editTrayItem(idx, 'auto');
          actions.querySelector('[data-act="del"]').onclick = () => removeTrayItem(idx);

          card.append(thumbWrap, actions);
          trayGrid.append(card);
        });
      }
    }
  }

  async function syncComposedStudioFiles({ triggerQuote = true } = {}) {
    const gen = ++composeGeneration;
    if (studioMode === 'idcard') {
      const front = idCardState.frontEdited || idCardState.frontOrig;
      const back = idCardState.backEdited || idCardState.backOrig;
      if (!front) {
        files = [];
        renderStudioPanels();
        return;
      }
      const needsCustomSheet = !back || idCardState.arrangement !== 'stacked' || idCardState.repeatCount > 1 || idCardState.cutGuides;
      if (!needsCustomSheet) {
        files = [front, back];
        originalFiles = [idCardState.frontOrig, idCardState.backOrig].filter(Boolean);
        editedFiles = [front, back];
      } else {
        const { composeIdCardPdf } = await loadStudio();
        const sheetPdf = await composeIdCardPdf({
          frontFile: front,
          backFile: back,
          arrangement: idCardState.arrangement,
          repeatCount: idCardState.repeatCount,
          cutGuides: idCardState.cutGuides,
          fit: idCardState.fit
        });
        if (gen !== composeGeneration) return;
        files = [sheetPdf];
        originalFiles = [sheetPdf];
        editedFiles = [sheetPdf];
      }
      knownPageCount = 1;
      pageTotalKnown = true;
      setRadioValue('duplex', 'false');
      setRadioValue('layout', 'card');
    } else if (studioMode === 'collage') {
      if (!imageItems.length) { files = []; renderStudioPanels(); return; }
      const activeList = imageItems.map(it => it.editedFile || it.origFile);
      const { composeCollagePdf } = await loadStudio();
      const collagePdf = await composeCollagePdf({
        files: activeList,
        perSheet: collageState.perSheet,
        fit: collageState.fit,
        orientation: collageState.orientation,
        marginMode: collageState.marginMode,
        showBorders: collageState.showBorders
      });
      if (gen !== composeGeneration) return;
      files = [collagePdf];
      editedFiles = [collagePdf];
      originalFiles = activeList;
      knownPageCount = Math.max(1, Math.ceil(activeList.length / collageState.perSheet));
      pageTotalKnown = true;
    } else if (studioMode === 'document' && imageItems.length > 1) {
      const activeList = imageItems.map(it => it.editedFile || it.origFile);
      const { composeMultiPagePdf } = await loadStudio();
      const mergedPdf = await composeMultiPagePdf(activeList, { fileName: 'scanned-document.pdf' });
      if (gen !== composeGeneration) return;
      files = [mergedPdf];
      editedFiles = [mergedPdf];
      originalFiles = activeList;
      knownPageCount = activeList.length;
      pageTotalKnown = true;
    } else if (studioMode === 'document' && imageItems.length === 1) {
      const item = imageItems[0];
      files = [item.isEdited && item.editedFile ? item.editedFile : item.origFile];
      originalFiles = [item.origFile];
      editedFiles = item.editedFile ? [item.editedFile] : [item.origFile];
      knownPageCount = 1;
      pageTotalKnown = true;
    }

    revealUploadedState();
    renderStudioPanels();
    updateFileMetaDisplay();
    updateSummarySpecs();
    void rebuildLivePageSources();
    void previewSources(files);
    if (triggerQuote) scheduleQuote();
  }

  function revealUploadedState() {
    if (!files.length) return;
    if (dropzone && studioMode !== 'idcard') dropzone.hidden = true;
    if (fileDisplay) fileDisplay.hidden = false;
    const editorCard = document.querySelector('#document-editor-card');
    if (editorCard) editorCard.hidden = false;
    const previewEmpty = document.querySelector('#preview-empty-state');
    if (previewEmpty) previewEmpty.hidden = true;
    const previewPane = document.querySelector('#document-preview-pane');
    if (previewPane) previewPane.hidden = false;
    const changeHeader = document.querySelector('#btn-change-header');
    if (changeHeader) changeHeader.hidden = false;
    const cardHeading = document.querySelector('#step-1-card-heading');
    if (cardHeading) cardHeading.textContent = '1. Document';
    const cropBtn = document.querySelector('#btn-crop-doc');
    if (cropBtn) {
      cropBtn.hidden = false;
      if (cropBtn.style) cropBtn.style.display = 'inline-flex';
    }
    statusBadge.textContent = `${files.length} file ready`;
    statusBadge.className = 'badge active';
  }

  async function moveTrayItem(index, delta) {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= imageItems.length) return;
    const [moved] = imageItems.splice(index, 1);
    imageItems.splice(nextIdx, 0, moved);
    await syncComposedStudioFiles();
  }

  async function quickRotateTrayItem(index) {
    const item = imageItems[index];
    if (!item) return;
    const base = item.editedFile || item.origFile;
    try {
      const { applyQuickTransformToFile } = await loadStudio();
      const rotated = await applyQuickTransformToFile(base, { rotation: 90 });
      item.editedFile = rotated;
      item.isEdited = true;
      activeDocumentMode = 'edited';
      await syncComposedStudioFiles();
      notify(`Page ${index + 1} rotated 90°.`);
    } catch (err) {
      notify(err.message);
    }
  }

  async function editTrayItem(index, initialMode = 'auto') {
    const item = imageItems[index];
    if (!item) return;
    const target = item.editedFile || item.origFile;
    try {
      const { openDocumentEditor } = await loadCrop();
      const result = await openDocumentEditor({
        file: target,
        pageIndex: index,
        totalPages: imageItems.length,
        initialMode,
        allowApplyAll: imageItems.length > 1,
        onPrintOriginal: () => {
          item.editedFile = null;
          item.isEdited = false;
          void syncComposedStudioFiles();
        }
      });
      if (result?.action === 'edited' && result.file) {
        item.editedFile = result.file;
        item.isEdited = true;
        if (result.meta?.applyAll && (result.meta.filter !== 'original' || result.meta.rotation)) {
          const { applyQuickTransformToFile } = await loadStudio();
          for (let i = 0; i < imageItems.length; i++) {
            if (i === index) continue;
            const other = imageItems[i];
            const transformed = await applyQuickTransformToFile(other.editedFile || other.origFile, {
              rotation: result.meta.rotation,
              filter: result.meta.filter
            });
            other.editedFile = transformed;
            other.isEdited = true;
          }
        }
        activeDocumentMode = 'edited';
        await syncComposedStudioFiles();
        notify('Page updated.');
      }
    } catch (err) {
      notify(err.message);
    }
  }

  async function removeTrayItem(index) {
    if (isOrdering || isCalculating) return;
    imageItems.splice(index, 1);
    if (!imageItems.length) {
      clearAllDocuments();
      return;
    }
    await syncComposedStudioFiles();
  }

  function clearAllDocuments() {
    if (isOrdering || isCalculating) return;
    files = [];
    originalFiles = [];
    editedFiles = [];
    imageItems = [];
    pdfPageItems = [];
    livePageSources = [];
    idCardState.frontOrig = idCardState.frontEdited = idCardState.backOrig = idCardState.backEdited = null;
    activeDocumentMode = 'original';
    knownPageCount = null;
    pageTotalKnown = false;
    if (fileInput) fileInput.value = '';
    if (dropzone && studioMode !== 'idcard') dropzone.hidden = false;
    if (fileDisplay) fileDisplay.hidden = true;
    const editorCard = document.querySelector('#document-editor-card');
    if (editorCard) editorCard.hidden = true;
    const previewPane = document.querySelector('#document-preview-pane');
    if (previewPane) previewPane.hidden = true;
    const previewEmpty = document.querySelector('#preview-empty-state');
    if (previewEmpty) previewEmpty.hidden = false;
    const changeHeader = document.querySelector('#btn-change-header');
    if (changeHeader) changeHeader.hidden = true;
    statusBadge.textContent = 'No file chosen';
    statusBadge.className = 'badge';
    const cardHeading = document.querySelector('#step-1-card-heading');
    if (cardHeading) cardHeading.textContent = '1. Select Document';
    document.querySelector('#step-1')?.classList.remove('complete');
    document.querySelector('#step-1')?.classList.add('is-active');
    document.querySelector('#step-2')?.classList.remove('is-active', 'complete');
    document.querySelector('#step-3')?.classList.remove('is-active', 'complete');
    document.querySelector('#line-1')?.classList.remove('is-active');
    document.querySelector('#line-2')?.classList.remove('is-active');
    previewSources([]);
    renderStudioPanels();
    renderVisualPagePicker(null);
    quote = null;
    preparedQuote = null;
    pendingPreparation = null;
    placeBtn.disabled = true;
    previewButton.disabled = true;
    document.querySelector('#spec-pages').textContent = '—';
    document.querySelector('#spec-sheets').textContent = '—';
    document.querySelector('#total-amount').textContent = '—';
    document.querySelector('#price-subnote').textContent = 'Select a document to calculate price';
    orderStatusText.textContent = 'Awaiting Document';
    orderStatusText.className = 'badge badge-awaiting';
    updateOrderButton();
    notify('Document removed.');
  }

  function switchToOriginalMode() {
    activeDocumentMode = 'original';
    if (studioMode === 'document' && imageItems.length) {
      imageItems.forEach(it => { it.isEdited = false; });
      void syncComposedStudioFiles();
    } else {
      files = originalFiles;
      knownPageCount = originalFiles.every(isImage) ? originalFiles.length : knownPageCount;
      if (originalFiles.every(isImage)) pageTotalKnown = true;
      updateFileMetaDisplay();
      updateInstantPriceDisplay();
      scheduleQuote();
      void rebuildLivePageSources();
      void previewSources(files);
    }
    document.querySelector('#btn-choice-original')?.classList.add('is-active');
    document.querySelector('#btn-choice-edit')?.classList.remove('is-active');
    const badge = document.querySelector('#doc-editor-status-badge');
    if (badge) {
      badge.textContent = 'Original (Unedited)';
      badge.className = 'badge active';
    }
    const sumBadge = document.querySelector('#summary-doc-mode-text');
    if (sumBadge) {
      sumBadge.textContent = 'Original';
      sumBadge.className = 'badge';
    }
    const banner = document.querySelector('#doc-edit-active-banner');
    if (banner) banner.hidden = true;
    notify('Switched to Original document. Printing without edits.');
  }

  function switchToEditedMode() {
    activeDocumentMode = 'edited';
    files = editedFiles;
    document.querySelector('#btn-choice-original')?.classList.remove('is-active');
    document.querySelector('#btn-choice-edit')?.classList.add('is-active');
    const badge = document.querySelector('#doc-editor-status-badge');
    if (badge) {
      badge.textContent = 'Scanned & Enhanced';
      badge.className = 'badge printing';
    }
    const sumBadge = document.querySelector('#summary-doc-mode-text');
    if (sumBadge) {
      sumBadge.textContent = 'Scanned & Enhanced';
      sumBadge.className = 'badge active';
    }
    const banner = document.querySelector('#doc-edit-active-banner');
    if (banner) {
      banner.hidden = false;
      const bannerText = document.querySelector('#doc-edit-active-text');
      if (bannerText && editedFiles[0]) {
        bannerText.textContent = `Scanner enhancements applied (${editedFiles[0].name}).`;
      }
    }
    if (editedFiles.every(isImage)) {
      knownPageCount = editedFiles.length;
      pageTotalKnown = true;
    }
    updateFileMetaDisplay();
    updateInstantPriceDisplay();
    scheduleQuote();
    void rebuildLivePageSources();
    void previewSources(files);
    notify('Document updated with scanner enhancements.');
  }

  async function launchDocumentEditor(initialMode = 'auto', { slot = null } = {}) {
    if (!files.length && !idCardState.frontOrig) return;

    // Case A: ID Card Front or Back editing (never loses the other side!)
    if (studioMode === 'idcard') {
      const targetSlot = slot || (idCardState.frontOrig ? 'front' : 'back');
      const targetFile = targetSlot === 'back'
        ? (idCardState.backEdited || idCardState.backOrig)
        : (idCardState.frontEdited || idCardState.frontOrig);
      if (!targetFile) { notify(`Upload the ${targetSlot} side first.`); return; }
      try {
        const { openDocumentEditor } = await loadCrop();
        const result = await openDocumentEditor({
          file: targetFile,
          initialMode,
          initialRatio: 1.586,
          onPrintOriginal: () => {
            if (targetSlot === 'back') idCardState.backEdited = null;
            else idCardState.frontEdited = null;
            void syncComposedStudioFiles();
          }
        });
        if (result?.action === 'edited' && result.file) {
          if (targetSlot === 'back') idCardState.backEdited = result.file;
          else idCardState.frontEdited = result.file;
          activeDocumentMode = 'edited';
          await syncComposedStudioFiles();
          notify(`ID Card ${targetSlot} updated.`);
        }
      } catch (err) {
        notify(err.message);
      }
      return;
    }

    // Case B: Multi-image tray (Document scan or Photo Collage)
    if (imageItems.length > 0) {
      await editTrayItem(0, initialMode);
      return;
    }

    // Case C: PDF document — preserve ALL pages!
    const origTarget = originalFiles[0];
    if (origTarget && isPdfFile(origTarget)) {
      try {
        notify('Rendering PDF pages for editing...');
        const [{ renderPdfPages, applyQuickTransformToFile, composeMultiPagePdf }, { openDocumentEditor }] = await Promise.all([loadStudio(), loadCrop()]);
        if (!pdfPageItems.length) {
          const rendered = await renderPdfPages(origTarget, { scale: 1.55, maxPages: 40 });
          pdfPageItems = rendered.pages.map((f, idx) => ({
            pageNum: idx + 1,
            origFile: f,
            editedFile: null,
            isEdited: false
          }));
          if (rendered.truncated) notify(`Showing first 40 of ${rendered.totalPages} pages for editing.`);
        }
        const activeIdx = 0;
        const pageObj = pdfPageItems[activeIdx];
        const result = await openDocumentEditor({
          file: pageObj.editedFile || pageObj.origFile,
          pageIndex: activeIdx,
          totalPages: pdfPageItems.length,
          initialMode,
          allowApplyAll: pdfPageItems.length > 1,
          onPrintOriginal: () => switchToOriginalMode()
        });
        if (result?.action === 'edited' && result.file) {
          pageObj.editedFile = result.file;
          pageObj.isEdited = true;
          if (result.meta?.applyAll && (result.meta.filter !== 'original' || result.meta.rotation)) {
            for (let i = 0; i < pdfPageItems.length; i++) {
              if (i === activeIdx) continue;
              const p = pdfPageItems[i];
              p.editedFile = await applyQuickTransformToFile(p.editedFile || p.origFile, {
                rotation: result.meta.rotation,
                filter: result.meta.filter
              });
              p.isEdited = true;
            }
          }
          const packedPdf = await composeMultiPagePdf(
            pdfPageItems.map(p => p.editedFile || p.origFile),
            { fileName: origTarget.name.replace(/\.pdf$/i, '') + '-edited.pdf' }
          );
          editedFiles = [packedPdf];
          knownPageCount = pdfPageItems.length;
          pageTotalKnown = true;
          switchToEditedMode();
        }
      } catch (err) {
        notify('Unable to prepare PDF pages for editing: ' + err.message);
      }
      return;
    }

    // Case D: Single image fallback
    const targetFile = (activeDocumentMode === 'edited' && editedFiles.length) ? editedFiles[0] : originalFiles[0];
    if (!targetFile || !isImage(targetFile)) {
      notify('Office files are converted automatically on the server. Upload a PDF or image to edit visually.');
      return;
    }
    try {
      const { openDocumentEditor } = await loadCrop();
      const result = await openDocumentEditor({
        file: targetFile,
        initialMode,
        onPrintOriginal: () => switchToOriginalMode()
      });
      if (result?.action === 'edited' && result.file) {
        editedFiles = [result.file];
        switchToEditedMode();
      } else if (result?.action === 'original') {
        switchToOriginalMode();
      }
    } catch (err) {
      notify(err.message);
    }
  }

  // Bind Document Editor Mode and Toolbar buttons ONCE (using .onclick for clean single binding & test compatibility)
  const bindClick = (sel, fn) => { const el = document.querySelector(sel); if (el) el.onclick = fn; };
  bindClick('#btn-choice-original', () => switchToOriginalMode());
  bindClick('#btn-choice-edit', () => launchDocumentEditor('auto'));
  bindClick('#chip-doc-autocrop', () => launchDocumentEditor('auto'));
  bindClick('#chip-doc-corners', () => launchDocumentEditor('perspective'));
  bindClick('#chip-doc-enhance', () => launchDocumentEditor('magic'));
  bindClick('#chip-doc-blur', () => launchDocumentEditor('blur'));
  bindClick('#chip-doc-rotate', () => launchDocumentEditor('rotate'));
  bindClick('#chip-doc-filters', () => launchDocumentEditor('filter'));
  bindClick('#btn-revert-original', () => switchToOriginalMode());
  bindClick('#btn-revert-banner', () => switchToOriginalMode());
  bindClick('#btn-adjust-edits', () => launchDocumentEditor('perspective'));
  bindClick('#btn-crop-doc', () => launchDocumentEditor('auto'));
  bindClick('#btn-remove-file', () => clearAllDocuments());
  bindClick('#btn-change-header', () => fileInput.click());

  // Studio mode tabs (Document / ID Card / Collage)
  qsa(document, '.studio-mode-btn').forEach(btn => {
    btn.onclick = async () => {
      const nextMode = btn.dataset.studio;
      if (nextMode === studioMode) return;
      studioMode = nextMode;
      if (studioMode === 'idcard') {
        // Carry over up to 2 uploaded images into Front/Back slots smoothly
        if (!idCardState.frontOrig && imageItems.length) {
          idCardState.frontOrig = imageItems[0].origFile;
          idCardState.frontEdited = imageItems[0].isEdited ? imageItems[0].editedFile : null;
          if (imageItems[1]) {
            idCardState.backOrig = imageItems[1].origFile;
            idCardState.backEdited = imageItems[1].isEdited ? imageItems[1].editedFile : null;
          }
        }
        setRadioValue('layout', 'card');
        setRadioValue('duplex', 'false');
        renderStudioPanels();
        if (idCardState.frontOrig) await syncComposedStudioFiles();
      } else if (studioMode === 'collage') {
        if (!imageItems.length && idCardState.frontOrig) {
          imageItems = [{ id: 'f', origFile: idCardState.frontOrig, editedFile: idCardState.frontEdited, isEdited: Boolean(idCardState.frontEdited) }];
          if (idCardState.backOrig) imageItems.push({ id: 'b', origFile: idCardState.backOrig, editedFile: idCardState.backEdited, isEdited: Boolean(idCardState.backEdited) });
        }
        setRadioValue('layout', 'single');
        renderStudioPanels();
        if (imageItems.length) await syncComposedStudioFiles();
      } else {
        setRadioValue('layout', 'single');
        renderStudioPanels();
        if (imageItems.length) await syncComposedStudioFiles();
      }
      updateSummarySpecs();
    };
  });

  // ID Card Studio Controls
  const handleIdSlotUpload = (side, file) => {
    if (!file || !isImage(file)) { notify('Please choose a JPG or PNG image for the ID card.'); return; }
    if (side === 'front') { idCardState.frontOrig = file; idCardState.frontEdited = null; }
    else { idCardState.backOrig = file; idCardState.backEdited = null; }
    studioMode = 'idcard';
    void syncComposedStudioFiles();
  };
  idFrontInput?.addEventListener('change', e => { if (e.target.files?.[0]) handleIdSlotUpload('front', e.target.files[0]); e.target.value = ''; });
  idBackInput?.addEventListener('change', e => { if (e.target.files?.[0]) handleIdSlotUpload('back', e.target.files[0]); e.target.value = ''; });
  document.querySelector('#btn-id-crop-front')?.addEventListener('click', () => launchDocumentEditor('auto', { slot: 'front' }));
  document.querySelector('#btn-id-crop-back')?.addEventListener('click', () => launchDocumentEditor('auto', { slot: 'back' }));
  document.querySelector('#btn-id-rot-front')?.addEventListener('click', async () => {
    const src = idCardState.frontEdited || idCardState.frontOrig;
    if (!src) return;
    const { applyQuickTransformToFile } = await loadStudio();
    idCardState.frontEdited = await applyQuickTransformToFile(src, { rotation: 90 });
    await syncComposedStudioFiles();
  });
  document.querySelector('#btn-id-rot-back')?.addEventListener('click', async () => {
    const src = idCardState.backEdited || idCardState.backOrig;
    if (!src) return;
    const { applyQuickTransformToFile } = await loadStudio();
    idCardState.backEdited = await applyQuickTransformToFile(src, { rotation: 90 });
    await syncComposedStudioFiles();
  });
  document.querySelector('#btn-id-swap')?.addEventListener('click', () => {
    [idCardState.frontOrig, idCardState.backOrig] = [idCardState.backOrig, idCardState.frontOrig];
    [idCardState.frontEdited, idCardState.backEdited] = [idCardState.backEdited, idCardState.frontEdited];
    void syncComposedStudioFiles();
  });
  qsa(document, '#idcard-arrangement-group .studio-chip').forEach(btn => {
    btn.onclick = () => {
      qsa(document, '#idcard-arrangement-group .studio-chip').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      idCardState.arrangement = btn.dataset.arr;
      void syncComposedStudioFiles();
    };
  });
  qsa(document, '#idcard-repeat-group .studio-chip').forEach(btn => {
    btn.onclick = () => {
      qsa(document, '#idcard-repeat-group .studio-chip').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      idCardState.repeatCount = Number(btn.dataset.rep) || 1;
      void syncComposedStudioFiles();
    };
  });
  document.querySelector('#chk-id-cutguides')?.addEventListener('change', e => {
    idCardState.cutGuides = Boolean(e.target.checked);
    void syncComposedStudioFiles();
  });

  // Collage Studio Controls
  qsa(document, '#collage-persheet-group .studio-chip').forEach(btn => {
    btn.onclick = () => {
      qsa(document, '#collage-persheet-group .studio-chip').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      collageState.perSheet = Number(btn.dataset.per) || 4;
      void syncComposedStudioFiles();
    };
  });
  qsa(document, '#collage-fit-group .studio-chip').forEach(btn => {
    btn.onclick = () => {
      qsa(document, '#collage-fit-group .studio-chip').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      collageState.fit = btn.dataset.fit;
      void syncComposedStudioFiles();
    };
  });
  qsa(document, '#collage-orient-group .studio-chip').forEach(btn => {
    btn.onclick = () => {
      qsa(document, '#collage-orient-group .studio-chip').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      collageState.orientation = btn.dataset.orient;
      void syncComposedStudioFiles();
    };
  });
  document.querySelector('#chk-collage-borders')?.addEventListener('change', e => {
    collageState.showBorders = Boolean(e.target.checked);
    void syncComposedStudioFiles();
  });

  // Incremental Add More Photos / Camera Scan
  let appendTargetMode = false;
  addMoreInput?.addEventListener('change', async e => {
    const added = [...(e.target.files || [])].filter(isImage);
    e.target.value = '';
    if (!added.length) return;
    if (imageItems.length + added.length > 20) {
      notify('Up to 20 photos/pages can be combined per order.');
      return;
    }
    added.forEach(f => imageItems.push({ id: `${Date.now()}-${Math.random()}`, origFile: f, editedFile: null, isEdited: false }));
    await syncComposedStudioFiles();
    notify(`Added ${added.length} page${added.length === 1 ? '' : 's'}.`);
  });
  document.querySelector('#btn-tray-camera')?.addEventListener('click', () => {
    appendTargetMode = true;
    cameraInput?.click();
  });
  cameraInput?.addEventListener('change', event => {
    const picked = [...(event.target.files || [])];
    event.target.value = '';
    if (!picked.length) { appendTargetMode = false; return; }
    if (appendTargetMode || imageItems.length > 0) {
      appendTargetMode = false;
      picked.filter(isImage).forEach(f => imageItems.push({ id: `${Date.now()}-${Math.random()}`, origFile: f, editedFile: null, isEdited: false }));
      void syncComposedStudioFiles();
      return;
    }
    if (typeof DataTransfer !== 'undefined') {
      const transfer = new DataTransfer();
      picked.forEach(file => transfer.items.add(file));
      if (transfer.files.length) { fileInput.files = transfer.files; fileInput.dispatchEvent(new Event('change', { bubbles: true })); }
    } else {
      fileInput.onchange({ target: { files: picked } });
    }
  });

  // Live Sheet Preview Navigation & Tabs
  document.querySelector('#btn-preview-live')?.addEventListener('click', () => {
    activePreviewTab = 'live';
    document.querySelector('#btn-preview-live')?.classList.add('is-active');
    document.querySelector('#btn-preview-source')?.classList.remove('is-active');
    const docPrev = document.querySelector('#document-preview');
    if (docPrev) docPrev.hidden = true;
    void refreshLiveSheetPreview();
  });
  document.querySelector('#btn-preview-source')?.addEventListener('click', () => {
    activePreviewTab = 'original';
    document.querySelector('#btn-preview-source')?.classList.add('is-active');
    document.querySelector('#btn-preview-live')?.classList.remove('is-active');
    const docPrev = document.querySelector('#document-preview');
    if (docPrev) docPrev.hidden = true;
    const wrap = document.querySelector('#live-sheet-wrap');
    if (wrap) wrap.hidden = true;
    const src = document.querySelector('#source-preview');
    if (src) src.hidden = false;
  });
  document.querySelector('#btn-live-prev')?.addEventListener('click', () => {
    if (liveSheetIndex > 0) { liveSheetIndex--; void refreshLiveSheetPreview(); }
  });
  document.querySelector('#btn-live-next')?.addEventListener('click', () => {
    liveSheetIndex++;
    void refreshLiveSheetPreview();
  });

  form.querySelectorAll('input[type=radio]').forEach(radio => {
    radio.addEventListener('change', () => {
      syncOptionCardStyles();
      updateSummarySpecs();
    });
  });

  async function previewSources(selected) {
    const generation = ++sourceRevision;
    localPreviews.forEach(view => view.destroy());
    localPreviews = [];
    const container = document.querySelector('#source-preview');
    container.hidden = false;
    container.replaceChildren();
    const docPreview = document.querySelector('#document-preview');
    if (docPreview) {
      docPreview.replaceChildren();
      docPreview.hidden = true;
    }
    const emptyState = document.querySelector('#preview-empty-state');
    const previewPill = document.querySelector('#preview-pill');
    const previewFooter = document.querySelector('#preview-footer');
    const previewPane = document.querySelector('#document-preview-pane');

    if (selected.length) {
      if (emptyState) emptyState.hidden = true;
      if (previewPane) previewPane.hidden = false;
      if (previewPill) previewPill.textContent = selected.map(f => f.name).join(', ');
      if (previewFooter) previewFooter.hidden = false;
      document.querySelector('#step-1')?.classList.add('complete');
      document.querySelector('#step-1')?.classList.remove('is-active');
      document.querySelector('#step-2')?.classList.add('is-active');
      document.querySelector('#line-1')?.classList.add('is-active');
    } else {
      if (emptyState) emptyState.hidden = false;
      if (previewPane) previewPane.hidden = true;
      if (previewPill) previewPill.textContent = 'No file chosen';
      if (previewFooter) previewFooter.hidden = true;
    }

    const supported = selected.every(file => /\.(pdf|png|jpe?g)$/i.test(file.name));
    document.querySelector('#preview-help').textContent = supported
      ? 'Original document preview. Upload continues in the background. Use “View print layout” to check page selection and layout when ready.'
      : 'Office documents need conversion. A print layout preview will be available when conversion finishes. For a faster preview, choose a PDF.';
    if (!supported) return;
    const { showDocument } = viewerMod;
    await Promise.all(selected.map(async file => {
      const panel = document.createElement('div');
      panel.className = 'preview-item-panel';
      container.append(panel);
      try {
        const type = /\.pdf$/i.test(file.name) ? 'application/pdf' : /\.png$/i.test(file.name) ? 'image/png' : 'image/jpeg';
        const view = await showDocument(panel, file.slice(0, file.size, type), { title: file.name });
        if (generation !== sourceRevision || !container.isConnected) view.destroy();
        else {
          localPreviews.push(view);
          if (view?.numPages) {
            knownPageCount = view.numPages;
            pageTotalKnown = true;
            updateInstantPriceDisplay();
          }
        }
      } catch {
        if (generation === sourceRevision) panel.textContent = 'Local preview unavailable. You can still upload and check the prepared print layout.';
      }
    }));
  }

  retryButton.onclick = () => recalculateQuote();
  previewButton.onclick = async () => {
    const current = quote, generation = revision;
    if (!current || isCalculating) return;
    previewButton.disabled = true;
    const help = document.querySelector('#preview-help');
    help.textContent = 'Loading prepared pages…';
    try {
      const { downloadPdf, showDocument } = await loadViewer();
      const blob = await downloadPdf(`/api/quotes/${current.id}/preview`, current.token);
      if (generation !== revision || !form.isConnected) return;
      preview?.destroy();
      preview = await showDocument(document.querySelector('#document-preview'), blob);
      if (generation !== revision) { preview?.destroy(); return; }
      document.querySelector('#document-preview').hidden = false;
      document.querySelector('#source-preview').hidden = true;
      const liveWrap = document.querySelector('#live-sheet-wrap');
      if (liveWrap) liveWrap.hidden = true;
      help.textContent = 'These are the prepared pages for your selected print options.';
    } catch (error) { if (generation === revision) help.textContent = error.message; }
    finally { if (generation === revision) previewButton.disabled = !quote; }
  };

  function scheduleQuote() {
    if (isOrdering) return;
    revision++;
    quote = null;
    placeBtn.disabled = previewButton.disabled = true;
    preview?.destroy();
    const srcEl = document.querySelector('#source-preview');
    if (srcEl && (!livePageSources.length || activePreviewTab === 'original')) srcEl.hidden = false;
    if (localPreviews.length) document.querySelector('#preview-help').textContent = 'Original document preview. Print options are updating in the background.';
    orderStatusText.textContent = 'Updating options…';
    clearTimeout(calculateTimer);
    calculateTimer = setTimeout(recalculateQuote, 350);
  }

  function updateOrderButton() {
    const online = methodSelect.value === 'online';
    const label = online ? 'Pay with Razorpay' : 'Place print order';
    const amount = quote ? ` · ${money(quote.amount)}` : '';
    placeBtn.innerHTML = `${icon('lock')} <span>${label}${amount} →</span>`;
    document.querySelector('#mobile-place-order').textContent = online ? 'Pay online →' : 'Place order →';
  }

  function updatePaymentHelp() {
    const method = methodSelect.value;
    const onlineAllowed = Boolean(shop.onlinePayments ?? health?.payments);
    document.querySelector('#payment-note').textContent = method === 'online'
      ? health.paymentMode === 'test'
        ? 'Use Razorpay test UPI or card details. No real money is charged; the job queues automatically.'
        : 'Pay instantly via UPI (GPay, PhonePe, Paytm), card or netbanking. Your document starts printing automatically as soon as payment completes.'
      : !onlineAllowed
        ? (!health?.payments
          ? 'Online payments are disabled on this server (enable RAZORPAY_LIVE_ENABLED=true or test keys). Pay cash at the shop counter.'
          : 'Online payment requires an active printer or Browser Auto-Print Station at the shop. Pay cash at the counter right now.')
        : 'Pay cash at the shop counter. Printing starts as soon as the shop confirms payment.';
    updateOrderButton();
  }
  methodSelect.onchange = () => { userChoseMethod = true; updatePaymentHelp(); };
  applyShopCapabilities();

  function readOptions() {
    const data = new FormData(form);
    return {
      color: data.get('color') || 'bw',
      duplex: data.get('duplex') === 'true',
      copies: Math.max(1, Math.min(100, Number(data.get('copies')) || 1)),
      layout: data.get('layout') || 'single',
      range: String(data.get('range') || '').trim()
    };
  }

  function syncPageChoices(total, chosen = { count: null, error: null }) {
    const range = String(form.elements.range?.value ?? '').trim().toLowerCase();
    const current = range === 'all' ? '' : range.replace(/\s+/g, '');
    form.querySelectorAll('.page-chip').forEach(chip => {
      chip.classList[chip.dataset.range === current ? 'add' : 'remove']('is-active');
      const needs = chip.dataset.range === '1-2' || chip.dataset.range === 'even' ? 2 : 1;
      chip.disabled = Boolean(total) && total < needs;
    });
    const hint = document.querySelector('#range-hint');
    if (!hint) return;
    hint.classList[chosen.error ? 'add' : 'remove']('is-error');
    hint.textContent = chosen.error ? chosen.error
      : !total ? 'Choose a document to see its page count.'
      : chosen.count === total ? `Printing all ${total} page${total === 1 ? '' : 's'}.`
      : `Printing ${chosen.count} of ${total} pages.`;
  }
  form.querySelectorAll('.page-chip').forEach(chip => {
    chip.onclick = () => {
      form.elements.range.value = chip.dataset.range;
      form.elements.range.dispatchEvent(new Event('input', { bubbles: true }));
    };
  });

  form.querySelectorAll('[data-copy]').forEach(button => {
    button.onclick = () => {
      const input = form.elements.copies;
      input.value = Math.max(1, Math.min(100, (Number(input.value) || 1) + Number(button.dataset.copy)));
      document.querySelector('#spec-copies').textContent = input.value;
      updateInstantPriceDisplay();
      scheduleQuote();
    };
  });

  form.oninput = () => {
    document.querySelector('#spec-copies').textContent = form.elements.copies?.value || '1';
    updateSummarySpecs();
    scheduleQuote();
  };
  form.onchange = async () => {
    const chosenLayout = form.elements.layout?.value;
    if (chosenLayout === 'card') {
      setRadioValue('duplex', 'false');
      if (files.length && studioMode !== 'idcard' && files.every(isImage)) {
        studioMode = 'idcard';
        idCardState.frontOrig = imageItems[0]?.origFile || files[0];
        idCardState.frontEdited = imageItems[0]?.isEdited ? imageItems[0].editedFile : null;
        idCardState.backOrig = imageItems[1]?.origFile || files[1] || null;
        idCardState.backEdited = imageItems[1]?.isEdited ? imageItems[1].editedFile : null;
        await syncComposedStudioFiles();
        return;
      }
      if (files.length === 1 && isPdfFile(files[0]) && studioMode !== 'idcard') {
        notify('ID Card layout works on images. Switch to ID Card mode above to upload Front & Back photos.');
        setRadioValue('layout', 'single');
      }
    } else if (studioMode === 'idcard' && chosenLayout !== 'card') {
      // User switched away from ID Card to Standard/2-up/4-up
      studioMode = 'document';
      renderStudioPanels();
    }
    updateSummarySpecs();
    scheduleQuote();
  };

  async function readChunkBase64(blob) {
    if (typeof FileReader !== 'undefined') {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result;
          const comma = typeof result === 'string' ? result.indexOf(',') : -1;
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error || new Error('Failed to read chunk.'));
        reader.readAsDataURL(blob);
      });
    }
    const buffer = await blob.arrayBuffer();
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(buffer).toString('base64');
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(binary);
  }

  async function optimizeImageForUpload(file) {
    try {
      if (!file || typeof document === 'undefined' || typeof createImageBitmap !== 'function') return file;
      const type = String(file.type || '').toLowerCase();
      if (!/^image\/(jpeg|jpg|png|webp)$/.test(type) || file.size < 900 * 1024) return file;
      const bitmap = await createImageBitmap(file);
      const maxDim = 2480; // Crisp 300 DPI A4 upper bound
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      if (scale === 1 && type === 'image/jpeg' && file.size < 2.2 * 1024 * 1024) {
        bitmap.close?.();
        return file;
      }
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close?.();
      const outType = type === 'image/png' ? 'image/jpeg' : (type === 'image/webp' ? 'image/jpeg' : type);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, outType, 0.88));
      if (!blob || blob.size >= file.size * 0.92) return file;
      const cleanName = String(file.name || 'photo.jpg').replace(/\.(png|webp)$/i, '.jpg');
      return new File([blob], cleanName, { type: outType });
    } catch {
      return file;
    }
  }

  async function upload(file) {
    const cached = uploadsByFile.get(file);
    if (cached && cached.expires > Date.now()) return cached.value;
    const t0 = performance.now();
    const payloadFile = await optimizeImageForUpload(file);
    const info = await api('/api/uploads', { method: 'POST', body: { slug, name: payloadFile.name, size: payloadFile.size } });
    let nextPart = 0;
    let completedParts = 0;
    const parts = Math.ceil(payloadFile.size / info.chunkSize);
    const badge = document.querySelector('#file-success-badge');

    const updateProgress = () => {
      const pct = Math.min(99, Math.round((completedParts / parts) * 100));
      if (orderStatusText) {
        orderStatusText.textContent = `Uploading document (${pct}%)…`;
        orderStatusText.className = 'badge pending';
      }
      if (badge) {
        badge.className = 'file-uploading-badge';
        badge.innerHTML = `<span class="badge-loading-spinner"></span> Uploading (${pct}%)...`;
      }
    };
    updateProgress();

    const workers = await Promise.allSettled(Array.from({ length: Math.min(3, parts) }, async () => {
      while (nextPart < parts) {
        const part = nextPart++;
        const start = part * info.chunkSize;
        const chunkBlob = payloadFile.slice(start, Math.min(payloadFile.size, start + info.chunkSize));
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            if (typeof Blob !== 'undefined' && chunkBlob instanceof Blob) {
              await api(`/api/uploads/${info.id}/chunks/${part}`, { method: 'PUT', token: info.token, body: chunkBlob });
            } else {
              const base64Data = await readChunkBase64(chunkBlob);
              await api(`/api/uploads/${info.id}/chunks/${part}`, { method: 'PUT', token: info.token, body: { data: base64Data } });
            }
            completedParts++;
            updateProgress();
            break;
          } catch (err) {
            if (attempt >= 3) throw err;
            await new Promise(r => setTimeout(r, attempt * 350));
          }
        }
      }
    }));
    const failed = workers.find(result => result.status === 'rejected');
    if (failed) {
      if (badge) {
        badge.className = 'file-error-badge';
        badge.innerHTML = '<span class="badge-error-icon">✕</span> Upload interrupted';
      }
      throw failed.reason;
    }
    const value = { uploadId: info.id, token: info.token };
    uploadsByFile.set(file, { value, expires: Date.now() + 25 * 60000 });
    if (badge) {
      badge.className = 'file-success-badge';
      badge.innerHTML = '<span class="badge-check-icon">✓</span> File uploaded & verified';
    }
    console.debug(`[Upload] "${file.name}" uploaded in ${(performance.now() - t0).toFixed(0)}ms (${parts} chunks)`);
    return value;
  }

  async function recalculateQuote() {
    if (!files.length || isCalculating || isOrdering) return;
    if (!form.reportValidity()) return;
    const rawSettings = readOptions();
    const effectiveLayout = isUsingComposedPdf() ? 'single' : rawSettings.layout;
    const settings = { ...rawSettings, layout: effectiveLayout };
    // Never send layout='card' to server unless we actually have 2 image files
    if (settings.layout === 'card' && (files.length !== 2 || !files.every(isImage))) {
      settings.layout = 'single';
    }

    const badRange = pageTotalKnown && knownPageCount ? countSelectedPages(settings.range, knownPageCount).error : null;
    if (badRange) {
      quote = null;
      placeBtn.disabled = previewButton.disabled = true;
      orderStatusText.textContent = 'Fix the pages to print';
      orderStatusText.className = 'badge pending';
      document.querySelector('#total-amount').textContent = '—';
      document.querySelector('#price-subnote').textContent = badRange;
      return;
    }
    const generation = revision;
    const selectedFiles = files;
    isCalculating = true;
    clearTimeout(calculateTimer);
    retryButton.hidden = true;
    quote = null;
    placeBtn.disabled = true;
    errorEl.textContent = '';
    orderStatusText.textContent = 'Uploading document…';
    orderStatusText.className = 'badge pending';
    knownPageCount = knownPageCount || quote?.pages || (files.every(isImage) ? files.length : 1);
    updateInstantPriceDisplay();

    try {
      const uploads = [];
      for (const file of selectedFiles) {
        uploads.push(await upload(file));
      }
      if (generation !== revision || !form.isConnected) return;
      orderStatusText.textContent = 'Preparing print file…';
      const requestKey = JSON.stringify({ uploads, settings });
      const artworkKey = JSON.stringify({ uploads, settings: { ...settings, copies: 1, duplex: false } });
      const reusable = preparedQuote?.key === artworkKey && Date.parse(preparedQuote.result.expires) > Date.now();
      let result;
      if (reusable) {
        try { result = await api(`/api/quotes/${preparedQuote.result.id}/reprice`, { method: 'POST', token: preparedQuote.result.token, body: { copies: settings.copies, duplex: settings.duplex } }); }
        catch (error) { if (error.status !== 409) throw error; preparedQuote = null; }
      }
      result ??= pendingPreparation?.key === requestKey ? pendingPreparation.result : await api('/api/quotes', { method: 'POST', body: { slug, files: uploads, options: settings, preferServer: true } });
      if (result.pending) pendingPreparation = { key: requestKey, result };
      result = await waitForQuote(result, api);
      preparedQuote = { key: artworkKey, result };
      pendingPreparation = null;
      if (generation !== revision || !form.isConnected) return;
      quote = result;
      if (!settings.range) { knownPageCount = result.pages; pageTotalKnown = true; }
      document.querySelector('#spec-pages').textContent = String(result.pages);
      document.querySelector('#spec-sheets').textContent = String(result.sheets);
      document.querySelector('#spec-copies').textContent = String(settings.copies);
      document.querySelector('#total-amount').textContent = money(result.amount);
      document.querySelector('#price-subnote').textContent = `${result.pages} page${result.pages === 1 ? '' : 's'} · ${result.sides} side${result.sides === 1 ? '' : 's'} · ${result.sheets} sheet${result.sheets === 1 ? '' : 's'}`;
      orderStatusText.textContent = 'Ready to Print';
      orderStatusText.className = 'badge active';
      document.querySelector('#step-2')?.classList.add('complete');
      document.querySelector('#step-3')?.classList.add('is-active');
      document.querySelector('#line-2')?.classList.add('is-active');
      placeBtn.disabled = false;
      previewButton.disabled = false;
      if (!localPreviews.length) document.querySelector('#preview-help').textContent = 'Your order is ready. Viewing the print layout is optional.';
      updateOrderButton();
      updateFileMetaDisplay(result.pages);
      updateSummarySpecs();
    } catch (err) {
      if (generation !== revision || !form.isConnected) return;
      quote = null;
      if (err.preparationFailed || [400, 404, 409].includes(err.status)) pendingPreparation = null;
      if (!pendingPreparation) files.forEach(file => uploadsByFile.delete(file));
      const badge = document.querySelector('#file-success-badge');
      if (badge) {
        badge.className = 'file-error-badge';
        badge.innerHTML = '<span class="badge-error-icon">✕</span> Upload incomplete';
      }
      retryButton.hidden = false;
      errorEl.textContent = err.message || 'Could not calculate price.';
      orderStatusText.textContent = 'Calculation failed';
      orderStatusText.className = 'badge danger';
      document.querySelector('#total-amount').textContent = '—';
    } finally {
      isCalculating = false;
      if (generation !== revision && form.isConnected) recalculateQuote();
    }
  }

  fileInput.onclick = () => { fileInput.value = ''; };
  fileInput.onchange = async event => {
    if (isOrdering) return;
    const next = [...event.target.files];
    if (!next.length) return;

    const validTypes = health.office ? /\.(pdf|png|jpe?g|docx|pptx|xlsx)$/i : /\.(pdf|png|jpe?g)$/i;
    const isTooBig = next.reduce((sum, f) => sum + f.size, 0) > 20 * 1048576;
    const isBadType = next.some(f => !f.size || !validTypes.test(f.name));
    const hasMixedMulti = next.length > 1 && !next.every(isImage);

    if (next.length > 20 || isTooBig || isBadType || hasMixedMulti) {
      event.target.value = '';
      notify('Choose 1 PDF/Office file or up to 20 JPG/PNG images (20 MB max total).');
      return;
    }

    pdfPageItems = [];
    activeDocumentMode = 'original';

    if (next.every(isImage)) {
      imageItems = next.map((f, i) => ({ id: `${Date.now()}-${i}`, origFile: f, editedFile: null, isEdited: false }));
      if (next.length === 2 && studioMode !== 'collage') {
        studioMode = 'idcard';
        idCardState.frontOrig = next[0]; idCardState.frontEdited = null;
        idCardState.backOrig = next[1]; idCardState.backEdited = null;
        setRadioValue('layout', 'card');
        setRadioValue('duplex', 'false');
        await syncComposedStudioFiles();
        return;
      }
      if (next.length > 2) {
        if (studioMode !== 'document') studioMode = 'collage';
        setRadioValue('layout', 'single');
        await syncComposedStudioFiles();
        return;
      }
      // Single image uploaded
      if (studioMode === 'idcard') {
        idCardState.frontOrig = next[0]; idCardState.frontEdited = null;
        idCardState.backOrig = null; idCardState.backEdited = null;
        await syncComposedStudioFiles();
        return;
      }
      if (studioMode === 'collage') {
        await syncComposedStudioFiles();
        return;
      }
      originalFiles = [...next];
      editedFiles = [...next];
      files = originalFiles;
      knownPageCount = 1;
      pageTotalKnown = true;
      if (form.elements.layout?.value === 'card') setRadioValue('layout', 'single');
    } else {
      // Single PDF or Office document
      imageItems = [];
      studioMode = 'document';
      originalFiles = [...next];
      editedFiles = [...next];
      files = originalFiles;
      if (form.elements.layout?.value === 'card') setRadioValue('layout', 'single');

      if (/\.pdf$/i.test(files[0]?.name || '')) {
        knownPageCount = 1;
        pageTotalKnown = false;
        loadViewer().then(v => v.getDocPageCount(files[0])).then(count => {
          if (count) {
            knownPageCount = count;
            pageTotalKnown = true;
            updateInstantPriceDisplay();
          }
        }).catch(() => {});
      } else {
        knownPageCount = 1;
        pageTotalKnown = false;
      }
    }

    revealUploadedState();
    renderStudioPanels();
    updateFileMetaDisplay();
    updateInstantPriceDisplay();
    scheduleQuote();
    void rebuildLivePageSources();
    void previewSources(files);
  };

  if (dropPanel) {
    ['dragenter', 'dragover'].forEach(name => dropPanel.addEventListener(name, e => {
      e.preventDefault();
      dropPanel.classList.add('is-dragging');
    }));
    ['dragleave', 'drop'].forEach(name => dropPanel.addEventListener(name, e => {
      e.preventDefault();
      dropPanel.classList.remove('is-dragging');
    }));
    dropPanel.addEventListener('drop', e => {
      if (!isOrdering && e.dataTransfer?.files?.length) {
        fileInput.files = e.dataTransfer.files;
        fileInput.dispatchEvent(new Event('change'));
      }
    });
  }

  placeBtn.onclick = async () => {
    if (isOrdering || isCalculating) return;
    if (!quote || Date.parse(quote.expires) <= Date.now()) {
      await recalculateQuote();
      if (!quote) return;
    }
    isOrdering = true;
    form.inert = true;
    methodSelect.disabled = true;
    placeBtn.disabled = true;
    const method = methodSelect.value;
    placeBtn.innerHTML = method === 'online' ? 'Opening Razorpay…' : 'Submitting order…';
    errorEl.textContent = '';

    quote.idempotencyKey ??= (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : 'idemp-' + Date.now() + '-' + Math.random().toString(36).slice(2));

    try {
      const fileName = files.map(f => f.name).join(' + ') || 'document.pdf';
      const result = await api('/api/orders', {
        method: 'POST',
        token: quote.token,
        headers: {
          'Idempotency-Key': quote.idempotencyKey
        },
        body: {
          quoteId: quote.id,
          method,
          fileName,
          ...(method === 'online' ? { preparePayment: true } : {})
        }
      });
      onOrder(result, method);
    } catch (err) {
      let friendlyMessage = err.message || 'Failed to place order.';
      if (err.status === 409 && /quote expired|quote has already been ordered/i.test(friendlyMessage)) {
        friendlyMessage = 'Your quote or preview has expired. Recalculating price for you...';
        setTimeout(() => recalculateQuote(), 1200);
      } else if (err.status === 404) {
        friendlyMessage = 'Upload session expired. Please select and upload your file again.';
      } else if (err.status === 400) {
        friendlyMessage = 'Please review your print settings and try placing the order again.';
      } else if (err.status === 429) {
        friendlyMessage = 'The print shop is busy. Wait a few seconds and try again.';
      }
      errorEl.textContent = friendlyMessage;
      placeBtn.disabled = false;
      updateOrderButton();
      isOrdering = false;
      form.inert = false;
      methodSelect.disabled = false;
    }
  };
}
