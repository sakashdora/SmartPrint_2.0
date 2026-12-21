const PAGES = {
  privacy: {
    title: 'Privacy Policy',
    updated: 'Last updated: December 2026',
    sections: [
      {
        heading: '1. Scope & Data Fiduciary',
        body: 'SmartPrint (operated by AssetMagnets, "we", "us") respects your privacy and handles personal data in accordance with the Information Technology Act, 2000 and India’s Digital Personal Data Protection Act, 2023 (DPDP Act). This policy applies to walk-in print customers, print shop partners, and educational institution users.'
      },
      {
        heading: '2. Information We Collect',
        body: 'For customers: uploaded documents (PDF or images), print settings (page count, color/B&W, duplex, copies), and order/payment transaction identifiers. Customers can print without creating an account. For shop owners & institutions: name, email address, shop location, printer hardware status, bank/UPI payout destination details, and audit/consent timestamps (including Terms acceptance).'
      },
      {
        heading: '3. End-to-End Document Security & Zero-Retention Auto-Deletion',
        body: 'All documents are encrypted in transit via HTTPS/TLS and encrypted at rest using AES-256-GCM. Documents are accessible only to the selected print shop’s authorized print agent for fulfilling your active order. Live document bytes are automatically purged immediately upon confirmed print completion, cancellation, refund, or quote/order expiry.'
      },
      {
        heading: '4. Payment & Payout Data Protection',
        body: 'Online payments (UPI, cards, netbanking) are processed through Razorpay. SmartPrint never stores card numbers, CVV, or UPI PINs. Shop bank account numbers saved for payouts are encrypted at rest using AES-256-GCM and displayed in masked form (last 4 digits) except when authorized administrators verify a payout release.'
      },
      {
        heading: '5. Cookies, Local Storage & Session Security',
        body: 'SmartPrint uses strictly necessary HTTP-only session cookies for authenticated shop owners, institution staff, and administrators, plus local browser storage for your active order receipt token so you can track print status. We do not sell personal data or run third-party advertising trackers.'
      },
      {
        heading: '6. Third-Party Processors',
        body: 'We share only the minimum data required with trusted infrastructure and payment providers—such as Razorpay (for checkout, refunds, and payouts) and cloud database/object storage providers—bound by confidentiality and security obligations.'
      },
      {
        heading: '7. Your Rights (DPDP Act, 2023)',
        body: 'You have the right to access information about your personal data, request correction of inaccurate account or payout details, request erasure of account data (subject to statutory tax/accounting retention for completed financial transactions), and withdraw consent.'
      },
      {
        heading: '8. Retention & Grievance Officer',
        body: 'Uploaded print files follow zero-retention deletion after fulfillment/expiry. Financial ledger, payout, and audit records are retained as required by Indian tax and payment compliance laws. For privacy requests or grievances, contact our Grievance Officer at assetmagnets@gmail.com (response within 48 business hours).'
      }
    ]
  },
  terms: {
    title: 'Terms & Conditions',
    updated: 'Last updated: December 2026',
    sections: [
      {
        heading: '1. Acceptance of Terms',
        body: 'By accessing SmartPrint, uploading a document, or registering a print shop or institution account, you agree to be bound by these Terms & Conditions and our Privacy Policy. Shop owners and organization administrators must explicitly accept these Terms during sign-up before their account can be activated.'
      },
      {
        heading: '2. Platform Service',
        body: 'SmartPrint (operated by AssetMagnets) provides a cloud-to-counter QR printing platform connecting customers with independent print shops and institutional print pools. Print shops are independent service providers responsible for paper, ink, printer maintenance, and physical output.'
      },
      {
        heading: '3. Customer Ordering, Pricing & Payments',
        body: 'All prices are shown in Indian Rupees (INR) before checkout. Standard per-page tariffs start from ₹2/page for Black & White and ₹10/page for Color printing, subject to each partner shop’s configured pricing. Online payments are processed via Razorpay; cash or direct UPI orders are verified by the shop counter.'
      },
      {
        heading: '4. Shop Payouts, 5% Platform Charge & T+2 Settlement',
        body: 'For online payments collected through SmartPrint, a default platform charge of 5% (500 bps) applies to cover payment gateway, infrastructure, and platform services. SmartPrint administrators may update platform fee rules (percentage, fixed, minimum, or maximum charges) at any time via the Admin Panel; updated fee rules apply prospectively to new orders only, while existing orders retain their locked fee snapshot. Completed online orders become eligible for shop payout requests after a T+2 business-day settlement hold (Monday–Friday, configurable by platform administration) following physical print confirmation, protecting against payment reversals and disputes.'
      },
      {
        heading: '5. Refunds, Cancellations & Chargebacks',
        body: 'Customers are entitled to refunds for unfulfilled, failed, or duplicate-charged print jobs per our Refund & Cancellation Policy. Any disputed, reversed, or refunded order is excluded from shop payout eligibility, or offset against future settlements.'
      },
      {
        heading: '6. Acceptable Use & Copyright Responsibility',
        body: 'You represent that you own or have legal permission to print every document you upload. Uploading or printing unlawful, infringing, defamatory, or malicious content is strictly prohibited. SmartPrint and partner shops may reject or cancel any non-compliant job.'
      },
      {
        heading: '7. Shop Partner Obligations',
        body: 'Partner shops must keep their Windows Print Agent/Station online during business hours, maintain accurate printer capability settings (color/duplex), verify physical print output honestly, and provide accurate bank or UPI payout details.'
      },
      {
        heading: '8. Limitation of Liability & Indemnity',
        body: 'To the maximum extent permitted by law, SmartPrint is not liable for indirect, incidental, or consequential damages, printer hardware failures at partner shops, or internet outages. Total platform liability for any claim is limited to the order amount or platform fee paid for the affected transaction.'
      },
      {
        heading: '9. Suspension, Amendments & Governing Law',
        body: 'SmartPrint may suspend accounts involved in fraud, policy violations, or unresolved disputes. We may update these Terms periodically with updated effective dates. These Terms are governed by the laws of India, and disputes are subject to the exclusive jurisdiction of Indian courts.'
      },
      {
        heading: '10. Contact',
        body: 'Questions regarding these Terms, shop payouts, or platform fees may be sent to assetmagnets@gmail.com.'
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
