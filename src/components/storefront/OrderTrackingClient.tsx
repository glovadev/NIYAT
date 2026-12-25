"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/lib/auth/auth-context";
import { customerRawFetch } from "@/lib/api/customer-client";
import {
  Search,
  Package,
  Truck,
  CheckCircle,
  Clock,
  AlertCircle,
  ExternalLink,
  ChevronRight,
  ShieldCheck,
  Calendar,
  Copy,
  Check,
  Activity,
  MapPin,
  KeyRound,
  Phone,
  Info,
} from "lucide-react";

interface TrackingResult {
  orderNumber: string;
  createdAt: string;
  fulfilmentStatus: string;
  paymentStatus: string;
  paymentMethod: string;
  hasShipment?: boolean;
  items: Array<{
    name: string;
    sizeLabel: string;
    quantity: number;
    imageUrl?: string;
  }>;
  destination: {
    maskedRecipientName?: string;
    city: string;
    state: string;
    maskedPostalCode?: string;
  };
  shipment?: {
    shipmentState?: string;
    carrier?: string | null;
    courierName?: string | null;
    trackingNumber?: string | null;
    awbCode?: string | null;
    trackingUrl?: string | null;
    currentShippingStatus?: string | null;
    currentStatusCode?: number | null;
    estimatedDeliveryDate?: string | null;
    pickupScheduledDate?: string | null;
    shippedAt?: string | null;
    deliveredAt?: string | null;
    lastSyncedAt?: string | null;
    activities?: Array<{
      date: string;
      status: string;
      activity: string;
      location?: string;
      srStatusCode?: number;
    }>;
  } | null;
  timeline?: Array<{
    status: string;
    at: string;
  }>;
}

function buildVisualTimeline(result: TrackingResult) {
  const s = result.shipment;
  const statusCode = s?.currentStatusCode ?? 0;
  const f = result.fulfilmentStatus;
  const state = s?.shipmentState || "IDLE";

  const orderConfirmed = f !== "PENDING_PAYMENT" && f !== "CANCELLED";
  const shipmentCreated = Boolean(
    result.hasShipment &&
      s &&
      (state !== "IDLE" || s.awbCode || s.trackingNumber || s.courierName)
  );
  const courierAssigned = Boolean(s?.courierName || s?.carrier);
  const awbGenerated = Boolean(s?.awbCode || s?.trackingNumber);
  const pickupScheduled = Boolean(
    s?.pickupScheduledDate ||
      ["PICKUP_SCHEDULED", "MANIFEST_GENERATED", "LOGISTICS_READY"].includes(state) ||
      [3, 4, 6, 7, 17, 18, 19].includes(statusCode) ||
      ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(f)
  );
  const pickedUp = Boolean(
    s?.shippedAt ||
      [6, 7, 18, 19].includes(statusCode) ||
      ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(f)
  );
  const inTransit = Boolean(
    [7, 18, 19].includes(statusCode) ||
      ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED"].includes(f)
  );
  const outForDelivery = Boolean(
    [7, 19].includes(statusCode) || ["OUT_FOR_DELIVERY", "DELIVERED"].includes(f)
  );
  const delivered = Boolean(s?.deliveredAt || statusCode === 7 || f === "DELIVERED");

  return [
    { key: "ORDER_CONFIRMED", label: "Order Confirmed", completed: orderConfirmed },
    { key: "SHIPMENT_CREATED", label: "Shipment Created", completed: shipmentCreated },
    { key: "COURIER_ASSIGNED", label: "Courier Assigned", completed: courierAssigned },
    { key: "AWB_GENERATED", label: "AWB Generated", completed: awbGenerated },
    { key: "PICKUP_SCHEDULED", label: "Pickup Scheduled", completed: pickupScheduled },
    { key: "PICKED_UP", label: "Picked Up", completed: pickedUp },
    { key: "IN_TRANSIT", label: "In Transit", completed: inTransit },
    { key: "OUT_FOR_DELIVERY", label: "Out for Delivery", completed: outForDelivery },
    { key: "DELIVERED", label: "Delivered", completed: delivered },
  ];
}

export default function OrderTrackingClient() {
  const { user, profile, loading: authLoading } = useAuth();
  const [orderNumber, setOrderNumber] = useState("");
  const [authMode, setAuthMode] = useState<"phone" | "token">("phone");
  const [phone, setPhone] = useState("");
  const [token, setToken] = useState("");
  const [recentOrders, setRecentOrders] = useState<
    Array<{ orderNumber: string; createdAt: string; fulfilmentStatus: string }>
  >([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TrackingResult | null>(null);
  const [copiedAwb, setCopiedAwb] = useState(false);

  const performLookup = async (
    targetOrderNumber: string,
    mode: "phone" | "token" | "account",
    targetPhone: string,
    targetToken: string
  ) => {
    setIsLoading(true);
    setError(null);
    setResult(null);

    try {
      const qs = new URLSearchParams({ orderNumber: targetOrderNumber.trim().toUpperCase() });
      if (mode === "token" && targetToken.trim()) {
        qs.set("token", targetToken.trim());
      } else if (mode === "phone" && targetPhone.trim()) {
        qs.set("phone", targetPhone.trim());
      }

      const res = await customerRawFetch(`/api/orders/track?${qs.toString()}`);
      const data = await res.json();

      if (!res.ok || !data.success) {
        setError(
          data.error?.message ||
            "Unable to find this order. Please verify your order number and tracking credentials."
        );
      } else {
        setResult(data.data);
      }
    } catch {
      setError("Network error while tracking order. Please try again.");
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (profile?.phone && !phone) {
      setPhone(profile.phone.replace(/\D/g, "").slice(-10));
    }
  }, [profile, phone]);

  useEffect(() => {
    if (!user) {
      setRecentOrders([]);
      return;
    }
    customerRawFetch("/api/me/orders?limit=5")
      .then((res) => res.json())
      .then((data) => {
        if (data?.success && Array.isArray(data.data?.items)) {
          setRecentOrders(
            data.data.items.map((o: any) => ({
              orderNumber: o.orderNumber,
              createdAt: o.createdAt,
              fulfilmentStatus: o.fulfilmentStatus,
            }))
          );
        }
      })
      .catch(() => {});
  }, [user]);

  useEffect(() => {
    if (typeof window === "undefined" || authLoading) return;
    const params = new URLSearchParams(window.location.search);
    const urlOrder = params.get("orderNumber");
    const urlToken = params.get("token");
    if (urlOrder) {
      setOrderNumber(urlOrder.toUpperCase());
    }
    if (urlOrder && urlToken) {
      setAuthMode("token");
      setToken(urlToken);
      performLookup(urlOrder, "token", "", urlToken);
    } else if (urlOrder && user) {
      performLookup(urlOrder, "account", "", "");
    }
  }, [user, authLoading]);

  const handleCopyAwb = (awb: string) => {
    navigator.clipboard.writeText(awb);
    setCopiedAwb(true);
    setTimeout(() => setCopiedAwb(false), 2000);
  };

  const handleTrackSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orderNumber.trim()) {
      setError("Please enter your NIYAT order number.");
      return;
    }
    if (authMode === "phone") {
      if (phone.trim().length === 10) {
        await performLookup(orderNumber, "phone", phone, "");
        return;
      }
      if (user) {
        await performLookup(orderNumber, "account", "", "");
        return;
      }
      setError("Please enter your 10-digit registered mobile number.");
      return;
    }
    if (authMode === "token" && !token.trim()) {
      setError("Please enter your secure tracking token.");
      return;
    }

    await performLookup(orderNumber, authMode, phone, token);
  };

  const visualSteps = result ? buildVisualTimeline(result) : [];
  const awbNumber = result?.shipment?.awbCode || result?.shipment?.trackingNumber || null;
  const courierPartner = result?.shipment?.courierName || result?.shipment?.carrier || null;
  const isCancelledOrRto =
    result &&
    (result.fulfilmentStatus === "CANCELLED" ||
      result.fulfilmentStatus === "RETURNED" ||
      result.shipment?.currentStatusCode === 9 ||
      result.shipment?.currentStatusCode === 10);

  return (
    <div className="py-8 sm:py-16">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
        {/* Breadcrumb Navigation */}
        <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-niyat-muted">
          <Link href="/" className="hover:text-niyat-emerald transition-colors">
            Home
          </Link>
          <ChevronRight className="w-3 h-3" />
          <span className="text-niyat-charcoal font-medium">Track Order</span>
        </nav>

        {/* Header */}
        <div className="text-center max-w-xl mx-auto space-y-3">
          <span className="text-xs uppercase tracking-widest text-niyat-gold font-semibold">
            Order Status &amp; Real-Time Dispatch
          </span>
          <h1 className="font-serif text-3xl sm:text-4xl font-bold text-niyat-charcoal">
            Track Your NIYAT Order
          </h1>
          <p className="text-xs sm:text-sm text-niyat-muted font-light leading-relaxed">
            Enter your NIYAT order number along with your registered mobile number or secure
            tracking token to view live shipment milestones.
          </p>
        </div>

        {/* Quick 1-Click Tracking for Logged-In Customers */}
        {user && recentOrders.length > 0 && (
          <div className="bg-white rounded-3xl p-5 sm:p-6 border border-niyat-ivory-border shadow-xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                Your Recent Orders — Click to Track Instantly
              </span>
              <Link
                href="/account/orders"
                className="text-xs text-niyat-emerald hover:underline font-medium"
              >
                View All Orders →
              </Link>
            </div>
            <div className="flex flex-wrap gap-2">
              {recentOrders.map((o) => {
                const isActiveOrder = result?.orderNumber === o.orderNumber;
                return (
                  <button
                    key={o.orderNumber}
                    type="button"
                    onClick={() => {
                      setOrderNumber(o.orderNumber);
                      performLookup(o.orderNumber, "account", "", "");
                    }}
                    className={`px-3.5 py-2 rounded-xl border text-xs font-medium transition-all flex items-center gap-2 ${
                      isActiveOrder
                        ? "bg-niyat-emerald text-white border-niyat-emerald shadow-xs"
                        : "bg-niyat-ivory text-niyat-charcoal border-niyat-ivory-border hover:border-niyat-gold"
                    }`}
                  >
                    <Package className="w-3.5 h-3.5 text-niyat-gold" />
                    <span className="font-mono font-semibold">{o.orderNumber}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-full uppercase ${
                        isActiveOrder
                          ? "bg-white/20 text-white"
                          : "bg-niyat-gold/15 text-niyat-charcoal"
                      }`}
                    >
                      {o.fulfilmentStatus.replace(/_/g, " ")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Tracking Search Card */}
        <div className="bg-white rounded-3xl p-6 sm:p-10 border border-niyat-ivory-border shadow-sm">
          <form onSubmit={handleTrackSubmit} className="space-y-6">
            {/* Verification Method Toggle */}
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setAuthMode("phone")}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold transition-all border ${
                  authMode === "phone"
                    ? "bg-niyat-emerald text-white border-niyat-emerald"
                    : "bg-neutral-50 text-niyat-muted border-niyat-ivory-border hover:text-niyat-charcoal"
                }`}
              >
                <Phone className="w-3.5 h-3.5" /> Mobile Number
              </button>
              <button
                type="button"
                onClick={() => setAuthMode("token")}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-semibold transition-all border ${
                  authMode === "token"
                    ? "bg-niyat-emerald text-white border-niyat-emerald"
                    : "bg-neutral-50 text-niyat-muted border-niyat-ivory-border hover:text-niyat-charcoal"
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" /> Tracking Token
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Order Number */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                  NIYAT Order ID
                </label>
                <input
                  type="text"
                  value={orderNumber}
                  onChange={(e) => setOrderNumber(e.target.value.toUpperCase())}
                  placeholder="e.g. NIY-2026-000001"
                  required
                  className="w-full px-4 py-3 rounded-xl border border-niyat-ivory-border text-sm text-niyat-charcoal placeholder:text-niyat-muted focus:outline-none focus:border-niyat-gold focus:ring-1 focus:ring-niyat-gold uppercase"
                />
              </div>

              {/* Phone Number or Secure Token */}
              {authMode === "phone" ? (
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                    Registered Mobile Number{user ? " (Optional when signed in)" : ""}
                  </label>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 text-xs font-medium text-niyat-muted select-none">
                      +91
                    </span>
                    <input
                      type="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 10))}
                      placeholder="9876543210"
                      required={!user}
                      maxLength={10}
                      className="w-full pl-12 pr-4 py-3 rounded-xl border border-niyat-ivory-border text-sm text-niyat-charcoal placeholder:text-niyat-muted focus:outline-none focus:border-niyat-gold focus:ring-1 focus:ring-niyat-gold"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                    Secure Tracking Token
                  </label>
                  <input
                    type="text"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="Paste your order tracking token"
                    required
                    className="w-full px-4 py-3 rounded-xl border border-niyat-ivory-border text-sm text-niyat-charcoal placeholder:text-niyat-muted focus:outline-none focus:border-niyat-gold focus:ring-1 focus:ring-niyat-gold font-mono"
                  />
                </div>
              )}
            </div>

            {error && (
              <div className="flex items-center gap-2 p-4 rounded-xl bg-red-50 border border-red-200 text-xs sm:text-sm text-red-700">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-4 rounded-full bg-niyat-emerald text-white text-xs sm:text-sm font-semibold uppercase tracking-wider hover:bg-niyat-emerald-dark transition-all disabled:opacity-50 flex items-center justify-center gap-2 shadow-md"
            >
              {isLoading ? (
                <>
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  Verifying Order Details...
                </>
              ) : (
                <>
                  <Search className="w-4 h-4 text-niyat-gold" /> Track Shipment
                </>
              )}
            </button>
          </form>
        </div>

        {/* Tracking Result View */}
        {result && (
          <div className="bg-white rounded-3xl p-6 sm:p-10 border border-niyat-ivory-border shadow-md space-y-8 animate-fadeIn">
            {/* Header Status */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-niyat-ivory-border">
              <div>
                <span className="text-xs uppercase tracking-widest text-niyat-gold font-semibold">
                  Verified Order
                </span>
                <h2 className="font-serif text-2xl font-bold text-niyat-charcoal mt-1">
                  {result.orderNumber}
                </h2>
                <p className="text-xs text-niyat-muted mt-0.5">
                  Placed on{" "}
                  {new Date(result.createdAt).toLocaleDateString("en-IN", {
                    day: "numeric",
                    month: "long",
                    year: "numeric",
                  })}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                  Payment: {result.paymentStatus}
                </span>
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-niyat-gold-subtle text-niyat-gold-dark border border-niyat-gold/30">
                  Status: {result.fulfilmentStatus.replace(/_/g, " ")}
                </span>
              </div>
            </div>

            {/* Cancelled / RTO Alert Banner */}
            {isCancelledOrRto && (
              <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center gap-3">
                <AlertCircle className="w-4 h-4 shrink-0 text-amber-700" />
                <span>
                  {result.fulfilmentStatus === "CANCELLED"
                    ? "This order has been cancelled."
                    : result.fulfilmentStatus === "RETURNED" || result.shipment?.currentStatusCode === 10
                    ? "This shipment was returned to origin (RTO Delivered)."
                    : "A return-to-origin (RTO) update was reported by the courier."}
                </span>
              </div>
            )}

            {/* 9-Stage Visual Tracking Timeline */}
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                  Shipment Progress Timeline
                </h3>
                {result.shipment?.lastSyncedAt && (
                  <span className="text-[11px] text-niyat-muted">
                    Last updated:{" "}
                    {new Date(result.shipment.lastSyncedAt).toLocaleString("en-IN", {
                      day: "numeric",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-9 gap-2">
                {visualSteps.map((step, idx) => {
                  const prevDone = idx === 0 || visualSteps[idx - 1].completed;
                  const isActive = !step.completed && prevDone && !isCancelledOrRto;
                  return (
                    <div
                      key={step.key}
                      className={`p-3 rounded-xl border text-center transition-all flex flex-col items-center justify-between ${
                        step.completed
                          ? "bg-niyat-emerald/5 border-niyat-emerald/25 text-niyat-emerald"
                          : isActive
                          ? "bg-niyat-gold/10 border-niyat-gold/40 text-niyat-charcoal"
                          : "bg-neutral-50 border-neutral-200 text-neutral-400"
                      }`}
                    >
                      <div className="w-6 h-6 rounded-full mb-1.5 flex items-center justify-center">
                        {step.completed ? (
                          <CheckCircle className="w-4 h-4 text-niyat-emerald" />
                        ) : (
                          <Clock className={`w-4 h-4 ${isActive ? "text-niyat-gold" : "text-neutral-400"}`} />
                        )}
                      </div>
                      <span className="text-[10px] font-semibold uppercase tracking-wide leading-tight">
                        {step.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Shipment Details or Preparation Banner */}
            {!result.hasShipment || !result.shipment ? (
              <div className="p-6 rounded-2xl bg-niyat-ivory border border-niyat-ivory-border flex items-start gap-3 text-xs sm:text-sm text-niyat-charcoal">
                <Package className="w-5 h-5 text-niyat-gold shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">
                    Your order is confirmed. Shipment preparation is in progress.
                  </p>
                  <p className="text-xs text-niyat-muted mt-1">
                    Courier partner and live tracking number will appear here once dispatch is assigned.
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {result.shipment.estimatedDeliveryDate && (
                  <div className="p-4 rounded-2xl bg-niyat-gold/10 border border-niyat-gold/30 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-niyat-gold/20 flex items-center justify-center text-niyat-gold">
                        <Calendar className="w-4 h-4" />
                      </div>
                      <div>
                        <span className="text-[11px] uppercase tracking-wider text-niyat-gold font-semibold block">
                          Estimated Delivery Date
                        </span>
                        <span className="text-sm font-semibold text-niyat-charcoal">
                          {new Date(result.shipment.estimatedDeliveryDate).toLocaleDateString("en-IN", {
                            weekday: "short",
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </span>
                      </div>
                    </div>
                    {result.shipment.currentShippingStatus && (
                      <span className="px-3 py-1 rounded-full text-xs font-semibold bg-white text-niyat-charcoal border border-niyat-ivory-border shadow-xs">
                        {result.shipment.currentShippingStatus}
                      </span>
                    )}
                  </div>
                )}

                <div className="p-6 rounded-2xl bg-niyat-ivory border border-niyat-ivory-border space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-niyat-emerald">
                      <Truck className="w-4 h-4 text-niyat-gold" />
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                        Shipping &amp; Courier Details
                      </h3>
                    </div>
                    {result.shipment.currentShippingStatus && !result.shipment.estimatedDeliveryDate && (
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                        {result.shipment.currentShippingStatus}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                    <div>
                      <span className="text-niyat-muted block mb-0.5">Courier Partner:</span>
                      <span className="font-medium text-niyat-charcoal text-sm">
                        {courierPartner || "Pending Assignment"}
                      </span>
                    </div>

                    <div>
                      <span className="text-niyat-muted block mb-0.5">AWB Number:</span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-niyat-charcoal text-sm">
                          {awbNumber || "Not yet generated"}
                        </span>
                        {awbNumber && (
                          <button
                            type="button"
                            onClick={() => handleCopyAwb(awbNumber)}
                            className="p-1 rounded hover:bg-neutral-200 text-neutral-500 transition-colors"
                            title="Copy AWB Number"
                          >
                            {copiedAwb ? (
                              <Check className="w-3.5 h-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      {result.shipment.trackingUrl &&
                        /^https?:\/\//i.test(result.shipment.trackingUrl) && (
                          <a
                            href={result.shipment.trackingUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-niyat-emerald text-white text-xs font-medium hover:bg-niyat-emerald-dark transition-all shadow-xs"
                          >
                            Live Carrier Tracking <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                    </div>
                  </div>
                </div>

                {/* Real-Time Checkpoint Scans Timeline */}
                {result.shipment.activities && result.shipment.activities.length > 0 ? (
                  <div className="p-6 rounded-2xl bg-white border border-niyat-ivory-border space-y-4">
                    <div className="flex items-center gap-2 text-niyat-charcoal">
                      <Activity className="w-4 h-4 text-niyat-emerald" />
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                        Detailed Transit History ({result.shipment.activities.length} Checkpoints)
                      </h3>
                    </div>

                    <div className="relative pl-6 space-y-4 before:absolute before:left-2.5 before:top-2 before:bottom-2 before:w-0.5 before:bg-niyat-ivory-border">
                      {result.shipment.activities.map((act, idx) => (
                        <div key={idx} className="relative group text-xs">
                          <div
                            className={`absolute -left-6 top-1 w-3 h-3 rounded-full border-2 ${
                              idx === 0
                                ? "bg-niyat-emerald border-emerald-300 ring-2 ring-emerald-100"
                                : "bg-neutral-300 border-white"
                            }`}
                          />
                          <div className="bg-neutral-50 rounded-xl p-3 border border-neutral-200">
                            <div className="flex items-center justify-between gap-2 mb-1">
                              <span className="font-semibold text-niyat-charcoal">
                                {act.activity || act.status}
                              </span>
                              <span className="text-[11px] text-niyat-muted font-mono">
                                {act.date}
                              </span>
                            </div>
                            {act.location && (
                              <p className="text-[11px] text-niyat-muted flex items-center gap-1">
                                <MapPin className="w-3 h-3 text-niyat-gold" />
                                {act.location}
                              </p>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="p-4 rounded-2xl bg-neutral-50 border border-neutral-200 text-xs text-niyat-muted flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2">
                      <Info className="w-4 h-4 text-niyat-gold shrink-0" />
                      Live courier scan checkpoints are temporarily unavailable or awaiting first carrier scan.
                    </span>
                    {result.shipment.lastSyncedAt && (
                      <span className="font-mono text-[11px] shrink-0">
                        Updated {new Date(result.shipment.lastSyncedAt).toLocaleDateString("en-IN")}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Masked Delivery Destination & Ordered Items */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 pt-2">
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                  Delivery Destination (Masked)
                </h3>
                <div className="p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-xs text-niyat-charcoal space-y-1">
                  {result.destination.maskedRecipientName && (
                    <p className="font-semibold">{result.destination.maskedRecipientName}</p>
                  )}
                  <p className="font-medium">
                    {result.destination.city}, {result.destination.state}
                    {result.destination.maskedPostalCode
                      ? ` - ${result.destination.maskedPostalCode}`
                      : ""}
                  </p>
                  <p className="text-niyat-muted text-[11px] flex items-center gap-1">
                    <ShieldCheck className="w-3.5 h-3.5 text-niyat-emerald" /> Full street address and contact details are masked for privacy
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-niyat-charcoal">
                  Formulations in Order
                </h3>
                <div className="space-y-2">
                  {result.items.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between p-3 rounded-xl bg-neutral-50 border border-neutral-200 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <Package className="w-4 h-4 text-niyat-gold" />
                        <div>
                          <p className="font-medium text-niyat-charcoal">{item.name}</p>
                          <p className="text-[11px] text-niyat-muted">{item.sizeLabel}</p>
                        </div>
                      </div>
                      <span className="font-semibold text-niyat-charcoal">
                        Qty: {item.quantity}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
