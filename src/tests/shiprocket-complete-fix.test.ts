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
import { generateGuestOrderToken } from "../lib/auth/guest-token";
import {
  createDefaultShipment,
  ensureOrderShipmentInitialized,
  repairLegacyNullShipments,
  createShiprocketOrder,
  assignAwb,
  generateShippingLabel,
  scheduleCourierPickup,
  generateManifest,
  syncShipmentTracking,
  reconcileShipment,
  syncActiveShipmentsMissingWebhooks,
  ShiprocketClient,
  ShiprocketAuthManager,
  ShiprocketValidationError,
} from "../lib/shiprocket";
import { POST as serviceabilityRoute } from "../app/api/admin/orders/[orderId]/shipment/serviceability/route";
import { PATCH as patchShipmentRoute } from "../app/api/admin/orders/[orderId]/shipment/route";
import { POST as trackSyncRoute } from "../app/api/admin/orders/[orderId]/shipment/track/route";
import { PATCH as orderStatusRoute } from "../app/api/admin/orders/[orderId]/status/route";
import { POST as logisticsWebhookPost } from "../app/api/webhooks/logistics/route";
import { GET as customerTrackRoute } from "../app/api/orders/track/route";
import { POST as createCustomerOrderRoute } from "../app/api/orders/route";

describe("NIYAT Complete Shiprocket Logistics & Null-Shipment Fix (20-Scenario Suite)", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  let origOrderFindById: any;
  let origOrderFindOne: any;
  let origOrderFind: any;
  let origOrderCountDocuments: any;
  let origOrderUpdateOne: any;
  let origOrderUpdateMany: any;
  let origOrderFindByIdAndUpdate: any;
  let origOrderFindOneAndUpdate: any;
  let origWebhookCreate: any;
  let origWebhookFindOne: any;
  let origWebhookFindOneAndUpdate: any;
  let origUserFindById: any;
  let origStartSession: any;

  let inMemoryOrder: any;
  let inMemoryWebhookEvents: Map<string, any>;

  function deepGet(obj: any, path: string) {
    return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
  }

  /**
   * Simulates REAL MongoDB Plan executor enforcement:
   * Attempting to set `"shipment.<nested>"` when `doc.shipment === null` throws the exact
   * production MongoDB error:
   *   Plan executor error during findAndModify: Cannot create field '<nested>' in element {shipment: null}
   */
  function strictMongoApplyUpdate(doc: any, update: any) {
    if (!doc || !update) return;

    const assertNotNullParent = (path: string) => {
      const parts = path.split(".");
      let cur = doc;
      for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i];
        if (cur[key] === null) {
          const nextField = parts[i + 1];
          throw new Error(
            `Plan executor error during findAndModify: Cannot create field '${nextField}' in element {${key}: null}`
          );
        }
        if (cur[key] === undefined) {
          cur[key] = {};
        }
        cur = cur[key];
      }
      return { parent: cur, leaf: parts[parts.length - 1] };
    };

    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        if (!k.includes(".")) {
          doc[k] = v;
        } else {
          const { parent, leaf } = assertNotNullParent(k);
          parent[leaf] = v;
        }
      }
    }

    const applyArrayPush = (k: string, v: any) => {
      const { parent, leaf } = assertNotNullParent(k);
      if (!Array.isArray(parent[leaf])) {
        parent[leaf] = [];
      }
      if (v && typeof v === "object" && "$each" in v && Array.isArray((v as any).$each)) {
        parent[leaf].push(...(v as any).$each);
        if (typeof (v as any).$slice === "number" && (v as any).$slice < 0) {
          parent[leaf] = parent[leaf].slice((v as any).$slice);
        }
      } else {
        parent[leaf].push(v);
      }
    };

    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        applyArrayPush(k, v);
      }
    }

    if (update.$addToSet) {
      for (const [k, v] of Object.entries(update.$addToSet)) {
        applyArrayPush(k, v);
      }
    }

    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        const prev = Number(deepGet(doc, k) || 0);
        const { parent, leaf } = assertNotNullParent(k);
        parent[leaf] = prev + Number(v);
      }
    }
  }

  function matchesNullOrMissingShipmentFilter(doc: any, filter: any): boolean {
    if (!filter) return true;
    if (filter._id && String(doc._id) !== String(filter._id)) return false;
    if (filter.shipment === null && doc.shipment !== null) return false;
    if (Array.isArray(filter.$or)) {
      const isShipmentNullOrMissingOr = filter.$or.some(
        (c: any) => c?.shipment === null || c?.shipment?.$exists === false
      );
      if (isShipmentNullOrMissingOr) {
        return doc.shipment === null || doc.shipment === undefined;
      }
    }
    return true;
  }

  const validParcel = {
    weightGrams: 500,
    lengthCm: 15,
    breadthCm: 10,
    heightCm: 10,
  };

  function makeOrder(overrides: Partial<any> = {}) {
    const doc: any = {
      _id: "order_complete_001",
      orderNumber: "NIY-20261209-9001",
      customer: {
        name: "Riya Verma",
        email: "riya@niyat.in",
        phone: "9876501234",
      },
      shippingAddress: {
        recipientName: "Riya Verma",
        phone: "9876501234",
        addressLine1: "14 MG Road, Luxury Enclave",
        addressLine2: "Apt 4B",
        city: "Guwahati",
        state: "Assam",
        postalCode: "781001",
        country: "IN",
      },
      items: [
        {
          productId: "prod_1",
          productName: "NIYAT Royal Rose Elixir",
          sku: "NIY-RRE-30",
          sizeLabel: "30ml",
          unitPricePaise: 149900,
          quantity: 1,
          discountPaise: 0,
          lineTotalPaise: 149900,
        },
      ],
      subtotalPaise: 149900,
      discountPaise: 0,
      shippingPaise: 0,
      taxPaise: 22866,
      totalPaise: 149900,
      currency: "INR",
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      statusHistory: [],
      createdAt: new Date("2026-12-09T09:00:00Z"),
      updatedAt: new Date("2026-12-09T09:00:00Z"),
      shipment: null, // Legacy production default!
      save: async function () {
        return this;
      },
      ...overrides,
    };
    return doc;
  }

  function makeToken(profileId = "admin_user_1") {
    return jwt.sign({ profileId }, serverEnv.JWT_SECRET);
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    (process.env as any).NODE_ENV = "test";
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/niyat_test";
    process.env.SHIPROCKET_API_EMAIL = "ops@niyat.in";
    process.env.SHIPROCKET_API_PASSWORD = "super_secret_password_999";
    process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION = "home";
    process.env.SHIPROCKET_WAREHOUSE_PIN = "783101";
    process.env.SHIPROCKET_WEBHOOK_SECRET = "sr_wh_secret_2026";
    resetRateLimits();
    ShiprocketAuthManager.resetInstance();

    (global as any).mongooseCache = {
      conn: { connection: { readyState: 1 } } as any,
      promise: null,
    };

    inMemoryOrder = makeOrder();
    inMemoryWebhookEvents = new Map();

    origOrderFindById = Order.findById;
    origOrderFindOne = Order.findOne;
    origOrderFind = Order.find;
    origOrderCountDocuments = Order.countDocuments;
    origOrderUpdateOne = Order.updateOne;
    origOrderUpdateMany = Order.updateMany;
    origOrderFindByIdAndUpdate = Order.findByIdAndUpdate;
    origOrderFindOneAndUpdate = Order.findOneAndUpdate;
    origWebhookCreate = WebhookEvent.create;
    origWebhookFindOne = WebhookEvent.findOne;
    origWebhookFindOneAndUpdate = WebhookEvent.findOneAndUpdate;
    origUserFindById = UserProfile.findById;
    origStartSession = mongoose.startSession;

    Order.findById = (async (id: any) => {
      if (inMemoryOrder && String(inMemoryOrder._id) === String(id)) return inMemoryOrder;
      return null;
    }) as any;

    Order.findOne = ((query: any) => {
      let matched: any = null;
      if (inMemoryOrder) {
        if (query?.orderNumber && inMemoryOrder.orderNumber === query.orderNumber) matched = inMemoryOrder;
        else if (query?.["shipment.awbCode"] && inMemoryOrder.shipment?.awbCode === query["shipment.awbCode"]) matched = inMemoryOrder;
        else if (query?.["shipment.shiprocketOrderId"] && inMemoryOrder.shipment?.shiprocketOrderId === query["shipment.shiprocketOrderId"]) matched = inMemoryOrder;
      }
      const p: any = Promise.resolve(matched);
      p.lean = async () => matched;
      return p;
    }) as any;

    Order.find = (() => ({
      limit: async () => (inMemoryOrder ? [inMemoryOrder] : []),
    })) as any;

    Order.countDocuments = (async (filter: any) => {
      if (inMemoryOrder && matchesNullOrMissingShipmentFilter(inMemoryOrder, filter)) return 1;
      return 0;
    }) as any;

    Order.updateOne = (async (filter: any, update: any) => {
      if (!inMemoryOrder) return { acknowledged: true, modifiedCount: 0 };
      if (!matchesNullOrMissingShipmentFilter(inMemoryOrder, filter)) {
        return { acknowledged: true, modifiedCount: 0 };
      }
      strictMongoApplyUpdate(inMemoryOrder, update);
      return { acknowledged: true, modifiedCount: 1 };
    }) as any;

    Order.updateMany = (async (filter: any, update: any) => {
      if (!inMemoryOrder || !matchesNullOrMissingShipmentFilter(inMemoryOrder, filter)) {
        return { acknowledged: true, modifiedCount: 0 };
      }
      strictMongoApplyUpdate(inMemoryOrder, update);
      return { acknowledged: true, modifiedCount: 1 };
    }) as any;

    Order.findByIdAndUpdate = (async (id: any, update: any) => {
      if (!inMemoryOrder || String(inMemoryOrder._id) !== String(id)) return null;
      strictMongoApplyUpdate(inMemoryOrder, update);
      return inMemoryOrder;
    }) as any;

    Order.findOneAndUpdate = (async (filter: any, update: any) => {
      if (!inMemoryOrder || (filter?._id && String(inMemoryOrder._id) !== String(filter._id))) return null;
      if (filter?.["shipment.shipmentState"]?.$in) {
        const curState = inMemoryOrder.shipment?.shipmentState || "IDLE";
        if (!filter["shipment.shipmentState"].$in.includes(curState)) return null;
      }
      if (filter?.["shipment.operationId"] && inMemoryOrder.shipment?.operationId !== filter["shipment.operationId"]) {
        return null;
      }
      strictMongoApplyUpdate(inMemoryOrder, update);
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
      return inMemoryWebhookEvents.get(`${query.provider}:${query.eventId}`) || null;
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
      strictMongoApplyUpdate(doc, update);
      return doc;
    }) as any;

    UserProfile.findById = (async (id: any) => {
      if (id === "admin_user_1") {
        return { _id: "admin_user_1", email: "admin@niyat.in", name: "Admin", role: "ADMIN", status: "ACTIVE" };
      }
      if (id === "cust_user_1") {
        return { _id: "cust_user_1", email: "riya@niyat.in", name: "Riya Verma", role: "CUSTOMER", status: "ACTIVE" };
      }
      if (id === "cust_user_2") {
        return { _id: "cust_user_2", email: "other@niyat.in", name: "Other User", role: "CUSTOMER", status: "ACTIVE" };
      }
      return null;
    }) as any;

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
    Order.find = origOrderFind;
    Order.countDocuments = origOrderCountDocuments;
    Order.updateOne = origOrderUpdateOne;
    Order.updateMany = origOrderUpdateMany;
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

  // 1, 2, 3: MongoDB shipment: null bug reproduction + safe initialization + repair utility
  test("1-3. Reproduces shipment:null MongoDB error on raw update and verifies serviceability, PATCH /shipment, and repair utility fix it safely", async () => {
    // Reproduce exact production failure when dot-path update runs directly on shipment: null
    inMemoryOrder = makeOrder({ shipment: null });
    await assert.rejects(
      () => Order.findByIdAndUpdate(inMemoryOrder._id, { $set: { "shipment.parcel": validParcel } }),
      /Cannot create field 'parcel' in element \{shipment: null\}/i
    );

    // Fix 1: PATCH /api/admin/orders/[orderId]/shipment initializes shipment before setting parcel
    const patchReq = new NextRequest("http://localhost:3000/api/admin/orders/order_complete_001/shipment", {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${makeToken()}` },
      body: JSON.stringify({ parcel: validParcel }),
    });
    const patchRes = await patchShipmentRoute(patchReq, { params: Promise.resolve({ orderId: inMemoryOrder._id }) });
    assert.strictEqual(patchRes.status, 200);
    assert.deepStrictEqual(inMemoryOrder.shipment.parcel, validParcel);
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "IDLE");

    // Fix 2: POST /api/admin/orders/[orderId]/shipment/serviceability on legacy shipment: null succeeds
    inMemoryOrder = makeOrder({ shipment: null });
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes("/auth/login")) {
        return new Response(JSON.stringify({ token: "mock_jwt_token" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          status: 200,
          data: {
            recommended_courier_company_id: 42,
            available_courier_companies: [
              {
                courier_company_id: 42,
                courier_name: "Delhivery Surface",
                rate: 78.5,
                cod: 1,
                rating: 4.5,
                etd: "Dec 14, 2026",
                is_surface: true,
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const svcReq = new NextRequest("http://localhost:3000/api/admin/orders/order_complete_001/shipment/serviceability", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${makeToken()}` },
      body: JSON.stringify(validParcel),
    });
    const svcRes = await serviceabilityRoute(svcReq, { params: Promise.resolve({ orderId: inMemoryOrder._id }) });
    assert.strictEqual(svcRes.status, 200);
    const svcJson = await svcRes.json();
    assert.strictEqual(svcJson.data.couriers[0].codAvailable, true);
    assert.strictEqual(svcJson.data.couriers[0].prepaidAvailable, true);
    assert.deepStrictEqual(inMemoryOrder.shipment.parcel, validParcel);

    // Existing shipment object is NEVER overwritten by ensureOrderShipmentInitialized
    inMemoryOrder.shipment.awbCode = "EXISTING_AWB_123";
    inMemoryOrder.shipment.shipmentState = "AWB_ASSIGNED";
    const modified = await ensureOrderShipmentInitialized(inMemoryOrder._id);
    assert.strictEqual(modified, false);
    assert.strictEqual(inMemoryOrder.shipment.awbCode, "EXISTING_AWB_123");

    // Legacy repair utility: dryRun counts without modifying, apply initializes cleanly preserving payment info
    inMemoryOrder = makeOrder({ shipment: null, paymentStatus: "PAID", totalPaise: 149900 });
    const dry = await repairLegacyNullShipments({ dryRun: true });
    assert.strictEqual(dry.matchedCount, 1);
    assert.strictEqual(dry.modifiedCount, 0);
    assert.strictEqual(inMemoryOrder.shipment, null);

    const applied = await repairLegacyNullShipments({ dryRun: false });
    assert.strictEqual(applied.modifiedCount, 1);
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "IDLE");
    assert.strictEqual(inMemoryOrder.paymentStatus, "PAID");
    assert.strictEqual(inMemoryOrder.totalPaise, 149900);
  });

  // 4, 5, 6: Duplicate order creation, duplicate AWB assignment, and successful AWB assignment with logs
  test("4-6. Duplicate order creation & duplicate AWB are blocked; successful AWB saves courier, charge, trackingUrl & audit log", async () => {
    const client = {
      post: async (url: string) => {
        if (url === "/orders/create/adhoc") {
          return { order_id: 7001, shipment_id: 8001, status: "NEW", status_code: 1 };
        }
        if (url === "/courier/assign/awb") {
          return {
            awb_assign_status: 1,
            response: {
              data: {
                awb_code: "AWB_SUCCESS_01",
                courier_company_id: 42,
                courier_name: "Delhivery Air",
                shipment_id: 8001,
              },
            },
          };
        }
        throw new Error(`Unexpected ${url}`);
      },
    } as unknown as ShiprocketClient;

    await createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, client);
    assert.strictEqual(inMemoryOrder.shipment.shiprocketOrderId, 7001);
    assert.strictEqual(inMemoryOrder.shipment.operationLogs.length, 1);
    assert.strictEqual(inMemoryOrder.shipment.operationLogs[0].operationName, "CREATE_ORDER");

    // Duplicate create rejected with 409
    await assert.rejects(
      () => createShiprocketOrder(inMemoryOrder._id, validParcel, undefined, client),
      (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 409
    );

    // Successful AWB assignment
    await assignAwb(inMemoryOrder._id, 42, client, { shippingChargeRupees: 84.5 });
    assert.strictEqual(inMemoryOrder.shipment.awbCode, "AWB_SUCCESS_01");
    assert.strictEqual(inMemoryOrder.shipment.shippingChargeRupees, 84.5);
    assert.strictEqual(inMemoryOrder.shipment.trackingUrl, "https://shiprocket.co/tracking/AWB_SUCCESS_01");
    assert.ok(inMemoryOrder.shipment.lastSyncedAt instanceof Date);

    // Duplicate AWB rejected with 409 and actionable message
    await assert.rejects(
      () => assignAwb(inMemoryOrder._id, 42, client),
      (err: any) =>
        err instanceof ShiprocketValidationError &&
        err.statusCode === 409 &&
        /already has an AWB/i.test(err.message)
    );
  });

  // 7, 8, 9, 10: AWB without AWB number, KYC error, Insufficient wallet error, Courier unavailable
  test("7-10. AWB assignment rejects missing AWB, KYC restriction, insufficient wallet, and unserviceable courier with actionable messages", async () => {
    const setupOrderCreated = () => {
      inMemoryOrder = makeOrder({
        shipment: {
          ...createDefaultShipment(),
          shiprocketOrderId: 7001,
          shiprocketShipmentId: 8001,
          shipmentState: "ORDER_CREATED",
        },
      });
    };

    // 7. HTTP 200 without AWB number
    setupOrderCreated();
    const emptyAwbClient = {
      post: async () => ({ awb_assign_status: 1, response: { data: { awb_code: "" } } }),
    } as unknown as ShiprocketClient;
    await assert.rejects(
      () => assignAwb(inMemoryOrder._id, 42, emptyAwbClient),
      (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 502
    );
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "FAILED");
    assert.strictEqual(inMemoryOrder.shipment.awbCode, undefined);

    // 8. KYC error inside HTTP 200 Shiprocket response
    setupOrderCreated();
    const kycClient = {
      post: async () => ({
        awb_assign_status: 0,
        response: { data: { awb_assign_error: "Please complete your KYC verification before shipping." } },
      }),
    } as unknown as ShiprocketClient;
    await assert.rejects(
      () => assignAwb(inMemoryOrder._id, 42, kycClient),
      (err: any) =>
        err instanceof ShiprocketValidationError &&
        err.statusCode === 403 &&
        /requires KYC verification/i.test(err.message)
    );
    assert.strictEqual(inMemoryOrder.fulfilmentStatus, "CONFIRMED"); // Order never auto-cancelled

    // 9. Insufficient wallet balance
    setupOrderCreated();
    const walletClient = {
      post: async () => ({
        awb_assign_status: 0,
        response: { data: { awb_assign_error: "Insufficient wallet balance to assign courier." } },
      }),
    } as unknown as ShiprocketClient;
    await assert.rejects(
      () => assignAwb(inMemoryOrder._id, 42, walletClient),
      (err: any) =>
        err instanceof ShiprocketValidationError &&
        err.statusCode === 402 &&
        /Insufficient Shiprocket wallet balance/i.test(err.message)
    );

    // 10. Courier not serviceable
    setupOrderCreated();
    const unserviceableClient = {
      post: async () => ({
        awb_assign_status: 0,
        response: { data: { awb_assign_error: "Courier not serviceable for destination pincode" } },
      }),
    } as unknown as ShiprocketClient;
    await assert.rejects(
      () => assignAwb(inMemoryOrder._id, 42, unserviceableClient),
      (err: any) =>
        err instanceof ShiprocketValidationError &&
        err.statusCode === 422 &&
        /not serviceable/i.test(err.message)
    );

    // Confirm operation logs never leak passwords/secrets
    const serializedLogs = JSON.stringify(inMemoryOrder.shipment.operationLogs);
    assert.strictEqual(serializedLogs.includes("super_secret_password_999"), false);
  });

  // 11, 12: Label generation, Pickup scheduling (including already scheduled), Manifest does NOT mark SHIPPED
  test("11-12. Label generation, pickup scheduling (including already-scheduled handling), and manifest keep fulfilmentStatus separate", async () => {
    inMemoryOrder = makeOrder({
      shipment: {
        ...createDefaultShipment(),
        shiprocketOrderId: 7001,
        shiprocketShipmentId: 8001,
        awbCode: "AWB_LP_01",
        shipmentState: "AWB_ASSIGNED",
      },
    });

    const client = {
      post: async (url: string) => {
        if (url === "/courier/generate/label") {
          return { label_created: 1, label_url: "https://shiprocket.co/labels/8001.pdf" };
        }
        if (url === "/courier/generate/pickup") {
          return {
            pickup_status: 0,
            response: { message: "Already in Pickup Queue", pickup_token_number: "PKP_EXISTING_9" },
          };
        }
        if (url === "/manifests/generate") {
          return { status: 1, manifest_url: "https://shiprocket.co/manifests/8001.pdf" };
        }
        throw new Error(`Unexpected ${url}`);
      },
    } as unknown as ShiprocketClient;

    await generateShippingLabel(inMemoryOrder._id, client);
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "LABEL_GENERATED");
    assert.strictEqual(inMemoryOrder.shipment.labelUrl, "https://shiprocket.co/labels/8001.pdf");

    await scheduleCourierPickup(inMemoryOrder._id, "2026-12-10", client);
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "PICKUP_SCHEDULED");
    assert.strictEqual(inMemoryOrder.shipment.pickupTokenNumber, "PKP_EXISTING_9");

    await generateManifest(inMemoryOrder._id, client);
    assert.strictEqual(inMemoryOrder.shipment.shipmentState, "LOGISTICS_READY");
    // Generating a manifest MUST NOT automatically mark order as SHIPPED
    assert.strictEqual(inMemoryOrder.fulfilmentStatus, "CONFIRMED");
  });

  // 13, 14: Webhook authentication & duplicate webhook events
  test("13-14. Logistics webhook rejects invalid auth (401) and handles duplicate events idempotently (200)", async () => {
    inMemoryOrder = makeOrder({
      shipment: {
        ...createDefaultShipment(),
        awbCode: "AWB_WH_AUTH",
        shipmentState: "LOGISTICS_READY",
      },
    });

    // 14. Invalid auth -> 401
    const unauthReq = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "wrong_secret" },
      body: JSON.stringify({ event_id: "evt_unauth", awb: "AWB_WH_AUTH", shipment_status_id: 18 }),
    });
    const unauthRes = await logisticsWebhookPost(unauthReq);
    assert.strictEqual(unauthRes.status, 401);

    // 13. Valid event processed, duplicate returns 200 duplicate=true
    const payload = {
      event_id: "evt_idemp_1",
      awb: "AWB_WH_AUTH",
      shipment_status_id: 18,
      current_status: "In Transit",
      scans: [{ date: "2026-12-09 14:00:00", status: "In Transit", activity: "Left hub", location: "Guwahati" }],
    };
    const req1 = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sr_wh_secret_2026" },
      body: JSON.stringify(payload),
    });
    const res1 = await logisticsWebhookPost(req1);
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(inMemoryOrder.fulfilmentStatus, "SHIPPED");

    const req2 = new NextRequest("http://localhost:3000/api/webhooks/logistics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sr_wh_secret_2026" },
      body: JSON.stringify(payload),
    });
    const res2 = await logisticsWebhookPost(req2);
    assert.strictEqual(res2.status, 200);
    const json2 = await res2.json();
    assert.strictEqual(json2.duplicate, true);
  });

  // 15, 16, 17, 18, 19, 20: Live tracking sync, customer tracking auth (phone + token), COD vs Prepaid, manual status guard, recovery & reconciliation
  test("15-20. Live tracking sync, customer tracking phone/token auth, COD/Prepaid rules, manual dispatch guard, and reconciliation/recovery", async () => {
    // 18. Unpaid Prepaid order blocked
    inMemoryOrder = makeOrder({ paymentMethod: "RAZORPAY", paymentStatus: "PENDING", shipment: null });
    await assert.rejects(
      () => createShiprocketOrder(inMemoryOrder._id, validParcel),
      (err: any) => err instanceof ShiprocketValidationError && err.statusCode === 400
    );

    // Manual status guard blocks marking SHIPPED without AWB or trackingNumber
    const badStatusReq = new NextRequest("http://localhost:3000/api/admin/orders/order_complete_001/status", {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${makeToken()}` },
      body: JSON.stringify({ status: "SHIPPED" }),
    });
    const badStatusRes = await orderStatusRoute(badStatusReq, {
      params: Promise.resolve({ orderId: inMemoryOrder._id }),
    });
    assert.strictEqual(badStatusRes.status, 400);

    // 17. COD order creation succeeds & delivery tracking sync NEVER auto-marks COD PAID
    inMemoryOrder = makeOrder({
      paymentMethod: "COD",
      paymentStatus: "PENDING",
      fulfilmentStatus: "CONFIRMED",
      shipment: {
        ...createDefaultShipment(),
        shiprocketOrderId: 9010,
        shiprocketShipmentId: 9020,
        awbCode: "AWB_COD_TRACK",
        shipmentState: "LOGISTICS_READY",
      },
    });

    const trackingClient = {
      get: async () => ({
        tracking_data: {
          track_status: 1,
          shipment_status: 7,
          etd: "2026-12-12 18:00:00",
          shipment_track: [
            {
              awb_code: "AWB_COD_TRACK",
              courier_name: "BlueDart",
              current_status: "Delivered",
              delivered_date: "2026-12-12 16:30:00",
            },
          ],
          shipment_track_activities: [
            {
              date: "2026-12-12 16:30:00",
              status: "DLVD",
              activity: "Delivered to consignee",
              location: "Guwahati",
              "sr-status": 7,
            },
          ],
        },
      }),
    } as unknown as ShiprocketClient;

    // 15. Tracking sync updates status, activities, lastSyncedAt, preserves COD paymentStatus=PENDING
    const syncRes = await syncShipmentTracking(inMemoryOrder._id, trackingClient);
    assert.strictEqual(syncRes.newActivitiesCount, 1);
    assert.strictEqual(inMemoryOrder.fulfilmentStatus, "DELIVERED");
    assert.strictEqual(inMemoryOrder.paymentStatus, "PENDING"); // COD not auto-marked PAID!
    assert.ok(inMemoryOrder.shipment.lastSyncedAt instanceof Date);

    // 16. Customer tracking supports signed tracking token AND masks recipient/PIN
    const guestToken = generateGuestOrderToken({
      orderId: inMemoryOrder._id,
      orderNumber: inMemoryOrder.orderNumber,
      phone: inMemoryOrder.customer.phone,
    });
    const tokenReq = new NextRequest(
      `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}&token=${encodeURIComponent(guestToken)}`
    );
    const tokenRes = await customerTrackRoute(tokenReq);
    assert.strictEqual(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.strictEqual(tokenJson.data.hasShipment, true);
    assert.strictEqual(tokenJson.data.destination.maskedPostalCode, "781***");
    assert.strictEqual(tokenJson.data.destination.addressLine1, undefined);
    assert.strictEqual(tokenJson.data.shipment.awbCode, "AWB_COD_TRACK");

    // Wrong token rejected with 404
    const badTokenReq = new NextRequest(
      `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}&token=invalid.jwt.token`
    );
    const badTokenRes = await customerTrackRoute(badTokenReq);
    assert.strictEqual(badTokenRes.status, 404);

    // Unshipped IDLE order returns hasShipment=false and shipment=null (no fake AWB!)
    inMemoryOrder = makeOrder({ shipment: createDefaultShipment() });
    const unshippedReq = new NextRequest(
      `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}&phone=9876501234`
    );
    const unshippedRes = await customerTrackRoute(unshippedReq);
    assert.strictEqual(unshippedRes.status, 200);
    const unshippedJson = await unshippedRes.json();
    assert.strictEqual(unshippedJson.data.hasShipment, false);
    assert.strictEqual(unshippedJson.data.shipment, null);

    // 20. Reconciliation on legacy shipment:null order & admin track sync route
    inMemoryOrder = makeOrder({
      shipment: {
        ...createDefaultShipment(),
        shipmentState: "RECONCILIATION_REQUIRED",
        lastFailedStep: "CREATE_ORDER",
      },
    });
    const recClient = {
      get: async () => ({
        data: [
          {
            id: 9911,
            channel_order_id: inMemoryOrder.orderNumber,
            status: "NEW",
            shipments: [{ id: 9922, awb: "AWB_REC_99", courier_name: "Delhivery" }],
          },
        ],
      }),
    } as unknown as ShiprocketClient;
    const rec = await reconcileShipment(inMemoryOrder._id, recClient);
    assert.strictEqual(rec.reconciled, true);
    assert.strictEqual(rec.newState, "AWB_ASSIGNED");
    assert.strictEqual(inMemoryOrder.shipment.awbCode, "AWB_REC_99");

    // Verify POST /api/admin/orders/[orderId]/shipment/track route works end-to-end
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes("/auth/login")) {
        return new Response(JSON.stringify({ token: "tok_sync" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          tracking_data: {
            shipment_status: 18,
            shipment_track: [{ current_status: "In Transit", courier_name: "Delhivery" }],
            shipment_track_activities: [
              { date: "2026-12-09 18:00:00", status: "IT", activity: "In Transit", location: "Kolkata", "sr-status": 18 },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const trackRouteReq = new NextRequest(
      "http://localhost:3000/api/admin/orders/order_complete_001/shipment/track",
      {
        method: "POST",
        headers: { authorization: `Bearer ${makeToken()}` },
      }
    );
    const trackRouteRes = await trackSyncRoute(trackRouteReq, {
      params: Promise.resolve({ orderId: inMemoryOrder._id }),
    });
    assert.strictEqual(trackRouteRes.status, 200);
    const trackRouteJson = await trackRouteRes.json();
    assert.strictEqual(trackRouteJson.data.newActivitiesCount, 1);

    // Missed-webhook recovery sync executes cleanly
    inMemoryOrder.shipment.lastSyncedAt = new Date(Date.now() - 60 * 60 * 1000);
    const recoverySynced = await syncActiveShipmentsMissingWebhooks();
    assert.strictEqual(recoverySynced.length, 1);
  });

  test("21. Requires logged-in customer to place order (401 on guest) and allows 1-click authenticated tracking by owner only", async () => {
    // 1. Unauthenticated order creation is rejected with 401
    const unauthOrderReq = new NextRequest("http://localhost:3000/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{ productId: "507f1f77bcf86cd799439011", quantity: 1 }],
        shippingAddress: {
          recipientName: "Riya Verma",
          phone: "9876501234",
          addressLine1: "14 MG Road, Luxury Enclave",
          city: "Guwahati",
          state: "Assam",
          postalCode: "781001",
          country: "IN",
        },
        paymentMethod: "COD",
      }),
    });
    const unauthOrderRes = await createCustomerOrderRoute(unauthOrderReq);
    assert.strictEqual(unauthOrderRes.status, 401);

    // 2. Logged-in customer who owns the order can track directly without re-entering phone
    inMemoryOrder = makeOrder({
      userId: "cust_user_1",
      shipment: {
        ...createDefaultShipment(),
        shiprocketOrderId: 9101,
        awbCode: "AWB_MEMBER_01",
        courierName: "Delhivery Surface",
        shipmentState: "AWB_ASSIGNED",
      },
    });

    const ownerTrackReq = new NextRequest(
      `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}`,
      { headers: { authorization: `Bearer ${makeToken("cust_user_1")}` } }
    );
    const ownerTrackRes = await customerTrackRoute(ownerTrackReq);
    assert.strictEqual(ownerTrackRes.status, 200);
    const ownerJson = await ownerTrackRes.json();
    assert.strictEqual(ownerJson.data.shipment.awbCode, "AWB_MEMBER_01");

    // 3. A different logged-in customer cannot track someone else's order (404)
    const otherTrackReq = new NextRequest(
      `http://localhost:3000/api/orders/track?orderNumber=${inMemoryOrder.orderNumber}`,
      { headers: { authorization: `Bearer ${makeToken("cust_user_2")}` } }
    );
    const otherTrackRes = await customerTrackRoute(otherTrackReq);
    assert.strictEqual(otherTrackRes.status, 404);
  });
});
