import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/lib/db/mongoose";
import { WebhookEvent, IWebhookEvent } from "@/models/WebhookEvent";
import { Order } from "@/models/Order";
import { Payment } from "@/models/Payment";
import { Product } from "@/models/Product";
import { Coupon } from "@/models/Coupon";
import { sendOrderConfirmationEmail } from "@/lib/notifications/order-emails";
import crypto from "crypto";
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
    await connectToDatabase();

    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature");
    const isProduction = process.env.NODE_ENV === "production" || serverEnv.NODE_ENV === "production";
    const webhookSecret = serverEnv.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET;

    // 1. Mandatory signature verification in production (Fail-Closed)
    if (isProduction && (!webhookSecret || webhookSecret.includes("placeholder"))) {
      console.error("[Razorpay Webhook] Missing RAZORPAY_WEBHOOK_SECRET in production environment");
      return NextResponse.json(
        { error: "Webhook secret is not configured in production" },
        { status: 500 }
      );
    }

    if (webhookSecret && !webhookSecret.includes("placeholder")) {
      if (!signature || !isValidHexSignature(signature)) {
        return NextResponse.json(
          { error: "Missing or invalid webhook signature format" },
          { status: 400 }
        );
      }

      const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      if (!timingSafeEqualHex(expectedSignature, signature)) {
        return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
      }
    } else {
      if (isProduction) {
        return NextResponse.json({ error: "Webhook verification failed" }, { status: 400 });
      }
    }

    // 2. Parse payload safely
    let event: Record<string, any>;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON webhook payload" }, { status: 400 });
    }

    const eventType = event?.event;
    const paymentEntity = event?.payload?.payment?.entity;
    const rzpOrderId = paymentEntity?.order_id;
    const rzpPaymentId = paymentEntity?.id;

    // 3. Stable, deterministic eventId extraction (prefer header, then payload id, then deterministic fallback)
    const headerEventId = req.headers.get("x-razorpay-event-id");
    const eventId =
      headerEventId?.trim() ||
      (typeof event?.event_id === "string" ? event.event_id.trim() : undefined) ||
      (typeof event?.id === "string" ? event.id.trim() : undefined) ||
      (rzpPaymentId ? `rzp_${eventType}_${rzpPaymentId}` : undefined) ||
      (rzpOrderId ? `rzp_${eventType}_${rzpOrderId}` : undefined);

    if (!eventId) {
      return NextResponse.json({ error: "Unable to extract stable event ID" }, { status: 400 });
    }

    // 4. Atomic Ingestion & Deduplication
    const now = new Date();
    let eventDoc: IWebhookEvent;

    try {
      eventDoc = await WebhookEvent.create({
        provider: "RAZORPAY",
        eventId,
        eventType: eventType || "unknown",
        payload: event,
        status: "RECEIVED",
        attempts: 0,
      });
    } catch (err: unknown) {
      // Duplicate Key error on { provider: 1, eventId: 1 }
      if (err && typeof err === "object" && "code" in err && (err as { code: number }).code === 11000) {
        const existing = await WebhookEvent.findOne({ provider: "RAZORPAY", eventId });
        if (!existing) {
          return NextResponse.json({ status: "already_processed" }, { status: 200 });
        }

        // A. If already PROCESSED or DUPLICATE, return idempotent 200
        if (existing.status === "PROCESSED" || existing.status === "DUPLICATE") {
          return NextResponse.json({ status: "already_processed" }, { status: 200 });
        }

        // B. If actively being processed by a live worker lease, return in-flight
        if (existing.status === "PROCESSING" && existing.leaseExpiresAt && existing.leaseExpiresAt > now) {
          return NextResponse.json({ status: "processing_in_progress" }, { status: 200 });
        }

        // C. Recoverable event: reuse existing record for claiming
        eventDoc = existing;
      } else {
        throw err;
      }
    }

    // 5. Worker Lease Claiming using CAS
    const workerId = `wh_rzp_${crypto.randomUUID().slice(0, 8)}`;
    const leaseDurationMs = 60 * 1000; // 60-second lease
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);

    const claimed = await WebhookEvent.findOneAndUpdate(
      {
        provider: "RAZORPAY",
        eventId,
        $or: [
          { status: "RECEIVED", leaseExpiresAt: { $exists: false } },
          { status: "RECEIVED", leaseExpiresAt: null },
          { status: "RECEIVED", leaseExpiresAt: { $lt: now } },
          { status: "PROCESSING", leaseExpiresAt: { $lt: now } },
          { status: "FAILED", attempts: { $lt: 5 } },
          { status: "INCOMPLETE", attempts: { $lt: 5 } },
        ],
      },
      {
        $set: {
          status: "PROCESSING",
          workerId,
          leaseExpiresAt,
        },
        $inc: { attempts: 1 },
      },
      { new: true }
    );

    if (!claimed) {
      return NextResponse.json({ status: "processing_in_progress" }, { status: 200 });
    }

    // 6. Safe Event Processing
    try {
      if (eventType === "payment.captured") {
        if (!rzpOrderId || !rzpPaymentId) {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "INCOMPLETE",
                error: "payment.captured event missing order_id or payment id",
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ status: "incomplete_payload" }, { status: 200 });
        }

        // Match Payment Record
        const payment = await Payment.findOne({
          provider: "RAZORPAY",
          providerOrderId: rzpOrderId,
        });

        if (!payment) {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "FAILED",
                error: `No matching payment record found for Razorpay order ${rzpOrderId}`,
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ error: "Payment record not found" }, { status: 200 });
        }

        // Match NIYAT Order
        const order = await Order.findById(payment.orderId);
        if (!order) {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "FAILED",
                error: `Order ${payment.orderId} associated with payment not found`,
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ error: "Order not found" }, { status: 200 });
        }

        // Verify order payment method and amount
        if (order.paymentMethod !== "RAZORPAY") {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "FAILED",
                error: `Order payment method is '${order.paymentMethod}', expected 'RAZORPAY'`,
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ error: "Payment method mismatch" }, { status: 200 });
        }

        if (paymentEntity.currency !== "INR" || order.currency !== "INR") {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "FAILED",
                error: `Currency mismatch: payment currency '${paymentEntity.currency}', order currency '${order.currency}'`,
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ error: "Currency mismatch" }, { status: 200 });
        }

        if (Number(paymentEntity.amount) !== order.totalPaise) {
          await WebhookEvent.findOneAndUpdate(
            { _id: claimed._id, workerId },
            {
              $set: {
                status: "FAILED",
                error: `Amount mismatch: captured amount ${paymentEntity.amount} paise vs order total ${order.totalPaise} paise`,
                leaseExpiresAt: null,
              },
            }
          );
          return NextResponse.json({ error: "Amount mismatch" }, { status: 200 });
        }

        // Update Payment record
        payment.status = "PAID";
        payment.providerPaymentId = rzpPaymentId;
        payment.paidAt = new Date();
        payment.signatureVerified = true;
        await payment.save();

        // Update Order if not already PAID
        if (order.paymentStatus !== "PAID") {
          order.paymentStatus = "PAID";
          order.fulfilmentStatus = "CONFIRMED";
          if (!order.statusHistory) order.statusHistory = [];
          order.statusHistory.push({
            type: "PAYMENT",
            to: "PAID",
            actorType: "WEBHOOK",
            reason: `Razorpay webhook payment.captured (${rzpPaymentId})`,
            at: new Date(),
          });

          // Idempotent stock deduction
          if (!order.stockAppliedAt) {
            for (const item of order.items) {
              await Product.findByIdAndUpdate(item.productId, {
                $inc: { stockQuantity: -item.quantity },
              });
            }
            order.stockAppliedAt = new Date();
          }

          // Idempotent coupon usage
          if (order.coupon?.code && !order.couponAppliedAt) {
            await Coupon.findOneAndUpdate(
              { code: order.coupon.code.toUpperCase() },
              { $inc: { usedCount: 1 } }
            );
            order.couponAppliedAt = new Date();
          }

          await order.save();
        }

        await sendOrderConfirmationEmail(order);
      } else if (eventType === "payment.failed") {
        if (rzpOrderId) {
          const payment = await Payment.findOne({
            provider: "RAZORPAY",
            providerOrderId: rzpOrderId,
          });

          if (payment) {
            const order = await Order.findById(payment.orderId);

            // CRITICAL: Never downgrade an already-paid order to FAILED
            if (order && order.paymentStatus === "PAID") {
              console.warn(
                `[Razorpay Webhook] Received payment.failed for already paid order ${order.orderNumber}. Preserving PAID status.`
              );
            } else if (payment.status !== "PAID") {
              payment.status = "FAILED";
              payment.failureCode = paymentEntity?.error_code;
              payment.failureDescription = paymentEntity?.error_description;
              await payment.save();

              if (order && order.paymentStatus !== "PAID") {
                order.paymentStatus = "FAILED";
                await order.save();
              }
            }
          }
        }
      }

      // 7. Mark event PROCESSED upon verified completion
      await WebhookEvent.findOneAndUpdate(
        { _id: claimed._id, workerId },
        {
          $set: {
            status: "PROCESSED",
            processedAt: new Date(),
            leaseExpiresAt: null,
          },
        }
      );

      return NextResponse.json({ status: "ok" }, { status: 200 });
    } catch (processErr: unknown) {
      const errMsg = processErr instanceof Error ? processErr.message : String(processErr);
      console.error(`[Razorpay Webhook] Error processing event ${eventId}:`, processErr);

      // Keep event retryable by releasing worker lease and marking FAILED
      await WebhookEvent.findOneAndUpdate(
        { _id: claimed._id, workerId },
        {
          $set: {
            status: "FAILED",
            error: errMsg,
            leaseExpiresAt: null,
          },
        }
      );

      return NextResponse.json({ error: "Webhook processing failure" }, { status: 500 });
    }
  } catch (error: unknown) {
    console.error("[Razorpay Webhook] Fatal webhook error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
