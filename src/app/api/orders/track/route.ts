import { NextRequest } from "next/server";
import { connectToDatabase } from "@/lib/db/mongoose";
import { Order } from "@/models/Order";
import { apiSuccess, apiError } from "@/lib/api/response";
import { checkRateLimit, getTrustedClientIp } from "@/lib/security/rate-limiter";
import { verifyGuestOrderToken } from "@/lib/auth/guest-token";
import { getAuthenticatedUser } from "@/lib/auth/server";
import { hasInitializedShipmentProgress } from "@/lib/shiprocket/shipment-init";

export const dynamic = "force-dynamic";

function maskName(name?: string | null): string {
  if (!name || !name.trim()) return "Protected Recipient";
  return name
    .trim()
    .split(/\s+/)
    .map((part) => (part.length <= 1 ? "*" : `${part[0]}${"*".repeat(Math.min(part.length - 1, 4))}`))
    .join(" ");
}

function maskPostalCode(pin?: string | null): string {
  const digits = (pin || "").replace(/\D/g, "");
  if (digits.length < 4) return "******";
  return `${digits.slice(0, 3)}***`;
}

/**
 * Validates and sanitizes public tracking URLs.
 * Rejects non-HTTP/HTTPS protocols (e.g. javascript:, data:, file:) to prevent XSS.
 */
function sanitizeTrackingUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

export async function GET(req: NextRequest) {
  try {
    // 1. IP-Level Rate Limiting (Flood & DoS Defense)
    const clientIp = getTrustedClientIp(req);
    const ipCheck = checkRateLimit(`track_ip_${clientIp}`, 20, 60 * 1000); // 20 requests per minute per IP

    if (!ipCheck.success) {
      const errorResp = apiError(
        "RATE_LIMITED",
        "Too many tracking attempts from your network. Please wait a moment before trying again.",
        429
      );
      errorResp.headers.set("Retry-After", String(ipCheck.resetSeconds));
      return errorResp;
    }

    const { searchParams } = new URL(req.url);
    const orderNumber = searchParams.get("orderNumber")?.trim().toUpperCase();
    const phone = searchParams.get("phone")?.trim();
    const token = searchParams.get("token")?.trim();
    const auth = await getAuthenticatedUser(req);

    if (!orderNumber || (!phone && !token && !auth)) {
      return apiError(
        "VALIDATION_ERROR",
        "Order number and either registered mobile number or tracking token are required to track an order",
        400,
        [
          ...(!orderNumber ? [{ field: "orderNumber", issue: "Order number is required" }] : []),
          ...(!phone && !token
            ? [{ field: "phone", issue: "Registered mobile number or tracking token is required" }]
            : []),
        ]
      );
    }

    let normalizedPhone = "";
    let verifiedTokenPayload: ReturnType<typeof verifyGuestOrderToken> = null;
    const useAuthenticatedSessionOnly = Boolean(auth && !phone && !token);

    if (token) {
      verifiedTokenPayload = verifyGuestOrderToken(token);
      if (!verifiedTokenPayload || verifiedTokenPayload.orderNumber.toUpperCase() !== orderNumber) {
        return apiError(
          "ORDER_NOT_FOUND",
          "Order details not found. Please verify your order number and tracking credentials.",
          404
        );
      }
    } else if (phone) {
      // Clean phone number (strip non-digits, take last 10 digits for flexible matching)
      normalizedPhone = phone.replace(/\D/g, "").slice(-10);
      if (normalizedPhone.length !== 10) {
        return apiError("VALIDATION_ERROR", "Please enter a valid 10-digit mobile number", 400, [
          { field: "phone", issue: "Must be a 10-digit Indian mobile number" },
        ]);
      }
    }

    // 2. Multi-Dimensional Rate Limiting (Brute-Force & Enumeration Defense)
    // Limits attempts by target order and target phone/user so rotating IP / spoofed headers cannot bypass rate limits
    const orderCheck = checkRateLimit(`track_order_${orderNumber}`, 10, 60 * 1000); // 10 attempts per minute per order
    const credentialKey = normalizedPhone
      ? `track_phone_${normalizedPhone}`
      : auth
      ? `track_user_${String(auth.profile._id)}`
      : `track_token_${orderNumber}`;
    const credentialCheck = checkRateLimit(credentialKey, 10, 60 * 1000);

    if (!orderCheck.success || !credentialCheck.success) {
      const resetSeconds = Math.max(orderCheck.resetSeconds, credentialCheck.resetSeconds);
      const errorResp = apiError(
        "RATE_LIMITED",
        "Too many tracking attempts for this order. Please wait a moment before trying again.",
        429
      );
      errorResp.headers.set("Retry-After", String(resetSeconds));
      return errorResp;
    }

    await connectToDatabase();

    const order = await Order.findOne({ orderNumber }).lean();

    // Security Rule: Identical generic error if order does not exist or ownership/phone/token does not match
    // to prevent user account/order existence enumeration.
    if (!order) {
      return apiError("ORDER_NOT_FOUND", "Order details not found. Please verify your order number and phone.", 404);
    }

    if (useAuthenticatedSessionOnly && auth) {
      const isOwner = Boolean(order.userId && String(order.userId) === String(auth.profile._id));
      const isStaffOrAdmin = auth.profile.role === "ADMIN" || auth.profile.role === "STAFF";
      if (!isOwner && !isStaffOrAdmin) {
        return apiError("ORDER_NOT_FOUND", "Order details not found. Please verify your order number and phone.", 404);
      }
    } else if (verifiedTokenPayload) {
      if (String(order._id) !== String(verifiedTokenPayload.orderId)) {
        return apiError("ORDER_NOT_FOUND", "Order details not found. Please verify your order number and phone.", 404);
      }
    } else {
      const orderCustomerPhone = (order.customer?.phone || "").replace(/\D/g, "").slice(-10);
      const shippingPhone = (order.shippingAddress?.phone || "").replace(/\D/g, "").slice(-10);

      if (orderCustomerPhone !== normalizedPhone && shippingPhone !== normalizedPhone) {
        return apiError("ORDER_NOT_FOUND", "Order details not found. Please verify your order number and phone.", 404);
      }
    }

    // Sort tracking activities in reverse chronological order (most recent scan first)
    const rawActivities = Array.isArray(order.shipment?.trackingActivities)
      ? [...order.shipment.trackingActivities]
      : [];
    const sortedActivities = rawActivities.sort((a, b) => {
      const timeA = a.date ? new Date(a.date).getTime() : 0;
      const timeB = b.date ? new Date(b.date).getTime() : 0;
      return timeB - timeA;
    });

    // Sanitize tracking URL
    const rawTrackingUrl = order.shipment?.trackingUrl;
    const sanitizedUrl =
      sanitizeTrackingUrl(rawTrackingUrl) ||
      (order.shipment?.awbCode
        ? `https://shiprocket.co/tracking/${encodeURIComponent(order.shipment.awbCode)}`
        : null);

    // Determine whether meaningful shipment processing has begun
    const hasShipment = hasInitializedShipmentProgress(order.shipment);

    // Return strictly sanitized public tracking data
    // NEVER expose payment credentials, internal review notes, admin identities, or raw provider payloads
    const trackingData = {
      orderNumber: order.orderNumber,
      createdAt: order.createdAt,
      fulfilmentStatus: order.fulfilmentStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      hasShipment,
      items: (order.items || []).map((item) => ({
        name: (item as any).productName || (item as any).name || "Luxury Formulation",
        sizeLabel: item.sizeLabel,
        quantity: item.quantity,
        imageUrl: item.imageUrl,
      })),
      destination: {
        maskedRecipientName: maskName(order.shippingAddress?.recipientName || order.customer?.name),
        city: order.shippingAddress.city,
        state: order.shippingAddress.state,
        maskedPostalCode: maskPostalCode(order.shippingAddress?.postalCode),
      },
      shipment: hasShipment && order.shipment
        ? {
            shipmentState: order.shipment.shipmentState || "IDLE",
            carrier: order.shipment.courierName || order.shipment.carrier || null,
            courierName: order.shipment.courierName || order.shipment.carrier || null,
            trackingNumber: order.shipment.awbCode || order.shipment.trackingNumber || null,
            awbCode: order.shipment.awbCode || order.shipment.trackingNumber || null,
            trackingUrl: sanitizedUrl,
            currentShippingStatus: order.shipment.currentShippingStatus || null,
            currentStatusCode: order.shipment.currentStatusCode ?? null,
            estimatedDeliveryDate: order.shipment.estimatedDeliveryDate || null,
            pickupScheduledDate: order.shipment.pickupScheduledDate || null,
            shippedAt: order.shipment.shippedAt || null,
            deliveredAt: order.shipment.deliveredAt || null,
            lastSyncedAt: order.shipment.lastSyncedAt || order.updatedAt || null,
            activities: sortedActivities.map((a) => ({
              date: a.date,
              status: a.status,
              activity: a.activity,
              location: a.location,
              srStatusCode: a.srStatusCode,
            })),
          }
        : null,
      timeline: (order.statusHistory || [])
        .filter((h) => h.type === "FULFILMENT")
        .map((h) => ({
          status: h.to,
          at: h.at,
        })),
    };

    return apiSuccess(trackingData);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to track order";
    return apiError("INTERNAL_ERROR", message, 500);
  }
}
