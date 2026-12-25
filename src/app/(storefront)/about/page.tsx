import React from "react";
import Link from "next/link";
import { Metadata } from "next";
import {
  ChevronRight,
  Sparkles,
  ShieldCheck,
  Heart,
  Crown,
  ArrowRight,
  Truck,
} from "lucide-react";

export const metadata: Metadata = {
  title: "The NIYAT Heritage | Luxury Botanical Skincare",
  description:
    "Discover the story behind NIYAT — royal apothecary skincare crafted with 24K nano-gold, Kashmiri saffron, and dermatologist-tested clinical actives.",
};

export default function AboutPage() {
  const values = [
    {
      icon: Sparkles,
      title: "Pure Intention (Niyat)",
      desc: "Every formulation begins with honest ingredients, transparent labeling, and measurable skin luminosity.",
    },
    {
      icon: Crown,
      title: "Royal Botanicals + Actives",
      desc: "We unite heritage ingredients like Kashmiri saffron and 24K gold with modern dermatological bio-actives.",
    },
    {
      icon: ShieldCheck,
      title: "Dermatologist Tested",
      desc: "Crafted for Indian and warm climates — lightweight, non-comedogenic, and free from harsh parabens.",
    },
    {
      icon: Heart,
      title: "Halal & Cruelty-Free",
      desc: "100% ethically formulated without animal testing, honoring both skin health and mindful beauty.",
    },
  ];

  return (
    <div className="w-full bg-[#FCFAF6] text-[#0A261D] min-h-screen py-8 sm:py-14">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
        {/* Breadcrumb */}
        <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-stone-500">
          <Link href="/" className="hover:text-[#B38728] transition-colors">
            Home
          </Link>
          <ChevronRight className="w-3.5 h-3.5 text-stone-400" />
          <span className="text-[#0A261D] font-semibold">The NIYAT Heritage</span>
        </nav>

        {/* Hero Banner */}
        <div className="bg-gradient-to-br from-[#061B14] via-[#0A261D] to-[#04110C] rounded-2xl sm:rounded-3xl p-8 sm:p-14 text-white border border-[#D4AF37]/45 shadow-[0_16px_40px_rgba(6,27,20,0.35)] relative overflow-hidden">
          <div className="absolute top-0 right-0 w-96 h-96 bg-[radial-gradient(circle,rgba(212,175,55,0.16),transparent_70%)] pointer-events-none" />
          <div className="relative z-10 max-w-2xl space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/40">
              <Sparkles className="w-3.5 h-3.5 text-[#D4AF37]" />
              <span className="text-[10px] sm:text-xs font-semibold tracking-[0.2em] text-[#FCF6BA] uppercase">
                Our Story &amp; Philosophy
              </span>
            </div>
            <h1 className="font-serif text-3xl sm:text-5xl font-bold tracking-tight text-white">
              The NIYAT Heritage
            </h1>
            <p className="text-base sm:text-lg text-[#FCF6BA] font-serif" dir="rtl" lang="ar">
              « نِيَّة » — سرّ الإشراقة الملكية والجمال الخالد
            </p>
            <p className="text-sm sm:text-base text-[#FCF6BA]/85 font-light leading-relaxed">
              Born from the belief that daily skincare should feel like a royal ritual, NIYAT brings
              together time-honored Middle Eastern &amp; Indian apothecary traditions with modern
              clinical science.
            </p>
          </div>
        </div>

        {/* Pillars */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {values.map((v, idx) => {
            const Icon = v.icon;
            return (
              <div key={idx} className="bg-white rounded-2xl p-6 border border-[#D4AF37]/25 shadow-xs">
                <div className="w-10 h-10 rounded-full bg-[#D4AF37]/15 border border-[#D4AF37]/30 flex items-center justify-center text-[#B38728] mb-3.5">
                  <Icon className="w-5 h-5" />
                </div>
                <h2 className="font-serif font-bold text-base text-[#0A261D] mb-1.5">{v.title}</h2>
                <p className="text-xs text-stone-600 leading-relaxed">{v.desc}</p>
              </div>
            );
          })}
        </div>

        {/* Narrative Card */}
        <div className="bg-white rounded-2xl sm:rounded-3xl border border-[#D4AF37]/25 p-6 sm:p-12 shadow-[0_4px_24px_rgba(10,38,29,0.04)] space-y-6 text-sm text-stone-700 leading-relaxed">
          <h2 className="font-serif text-2xl font-bold text-[#0A261D]">
            Crafted for Luminous, Healthy Skin
          </h2>
          <p>
            The word <strong>NIYAT</strong> means pure intention. We created NIYAT Enterprise to deliver
            authentic, high-efficacy skincare essentials—purifying face washes, brightening creams,
            concentrated 24K radiance serums, daily sun protection, and velvet body elixirs—without
            compromising on ingredient purity or skin safety.
          </p>
          <p>
            Every parcel is packed fresh at our fulfilment center in Goalpara, Assam and shipped
            nationwide with real-time courier tracking so you experience luxury from the moment you
            order to the first drop on your skin.
          </p>

          <div className="pt-4 flex flex-wrap items-center gap-3">
            <Link
              href="/shop"
              className="inline-flex items-center gap-2 px-6 py-3 rounded-full bg-[#0A261D] text-white text-xs font-semibold uppercase tracking-wider hover:bg-[#153D32] transition-all shadow-sm"
            >
              <span>Explore The Collection</span>
              <ArrowRight className="w-3.5 h-3.5 text-[#D4AF37]" />
            </Link>
            <Link
              href="/track-order"
              className="inline-flex items-center gap-2 px-6 py-3 rounded-full border border-[#D4AF37]/40 text-[#0A261D] text-xs font-semibold uppercase tracking-wider hover:bg-[#D4AF37]/10 transition-all"
            >
              <Truck className="w-3.5 h-3.5 text-[#B38728]" />
              <span>Track Your Order</span>
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
