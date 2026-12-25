import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { getApps, deleteApp } from "firebase-admin/app";
import { NextRequest } from "next/server";
import Razorpay from "razorpay";
import { POST as verifyPayment } from "../app/api/payments/razorpay/verify/route";
import { POST as handleRazorpayWebhook } from "../app/api/webhooks/razorpay/route";
import { Order } from "../models/Order";
import { Payment } from "../models/Payment";
import { Product } from "../models/Product";
import { Coupon } from "../models/Coupon";
import { WebhookEvent } from "../models/WebhookEvent";
import { UserProfile } from "../models/UserProfile";
import { serverEnv } from "../lib/config/env";
import { generateGuestOrderToken } from "../lib/auth/guest-token";

describe("Razorpay Security & Payment Verification Unit Tests", () => {
  const originalEnv = { ...process.env };
  const originalServerEnv = { ...serverEnv };

  const TEST_KEY_ID = "rzp_live_test_key_001";
  const TEST_KEY_SECRET = "rzp_live_test_secret_002";
  const TEST_WEBHOOK_SECRET = "rzp_live_webhook_secret_003";
  const TEST_JWT_SECRET = "test_jwt_secret_32chars_required!!";

  let origOrderFindById: any;
  let origPaymentFindOne: any;
  let origProductFindByIdAndUpdate: any;
  let origCouponFindOneAndUpdate: any;
  let origWebhookCreate: any;
  let origWebhookFindOne: any;
  let origWebhookFindOneAndUpdate: any;
  let origUserProfileFindById: any;
  let origAddResources: any;

  let mockOrder: any;
  let mockPayment: any;
  let inMemoryWebhookEvents: Map<string, any>;
  let productUpdateCalls: Array<{ id: string; update: any }>;
  let couponUpdateCalls: Array<{ filter: any; update: any }>;
  let mockRzpFetchResult: any;
  let mockRzpFetchError: Error | null;

  function generateValidSignature(orderId: string, paymentId: string, secret = TEST_KEY_SECRET): string {
    return crypto
      .createHmac("sha256", secret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
  }

  function generateValidWebhookSignature(rawBody: string, secret = TEST_WEBHOOK_SECRET): string {
    return crypto
      .createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    (process.env as any).NODE_ENV = "test";
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/niyat_test";
    (process.env as any).ENABLE_DEV_MOCK_PAYMENTS = "false";
    process.env.RAZORPAY_KEY_ID = TEST_KEY_ID;
    process.env.RAZORPAY_KEY_SECRET = TEST_KEY_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

    (serverEnv as any).NODE_ENV = "test";
    (serverEnv as any).MONGODB_URI = "mongodb://127.0.0.1:27017/niyat_test";
    (serverEnv as any).RAZORPAY_KEY_ID = TEST_KEY_ID;
    (serverEnv as any).RAZORPAY_KEY_SECRET = TEST_KEY_SECRET;
    (serverEnv as any).RAZORPAY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;

    // Avoid real DB connection attempts
    (global as any).mongooseCache = {
      conn: { connection: { readyState: 1 } } as any,
      promise: null,
    };

    inMemoryWebhookEvents = new Map();
    productUpdateCalls = [];
    couponUpdateCalls = [];
    mockRzpFetchError = null;

    mockOrder = {
      _id: "order_66f001",
      orderNumber: "NIY-2026-0001",
      userId: "user_customer_1",
      customer: {
        name: "Aadya Sharma",
        email: "aadya@niyat.in",
        phone: "9876543210",
      },
      paymentMethod: "RAZORPAY",
      paymentStatus: "PENDING",
      fulfilmentStatus: "CONFIRMED",
      currency: "INR",
      totalPaise: 199900,
      items: [
        {
          productId: "prod_glow_01",
          productName: "Glow Serum",
          sku: "NIY-GLOW-30",
          quantity: 2,
          unitPricePaise: 99950,
          discountPaise: 0,
        },
      ],
      coupon: {
        code: "WELCOME10",
        discountPaise: 10000,
      },
      statusHistory: [],
      stockAppliedAt: undefined,
      couponAppliedAt: undefined,
      save: async function () {
        return this;
      },
    };

    mockPayment = {
      _id: "pay_rec_001",
      orderId: "order_66f001",
      provider: "RAZORPAY",
      providerOrderId: "order_rzp_123",
      providerPaymentId: null,
      amountPaise: 199900,
      currency: "INR",
      status: "CREATED",
      signatureVerified: false,
      save: async function () {
        return this;
      },
    };

    mockRzpFetchResult = {
      id: "pay_rzp_456",
      order_id: "order_rzp_123",
      status: "captured",
      amount: 199900,
      currency: "INR",
    };

    // Stubs
    origOrderFindById = Order.findById;
    origPaymentFindOne = Payment.findOne;
    origProductFindByIdAndUpdate = Product.findByIdAndUpdate;
    origCouponFindOneAndUpdate = Coupon.findOneAndUpdate;
    origWebhookCreate = WebhookEvent.create;
    origWebhookFindOne = WebhookEvent.findOne;
    origWebhookFindOneAndUpdate = WebhookEvent.findOneAndUpdate;
    origUserProfileFindById = UserProfile.findById;
    origAddResources = (Razorpay.prototype as any).addResources;

    Order.findById = (async (id: any) => {
      if (mockOrder && String(mockOrder._id) === String(id)) return mockOrder;
      return null;
    }) as any;

    Payment.findOne = (async (query: any) => {
      if (!mockPayment) return null;
      if (query.provider && query.provider !== mockPayment.provider) return null;
      if (query.orderId && String(mockPayment.orderId) !== String(query.orderId)) return null;
      if (query.providerOrderId && mockPayment.providerOrderId !== query.providerOrderId) return null;
      return mockPayment;
    }) as any;

    Product.findByIdAndUpdate = (async (id: string, update: any) => {
      productUpdateCalls.push({ id, update });
      return {};
    }) as any;

    Coupon.findOneAndUpdate = (async (filter: any, update: any) => {
      couponUpdateCalls.push({ filter, update });
      return {};
    }) as any;

    UserProfile.findById = (async (id: any) => {
      if (id === "user_customer_1") {
        return {
          _id: "user_customer_1",
          email: "aadya@niyat.in",
          name: "Aadya Sharma",
          role: "CUSTOMER",
          status: "ACTIVE",
        };
      }
      if (id === "user_unrelated_2") {
        return {
          _id: "user_unrelated_2",
          email: "stranger@niyat.in",
          name: "Stranger",
          role: "CUSTOMER",
          status: "ACTIVE",
        };
      }
      return null;
    }) as any;

    WebhookEvent.create = (async (doc: any) => {
      const key = `${doc.provider}:${doc.eventId}`;
      if (inMemoryWebhookEvents.has(key)) {
        const err: any = new Error("Duplicate key");
        err.code = 11000;
        throw err;
      }
      const saved = { _id: `whe_${Date.now()}_${Math.random()}`, attempts: 0, ...doc };
      inMemoryWebhookEvents.set(key, saved);
      return saved;
    }) as any;

    WebhookEvent.findOne = (async (query: any) => {
      const key = `${query.provider}:${query.eventId}`;
      return inMemoryWebhookEvents.get(key) || null;
    }) as any;

    WebhookEvent.findOneAndUpdate = (async (filter: any, update: any) => {
      let doc: any = null;
      if (filter.provider && filter.eventId) {
        doc = inMemoryWebhookEvents.get(`${filter.provider}:${filter.eventId}`);
      } else if (filter._id) {
        for (const d of inMemoryWebhookEvents.values()) {
          if (String(d._id) === String(filter._id)) {
            doc = d;
            break;
          }
        }
      }
      if (!doc) return null;

      if (update.$set) Object.assign(doc, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          doc[k] = (doc[k] || 0) + (v as number);
        }
      }
      return doc;
    }) as any;

    (Razorpay.prototype as any).addResources = function () {
      origAddResources.call(this);
      this.payments.fetch = async (id: string) => {
        if (mockRzpFetchError) throw mockRzpFetchError;
        return (
          mockRzpFetchResult || {
            id,
            order_id: "order_rzp_123",
            status: "captured",
            amount: 199900,
            currency: "INR",
          }
        );
      };
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    Object.assign(serverEnv, originalServerEnv);
    Order.findById = origOrderFindById;
    Payment.findOne = origPaymentFindOne;
    Product.findByIdAndUpdate = origProductFindByIdAndUpdate;
    Coupon.findOneAndUpdate = origCouponFindOneAndUpdate;
    WebhookEvent.create = origWebhookCreate;
    WebhookEvent.findOne = origWebhookFindOne;
    WebhookEvent.findOneAndUpdate = origWebhookFindOneAndUpdate;
    UserProfile.findById = origUserProfileFindById;
    (Razorpay.prototype as any).addResources = origAddResources;
  });

  after(async () => {
    for (const app of getApps()) {
      try {
        await deleteApp(app);
      } catch (_) {}
    }

    try {
      await mongoose.disconnect();
    } catch (_) {}

    const handles = (process as any)._getActiveHandles?.() || [];
    for (const handle of handles) {
      if (typeof handle?.unref === "function") {
        handle.unref();
      }
    }
  });

  function makeAuthHeader(profileId: string) {
    const token = jwt.sign({ profileId }, TEST_JWT_SECRET);
    return `Bearer ${token}`;
  }

  // 1. Correct signature and captured payment: SUCCESS
  test("1. Correct signature and captured payment: SUCCESS with inventory & coupon recorded", async () => {
    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.data.paymentStatus, "PAID");

    assert.strictEqual(mockPayment.status, "PAID");
    assert.strictEqual(mockPayment.providerPaymentId, "pay_rzp_456");
    assert.strictEqual(mockOrder.paymentStatus, "PAID");
    assert.ok(mockOrder.stockAppliedAt);
    assert.ok(mockOrder.couponAppliedAt);
    assert.strictEqual(productUpdateCalls.length, 1);
    assert.strictEqual(couponUpdateCalls.length, 1);
  });

  // 2. Incorrect signature: REJECTED
  test("2. Incorrect signature: REJECTED and marks payment attempt FAILED", async () => {
    const badSignature = "a".repeat(64); // Valid 64-hex format, but wrong HMAC
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: badSignature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.error.code, "PAYMENT_VERIFICATION_FAILED");
    assert.strictEqual(mockPayment.status, "FAILED");
    assert.strictEqual(mockPayment.failureCode, "BAD_SIGNATURE");
  });

  // 3. Missing production webhook/payment secret: REJECTED
  test("3. Missing production secret fails closed with 500 error", async () => {
    (process.env as any).NODE_ENV = "production";
    (serverEnv as any).NODE_ENV = "production";
    delete process.env.RAZORPAY_KEY_SECRET;
    (serverEnv as any).RAZORPAY_KEY_SECRET = undefined;

    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: "mock_signature_valid",
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 500);
    const data = await res.json();
    assert.strictEqual(data.error.code, "CONFIGURATION_ERROR");
  });

  // 4. Mock verification in production: REJECTED
  test("4. Mock verification in production is strictly REJECTED", async () => {
    (process.env as any).NODE_ENV = "production";
    (serverEnv as any).NODE_ENV = "production";

    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: "mock_signature_valid",
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error.code, "PAYMENT_VERIFICATION_FAILED");
  });

  // 5. Wrong Razorpay order ID: REJECTED
  test("5. Wrong Razorpay order ID returned by API is REJECTED", async () => {
    mockRzpFetchResult = {
      id: "pay_rzp_456",
      order_id: "order_rzp_DIFFERENT_999",
      status: "captured",
      amount: 199900,
      currency: "INR",
    };

    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error.code, "PAYMENT_VERIFICATION_FAILED");
    assert.strictEqual(mockPayment.status, "FAILED");
    assert.strictEqual(mockPayment.failureCode, "ORDER_MISMATCH");
  });

  // 6. Wrong NIYAT order ID: REJECTED
  test("6. Non-existent NIYAT order ID returns 404 NOT_FOUND", async () => {
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_non_existent",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: generateValidSignature("order_rzp_123", "pay_rzp_456"),
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 404);
    const data = await res.json();
    assert.strictEqual(data.error.code, "NOT_FOUND");
  });

  // 7. Wrong payment amount: REJECTED
  test("7. Payment amount mismatch is REJECTED", async () => {
    // Payment record amount differs from order total
    mockPayment.amountPaise = 150000;

    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error.code, "AMOUNT_MISMATCH");
  });

  // 8. Wrong currency: REJECTED
  test("8. Non-INR currency is REJECTED", async () => {
    mockOrder.currency = "USD";

    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error.code, "INVALID_CURRENCY");
  });

  // 9. Payment not captured: REJECTED
  test("9. Uncaptured payment status is REJECTED", async () => {
    mockRzpFetchResult = {
      id: "pay_rzp_456",
      order_id: "order_rzp_123",
      status: "authorized", // not captured
      amount: 199900,
      currency: "INR",
    };

    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error.code, "PAYMENT_NOT_CAPTURED");
    assert.strictEqual(mockPayment.status, "FAILED");
    assert.strictEqual(mockPayment.failureCode, "PAYMENT_NOT_CAPTURED");
  });

  // 10. Payment already processed: idempotent success
  test("10. Payment already processed: returns idempotent success, or CONFLICT if payment ID differs", async () => {
    // 10a. Matching payment ID -> idempotent success
    mockOrder.paymentStatus = "PAID";
    mockPayment.status = "PAID";
    mockPayment.providerPaymentId = "pay_rzp_456";

    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: generateValidSignature("order_rzp_123", "pay_rzp_456"),
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.data.alreadyProcessed, true);

    // 10b. Differing payment ID -> 409 CONFLICT
    const conflictReq = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_customer_1"),
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_CONFLICT_999",
        razorpaySignature: generateValidSignature("order_rzp_123", "pay_rzp_CONFLICT_999"),
      }),
    });

    const conflictRes = await verifyPayment(conflictReq);
    assert.strictEqual(conflictRes.status, 409);
    const conflictData = await conflictRes.json();
    assert.strictEqual(conflictData.error.code, "CONFLICT");
  });

  // 11. Guest order authorization: preserved
  test("11. Guest checkout with valid guest order token is authorized", async () => {
    const guestToken = generateGuestOrderToken({
      orderId: "order_66f001",
      orderNumber: "NIY-2026-0001",
      phone: "9876543210",
    });

    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-guest-order-token": guestToken,
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.data.paymentStatus, "PAID");
  });

  // 12. Unrelated customer: REJECTED
  test("12. Unrelated customer attempting to verify another user's order is FORBIDDEN", async () => {
    const signature = generateValidSignature("order_rzp_123", "pay_rzp_456");
    const req = new NextRequest("http://localhost:3000/api/payments/razorpay/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: makeAuthHeader("user_unrelated_2"), // Different user!
      },
      body: JSON.stringify({
        orderId: "order_66f001",
        razorpayOrderId: "order_rzp_123",
        razorpayPaymentId: "pay_rzp_456",
        razorpaySignature: signature,
      }),
    });

    const res = await verifyPayment(req);
    assert.strictEqual(res.status, 403);
    const data = await res.json();
    assert.strictEqual(data.error.code, "FORBIDDEN");
  });

  // 13. Webhook: Valid captured event processed
  test("13. Webhook payment.captured event processes order & updates inventory", async () => {
    const eventPayload = {
      event: "payment.captured",
      event_id: "evt_captured_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_456",
            order_id: "order_rzp_123",
            amount: 199900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    };

    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_captured_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.status, "ok");

    assert.strictEqual(mockPayment.status, "PAID");
    assert.strictEqual(mockOrder.paymentStatus, "PAID");
    assert.ok(mockOrder.stockAppliedAt);
    assert.ok(mockOrder.couponAppliedAt);
    assert.strictEqual(productUpdateCalls.length, 1);
    assert.strictEqual(couponUpdateCalls.length, 1);
  });

  // 14. Webhook: Invalid signature rejected
  test("14. Webhook with invalid signature is rejected with 400", async () => {
    const rawBody = JSON.stringify({ event: "payment.captured" });
    const badSignature = "b".repeat(64);

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": badSignature,
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.error, "Invalid webhook signature");
  });

  // 15. Webhook: Missing production secret rejected
  test("15. Webhook in production with missing secret returns 500", async () => {
    (process.env as any).NODE_ENV = "production";
    (serverEnv as any).NODE_ENV = "production";
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    (serverEnv as any).RAZORPAY_WEBHOOK_SECRET = undefined;

    const rawBody = JSON.stringify({ event: "payment.captured" });
    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": "a".repeat(64),
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 500);
    const data = await res.json();
    assert.match(data.error, /secret is not configured/i);
  });

  // 16. Webhook: Duplicate event - no duplicate stock deduction
  test("16. Duplicate webhook event returns already_processed without duplicate stock deduction", async () => {
    const eventPayload = {
      event: "payment.captured",
      event_id: "evt_dup_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_456",
            order_id: "order_rzp_123",
            amount: 199900,
            currency: "INR",
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    // Pre-seed event as PROCESSED in in-memory store
    inMemoryWebhookEvents.set("RAZORPAY:evt_dup_001", {
      provider: "RAZORPAY",
      eventId: "evt_dup_001",
      status: "PROCESSED",
      attempts: 1,
    });

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_dup_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.status, "already_processed");
    assert.strictEqual(productUpdateCalls.length, 0, "Stock must NOT be deducted again");
    assert.strictEqual(couponUpdateCalls.length, 0, "Coupon must NOT be incremented again");
  });

  // 17. Webhook: Failed payment event updates failure status
  test("17. Webhook payment.failed event marks unpaid order and payment as FAILED", async () => {
    const eventPayload = {
      event: "payment.failed",
      event_id: "evt_fail_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_failed_01",
            order_id: "order_rzp_123",
            error_code: "BAD_REQUEST_ERROR",
            error_description: "Payment failed due to card decline",
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_fail_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(mockPayment.status, "FAILED");
    assert.strictEqual(mockPayment.failureCode, "BAD_REQUEST_ERROR");
    assert.strictEqual(mockOrder.paymentStatus, "FAILED");
  });

  // 18. Webhook: Failed event followed by retry handled safely
  test("18. Failed event redelivery is safely claimed via CAS worker lease and processed", async () => {
    const eventPayload = {
      event: "payment.captured",
      event_id: "evt_retry_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_456",
            order_id: "order_rzp_123",
            amount: 199900,
            currency: "INR",
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    // Existing event in FAILED state with 1 attempt
    inMemoryWebhookEvents.set("RAZORPAY:evt_retry_001", {
      _id: "wh_retry_doc",
      provider: "RAZORPAY",
      eventId: "evt_retry_001",
      status: "FAILED",
      attempts: 1,
      leaseExpiresAt: null,
    });

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_retry_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 200);
    const doc = inMemoryWebhookEvents.get("RAZORPAY:evt_retry_001");
    assert.strictEqual(doc.status, "PROCESSED");
    assert.strictEqual(doc.attempts, 2);
  });

  // 19. Webhook: Already-paid order receiving failed event remains PAID
  test("19. Already-paid order receiving late payment.failed event remains PAID", async () => {
    mockOrder.paymentStatus = "PAID";
    mockPayment.status = "PAID";

    const eventPayload = {
      event: "payment.failed",
      event_id: "evt_late_fail_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_late_fail",
            order_id: "order_rzp_123",
            error_code: "GATEWAY_TIMEOUT",
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_late_fail_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(
      mockOrder.paymentStatus,
      "PAID",
      "Order must NEVER be downgraded from PAID to FAILED"
    );
    assert.strictEqual(mockPayment.status, "PAID");
  });

  // 20. Webhook: Event processing failure remains retryable
  test("20. Processing failure releases worker lease and keeps event retryable", async () => {
    const eventPayload = {
      event: "payment.captured",
      event_id: "evt_err_001",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_456",
            order_id: "order_rzp_123",
            amount: 199900,
            currency: "INR",
          },
        },
      },
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = generateValidWebhookSignature(rawBody);

    // Force an unexpected runtime error during event processing
    Payment.findOne = (async () => {
      throw new Error("Simulated database read timeout during webhook processing");
    }) as any;

    const req = new NextRequest("http://localhost:3000/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": "evt_err_001",
      },
      body: rawBody,
    });

    const res = await handleRazorpayWebhook(req);
    assert.strictEqual(res.status, 500);
    const doc = inMemoryWebhookEvents.get("RAZORPAY:evt_err_001");
    assert.ok(doc);
    assert.strictEqual(doc.status, "FAILED");
    assert.strictEqual(doc.leaseExpiresAt, null, "Lease must be released for retries");
    assert.match(doc.error, /Simulated database read timeout/i);
  });
});
