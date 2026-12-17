const PAGES = {
  privacy: {
    title: 'Privacy Policy',
    updated: 'Last updated: December 2026',
    sections: [
      {
        heading: '1. Information We Collect',
        body: 'SmartPrint (operated by AssetMagnets) collects only the information needed to fulfill your print order: your uploaded print documents (PDF or image files), print configuration (pages, copies, color, duplex), and order/payment reference details. Shop owners and partners provide business and bank payout details for settlement.'
      },
      {
        heading: '2. Document Security & Auto-Deletion',
        body: 'All uploaded files are encrypted in transit via HTTPS/TLS and encrypted at rest using AES-256-GCM. Documents are accessible only to the selected print shop for fulfilling your active order and are automatically purged after printing completes or when the order expires.'
      },
      {
        heading: '3. Payments & Third-Party Processing',
        body: 'Online payments (UPI, cards, netbanking) are processed securely through Razorpay. SmartPrint does not store your card numbers, CVV, or UPI PINs.'
      },
      {
        heading: '4. Contact & Data Requests',
        body: 'For privacy questions or data deletion inquiries, contact us at assetmagnets@gmail.com.'
      }
    ]
  },
  terms: {
    title: 'Terms & Conditions',
    updated: 'Last updated: December 2026',
    sections: [
      {
        heading: '1. Service Overview',
        body: 'SmartPrint (operated by AssetMagnets) provides a cloud-to-counter document printing platform connecting customers with participating local print shops. Users upload documents, review page counts and INR pricing, and authorize printing at the chosen shop.'
      },
      {
        heading: '2. Pricing & Payments',
        body: 'All prices are displayed in Indian Rupees (INR) prior to payment confirmation. Standard per-page rates start from ₹2/page for Black & White and ₹10/page for Color printing, subject to each partner shop’s configured tariff.'
      },
      {
        heading: '3. Acceptable Use',
        body: 'You are solely responsible for the legality and copyright permissions of the documents you upload and print. SmartPrint and partner shops reserve the right to reject unlawful or prohibited content.'
      },
      {
        heading: '4. Governing Law',
        body: 'These terms are governed by the laws of India. Any disputes are subject to the jurisdiction of Indian courts.'
      }
    ]
  },
  'refund-policy': {
    title: 'Refund & Cancellation Policy',
    updated: 'Last updated: December 2026',
    sections: [
      {
        heading: '1. Order Cancellation',
        body: 'Because print jobs begin processing automatically once online payment is confirmed, orders cannot be cancelled after printing has started at the shop counter.'
      },
      {
        heading: '2. Eligibility for Full Refund',
        body: 'You are eligible for a full refund if: (a) a print job fails due to a printer or system error and is not fulfilled by the shop, (b) your payment was deducted more than once for the same order, or (c) an online payment is reversed before printing starts.'
      },
      {
        heading: '3. Refund Processing Timeline',
        body: 'Approved refunds are initiated back to your original payment method via Razorpay and typically reflect within 5–7 business days depending on your bank or UPI provider.'
      },
      {
        heading: '4. How to Request Help',
        body: 'Keep your Order ID from the Track Order page and email assetmagnets@gmail.com or contact the print shop counter directly for immediate assistance.'
      }
    ]
  },
  contact: {
    title: 'Contact Us',
    updated: 'SmartPrint Support · Operated by AssetMagnets',
    sections: [
      {
        heading: 'Business & Platform Operator',
        body: 'AssetMagnets (SmartPrint Self-Service Cloud Printing Platform)'
      },
      {
        heading: 'Customer & Shop Partner Support',
        body: 'Email: assetmagnets@gmail.com · Support Hours: Monday to Saturday, 9:00 AM – 8:00 PM IST.'
      },
      {
        heading: 'Order & Payment Help',
        body: 'To check an active print job or payment status, open the Track Order tab with your Order ID, or write to assetmagnets@gmail.com with your Order ID and payment reference.'
      }
    ]
  }
};

export function renderLegalPage(key, { mount, escape }) {
  const page = PAGES[key] || PAGES.privacy;
  mount(`
    <main class="home-main" style="padding:36px 16px 56px;">
      <div class="home-container" style="max-width:820px;margin:0 auto;">
        <div class="why-choose-card" style="padding:28px 28px 32px;">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:18px;">
            <a href="/" style="font-weight:600;text-decoration:none;">&larr; Back to SmartPrint</a>
            <span class="muted" style="font-size:0.9rem;">${escape(page.updated)}</span>
          </div>
          <h1 style="margin:0 0 20px;font-size:1.75rem;">${escape(page.title)}</h1>
          <div style="display:grid;gap:18px;">
            ${page.sections.map(s => `
              <section>
                <h2 style="margin:0 0 6px;font-size:1.08rem;">${escape(s.heading)}</h2>
                <p class="muted" style="margin:0;line-height:1.6;">${escape(s.body)}</p>
              </section>
            `).join('')}
          </div>
          <hr style="margin:24px 0 18px;border:0;border-top:1px solid var(--border, #e2e8f0);">
          <nav aria-label="Legal and support" style="display:flex;flex-wrap:wrap;gap:12px 18px;font-size:0.92rem;">
            <a href="/">Home &amp; Pricing</a>
            <a href="/contact">Contact Us</a>
            <a href="/privacy">Privacy Policy</a>
            <a href="/terms">Terms &amp; Conditions</a>
            <a href="/refund-policy">Refund &amp; Cancellation Policy</a>
          </nav>
        </div>
      </div>
    </main>
  `);
}
