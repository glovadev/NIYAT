"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import Image from "next/image";
import { useRouter, usePathname } from "next/navigation";
import { useCart } from "@/lib/cart/cart-context";
import { useWishlist } from "@/lib/wishlist/wishlist-context";
import { useAuth } from "@/lib/auth/auth-context";
import { AuthModal } from "@/components/auth/AuthModal";
import { AnnouncementBar } from "./AnnouncementBar";
import {
  ShoppingBag,
  User,
  Heart,
  Menu,
  X,
  ChevronRight,
  PackageCheck,
} from "lucide-react";

import { SearchAutocomplete } from "./SearchAutocomplete";

export function Navbar() {
  const router = useRouter();
  const pathname = usePathname();
  const { totalCount, setIsCartOpen } = useCart();
  const { wishlistCount } = useWishlist();
  const { user, profile } = useAuth();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [topBanner, setTopBanner] = useState<{
    enabled: boolean;
    text: string;
    link?: string;
    badge?: string;
  } | null>(null);

  useEffect(() => {
    let isMounted = true;
    fetch("/api/site-settings/public")
      .then((r) => r.json())
      .then((res) => {
        if (!isMounted || !res.success || !res.data) return;
        const notice = res.data.activeNotice;
        const siteAnnounce = res.data.announcementBar;
        if (notice && notice.showOnTopBar) {
          setTopBanner({
            enabled: true,
            text: notice.message || notice.title,
            link: notice.id ? `/notices/${notice.id}` : "/notices",
            badge: notice.badge,
          });
        } else if (siteAnnounce && siteAnnounce.enabled) {
          setTopBanner({
            enabled: true,
            text: siteAnnounce.text,
            link: siteAnnounce.link || "/shop",
          });
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, []);

  const isHomeActive = pathname === "/";
  const isShopActive = pathname.startsWith("/shop") || pathname.startsWith("/categories");
  const isOrderActive = pathname.startsWith("/orders") || pathname.startsWith("/account/orders");

  const navLinks = [
    { label: "Home", href: "/" },
    { label: "The Collection", href: "/shop" },
    { label: "Face Wash", href: "/categories/face-wash" },
    { label: "Moisturizers", href: "/categories/moisturizers" },
    { label: "Serums", href: "/categories/serums" },
    { label: "Sunscreen", href: "/categories/sunscreen" },
    { label: "Body Care", href: "/categories/body-care" },
  ];

  return (
    <>
      {topBanner?.enabled && (
        <AnnouncementBar
          text={topBanner.text}
          link={topBanner.link}
          badge={topBanner.badge}
          enabled={topBanner.enabled}
        />
      )}
      <header className="sticky top-0 z-40 w-full bg-[#FFFCF8]/98 backdrop-blur-md border-b border-[#D4AF37]/30 shadow-[0_4px_25px_rgba(212,175,55,0.07)] transition-all">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-20 gap-3 sm:gap-6">
            {/* Left: Brand Logo with Royal UAE Heritage */}
            <div className="flex items-center gap-3 shrink-0">
              <Link href="/" className="flex items-center gap-2.5 sm:gap-3 group select-none">
                <div className="relative w-8 h-8 sm:w-10 sm:h-10 shrink-0 p-0.5 rounded-xl border border-[#D4AF37]/40 bg-gradient-to-b from-white to-[#FBF8F2] shadow-xs">
                  <Image
                    src="/logo.webp"
                    alt="NIYAT"
                    width={40}
                    height={40}
                    className="w-full h-full object-contain transition-transform group-hover:scale-105"
                    priority
                  />
                </div>
                <div className="flex flex-col items-start">
                  <div className="flex items-baseline gap-1 sm:gap-1.5">
                    <span className="font-serif text-2xl sm:text-3xl tracking-[0.16em] font-bold text-[#153D32] leading-none group-hover:text-[#0D2B24] transition-colors">
                      NIYAT
                    </span>
                    <span className="font-serif text-[11px] sm:text-xs tracking-[0.12em] font-extrabold text-[#B38728] leading-none drop-shadow-[0_1px_1px_rgba(179,135,40,0.2)] select-none">
                      UAE
                    </span>
                  </div>
                  <span className="text-[7.5px] sm:text-[8.5px] tracking-[0.35em] uppercase text-[#A5833F] font-sans font-bold mt-1">
                    ROYAL APOTHECARY
                  </span>
                </div>
              </Link>
            </div>

            {/* Desktop Navigation Links */}
            <nav className="hidden lg:flex items-center gap-6 shrink-0">
              <Link
                href="/"
                className={`text-xs font-semibold tracking-wider uppercase transition-colors py-1 ${
                  isHomeActive
                    ? "text-[#153D32] border-b-2 border-[#D4AF37]"
                    : "text-[#172723]/75 hover:text-[#153D32]"
                }`}
              >
                Home
              </Link>
              <Link
                href="/shop"
                className={`text-xs font-bold tracking-wider uppercase transition-colors py-1 ${
                  isShopActive
                    ? "text-[#B38728] border-b-2 border-[#D4AF37]"
                    : "text-[#B38728] hover:text-[#8F6B20]"
                }`}
              >
                The Collection
              </Link>
              <Link
                href="/orders/track"
                className={`text-xs font-semibold tracking-wider uppercase transition-colors py-1 ${
                  isOrderActive
                    ? "text-[#153D32] border-b-2 border-[#D4AF37]"
                    : "text-[#172723]/75 hover:text-[#153D32]"
                }`}
              >
                Track Order
              </Link>
              <Link
                href="/distributor/login"
                className="text-[11px] font-bold tracking-wider uppercase px-2.5 py-1 rounded-full border border-[#D4AF37]/50 text-[#8F6B20] hover:bg-[#D4AF37]/10 transition-colors"
              >
                Wholesale Portal
              </Link>
            </nav>

            {/* Center: Search Bar with Live Product Autocomplete & Suggestions */}
            <div className="flex-1 max-w-xl mx-2 sm:mx-6">
              <SearchAutocomplete />
            </div>

            {/* Right: Account, Wishlist, Cart with Labels */}
            <div className="flex items-center space-x-3 sm:space-x-6 text-[#172723]">
              {/* Account Button - Hidden on mobile, brought to BottomBar */}
              {user ? (
                <Link
                  href="/account"
                  className="hidden sm:flex flex-col items-center gap-0.5 text-[#172723] hover:text-[#153D32] transition-colors py-1 group"
                  title="My Account"
                >
                  <div className="w-6 h-6 rounded-full bg-[#153D32] text-white flex items-center justify-center text-[11px] font-bold uppercase shadow-sm">
                    {(profile?.name || user.displayName || user.email || "C")[0].toUpperCase()}
                  </div>
                  <span className="text-[11px] font-medium hidden sm:inline-block text-[#172723]/80 group-hover:text-[#153D32]">
                    Account
                  </span>
                </Link>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsAuthModalOpen(true)}
                  className="hidden sm:flex flex-col items-center gap-0.5 text-[#172723] hover:text-[#153D32] transition-colors py-1 group"
                  aria-label="Sign In or Register"
                >
                  <User className="w-5 h-5 text-[#172723]/80 group-hover:text-[#153D32] transition-colors" />
                  <span className="text-[11px] font-medium hidden sm:inline-block text-[#172723]/80 group-hover:text-[#153D32]">
                    Account
                  </span>
                </button>
              )}

              {/* Wishlist Button with Live Count Badge */}
              <Link
                href="/account/wishlist"
                className="flex flex-col items-center gap-0.5 text-[#172723] hover:text-[#153D32] transition-colors py-1 relative group"
                title="Saved Wishlist"
                aria-label={`Wishlist with ${wishlistCount} items`}
              >
                <div className="relative">
                  <Heart className="w-5 h-5 text-[#172723]/80 group-hover:text-[#D4AF37] transition-colors" />
                  {wishlistCount > 0 && (
                    <span className="absolute -top-1.5 -right-2 bg-gradient-to-r from-[#D4AF37] to-[#B38728] text-slate-950 text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center shadow-xs animate-scaleIn">
                      {wishlistCount}
                    </span>
                  )}
                </div>
                <span className="text-[11px] font-medium hidden sm:inline-block text-[#172723]/80 group-hover:text-[#153D32]">
                  Wishlist
                </span>
              </Link>

              {/* Cart Button with Live Count Badge */}
              <button
                type="button"
                onClick={() => setIsCartOpen(true)}
                className="flex flex-col items-center gap-0.5 text-[#172723] hover:text-[#153D32] transition-colors py-1 relative group"
                aria-label="Open Shopping Cart"
              >
                <div className="relative">
                  <ShoppingBag className="w-5 h-5 text-[#172723]/80 group-hover:text-[#D4AF37] transition-colors" />
                  {totalCount > 0 && (
                    <span className="absolute -top-1.5 -right-2 bg-gradient-to-r from-[#D4AF37] to-[#B38728] text-slate-950 text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center shadow-xs animate-scaleIn">
                      {totalCount}
                    </span>
                  )}
                </div>
                <span className="text-[11px] font-medium hidden sm:inline-block text-[#172723]/80 group-hover:text-[#153D32]">
                  Cart
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* Mobile Navigation Drawer */}
        {isMobileMenuOpen && (
          <div className="fixed inset-0 z-50 lg:hidden">
            <div
              className="fixed inset-0 bg-black/40 backdrop-blur-sm"
              onClick={() => setIsMobileMenuOpen(false)}
            />
            <div className="fixed inset-y-0 left-0 w-4/5 max-w-sm bg-[#FFFCF8] shadow-2xl p-6 flex flex-col justify-between overflow-y-auto">
              <div>
                <div className="flex items-center justify-between pb-6 border-b border-[#EAE5DC]">
                  <div className="flex items-center gap-2.5">
                    <div className="relative w-8 h-8 shrink-0">
                      <Image
                        src="/logo.webp"
                        alt="NIYAT"
                        width={32}
                        height={32}
                        className="w-full h-full object-contain"
                      />
                    </div>
                    <div>
                      <div className="flex items-baseline gap-1">
                        <span className="font-serif text-2xl font-bold text-[#153D32] tracking-[0.16em] leading-none">
                          NIYAT
                        </span>
                        <span className="font-serif text-[11px] font-extrabold tracking-[0.12em] text-[#B38728] leading-none drop-shadow-[0_1px_1px_rgba(179,135,40,0.2)]">
                          UAE
                        </span>
                      </div>
                      <span className="text-[9px] uppercase tracking-widest text-[#A5833F] font-bold mt-1 block">
                        Royal Apothecary
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => setIsMobileMenuOpen(false)}
                    className="p-2 text-[#172723] hover:text-[#153D32]"
                  >
                    <X className="w-6 h-6" />
                  </button>
                </div>

                <div className="py-6 space-y-4">
                  {navLinks.map((link) => {
                    const isCollection = link.href === "/shop";
                    return (
                      <Link
                        key={link.href}
                        href={link.href}
                        onClick={() => setIsMobileMenuOpen(false)}
                        className={`flex items-center justify-between text-sm uppercase tracking-wider py-2 border-b border-[#EAE5DC]/60 ${
                          isCollection
                            ? "text-[#B38728] font-bold"
                            : "font-medium text-[#172723] hover:text-[#153D32]"
                        }`}
                      >
                        <span>{link.label}</span>
                        <ChevronRight className={`w-4 h-4 ${isCollection ? "text-[#B38728]" : "text-stone-400"}`} />
                      </Link>
                    );
                  })}

                  <Link
                    href="/orders/track"
                    onClick={() => setIsMobileMenuOpen(false)}
                    className="flex items-center justify-between text-sm uppercase tracking-wider font-medium text-[#172723] hover:text-[#153D32] py-2 border-b border-[#EAE5DC]/60"
                  >
                    <span>Track Order</span>
                    <PackageCheck className="w-4 h-4 text-stone-400" />
                  </Link>

                  <Link
                    href="/account/wishlist"
                    onClick={() => setIsMobileMenuOpen(false)}
                    className="flex items-center justify-between text-sm uppercase tracking-wider font-medium text-[#172723] hover:text-[#153D32] py-2 border-b border-[#EAE5DC]/60"
                  >
                    <span>My Wishlist</span>
                    <div className="flex items-center gap-2">
                      {wishlistCount > 0 && (
                        <span className="bg-[#E0534C] text-white text-[10px] font-bold px-1.5 py-0.2 rounded-full">
                          {wishlistCount}
                        </span>
                      )}
                      <Heart className="w-4 h-4 text-stone-400" />
                    </div>
                  </Link>
                </div>
              </div>

              <div className="pt-6 border-t border-[#EAE5DC] text-xs text-[#172723]/70">
                <p className="font-semibold text-[#153D32] mb-1">Customer Care — NIYAT Enterprise</p>
                <p>Mon - Sat: 9:00 AM - 7:00 PM IST</p>
                <p className="mt-1">
                  <a href="tel:+917002345970" className="font-medium text-[#153D32] hover:underline">
                    +91 70023 45970
                  </a>{" "}
                  • Goalpara, Assam 783101
                </p>
              </div>
            </div>
          </div>
        )}
      </header>

      {/* Auth Modal Integration */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
      />
    </>
  );
}
