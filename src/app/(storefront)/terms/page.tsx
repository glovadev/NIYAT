import React from "react";
import Link from "next/link";
import { Metadata } from "next";
import {
  ChevronRight,
  Sparkles,
  Scale,
  ShieldCheck,
  CreditCard,
  FileText,
  Globe2,
  AlertCircle,
} from "lucide-react";

export const metadata: Metadata = {
  title: "Terms & Conditions | NIYAT Luxury Skincare",
  description:
    "Terms of service governing purchases, payments, deliveries, and website use on NIYAT Skincare (niyatuae.com).",
};

export default function TermsPage() {
  const lastUpdated = "December 2026";

  const highlights = [
    {
      icon: Scale,
      title: "Transparent Pricing",
      desc: "All listed prices are in Indian Rupees (INR) and inclusive of applicable 18% GST.",
    },
    {
      icon: CreditCard,
      title: "Secure Payments",
      desc: "Prepaid orders are processed securely through Razorpay; Cash on Delivery (COD) is available on eligible PIN codes.",
    },
    {
      icon: ShieldCheck,
      title: "Authentic Formulations",
      desc: "Every order is dispatched directly by NIYAT Enterprise with tamper-evident packaging.",
    },
    {
      icon: FileText,
      title: "Fair Resolution",
      desc: "Clear cancellation, replacement, and grievance redressal timelines under Indian consumer law.",
    },
  ];

  return (
    <div className="w-full bg-[#FCFAF6] text-[#0A261D] min-h-screen py-8 sm:py-14">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8">
        {/* Breadcrumb */}
        <nav aria-label="Breadcrumb" className="mb-6 flex items-center gap-2 text-xs text-stone-500">
          <Link href="/" className="hover:text-[#B38728] transition-colors">
            Home
          </Link>
          <ChevronRight className="w-3.5 h-3.5 text-stone-400" />
          <span className="text-[#0A261D] font-semibold">Terms &amp; Conditions</span>
        </nav>

        {/* Hero Header */}
        <div className="bg-gradient-to-br from-[#061B14] via-[#0A261D] to-[#04110C] rounded-2xl sm:rounded-3xl p-6 sm:p-12 text-white border border-[#D4AF37]/45 shadow-[0_16px_40px_rgba(6,27,20,0.35)] relative overflow-hidden mb-10 sm:mb-14">
          <div className="absolute top-0 right-0 w-80 h-80 bg-[radial-gradient(circle,rgba(212,175,55,0.15),transparent_70%)] pointer-events-none" />
          <div className="relative z-10 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/40 mb-3.5">
              <Sparkles className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span className="text-[10px] sm:text-xs font-semibold tracking-[0.2em] text-[#FCF6BA] uppercase">
                Terms of Privilege
              </span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-white mb-4">
              Terms &amp; Conditions
            </h1>
            <p className="text-sm sm:text-base text-[#FCF6BA]/85 font-light leading-relaxed mb-6">
              Please read these terms carefully before accessing or placing an order on niyatuae.com.
              By browsing or purchasing from NIYAT, you agree to be bound by these Terms &amp; Conditions.
            </p>
            <div className="flex flex-wrap items-center gap-4 text-xs text-white/60">
              <span className="flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#D4AF37]" />
                Last Updated: {lastUpdated}
              </span>
              <span>•</span>
              <span className="flex items-center gap-1.5">
                <Globe2 className="w-4 h-4 text-[#D4AF37]" />
                Operated by NIYAT Enterprise (India)
              </span>
            </div>
          </div>
        </div>

        {/* Highlights */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-12">
          {highlights.map((item, idx) => {
            const Icon = item.icon;
            return (
              <div
                key={idx}
                className="bg-white rounded-2xl p-5 border border-[#D4AF37]/25 shadow-xs"
              >
                <div className="w-10 h-10 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/30 flex items-center justify-center text-[#B38728] mb-3.5">
                  <Icon className="w-5 h-5" />
                </div>
                <h2 className="font-serif font-bold text-sm text-[#0A261D] mb-1">{item.title}</h2>
                <p className="text-xs text-stone-600 leading-relaxed">{item.desc}</p>
              </div>
            );
          })}
        </div>

        {/* Body */}
        <div className="bg-white rounded-2xl sm:rounded-3xl border border-[#D4AF37]/25 p-6 sm:p-12 shadow-[0_4px_24px_rgba(10,38,29,0.04)] space-y-8 text-sm text-stone-700 leading-relaxed">
          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">1. Eligibility &amp; Account Responsibility</h2>
            <p>
              To place an order on NIYAT, you must be at least 18 years of age (or using the platform under
              parental supervision) and sign in with a valid customer account. You are responsible for
              maintaining the confidentiality of your account credentials and providing accurate shipping
              and mobile contact details so couriers can complete delivery.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">2. Product Information &amp; Skincare Disclaimer</h2>
            <p>
              We take every care to display product ingredients, usage instructions, net quantities, and
              pricing accurately. Skincare results vary by individual skin type; we recommend performing a
              patch test before full application and discontinuing use if irritation occurs. Our products
              are cosmetic formulations and are not intended to diagnose, treat, cure, or prevent medical
              conditions.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">3. Pricing, Taxes &amp; Payments</h2>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>All prices are listed in Indian Rupees (INR) and include applicable GST (18% inclusive).</li>
              <li>Prepaid payments are processed through PCI-DSS compliant Razorpay payment gateways (UPI, Cards, NetBanking, Wallets).</li>
              <li>Cash on Delivery (COD) orders are confirmed subject to courier serviceability and verification.</li>
              <li>NIYAT reserves the right to cancel orders in the event of pricing errors, suspected fraud, or stock unavailability, with a full refund for any prepaid amount.</li>
            </ul>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">4. Shipping, Cancellation &amp; Returns</h2>
            <p>
              Dispatch timelines, shipping charges, and delivery conditions are governed by our{" "}
              <Link href="/shipping-policy" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                Shipping Policy
              </Link>
              . Cancellations, replacements, and refund timelines are governed by our{" "}
              <Link href="/refund-policy" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                Refund &amp; Cancellation Policy
              </Link>
              .
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">5. Intellectual Property</h2>
            <p>
              All trademarks, brand logos, product photography, descriptions, and visual designs on
              niyatuae.com are the exclusive property of NIYAT Enterprise. Unauthorized reproduction,
              resale, or commercial scraping is strictly prohibited.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">6. Governing Law &amp; Grievance Redressal</h2>
            <p>
              These Terms &amp; Conditions are governed by the laws of India. Any disputes shall be subject
              to the exclusive jurisdiction of the courts of Goalpara, Assam, India. For support or
              grievances, please contact NIYAT Customer Care via your account portal or our official
              support email listed in the website footer.
            </p>
          </section>

          <div className="p-4 rounded-xl bg-amber-50/70 border border-[#D4AF37]/30 text-xs text-stone-700 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-[#B38728] shrink-0 mt-0.5" />
            <span>
              We may update these Terms periodically to reflect legal or operational changes. Continued use
              of the site after updates constitutes acceptance of the revised terms.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
