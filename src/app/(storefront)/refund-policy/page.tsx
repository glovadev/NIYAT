import React from "react";
import Link from "next/link";
import { Metadata } from "next";
import {
  ChevronRight,
  Sparkles,
  RotateCcw,
  ShieldCheck,
  Clock,
  CheckCircle2,
  XCircle,
} from "lucide-react";

export const metadata: Metadata = {
  title: "Refund, Return & Cancellation Policy | NIYAT Luxury Skincare",
  description:
    "Order cancellation, 7-day damaged/incorrect item replacement guarantee, and Razorpay refund timelines for NIYAT Skincare.",
};

export default function RefundPolicyPage() {
  const lastUpdated = "December 2026";

  const pillars = [
    {
      icon: RotateCcw,
      title: "Pre-Dispatch Cancel",
      desc: "Request order cancellation directly from My Account → Orders before shipment dispatch.",
    },
    {
      icon: CheckCircle2,
      title: "7-Day Issue Window",
      desc: "Report damaged, leaked, expired, or wrong items within 7 days of delivery for quick resolution.",
    },
    {
      icon: Clock,
      title: "5–7 Day Refunds",
      desc: "Approved refunds are credited back to your original Razorpay payment method within 5–7 business days.",
    },
    {
      icon: ShieldCheck,
      title: "Hygiene First",
      desc: "For customer safety, opened or used skincare products cannot be returned unless defective.",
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
          <span className="text-[#0A261D] font-semibold">Refund &amp; Cancellation Policy</span>
        </nav>

        {/* Hero Header */}
        <div className="bg-gradient-to-br from-[#061B14] via-[#0A261D] to-[#04110C] rounded-2xl sm:rounded-3xl p-6 sm:p-12 text-white border border-[#D4AF37]/45 shadow-[0_16px_40px_rgba(6,27,20,0.35)] relative overflow-hidden mb-10 sm:mb-14">
          <div className="absolute top-0 right-0 w-80 h-80 bg-[radial-gradient(circle,rgba(212,175,55,0.15),transparent_70%)] pointer-events-none" />
          <div className="relative z-10 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/40 mb-3.5">
              <Sparkles className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span className="text-[10px] sm:text-xs font-semibold tracking-[0.2em] text-[#FCF6BA] uppercase">
                White-Glove Guarantee
              </span>
            </div>
            <h1 className="font-serif text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-white mb-4">
              Refund, Return &amp; Cancellation Policy
            </h1>
            <p className="text-sm sm:text-base text-[#FCF6BA]/85 font-light leading-relaxed mb-6">
              Your satisfaction and product hygiene are equally sacred to us. Here is our clear,
              customer-first process for cancellations, replacements, and refunds.
            </p>
            <div className="flex items-center gap-2 text-xs text-white/60">
              <ShieldCheck className="w-4 h-4 text-[#D4AF37]" />
              <span>Last Updated: {lastUpdated} • NIYAT Enterprise</span>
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
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">1. Order Cancellation</h2>
            <p>
              You may request cancellation of an order anytime <strong>before it is dispatched</strong>{" "}
              by visiting{" "}
              <Link href="/account/orders" className="text-[#0A261D] font-semibold underline hover:text-[#B38728]">
                My Account → Orders
              </Link>
              . Once a shipment has been handed over to the courier (AWB picked up / In Transit), it can
              no longer be cancelled before delivery.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">2. Eligible Returns &amp; Replacements (7 Days)</h2>
            <p>We gladly offer a free replacement or full refund within <strong>7 days of delivery</strong> if:</p>
            <ul className="list-disc pl-5 space-y-1.5">
              <li>You received a physically damaged, broken, or leaking product in transit.</li>
              <li>You received the wrong item, missing quantity, or an expired batch.</li>
              <li>The item is unopened, unused, and in its original sealed packaging with intact batch labels.</li>
            </ul>
            <p className="text-xs text-stone-500">
              Please share your Order ID along with clear photos or an unboxing video showing the shipping
              label and product issue within 48 hours of delivery for faster verification.
            </p>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">3. Non-Returnable Items</h2>
            <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-1.5 text-xs">
              <p className="font-semibold text-[#0A261D] flex items-center gap-1.5">
                <XCircle className="w-4 h-4 text-rose-600" /> Due to strict personal care hygiene standards:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-stone-600">
                <li>Opened, used, or unsealed skincare products cannot be returned unless defective.</li>
                <li>Products returned without original outer box, tamper seal, or invoice.</li>
                <li>Requests raised more than 7 days after confirmed delivery date.</li>
              </ul>
            </div>
          </section>

          <section className="space-y-2.5">
            <h2 className="font-serif text-xl font-bold text-[#0A261D]">4. Refund Timelines &amp; Method</h2>
            <ul className="list-disc pl-5 space-y-1.5">
              <li><strong>Prepaid Orders (Razorpay — UPI / Cards / NetBanking):</strong> Approved refunds are initiated within 48 hours and reflected in your original payment source within <strong>5–7 business days</strong> depending on your bank.</li>
              <li><strong>Cash on Delivery (COD) Orders:</strong> Approved refunds are transferred via UPI or NEFT/IMPS to your verified bank account within <strong>5–7 business days</strong> of return verification.</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
