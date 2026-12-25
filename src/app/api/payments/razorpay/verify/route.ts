import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/server";
import { verifyGuestOrderToken } from "@/lib/auth/guest-token";
import { Order } from "@/models/Order";
import { Payment } from "@/models/Payment";
import { Product } from "@/models/Product";
import { Coupon } from "@/models/Coupon";
import { sendOrderConfirmationEmail } from "@/lib/notifications/order-emails";
import { apiSuccess, apiError } from "@/lib/api/response";
import crypto from "crypto";
import Razorpay from "razorpay";
import { serverEnv } from "@/lib/config/env";

export const dynamic = "force-dynamic";

function isValidHexSignature(sig: unknown): sig is string {
  return typeof sig === "string" && sig.length === 64 && /^[0-9a-fA-F]{64}$/.test(sig);
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf-8"), Buffer.from(b, "utf-8"));
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await getAuthenticatedUser(req);
    const guestToken = req.headers.get("x-guest-order-token");
    const body = await req.json();

    const {
      orderId,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    } = body;

    if (!orderId || !razorpayOrderId || !razorpayPaymentId) {
      return apiError(
        "VALIDATION_ERROR",
        "orderId, razorpayOrderId, and razorpayPaymentId are required",
        400
      );
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return apiError("NOT_FOUND", "Order not found", 404);
    }

    // 1. Authorization check: authenticated user or signed guest order token
    let isAuthorized = false;
    if (auth && String(order.userId) === String(auth.profile._id)) {
      isAuthorized = true;
    } else if (guestToken) {
      const payload = verifyGuestOrderToken(guestToken);
      if (payload && payload.orderId === String(order._id)) {
        isAuthorized = true;
      }
    }

    if (!isAuthorized) {
      return apiError("FORBIDDEN", "Unauthorized to verify this order's payment", 403);
    }

    // 2. Validate Order payment method & currency
    if (order.paymentMethod !== "RAZORPAY") {
      return apiError("INVALID_PAYMENT_METHOD", "Order payment method is not RAZORPAY", 400);
    }

    if (order.currency !== "INR") {
      return apiError("INVALID_CURRENCY", "Order currency must be INR", 400);
    }

    // 3. Find existing Payment attempt record (DO NOT UPSERT)
    const payment = await Payment.findOne({
      orderId: order._id,
      providerOrderId: razorpayOrderId,
      provider: "RAZORPAY",
    });

    if (!payment) {
      return apiError(
        "PAYMENT_NOT_FOUND",
        "No matching Razorpay payment attempt found for this order",
        404
      );
    }

    // 4. Verify payment record association and constraints
    if (String(payment.orderId) !== String(order._id)) {
      return apiError("FORBIDDEN", "Payment record does not belong to this order", 403);
    }

    if (payment.amountPaise !== order.totalPaise) {
      return apiError(
        "AMOUNT_MISMATCH",
        `Payment amount (${payment.amountPaise} paise) does not match order total (${order.totalPaise} paise)`,
        400
      );
    }

    if (payment.currency !== "INR") {
      return apiError("INVALID_CURRENCY", "Payment record currency must be INR", 400);
    }

    // 5. Idempotent check: if already paid, ensure payment ID matches
    if (order.paymentStatus === "PAID" || payment.status === "PAID") {
      if (payment.providerPaymentId && payment.providerPaymentId !== razorpayPaymentId) {
        return apiError(
          "CONFLICT",
          "Order has already been confirmed with a different payment ID",
          409
        );
      }
      return apiSuccess({
        orderNumber: order.orderNumber,
        paymentStatus: "PAID",
        fulfilmentStatus: order.fulfilmentStatus,
        alreadyProcessed: true,
      });
    }

    // 6. Verify payment is in an eligible transition state
    const eligibleStates = ["CREATED", "PENDING", "AUTHORIZED"];
    if (!eligibleStates.includes(payment.status)) {
      return apiError(
        "INVALID_PAYMENT_STATE",
        `Payment is in an ineligible state for verification (${payment.status})`,
        400
      );
    }

    // 7. Check Razorpay credentials and environment mode (Fail-Closed)
    const isProduction = process.env.NODE_ENV === "production" || serverEnv.NODE_ENV === "production";
    const keyId = serverEnv.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID;
    const keySecret = serverEnv.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET;
    const hasLiveCredentials = Boolean(
      keyId &&
      keySecret &&
      !keyId.includes("placeholder") &&
      !keySecret.includes("placeholder")
    );

    if (isProduction && !hasLiveCredentials) {
      return apiError(
        "CONFIGURATION_ERROR",
        "Razorpay credentials are not configured in production",
        500
      );
    }

    // 8. Cryptographic Signature Verification
    let signatureValid = false;

    if (hasLiveCredentials) {
      if (!razorpaySignature || !isValidHexSignature(razorpaySignature)) {
        payment.status = "FAILED";
        payment.failureCode = "BAD_SIGNATURE_FORMAT";
        payment.failureDescription = "Razorpay signature is missing or not a 64-character hex string";
        await payment.save();
        return apiError("PAYMENT_VERIFICATION_FAILED", "Invalid payment signature format", 400);
      }

      const expectedSignature = crypto
        .createHmac("sha256", keySecret!)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest("hex");

      signatureValid = timingSafeEqualHex(expectedSignature, razorpaySignature);
    } else {
      // In non-production, only allow mock verification if explicitly enabled
      const mockEnabled =
        !isProduction &&
        (process.env.ENABLE_DEV_MOCK_PAYMENTS === "true" || process.env.NODE_ENV === "test");

      if (!mockEnabled) {
        return apiError("CONFIGURATION_ERROR", "Razorpay credentials are not configured", 500);
      }

      signatureValid = Boolean(
        razorpayOrderId &&
        razorpayPaymentId &&
        razorpaySignature === "mock_signature_valid"
      );
    }

    if (!signatureValid) {
      payment.status = "FAILED";
      payment.failureCode = "BAD_SIGNATURE";
      payment.failureDescription = "Razorpay payment signature mismatch";
      await payment.save();
      return apiError("PAYMENT_VERIFICATION_FAILED", "Invalid payment signature", 400);
    }

    // 9. Confirm actual payment capture with Razorpay API (where credentials configured)
    if (hasLiveCredentials) {
      try {
        const razorpay = new Razorpay({
          key_id: keyId!,
          key_secret: keySecret!,
        });

        const rzpPayment = await razorpay.payments.fetch(razorpayPaymentId);

        if (rzpPayment.order_id !== razorpayOrderId) {
          payment.status = "FAILED";
          payment.failureCode = "ORDER_MISMATCH";
          payment.failureDescription = `Razorpay payment belongs to order '${rzpPayment.order_id}', expected '${razorpayOrderId}'`;
          await payment.save();
          return apiError("PAYMENT_VERIFICATION_FAILED", "Payment order mismatch", 400);
        }

        if (rzpPayment.id !== razorpayPaymentId) {
          payment.status = "FAILED";
          payment.failureCode = "PAYMENT_ID_MISMATCH";
          payment.failureDescription = "Razorpay payment ID mismatch";
          await payment.save();
          return apiError("PAYMENT_VERIFICATION_FAILED", "Payment ID mismatch", 400);
        }

        if (rzpPayment.status !== "captured") {
          payment.status = "FAILED";
          payment.failureCode = "PAYMENT_NOT_CAPTURED";
          payment.failureDescription = `Payment status is '${rzpPayment.status}', expected 'captured'`;
          await payment.save();
          return apiError(
            "PAYMENT_NOT_CAPTURED",
            `Payment has not been captured by Razorpay (status: ${rzpPayment.status})`,
            400
          );
        }

        if (Number(rzpPayment.amount) !== order.totalPaise) {
          payment.status = "FAILED";
          payment.failureCode = "AMOUNT_MISMATCH";
          payment.failureDescription = `Captured amount (${rzpPayment.amount}) does not match order total (${order.totalPaise})`;
          await payment.save();
          return apiError("PAYMENT_VERIFICATION_FAILED", "Captured payment amount does not match order total", 400);
        }

        if (rzpPayment.currency !== "INR") {
          payment.status = "FAILED";
          payment.failureCode = "CURRENCY_MISMATCH";
          payment.failureDescription = `Captured currency is '${rzpPayment.currency}', expected 'INR'`;
          await payment.save();
          return apiError("PAYMENT_VERIFICATION_FAILED", "Captured payment currency is not INR", 400);
        }
      } catch (fetchErr: unknown) {
        const errMsg = fetchErr instanceof Error ? fetchErr.message : "Failed to fetch payment from Razorpay";
        return apiError("PAYMENT_VERIFICATION_FAILED", `Failed to confirm payment capture: ${errMsg}`, 400);
      }
    }

    // 10. Update payment record (No upsert)
    payment.providerPaymentId = razorpayPaymentId;
    payment.status = "PAID";
    payment.signatureVerified = true;
    payment.paidAt = new Date();
    await payment.save();

    // 11. Update order status
    order.paymentStatus = "PAID";
    order.fulfilmentStatus = "CONFIRMED";
    if (!order.statusHistory) {
      order.statusHistory = [];
    }
    order.statusHistory.push({
      type: "PAYMENT",
      to: "PAID",
      actorType: "CUSTOMER",
      reason: `Razorpay payment captured (${razorpayPaymentId})`,
      at: new Date(),
    });

    // 12. Idempotent inventory deduction
    if (!order.stockAppliedAt) {
      for (const item of order.items) {
        await Product.findByIdAndUpdate(item.productId, {
          $inc: { stockQuantity: -item.quantity },
        });
      }
      order.stockAppliedAt = new Date();
    }

    // 13. Idempotent coupon usage
    if (order.coupon?.code && !order.couponAppliedAt) {
      await Coupon.findOneAndUpdate(
        { code: order.coupon.code.toUpperCase() },
        { $inc: { usedCount: 1 } }
      );
      order.couponAppliedAt = new Date();
    }

    await order.save();
    await sendOrderConfirmationEmail(order);

    return apiSuccess({
      orderNumber: order.orderNumber,
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      message: "Payment successfully verified and order confirmed",
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "Failed to verify Razorpay payment";
    return apiError("INTERNAL_ERROR", msg, 500);
  }
}
