import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { NextRequest } from "next/server";
import { getApps, deleteApp } from "firebase-admin/app";
import { Order } from "../models/Order";
import { WebhookEvent } from "../models/WebhookEvent";
import { UserProfile } from "../models/UserProfile";
import { serverEnv } from "../lib/config/env";
import { resetRateLimits } from "../lib/security/rate-limiter";
import {
  buildShiprocketOrderFinancials,
  createShiprocketOrder,
  assignAwb,
  generateShippingLabel,
  scheduleCourierPickup,
  generateManifest,
  cancelAwbShipment,
  requestEmergencyOverride,
  approveEmergencyOverride,
  reconcileShipment,
  adminForceResetShipment,
  processShiprocketWebhook,
  ShiprocketClient,
  ShiprocketAuthManager,
  ShiprocketValidationError,
  ShiprocketServerError,
  ShiprocketConfigError,
} from "../lib/shiprocket";
import { POST as logisticsWebhookPost } from "../app/api/webhooks/logistics/route";
import { POST as createShipmentRoute } from "../app/api/admin/orders/[orderId]/shipment/create/route";
import { POST as serviceabilityRoute } from "../app/api/admin/orders/[orderId]/shipment/serviceability/route";
import { POST as schedulePickupRoute } from "../app/api/admin/orders/[orderId]/shipment/schedule-pickup/route";
import { GET as trackOrderRoute } from "../app/api/orders/track/route";

describe("Shiprocket Integration Hardening — Direct Integration Tests", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  let origOrderFindById: any;
  let origOrderFindOne: any;
  let origOrderUpdateOne: any;
  let origOrderFindByIdAndUpdate: any;
  let origOrderFindOneAndUpdate: any;
  let origWebhookCreate: any;
  let origWebhookFindOne: any;
  let origWebhookFindOneAndUpdate: any;
  let origUserFindById: any;
  let origStartSession: any;

  let inMemoryOrder: any;
  let inMemoryWebhookEvents: Map<string, any>;
  let lastOrderUpdateCall: any;

  function deepSet(obj: any, path: string, val: any) {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") {
        cur[parts[i]] = {};
      }
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }

  function deepGet(obj: any, path: string) {
    return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
  }

  function applyMongoUpdate(doc: any, update: any) {
    if (!doc || !update) return;
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        deepSet(doc, k, v);
      }
    }
    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        let arr = deepGet(doc, k);
        if (!Array.isArray(arr)) {
          arr = [];
          deepSet(doc, k, arr);
        }
        if (v && typeof v === "object" && "$each" in v && Array.isArray((v as any).$each)) {
          arr.push(...(v as any).$each);
        } else {
          arr.push(v);
        }
      }
    }
    if (update.$addToSet) {
      for (const [k, v] of Object.entries(update.$addToSet)) {
        let arr = deepGet(doc, k);
        if (!Array.isArray(arr)) {
          arr = [];
          deepSet(doc, k, arr);
        }
        if (v && typeof v === "object" && "$each" in v && Array.isArray((v as any).$each)) {
          arr.push(...(v as any).$each);
        } else {
          arr.push(v);
        }
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        const prev = Number(deepGet(doc, k) || 0);
        deepSet(doc, k, prev + Number(v));
      }
    }
  }

  const validParcel = {
    weightGrams: 500,
    lengthCm: 15,
    breadthCm: 10,
    heightCm: 10,
  };

  function makeOrderDoc(overrides: Partial<any> = {}) {
    return {
      _id: "order_hardening_001",
      orderNumber: "NIY-20261201-1001",
      customer: {
        name: "Aarav Sharma",
        email: "aarav@niyat.in",
        phone: "9876543210",
      },
      shippingAddress: {
        recipientName: "Aarav Sharma",
        phone: "9876543210",
        addressLine1: "42 Park Street",
        addressLine2: "Floor 3",
        city: "Guwahati",
        state: "Assam",
        postalCode: "781001",
        country: "IN",
      },
      items: [
        {
          productId: "prod_1",
          productName: "NIYAT Saffron Radiance Serum",
          sku: "NIY-SRS-30",
          sizeLabel: "30ml",
          unitPricePaise: 100000,
          quantity: 1,
          discountPaise: 0,
          lineTotalPaise: 100000,
        },
      ],
      subtotalPaise: 100000,
      discountPaise: 0,
      shippingPaise: 0,
      taxPaise: 15254,
      totalPaise: 100000,
      currency: "INR",
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      statusHistory: [],
      createdAt: new Date("2026-12-01T10:00:00Z"),
      shipment: {
        shipmentState: "IDLE",
        trackingActivities: [],
        carrierCancellations: [],
        awbCancellations: [],
        requiresReview: false,
      },
      ...overrides,
    };
  }

  function makeAdminToken(profileId = "admin_user_1") {
    return jwt.sign({ profileId }, serverEnv.JWT_SECRET);
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    (process.env as any).NODE_ENV = "test";
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/niyat_test";
    process.env.SHIPROCKET_API_EMAIL = "ops@niyat.in";
    process.env.SHIPROCKET_API_PASSWORD = "secret_password_123";
    process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION = "home";
    process.env.SHIPROCKET_WAREHOUSE_PIN = "783101";
    process.env.SHIPROCKET_WEBHOOK_SECRET = "sr_webhook_secret_key_2026";
    resetRateLimits();
    ShiprocketAuthManager.resetInstance();

    (global as any).mongooseCache = {
      conn: { connection: { readyState: 1 } } as any,
      promise: null,
    };

    inMemoryOrder = makeOrderDoc();
    inMemoryWebhookEvents = new Map();
    lastOrderUpdateCall = null;

    origOrderFindById = Order.findById;
    origOrderFindOne = Order.findOne;
    origOrderUpdateOne = Order.updateOne;
    origOrderFindByIdAndUpdate = Order.findByIdAndUpdate;
    origOrderFindOneAndUpdate = Order.findOneAndUpdate;
    origWebhookCreate = WebhookEvent.create;
    origWebhookFindOne = WebhookEvent.findOne;
    origWebhookFindOneAndUpdate = WebhookEvent.findOneAndUpdate;
    origUserFindById = UserProfile.findById;
    origStartSession = mongoose.startSession;

    Order.findById = (async (id: any) => {
      if (inMemoryOrder && String(inMemoryOrder._id) === String(id)) {
        return inMemoryOrder;
      }
      return null;
    }) as any;

    Order.findOne = ((query: any) => {
      let matched: any = null;
      if (inMemoryOrder) {
        if (query?.orderNumber && inMemoryOrder.orderNumber === query.orderNumber) matched = inMemoryOrder;
        else if (query?.["shipment.awbCode"] && inMemoryOrder.shipment?.awbCode === query["shipment.awbCode"]) matched = inMemoryOrder;
        else if (query?.["shipment.shiprocketOrderId"] && inMemoryOrder.shipment?.shiprocketOrderId === query["shipment.shiprocketOrderId"]) matched = inMemoryOrder;
      }
      const resultObj: any = Promise.resolve(matched);
      resultObj.lean = async () => matched;
      return resultObj;
    }) as any;

    Order.updateOne = (async (_filter: any, update: any) => {
      lastOrderUpdateCall = update;
      if (inMemoryOrder && _filter?.shipment === null && inMemoryOrder.shipment == null) {
        applyMongoUpdate(inMemoryOrder, update);
        return { acknowledged: true, modifiedCount: 1 };
      }
      return { acknowledged: true, modifiedCount: 0 };
    }) as any;

    Order.findByIdAndUpdate = (async (id: any, update: any) => {
      lastOrderUpdateCall = { id, update };
      if (!inMemoryOrder || String(inMemoryOrder._id) !== String(id)) return null;
      applyMongoUpdate(inMemoryOrder, update);
      return inMemoryOrder;
    }) as any;

    Order.findOneAndUpdate = (async (filter: any, update: any) => {
      lastOrderUpdateCall = { filter, update };
      if (!inMemoryOrder || (filter?._id && String(inMemoryOrder._id) !== String(filter._id))) {
        return null;
      }
      if (filter?.["shipment.shipmentState"]?.$in) {
        const curState = inMemoryOrder.shipment?.shipmentState || "IDLE";
        if (!filter["shipment.shipmentState"].$in.includes(curState)) {
          return null;
        }
      }
      if (filter?.["shipment.operationId"] && inMemoryOrder.shipment?.operationId !== filter["shipment.operationId"]) {
        return null;
      }
      if (Array.isArray(filter?.$or) && filter.$or.some((clause: any) => "shipment.lockTimestamp" in clause)) {
        const curLockTs = inMemoryOrder.shipment?.lockTimestamp;
        const ltClause = filter.$or.find((c: any) => c?.["shipment.lockTimestamp"]?.$lt)?.["shipment.lockTimestamp"]?.$lt;
        const isUnlocked =
          curLockTs === undefined ||
          curLockTs === null ||
          (ltClause instanceof Date && new Date(curLockTs).getTime() < ltClause.getTime());
        if (!isUnlocked) {
          return null;
        }
      }
      if (filter?.["shipment.overrideRequest.requesterAdminId"]?.$ne) {
        if (
          inMemoryOrder.shipment?.overrideRequest?.requesterAdminId ===
          filter["shipment.overrideRequest.requesterAdminId"].$ne
        ) {
          return null;
        }
      }
      applyMongoUpdate(inMemoryOrder, update);
      return inMemoryOrder;
    }) as any;

    WebhookEvent.create = (async (doc: any) => {
      const key = `${doc.provider}:${doc.eventId}`;
      if (inMemoryWebhookEvents.has(key)) {
        const err: any = new Error("Duplicate key");
        err.code = 11000;
        throw err;
      }
      const saved = { _id: `whe_${Date.now()}_${Math.random()}`, attempts: 0, fenceVersion: 0, ...doc };
      inMemoryWebhookEvents.set(key, saved);
      return saved;
    }) as any;

    WebhookEvent.findOne = (async (query: any) => {
      const key = `${query.provider}:${query.eventId}`;
      return inMemoryWebhookEvents.get(key) || null;
    }) as any;

    WebhookEvent.findOneAndUpdate = (async (filter: any, update: any) => {
      let doc: any = null;
      if (filter?.provider && filter?.eventId) {
        doc = inMemoryWebhookEvents.get(`${filter.provider}:${filter.eventId}`);
      } else if (filter?._id) {
        for (const d of inMemoryWebhookEvents.values()) {
          if (String(d._id) === String(filter._id)) {
            doc = d;
            break;
          }
        }
      }
      if (!doc) return null;
      if (filter?.workerId && doc.workerId !== filter.workerId) return null;
      if (filter?.status && doc.status !== filter.status) return null;
      applyMongoUpdate(doc, update);
      return doc;
    }) as any;

    UserProfile.findById = (async (id: any) => {
      if (id === "admin_user_1") {
        return { _id: "admin_user_1", email: "admin1@niyat.in", name: "Admin One", role: "ADMIN", status: "ACTIVE" };
      }
      if (id === "admin_user_2") {
        return { _id: "admin_user_2", email: "admin2@niyat.in", name: "Admin Two", role: "ADMIN", status: "ACTIVE" };
      }
      if (id === "staff_user_1") {
        return { _id: "staff_user_1", email: "staff1@niyat.in", name: "Staff One", role: "STAFF", status: "ACTIVE" };
      }
      return null;
    }) as any;

    // Default transaction-capable mocked session
    mongoose.startSession = (async () => ({
      withTransaction: async (fn: () => Promise<void>) => {
        await fn();
      },
      endSession: async () => {},
    })) as any;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    ShiprocketAuthManager.resetInstance();
    resetRateLimits();
    Order.findById = origOrderFindById;
    Order.findOne = origOrderFindOne;
    Order.updateOne = origOrderUpdateOne;
    Order.findByIdAndUpdate = origOrderFindByIdAndUpdate;
    Order.findOneAndUpdate = origOrderFindOneAndUpdate;
    WebhookEvent.create = origWebhookCreate;
    WebhookEvent.findOne = origWebhookFindOne;
    WebhookEvent.findOneAndUpdate = origWebhookFindOneAndUpdate;
    UserProfile.findById = origUserFindById;
    mongoose.startSession = origStartSession;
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
      if (typeof handle?.unref === "function") handle.unref();
    }
  });

  // =========================================================================
  // PHASE 1: Financial Payload Tests
  // =========================================================================
  describe("Phase 1: Shiprocket Financial Payload & Reconciliation", () => {
    function capturingClient(capturedPayloads: any[]) {
      return {
        post: async (url: string, body: any) => {
          capturedPayloads.push({ url, body });
          return { order_id: 10001, shipment_id: 20001, status: "NEW", status_code: 1 };
        },
      } as unknown as ShiprocketClient;
    }

    test("1.1 Order without discount and shipping charge reconciles cleanly", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        subtotalPaise: 199900,
        discountPaise: 0,
        shippingPaise: 0,
        totalPaise: 199900,
        items: [{ productId: "p1", productName: "Glow Oil", sku: "NIY-GO-30", unitPricePaise: 199900, quantity: 1, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.sub_total, 1999);
      assert.strictEqual(p.shipping_charges, 0);
      assert.strictEqual(p.total_discount, 0);
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 1999);
    });

    test("1.2 Order with shipping charge passes shipping_charges and reconciles total", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        subtotalPaise: 49900,
        discountPaise: 0,
        shippingPaise: 9900,
        totalPaise: 59800,
        items: [{ productId: "p1", productName: "Face Wash", sku: "NIY-FW-100", unitPricePaise: 49900, quantity: 1, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.sub_total, 499);
      assert.strictEqual(p.shipping_charges, 99);
      assert.strictEqual(p.total_discount, 0);
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 598);
    });

    test("1.3 Order with coupon discount passes total_discount and reconciles total", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        subtotalPaise: 199900,
        discountPaise: 20000,
        shippingPaise: 0,
        totalPaise: 179900,
        items: [{ productId: "p1", productName: "Serum", sku: "NIY-S-30", unitPricePaise: 199900, quantity: 1, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.sub_total, 1999);
      assert.strictEqual(p.total_discount, 200);
      assert.strictEqual(p.shipping_charges, 0);
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 1799);
    });

    test("1.4 Order with both shipping charge and coupon discount reconciles accurately", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        subtotalPaise: 100000,
        discountPaise: 15000,
        shippingPaise: 9900,
        totalPaise: 94900,
        items: [{ productId: "p1", productName: "Night Cream", sku: "NIY-NC-50", unitPricePaise: 50000, quantity: 2, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.order_items[0].units, 2);
      assert.strictEqual(p.order_items[0].selling_price, 500);
      assert.strictEqual(p.sub_total, 1000);
      assert.strictEqual(p.total_discount, 150);
      assert.strictEqual(p.shipping_charges, 99);
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 949);
    });

    test("1.5 COD order sets payment_method=COD and collectable total matches order payable", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        paymentMethod: "COD",
        paymentStatus: "PENDING",
        fulfilmentStatus: "CONFIRMED",
        subtotalPaise: 89900,
        discountPaise: 10000,
        shippingPaise: 9900,
        totalPaise: 89800,
        items: [{ productId: "p1", productName: "Toner", sku: "NIY-T-100", unitPricePaise: 89900, quantity: 1, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.payment_method, "COD");
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 898);
    });

    test("1.6 Prepaid order sets payment_method=Prepaid and matches amount paid", async () => {
      const payloads: any[] = [];
      inMemoryOrder = makeOrderDoc({
        paymentMethod: "RAZORPAY",
        paymentStatus: "PAID",
        fulfilmentStatus: "CONFIRMED",
        subtotalPaise: 250000,
        discountPaise: 25000,
        shippingPaise: 0,
        totalPaise: 225000,
        items: [{ productId: "p1", productName: "Elixir", sku: "NIY-EL-50", unitPricePaise: 250000, quantity: 1, discountPaise: 0 }],
      });

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, capturingClient(payloads));
      const p = payloads[0].body;
      assert.strictEqual(p.payment_method, "Prepaid");
      assert.strictEqual(p.sub_total + p.shipping_charges - p.total_discount, 2250);
    });
  });

  // =========================================================================
  // PHASE 2 & 3 & 5: Sequential Locking, Retry, Pickup Date, Tracking URL
  // =========================================================================
  describe("Phase 2, 3 & 5: Locking, Sequential Recovery, Pickup Date & AWB Tracking", () => {
    test("2.1 Config/pickup location error before lock does NOT leave order stuck in CREATING_ORDER", async () => {
      (process.env as any).NODE_ENV = "production";
      delete process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION;

      await assert.rejects(
        async () => createShiprocketOrder(inMemoryOrder._id, validParcel),
        (err: unknown) => err instanceof ShiprocketConfigError
      );

      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "IDLE");
      assert.strictEqual(inMemoryOrder.shipment.operationId, undefined);
    });

    test("2.2 Enforces strict sequential prerequisites across Steps 2-5", async () => {
      // Cannot assign AWB before creating order
      await assert.rejects(
        () => assignAwb(inMemoryOrder._id, 10),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
      );

      // Cannot generate label before AWB assignment
      inMemoryOrder.shipment.shiprocketOrderId = 1001;
      inMemoryOrder.shipment.shiprocketShipmentId = 2001;
      inMemoryOrder.shipment.shipmentState = "ORDER_CREATED";
      await assert.rejects(
        () => generateShippingLabel(inMemoryOrder._id),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
      );

      // Cannot schedule pickup before label generation
      inMemoryOrder.shipment.awbCode = "AWB999";
      inMemoryOrder.shipment.shipmentState = "AWB_ASSIGNED";
      await assert.rejects(
        () => scheduleCourierPickup(inMemoryOrder._id),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
      );

      // Cannot generate manifest before pickup scheduling
      inMemoryOrder.shipment.labelUrl = "https://shiprocket.co/label.pdf";
      inMemoryOrder.shipment.shipmentState = "LABEL_GENERATED";
      await assert.rejects(
        () => generateManifest(inMemoryOrder._id),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
      );
    });

    test("2.3 Step-specific FAILED retry blocks wrong steps and allows only failed step retry", async () => {
      inMemoryOrder.shipment.shiprocketOrderId = 1001;
      inMemoryOrder.shipment.shiprocketShipmentId = 2001;
      inMemoryOrder.shipment.awbCode = "AWB_RETRY_1";
      inMemoryOrder.shipment.labelUrl = "https://shiprocket.co/label.pdf";
      inMemoryOrder.shipment.shipmentState = "FAILED";
      inMemoryOrder.shipment.lastFailedStep = "SCHEDULE_PICKUP";

      // Cannot re-create order, cannot re-assign AWB, cannot regenerate label, cannot skip to manifest
      await assert.rejects(() => createShiprocketOrder(inMemoryOrder._id, validParcel), /already been created/i);
      await assert.rejects(() => assignAwb(inMemoryOrder._id, 10), /already assigned/i);
      await assert.rejects(() => generateShippingLabel(inMemoryOrder._id), /last failed step is 'SCHEDULE_PICKUP'/i);
      await assert.rejects(() => generateManifest(inMemoryOrder._id), /Pickup must be scheduled/i);

      // Retrying SCHEDULE_PICKUP succeeds!
      const pickupClient = {
        post: async () => ({
          pickup_status: 1,
          response: { pickup_token_number: "PKP_123", pickup_scheduled_date: "2026-12-03" },
        }),
      } as unknown as ShiprocketClient;

      const res = await scheduleCourierPickup(inMemoryOrder._id, "2026-12-03", pickupClient);
      assert.strictEqual(res.shipment?.shipmentState, "PICKUP_SCHEDULED");
      assert.strictEqual(res.shipment?.pickupTokenNumber, "PKP_123");
    });

    test("2.4 RECONCILIATION_REQUIRED blocks all operational steps", async () => {
      inMemoryOrder.shipment.shiprocketOrderId = 1001;
      inMemoryOrder.shipment.shiprocketShipmentId = 2001;
      inMemoryOrder.shipment.awbCode = "AWB_REC_1";
      inMemoryOrder.shipment.labelUrl = "https://shiprocket.co/label.pdf";
      inMemoryOrder.shipment.pickupTokenNumber = "PKP_1";
      inMemoryOrder.shipment.shipmentState = "RECONCILIATION_REQUIRED";

      await assert.rejects(() => createShiprocketOrder(inMemoryOrder._id, validParcel), /RECONCILIATION_REQUIRED/);
      await assert.rejects(() => assignAwb(inMemoryOrder._id, 10), /RECONCILIATION_REQUIRED/);
      await assert.rejects(() => generateShippingLabel(inMemoryOrder._id), /RECONCILIATION_REQUIRED/);
      await assert.rejects(() => scheduleCourierPickup(inMemoryOrder._id), /RECONCILIATION_REQUIRED/);
      await assert.rejects(() => generateManifest(inMemoryOrder._id), /RECONCILIATION_REQUIRED/);
    });

    test("3.1 scheduleCourierPickup sends pickup_date as array when provided and omits when absent", async () => {
      const calls: any[] = [];
      const pickupClient = {
        post: async (_url: string, body: any) => {
          calls.push(body);
          return {
            pickup_status: 1,
            response: { pickup_token_number: "PKP_ARRAY", pickup_scheduled_date: "2026-12-05" },
          };
        },
      } as unknown as ShiprocketClient;

      // Case A: Date provided
      inMemoryOrder.shipment = {
        shiprocketOrderId: 1001,
        shiprocketShipmentId: 2001,
        awbCode: "AWB_P1",
        labelUrl: "https://shiprocket.co/label.pdf",
        shipmentState: "LABEL_GENERATED",
      };
      await scheduleCourierPickup(inMemoryOrder._id, "2026-12-05", pickupClient);
      assert.deepStrictEqual(calls[0], { shipment_id: [2001], pickup_date: ["2026-12-05"] });

      // Case B: Date omitted
      inMemoryOrder.shipment = {
        shiprocketOrderId: 1002,
        shiprocketShipmentId: 2002,
        awbCode: "AWB_P2",
        labelUrl: "https://shiprocket.co/label.pdf",
        shipmentState: "LABEL_GENERATED",
      };
      await scheduleCourierPickup(inMemoryOrder._id, undefined, pickupClient);
      assert.deepStrictEqual(calls[1], { shipment_id: [2002] });
      assert.strictEqual("pickup_date" in calls[1], false);
    });

    test("5.1 Full sequential pipeline saves automatic Shiprocket trackingUrl on assignAwb", async () => {
      const mockClient = {
        post: async (url: string) => {
          if (url === "/orders/create/adhoc") {
            return { order_id: 5511, shipment_id: 6622, status: "NEW", status_code: 1 };
          }
          if (url === "/courier/assign/awb") {
            return {
              awb_assign_status: 1,
              response: {
                data: {
                  awb_code: "AWB_AUTO_URL_77",
                  courier_company_id: 42,
                  courier_name: "Delhivery Surface",
                  shipment_id: 6622,
                },
              },
            };
          }
          if (url === "/courier/generate/label") {
            return { label_created: 1, label_url: "https://shiprocket.co/labels/6622.pdf" };
          }
          if (url === "/courier/generate/pickup") {
            return { pickup_status: 1, response: { pickup_token_number: "TOKEN_77" } };
          }
          if (url === "/manifests/generate") {
            return { status: 1, manifest_url: "https://shiprocket.co/manifests/6622.pdf" };
          }
          throw new Error(`Unexpected endpoint: ${url}`);
        },
      } as unknown as ShiprocketClient;

      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, mockClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "ORDER_CREATED");

      await assignAwb(inMemoryOrder._id, 42, mockClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "AWB_ASSIGNED");
      assert.strictEqual(inMemoryOrder.shipment.awbCode, "AWB_AUTO_URL_77");
      assert.strictEqual(inMemoryOrder.shipment.courierName, "Delhivery Surface");
      assert.strictEqual(inMemoryOrder.shipment.trackingUrl, "https://shiprocket.co/tracking/AWB_AUTO_URL_77");

      await generateShippingLabel(inMemoryOrder._id, mockClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "LABEL_GENERATED");

      await scheduleCourierPickup(inMemoryOrder._id, undefined, mockClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "PICKUP_SCHEDULED");

      await generateManifest(inMemoryOrder._id, mockClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "LOGISTICS_READY");
      assert.strictEqual(inMemoryOrder.shipment.manifestUrl, "https://shiprocket.co/manifests/6622.pdf");
    });

    test("8.1 cancelAwbShipment, requestEmergencyOverride & approveEmergencyOverride (two-person rule)", async () => {
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_TO_CANCEL",
        shipmentState: "AWB_ASSIGNED",
        awbCancellations: [],
        carrierCancellations: [],
      };

      const cancelClient = {
        post: async () => ({ status: 200, message: "Cancelled successfully" }),
      } as unknown as ShiprocketClient;

      await cancelAwbShipment(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in", "Wrong address", cancelClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "REASSIGNMENT_BLOCKED");
      assert.strictEqual(inMemoryOrder.shipment.requiresReview, true);
      assert.ok(inMemoryOrder.shipment.reviewIncidentId);

      await requestEmergencyOverride(
        inMemoryOrder._id,
        "admin_user_1",
        "admin1@niyat.in",
        "Customer confirmed alternate address",
        "TICKET-9921"
      );
      assert.strictEqual(inMemoryOrder.shipment.overrideRequest.status, "PENDING_APPROVAL");

      // Self-approval blocked
      await assert.rejects(
        () => approveEmergencyOverride(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in"),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 403
      );

      // Distinct second admin approves and unlocks reassignment
      const unlocked = await approveEmergencyOverride(
        inMemoryOrder._id,
        "admin_user_2",
        "admin2@niyat.in",
        "Verified cancellation"
      );
      assert.strictEqual(unlocked.shipment?.shipmentState, "ORDER_CREATED");
      assert.strictEqual(unlocked.shipment?.awbCode, null);
      assert.strictEqual(unlocked.shipment?.requiresReview, false);
    });

    test("8.2 reconcileShipment adopts remote order and AWB with trackingUrl", async () => {
      inMemoryOrder.shipment = {
        shipmentState: "RECONCILIATION_REQUIRED",
        lastFailedStep: "CREATE_ORDER",
        requiresReview: true,
      };

      const reconcileClient = {
        get: async (url: string) => {
          if (url === "/orders") {
            return {
              data: [
                {
                  id: 889900,
                  channel_order_id: inMemoryOrder.orderNumber,
                  status: "AWB Assigned",
                  shipments: [
                    { id: 778899, awb: "AWB_RECON_88", courier_id: 19, courier_name: "Ecom Express" },
                  ],
                },
              ],
            };
          }
          return {};
        },
      } as unknown as ShiprocketClient;

      const res = await reconcileShipment(inMemoryOrder._id, reconcileClient);
      assert.strictEqual(res.reconciled, true);
      assert.strictEqual(res.newState, "AWB_ASSIGNED");
      assert.strictEqual(inMemoryOrder.shipment.shiprocketOrderId, 889900);
      assert.strictEqual(inMemoryOrder.shipment.awbCode, "AWB_RECON_88");
      assert.strictEqual(inMemoryOrder.shipment.trackingUrl, "https://shiprocket.co/tracking/AWB_RECON_88");
      assert.strictEqual(inMemoryOrder.shipment.requiresReview, false);
    });
  });

  // =========================================================================
  // PHASE 6 & 7 & 8: Webhook Processing, Route Error Codes, Tracking API
  // =========================================================================
  describe("Phase 6, 7 & 8: Webhooks, API Route Status Codes & Tracking API", () => {
    test("6.1 processShiprocketWebhook processes In Transit (18) & Status 8 sets reviewIncidentId cleared by override", async () => {
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_WH_101",
        shipmentState: "LOGISTICS_READY",
        trackingActivities: [],
        carrierCancellations: [],
        awbCancellations: [],
      };

      // 1. In Transit webhook
      const transitRes = await processShiprocketWebhook({
        event_id: "evt_transit_1",
        awb: "AWB_WH_101",
        shipment_status_id: 18,
        current_status_id: 18,
        current_status: "In Transit",
        courier_name: "BlueDart",
        scans: [{ date: "2026-12-01 12:00:00", status: "In Transit", activity: "Left hub", location: "Guwahati" }],
      });

      assert.strictEqual(transitRes.success, true);
      assert.strictEqual(inMemoryOrder.fulfilmentStatus, "SHIPPED");
      assert.strictEqual(inMemoryOrder.shipment.trackingActivities.length, 1);

      // 2. Carrier Cancellation (Status 8)
      const cxlRes = await processShiprocketWebhook({
        event_id: "evt_cancel_8",
        awb: "AWB_WH_101",
        shipment_status_id: 8,
        current_status_id: 8,
        current_status: "Cancelled",
      });

      assert.strictEqual(cxlRes.success, true);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "REASSIGNMENT_BLOCKED");
      assert.strictEqual(inMemoryOrder.shipment.requiresReview, true);
      assert.ok(inMemoryOrder.shipment.reviewIncidentId, "reviewIncidentId must be saved on Status 8");
      assert.strictEqual(
        inMemoryOrder.shipment.reviewIncidentId,
        inMemoryOrder.shipment.carrierCancellations[0].incidentKey
      );

      // Two-person override should now cleanly clear requiresReview!
      await requestEmergencyOverride(
        inMemoryOrder._id,
        "staff_user_1",
        "staff1@niyat.in",
        "Carrier cancelled pickup due to hub outage",
        "SR-INC-88"
      );
      const approved = await approveEmergencyOverride(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in");
      assert.strictEqual(approved.shipment?.requiresReview, false);
      assert.strictEqual(approved.shipment?.shipmentState, "ORDER_CREATED");
    });

    test("6.2 Logistics webhook route returns 200 on duplicate/unmatched and 500 on transient DB/tx errors", async () => {
      inMemoryOrder.shipment.awbCode = "AWB_ROUTE_01";

      // A. Duplicate event -> 200
      inMemoryWebhookEvents.set("SHIPROCKET:sr_evt_dup_99", {
        _id: "whe_dup",
        provider: "SHIPROCKET",
        eventId: "sr_evt_dup_99",
        status: "PROCESSED",
      });

      const dupReq = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sr_webhook_secret_key_2026" },
        body: JSON.stringify({ event_id: "dup_99", awb: "AWB_ROUTE_01", shipment_status_id: 18 }),
      });
      const dupRes = await logisticsWebhookPost(dupReq);
      assert.strictEqual(dupRes.status, 200);
      const dupJson = await dupRes.json();
      assert.strictEqual(dupJson.duplicate, true);

      // B. Unmatched event -> 200
      const unmatchedReq = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sr_webhook_secret_key_2026" },
        body: JSON.stringify({ event_id: "unmatched_1", awb: "AWB_UNKNOWN_000", shipment_status_id: 18 }),
      });
      const unmatchedRes = await logisticsWebhookPost(unmatchedReq);
      assert.strictEqual(unmatchedRes.status, 200);
      const unmatchedJson = await unmatchedRes.json();
      assert.strictEqual(unmatchedJson.matched, false);

      // C. Database error during transaction -> HTTP 500 + preserves real error message
      mongoose.startSession = (async () => ({
        withTransaction: async () => {
          throw new Error("Simulated WiredTiger WriteConflict transient error");
        },
        endSession: async () => {},
      })) as any;

      const errReq = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sr_webhook_secret_key_2026" },
        body: JSON.stringify({ event_id: "tx_err_1", awb: "AWB_ROUTE_01", shipment_status_id: 18 }),
      });
      const errRes = await logisticsWebhookPost(errReq);
      assert.strictEqual(errRes.status, 500);
      const errJson = await errRes.json();
      assert.strictEqual(errJson.success, false);
      assert.match(errJson.message, /WiredTiger WriteConflict/i);
      const savedEvent = inMemoryWebhookEvents.get("SHIPROCKET:sr_evt_tx_err_1");
      assert.match(savedEvent.error, /WEBHOOK_TRANSACTION_ERROR: Simulated WiredTiger WriteConflict/i);
    });

    test("7.1 Shipment route handlers preserve 409/502 status codes and guard parcel immutability", async () => {
      // A. Conflict (409) when order already has shiprocketOrderId
      inMemoryOrder.shipment.shiprocketOrderId = 4455;
      inMemoryOrder.shipment.shipmentState = "ORDER_CREATED";
      inMemoryOrder.shipment.parcel = { ...validParcel };

      const createReq = new NextRequest("http://localhost:3000/api/admin/orders/order_hardening_001/shipment/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${makeAdminToken("admin_user_1")}`,
        },
        body: JSON.stringify({ parcel: validParcel }),
      });
      const createRes = await createShipmentRoute(createReq, { params: Promise.resolve({ orderId: inMemoryOrder._id }) });
      assert.strictEqual(createRes.status, 409);

      // B. Upstream Shiprocket 500 on serviceability -> returns 502 (without overwriting locked parcel!)
      globalThis.fetch = (async (url: any) => {
        if (String(url).includes("/auth/login")) {
          return new Response(JSON.stringify({ token: "tok_123" }), { status: 200 });
        }
        return new Response(JSON.stringify({ message: "Shiprocket gateway failure" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      const svcReq = new NextRequest("http://localhost:3000/api/admin/orders/order_hardening_001/shipment/serviceability", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${makeAdminToken("staff_user_1")}`,
        },
        body: JSON.stringify({ weightGrams: 1200, lengthCm: 30, breadthCm: 20, heightCm: 15 }),
      });
      const svcRes = await serviceabilityRoute(svcReq, { params: Promise.resolve({ orderId: inMemoryOrder._id }) });
      assert.strictEqual(svcRes.status, 502);
      // Verify Order.findByIdAndUpdate was NOT called to overwrite parcel after ORDER_CREATED!
      assert.strictEqual(lastOrderUpdateCall, null);
      assert.strictEqual(inMemoryOrder.shipment.parcel.weightGrams, 500);
    });

    test("8.3 Customer tracking API returns sanitized Shiprocket tracking details & rejects wrong phone", async () => {
      inMemoryOrder.shipment = {
        courierName: "Delhivery Air",
        awbCode: "AWB_CUST_55",
        currentShippingStatus: "Out for Delivery",
        reviewReason: "INTERNAL_SECRET_ADMIN_NOTE",
        trackingActivities: [
          { scanKey: "k1", date: "2026-12-01 08:00:00", status: "In Transit", activity: "Arrived", location: "Guwahati" },
          { scanKey: "k2", date: "2026-12-01 11:00:00", status: "OFD", activity: "Out for delivery", location: "Goalpara" },
        ],
      };

      // Wrong phone -> 404
      const badReq = new NextRequest(
        `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}&phone=9999999999`
      );
      const badRes = await trackOrderRoute(badReq);
      assert.strictEqual(badRes.status, 404);

      // Valid phone -> 200 with sanitized shipment details
      const goodReq = new NextRequest(
        `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}&phone=9876543210`
      );
      const goodRes = await trackOrderRoute(goodReq);
      assert.strictEqual(goodRes.status, 200);
      const goodJson = await goodRes.json();
      assert.strictEqual(goodJson.data.shipment.courierName, "Delhivery Air");
      assert.strictEqual(goodJson.data.shipment.awbCode, "AWB_CUST_55");
      assert.strictEqual(goodJson.data.shipment.trackingUrl, "https://shiprocket.co/tracking/AWB_CUST_55");
      assert.strictEqual(goodJson.data.shipment.activities[0].activity, "Out for delivery");
      assert.strictEqual(goodJson.data.shipment.reviewReason, undefined);
      assert.strictEqual(goodJson.data.destination.addressLine1, undefined);
    });
  });

  // =========================================================================
  // STEP 4 REGRESSION SUITE (M3 Financials, H1, M1, M2, Phase 5 Improvements)
  // =========================================================================
  describe("Step 4: State Consistency & Financial Edge-Case Regressions", () => {
    test("M3.1 Order total mismatch throws ShiprocketValidationError (400)", () => {
      const badOrder = makeOrderDoc({
        subtotalPaise: 100000,
        discountPaise: 10000,
        shippingPaise: 5000,
        totalPaise: 99900, // expected 95000, diff = 4900 > 1
      });
      assert.throws(
        () => buildShiprocketOrderFinancials(badOrder as any),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
      );
    });

    test("M3.2 One-paisa rounding tolerance succeeds cleanly without rejecting order", () => {
      const onePaisaOrder = makeOrderDoc({
        subtotalPaise: 100000,
        discountPaise: 33333,
        shippingPaise: 0,
        totalPaise: 66668, // 100000 - 33333 = 66667 (diff = 1 paisa)
      });
      const fin = buildShiprocketOrderFinancials(onePaisaOrder as any);
      assert.strictEqual(fin.sub_total, 1000);
      assert.strictEqual(fin.total_discount, 333.33);
      assert.strictEqual(fin.shipping_charges, 0);
      assert.strictEqual(fin.payableTotalRupees, 666.68);
    });

    test("M3.3 Legacy item.name and effectivePricePaise fallbacks are honored", () => {
      const legacyOrder = makeOrderDoc({
        subtotalPaise: undefined,
        discountPaise: 0,
        shippingPaise: 5000,
        totalPaise: 155000,
        items: [
          {
            productId: "p_legacy",
            name: "Legacy Oud Body Oil",
            sku: "NIY-LEGACY-1",
            effectivePricePaise: 75000,
            quantity: 2,
            discountPaise: 0,
          },
        ],
      });
      const fin = buildShiprocketOrderFinancials(legacyOrder as any);
      assert.strictEqual(fin.orderItems[0].name, "Legacy Oud Body Oil");
      assert.strictEqual(fin.orderItems[0].selling_price, 750);
      assert.strictEqual(fin.orderItems[0].units, 2);
      assert.strictEqual(fin.sub_total, 1500);
      assert.strictEqual(fin.shipping_charges, 50);
      assert.strictEqual(fin.sub_total + fin.shipping_charges - fin.total_discount, 1550);
    });

    test("M3.4 Item-level discounts combined with order-level discounts avoid double-counting", () => {
      // Case 1: Explicit net subtotal (itemsGrossPaise already net of item discount) + coupon discount
      const combinedOrder = makeOrderDoc({
        subtotalPaise: undefined,
        discountPaise: 10000, // ₹100 order-level coupon
        shippingPaise: 5000, // ₹50 shipping
        // itemsGross = 100000 - 5000 = 95000 (₹950); payable = 95000 - 10000 + 5000 = 90000 (₹900)
        totalPaise: 90000,
        items: [
          {
            productId: "p1",
            productName: "Day Cream",
            sku: "NIY-DC-50",
            unitPricePaise: 50000,
            quantity: 2,
            discountPaise: 5000, // ₹50 item-level discount already deducted from itemsGross
          },
        ],
      });
      const fin = buildShiprocketOrderFinancials(combinedOrder as any);
      assert.strictEqual(fin.orderItems[0].discount, 50);
      assert.strictEqual(fin.sub_total, 950);
      assert.strictEqual(fin.total_discount, 100);
      assert.strictEqual(fin.shipping_charges, 50);
      assert.strictEqual(fin.sub_total + fin.shipping_charges - fin.total_discount, 900);
      assert.strictEqual(fin.payableTotalRupees, 900);
    });

    test("M3.5 Prepaid and COD orders with GST-inclusive taxPaise reconcile accurately", async () => {
      const payloads: any[] = [];
      const mockClient = {
        post: async (_url: string, body: any) => {
          payloads.push(body);
          return { order_id: 2201, shipment_id: 3301, status: "NEW", status_code: 1 };
        },
      } as unknown as ShiprocketClient;

      inMemoryOrder = makeOrderDoc({
        _id: "order_prepaid_gst",
        paymentMethod: "RAZORPAY",
        paymentStatus: "PAID",
        subtotalPaise: 118000,
        discountPaise: 18000,
        shippingPaise: 9900,
        taxPaise: 15254, // inclusive GST must not be added on top
        totalPaise: 109900,
        items: [{ productId: "p1", productName: "Serum", sku: "SKU1", unitPricePaise: 118000, quantity: 1, discountPaise: 0 }],
      });
      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, mockClient);
      assert.strictEqual(payloads[0].payment_method, "Prepaid");
      assert.strictEqual(payloads[0].sub_total + payloads[0].shipping_charges - payloads[0].total_discount, 1099);

      inMemoryOrder = makeOrderDoc({
        _id: "order_cod_gst",
        paymentMethod: "COD",
        paymentStatus: "PENDING",
        fulfilmentStatus: "CONFIRMED",
        subtotalPaise: 59000,
        discountPaise: 9000,
        shippingPaise: 4900,
        taxPaise: 7627,
        totalPaise: 54900,
        items: [{ productId: "p2", productName: "Cream", sku: "SKU2", unitPricePaise: 59000, quantity: 1, discountPaise: 0 }],
      });
      await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, mockClient);
      assert.strictEqual(payloads[1].payment_method, "COD");
      assert.strictEqual(payloads[1].sub_total + payloads[1].shipping_charges - payloads[1].total_discount, 549);
    });

    test("H1: Cancellation after label/pickup/manifest -> override clears stale artifacts -> replacement AWB & new label succeed", async () => {
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_OLD_1",
        courierCompanyId: 10,
        courierName: "OldCourier",
        carrier: "OldCourier",
        trackingNumber: "AWB_OLD_1",
        trackingUrl: "https://shiprocket.co/tracking/AWB_OLD_1",
        labelUrl: "https://shiprocket.co/labels/OLD_LABEL.pdf",
        manifestUrl: "https://shiprocket.co/manifests/OLD_MANIFEST.pdf",
        pickupTokenNumber: "PKP_OLD_1",
        pickupScheduledDate: new Date("2026-12-02T00:00:00Z"),
        estimatedDeliveryDate: new Date("2026-12-06T00:00:00Z"),
        shippedAt: new Date("2026-12-02T10:00:00Z"),
        parcel: { ...validParcel },
        pickupLocation: "home",
        shipmentState: "LOGISTICS_READY",
        awbCancellations: [],
        carrierCancellations: [],
      };
      inMemoryOrder.statusHistory = [];

      const srClient = {
        post: async (url: string) => {
          if (url === "/orders/cancel/shipment/awbs") {
            return { status: 200, message: "Cancelled AWB_OLD_1" };
          }
          if (url === "/courier/assign/awb") {
            return {
              awb_assign_status: 1,
              response: {
                data: {
                  awb_code: "AWB_NEW_2",
                  courier_company_id: 42,
                  courier_name: "Delhivery New",
                  shipment_id: 6622,
                },
              },
            };
          }
          if (url === "/courier/generate/label") {
            return { label_created: 1, label_url: "https://shiprocket.co/labels/NEW_LABEL.pdf" };
          }
          throw new Error(`Unexpected endpoint ${url}`);
        },
      } as unknown as ShiprocketClient;

      // 1. Cancel AWB after label/pickup/manifest generation
      await cancelAwbShipment(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in", "Courier failed pickup", srClient);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "REASSIGNMENT_BLOCKED");
      assert.strictEqual(inMemoryOrder.shipment.awbCancellations.length, 1);

      // 2. Request + Approve two-person override
      await requestEmergencyOverride(
        inMemoryOrder._id,
        "staff_user_1",
        "staff1@niyat.in",
        "Reassigning to Delhivery",
        "TICKET-H1"
      );
      const approved = await approveEmergencyOverride(inMemoryOrder._id, "admin_user_2", "admin2@niyat.in", "Approved");

      assert.strictEqual(approved.shipment?.shipmentState, "ORDER_CREATED");
      assert.strictEqual(approved.shipment?.awbCode, null);
      assert.strictEqual(approved.shipment?.courierCompanyId, null);
      assert.strictEqual(approved.shipment?.courierName, null);
      assert.strictEqual(approved.shipment?.carrier, null);
      assert.strictEqual(approved.shipment?.trackingNumber, null);
      assert.strictEqual(approved.shipment?.trackingUrl, null);
      assert.strictEqual(approved.shipment?.labelUrl, null);
      assert.strictEqual(approved.shipment?.manifestUrl, null);
      assert.strictEqual(approved.shipment?.pickupTokenNumber, null);
      assert.strictEqual(approved.shipment?.pickupScheduledDate, null);
      assert.strictEqual(approved.shipment?.estimatedDeliveryDate, null);
      assert.strictEqual(approved.shipment?.shippedAt, null);
      // Audit records preserved
      assert.strictEqual(approved.shipment?.awbCancellations?.length, 2);
      assert.strictEqual(approved.shipment?.overrideRequest?.status, "APPROVED");
      assert.ok((approved.statusHistory?.length || 0) >= 1);
      // Order/parcel IDs preserved
      assert.strictEqual(approved.shipment?.shiprocketOrderId, 5511);
      assert.strictEqual(approved.shipment?.shiprocketShipmentId, 6622);

      // 3. Assign replacement AWB
      const reassigned = await assignAwb(inMemoryOrder._id, 42, srClient);
      assert.strictEqual(reassigned.shipment?.shipmentState, "AWB_ASSIGNED");
      assert.strictEqual(reassigned.shipment?.awbCode, "AWB_NEW_2");
      assert.strictEqual(reassigned.shipment?.labelUrl, null);

      // 4. Generate fresh label for replacement AWB
      const relabeled = await generateShippingLabel(inMemoryOrder._id, srClient);
      assert.strictEqual(relabeled.shipment?.shipmentState, "LABEL_GENERATED");
      assert.strictEqual(relabeled.shipment?.labelUrl, "https://shiprocket.co/labels/NEW_LABEL.pdf");
    });

    test("M1: cancelAwbShipment blocks cancellation during active operation & concurrent cancellation, and releases lock on DB error", async () => {
      // A. Active operation in progress -> 409 conflict without mutating state/lock
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_ACTIVE_1",
        shipmentState: "GENERATING_LABEL",
        operationId: "op_active_label",
        lockTimestamp: new Date(),
        awbCancellations: [],
      };

      let cancelCalled = false;
      const mockClient = {
        post: async () => {
          cancelCalled = true;
          return { status: 200 };
        },
      } as unknown as ShiprocketClient;

      await assert.rejects(
        () => cancelAwbShipment(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in", "Cancel during active", mockClient),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 409
      );
      assert.strictEqual(cancelCalled, false);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "GENERATING_LABEL");
      assert.strictEqual(inMemoryOrder.shipment.operationId, "op_active_label");

      // B. Concurrent second cancellation while first is in flight -> 409
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_RACE_1",
        shipmentState: "AWB_ASSIGNED",
        awbCancellations: [],
      };
      let releaseFirstCancel!: () => void;
      const slowClient = {
        post: async () =>
          new Promise((resolve) => {
            releaseFirstCancel = () => resolve({ status: 200, message: "Cancelled" });
          }),
      } as unknown as ShiprocketClient;

      const firstPromise = cancelAwbShipment(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in", "First cancel", slowClient);
      // Wait a microtask tick for lock acquisition
      await new Promise((r) => setTimeout(r, 15));

      await assert.rejects(
        () => cancelAwbShipment(inMemoryOrder._id, "admin_user_2", "admin2@niyat.in", "Second concurrent", slowClient),
        (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 409
      );
      releaseFirstCancel();
      const firstResult = await firstPromise;
      assert.strictEqual(firstResult.shipment?.shipmentState, "REASSIGNMENT_BLOCKED");
      assert.strictEqual(firstResult.shipment?.operationId, null);
      assert.strictEqual(firstResult.shipment?.lockTimestamp, null);

      // C. Unexpected DB persist error during cancellation still releases lock cleanly via finally
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_ERR_REL",
        shipmentState: "AWB_ASSIGNED",
        awbCancellations: [],
      };
      let persistCallCount = 0;
      const wrappedFindOneAndUpdate = Order.findOneAndUpdate;
      Order.findOneAndUpdate = (async (filter: any, update: any, opts: any) => {
        if (update?.$set?.["shipment.shipmentState"] === "REASSIGNMENT_BLOCKED") {
          persistCallCount++;
          throw new Error("Simulated transient write error on finalization");
        }
        return wrappedFindOneAndUpdate.call(Order, filter, update, opts);
      }) as any;

      await assert.rejects(
        () => cancelAwbShipment(inMemoryOrder._id, "admin_user_1", "admin1@niyat.in", "Fail final update", mockClient),
        /Simulated transient write error/i
      );
      assert.strictEqual(persistCallCount, 1);
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "AWB_ASSIGNED");
      assert.strictEqual(inMemoryOrder.shipment.operationId, null);
      assert.strictEqual(inMemoryOrder.shipment.lockTimestamp, null);
    });

    test("M2: Failed retry preserves failure info; successful retry clears lastFailedStep; adminForceResetShipment ignores old CREATE_ORDER", async () => {
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_RETRY_M2",
        shipmentState: "FAILED",
        lastFailedStep: "GENERATE_LABEL",
        lastError: "Initial label error",
      };

      const failingLabelClient = {
        post: async () => {
          throw new ShiprocketServerError("Shiprocket label service busy", 502);
        },
      } as unknown as ShiprocketClient;

      // Failed retry keeps FAILED, lastFailedStep, lastError, and releases lock
      await assert.rejects(() => generateShippingLabel(inMemoryOrder._id, failingLabelClient));
      assert.strictEqual(inMemoryOrder.shipment.shipmentState, "FAILED");
      assert.strictEqual(inMemoryOrder.shipment.lastFailedStep, "GENERATE_LABEL");
      assert.match(inMemoryOrder.shipment.lastError, /Shiprocket label service busy/i);
      assert.strictEqual(inMemoryOrder.shipment.operationId, null);

      // Successful retry clears lastFailedStep & lastError
      const okLabelClient = {
        post: async () => ({ label_created: 1, label_url: "https://shiprocket.co/labels/6622.pdf" }),
      } as unknown as ShiprocketClient;
      const recovered = await generateShippingLabel(inMemoryOrder._id, okLabelClient);
      assert.strictEqual(recovered.shipment?.shipmentState, "LABEL_GENERATED");
      assert.strictEqual(recovered.shipment?.lastFailedStep, null);
      assert.strictEqual(recovered.shipment?.lastError, null);

      // Even if an order with existing shiprocketOrderId & cancelled AWB enters RECONCILIATION_REQUIRED with stale CREATE_ORDER,
      // adminForceResetShipment should NOT demand confirmRemoteAbsence!
      inMemoryOrder.shipment = {
        shiprocketOrderId: 5511,
        shiprocketShipmentId: 6622,
        awbCode: "AWB_R1",
        awbCancellations: [{ cancellationId: "c1", awbCode: "AWB_R1", outcome: "CONFIRMED", requestedAt: new Date() }],
        shipmentState: "RECONCILIATION_REQUIRED",
        lastFailedStep: "CREATE_ORDER", // stale value from earlier attempt
      };
      const resetRes = await adminForceResetShipment(
        inMemoryOrder._id,
        "admin_user_1",
        "admin1@niyat.in",
        "Verified label timeout recovery"
      );
      assert.strictEqual(resetRes.shipment?.shipmentState, "FAILED");
    });

    test("Phase 5: schedule-pickup rejects invalid pickupDate type with 400 and webhooks clarify INCOMPLETE/max-retry", async () => {
      const badPickupReq = new NextRequest("http://localhost:3000/api/admin/orders/order_hardening_001/shipment/schedule-pickup", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${makeAdminToken("staff_user_1")}`,
        },
        body: JSON.stringify({ pickupDate: 12345 }),
      });
      const badPickupRes = await schedulePickupRoute(badPickupReq, {
        params: Promise.resolve({ orderId: inMemoryOrder._id }),
      });
      assert.strictEqual(badPickupRes.status, 400);

      // Duplicate INCOMPLETE event returns duplicate=true with clear INCOMPLETE message
      inMemoryWebhookEvents.set("SHIPROCKET:sr_evt_inc_1", {
        _id: "whe_inc",
        provider: "SHIPROCKET",
        eventId: "sr_evt_inc_1",
        status: "INCOMPLETE",
      });
      const incRes = await processShiprocketWebhook({ event_id: "inc_1", awb: "AWB_ANY" });
      assert.strictEqual(incRes.success, true);
      assert.strictEqual(incRes.duplicate, true);
      assert.match(incRes.message, /INCOMPLETE/i);

      // Max-retry FAILED (attempts >= 3) stops retrying with HTTP 200 and explicit message
      inMemoryWebhookEvents.set("SHIPROCKET:sr_evt_max_1", {
        _id: "whe_max",
        provider: "SHIPROCKET",
        eventId: "sr_evt_max_1",
        status: "FAILED",
        attempts: 3,
      });
      const maxReq = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sr_webhook_secret_key_2026" },
        body: JSON.stringify({ event_id: "max_1", awb: "AWB_ANY" }),
      });
      const maxRes = await logisticsWebhookPost(maxReq);
      assert.strictEqual(maxRes.status, 200);
      const maxJson = await maxRes.json();
      assert.strictEqual(maxJson.success, false);
      assert.match(maxJson.message, /maximum retry attempts/i);
    });
  });
});
