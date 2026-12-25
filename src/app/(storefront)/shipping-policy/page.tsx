import React from "react";
import Link from "next/link";
import { Metadata } from "next";
import {
  ChevronRight,
  Sparkles,
  Truck,
  Clock,
  MapPin,
  PackageCheck,
  ShieldCheck,
} from "lucide-react";

export const metadata: Metadata = {
  title: "Shipping & Delivery Policy | NIYAT Luxury Skincare",
  description:
    "Pan-India dispatch timelines, complimentary shipping threshold, Shiprocket courier partners, and live order tracking details for NIYAT Skincare.",
};

export default function ShippingPolicyPage() {
  const lastUpdated = "December 2026";

  const pillars = [
    {
      icon: Clock,
      title: "24–48 Hr Dispatch",
      desc: "Confirmed orders are packed and handed over to our courier partners within 1–2 business days.",
    },
    {
      icon: Truck,
      title: "3–7 Business Days",
      desc: "Pan-India doorstep delivery through verified partners including Delhivery, Blue Dart, and Xpressbees.",
    },
    {
      icon: PackageCheck,
      title: "Free Above ₹999",
      desc: "Complimentary shipping on prepaid & COD orders above ₹999 (standard ₹99 below threshold).",
    },
    {
      icon: MapPin,
      title: "Live AWB Tracking",
      desc: "Track every milestone from shipment creation to doorstep delivery directly on our website.",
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
          <span className="text-[#0A261D] font-semibold">Shipping Policy</span>
        </nav>

        {/* Hero Header */}
        <div className="bg-gradient-to-br from-[#061B14] via-[#0A261D] to-[#04110C] rounded-2xl sm:rounded-3xl p-6 sm:p-12 text-white border border-[#D4AF37]/45 shadow-[0_16px_40px_rgba(6,27,20,0.35)] relative overflow-hidden mb-10 sm:mb-14">
          <div className="absolute top-0 right-0 w-80 h-80 bg-[radial-gradient(circle,rgba(212,175,55,0.15),transparent_70%)] pointer-events-none" />
          <div className="relative z-10 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/40 mb-3.5">
              <Sparkles className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span className="text-[10px] sm:text-xs font-semibold tracking-[0.2em] text-[#FCF6BA] uppercase">
                White-Glove Dispatch
              </span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-white mb-4">
              Shipping &amp; Delivery Policy
            </h1>
            <p className="text-sm sm:text-base text-[#FCF6BA]/85 font-light leading-relaxed mb-6">
              Every NIYAT formulation is sealed in protective packaging and dispatched from our
              fulfilment hub in Assam via trusted national courier partners.
            </p>
            <div className="flex items-center gap-2 text-xs text-white/60">
              <ShieldCheck className="w-4 h-4 text-[#D4AF37]" />
              <span>Last Updated: {lastUpdated} • Pan-India Serviceable PIN Codes</span>
            </div>
          </div>
        </div>

        {/* Pillars */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-12">
          {pillars.map((p, idx) => {
            const Icon = p.icon;
            return (
              <div key={idx} className="bg-white rounded-2xl p-5 border border-[#D4AF37]/25 shadow-xs">
                <div className="w-10 h-10 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/30 flex items-center justify-center text-[#B38728] mb-3.5">
                  <Icon className="w-5 h-5" />
                </div>
                <h2 className="font-serif font-bold text-sm text-[#0A261D] mb-1">{p.title}</h2>
                <p className="text-xs text-stone-600 leading-relaxed">{p.desc}</p>
              </div>
            );
          })}
        </div>

        {/* Body */}
        <div className="bg-white rounded-2xl sm:rounded-3xl border border-[#D4AF37]/25 p-6 sm:p-12 shadow-[0_4px_24px_rgba(10,38,29,0.04)] space-y-8 text-sm text-stone-700 leading-relaxed">
          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">1. Order Processing &amp; Dispatch</h2>
            <p>
              Orders placed Monday through Saturday are processed and dispatched within{" "}
              <strong>24 to 48 business hours</strong> (excluding Sundays and national/public holidays).
              Prepaid orders are prioritized immediately after payment confirmation.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">2. Shipping Charges</h2>
            <ul className="list-disc pl-5 space-y-1.5">
              <li><strong>Orders ₹999 and above:</strong> Complimentary Free Shipping across India.</li>
              <li><strong>Orders below ₹999:</strong> Standard flat shipping fee of ₹99 (unless a promotional Free Delivery offer is active at checkout).</li>
              <li>Applicable shipping fees are always displayed transparently before payment confirmation.</li>
            </ul>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">3. Estimated Delivery Timelines</h2>
            <ul className="list-disc pl-5 space-y-1.5">
              <li><strong>Assam &amp; North-East India:</strong> 2–5 business days after dispatch.</li>
              <li><strong>Metro Cities (Delhi, Mumbai, Bengaluru, Kolkata, Chennai, Hyderabad):</strong> 3–6 business days after dispatch.</li>
              <li><strong>Rest of India &amp; Remote PIN Codes:</strong> 5–8 business days after dispatch.</li>
            </ul>
            <p className="text-xs text-stone-500">
              Delivery timelines are estimates and may occasionally be affected by weather conditions,
              regional holidays, or courier hub congestion.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">4. Real-Time Shipment Tracking</h2>
            <p>
              Once your courier partner and Air Waybill (AWB) number are assigned, you can track your
              parcel live anytime on our{" "}
              <Link href="/track-order" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                Track Order
              </Link>{" "}
              page or inside{" "}
              <Link href="/account/orders" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                My Account → Orders
              </Link>
              .
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">5. Failed Delivery Attempts &amp; Damaged Parcels</h2>
            <p>
              Couriers typically make up to 3 delivery attempts. Please ensure your shipping address and
              mobile number are accurate and reachable. If a parcel arrives visibly tampered with or
              damaged, please decline delivery or record an unboxing video and contact us within 48 hours
              under our{" "}
              <Link href="/refund-policy" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                Refund &amp; Replacement Policy
              </Link>
              .
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
