import { test, describe, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { Order, IOrder } from "../models/Order";
import {
  createShiprocketOrder,
  getShiprocketConfig,
  ShiprocketConfigError,
  ShiprocketValidationError,
  ShiprocketTimeoutError,
  ShiprocketClient,
  ShiprocketAuthManager,
} from "../lib/shiprocket";

describe("Shiprocket Shipment Eligibility & Security Verification Tests", () => {
  const originalEnv = { ...process.env };
  let originalFindById: any;
  let originalUpdateOne: any;
  let originalFindOneAndUpdate: any;
  let inMemoryOrder: any;

  function deepSet(obj: any, path: string, val: any) {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]]) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    (process.env as any).NODE_ENV = "test";
    process.env.SHIPROCKET_API_EMAIL = "ops@niyat.in";
    process.env.SHIPROCKET_API_PASSWORD = "secret_password_123";
    process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION = "home";
    process.env.SHIPROCKET_WAREHOUSE_PIN = "560001";
    ShiprocketAuthManager.resetInstance();

    originalFindById = Order.findById;
    originalUpdateOne = Order.updateOne;
    originalFindOneAndUpdate = Order.findOneAndUpdate;

    Order.findById = (async (id: any) => {
      if (inMemoryOrder && String(inMemoryOrder._id) === String(id)) {
        return inMemoryOrder;
      }
      return null;
    }) as any;

    Order.updateOne = (async (_filter: any, update: any) => {
      if (inMemoryOrder && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          deepSet(inMemoryOrder, k, v);
        }
      }
      return { acknowledged: true, modifiedCount: 1 };
    }) as any;

    Order.findOneAndUpdate = (async (_filter: any, update: any) => {
      if (inMemoryOrder && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          deepSet(inMemoryOrder, k, v);
        }
      }
      return inMemoryOrder;
    }) as any;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    ShiprocketAuthManager.resetInstance();
    Order.findById = originalFindById;
    Order.updateOne = originalUpdateOne;
    Order.findOneAndUpdate = originalFindOneAndUpdate;
  });

  after(async () => {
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

  const validParcel = {
    weightGrams: 500,
    lengthCm: 10,
    breadthCm: 10,
    heightCm: 10,
  };

  function createMockOrder(overrides: Partial<any> = {}) {
    return {
      _id: "order_mock_123",
      orderNumber: "NIY-2026-001001",
      customer: {
        name: "Dev Customer",
        email: "customer@niyat.in",
        phone: "9876543210",
      },
      shippingAddress: {
        addressLine1: "123 Marine Drive",
        addressLine2: "Apt 4B",
        city: "Mumbai",
        state: "Maharashtra",
        postalCode: "400020",
        country: "India",
      },
      items: [
        {
          productId: "prod_1",
          productName: "NIYAT Saffron Glow Serum",
          sku: "NIY-SGS-30ML",
          quantity: 1,
          unitPricePaise: 199900,
          discountPaise: 0,
        },
      ],
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      currency: "INR",
      totalPaise: 199900,
      createdAt: new Date(),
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

  const dummySuccessClient = {
    post: async (_url: string, payload: any) => {
      return {
        order_id: 11223344,
        shipment_id: 55667788,
        status_code: 1,
        awb_code: "",
        courier_name: "",
        lastPayload: payload,
      };
    },
  } as unknown as ShiprocketClient;

  // 1. Paid Razorpay order: eligible
  test("1. Paid Razorpay order is eligible for Shiprocket shipment creation", async () => {
    inMemoryOrder = createMockOrder({
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
    });

    const result = await createShiprocketOrder(
      "order_mock_123",
      validParcel,
      undefined,
      dummySuccessClient
    );

    assert.ok(result);
    assert.strictEqual(result.shipment?.shipmentState, "ORDER_CREATED");
    assert.strictEqual(result.shipment?.shiprocketOrderId, 11223344);
    assert.strictEqual(result.shipment?.pickupLocation, "home");
  });

  // 2. Unpaid Razorpay order: blocked
  test("2. Unpaid Razorpay order is strictly blocked from shipment creation", async () => {
    inMemoryOrder = createMockOrder({
      paymentMethod: "RAZORPAY",
      paymentStatus: "PENDING",
      fulfilmentStatus: "PENDING_PAYMENT",
    });

    await assert.rejects(
      async () => {
        await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
      },
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketValidationError);
        assert.strictEqual(err.statusCode, 400);
        assert.match(err.message, /Cannot create shipment for unpaid Razorpay order/i);
        return true;
      }
    );
  });

  // 3. Pending bank-transfer order: blocked
  test("3. Pending bank-transfer order is strictly blocked from shipment creation", async () => {
    inMemoryOrder = createMockOrder({
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PENDING",
      fulfilmentStatus: "PENDING_PAYMENT",
    });

    await assert.rejects(
      async () => {
        await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
      },
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketValidationError);
        assert.strictEqual(err.statusCode, 400);
        assert.match(err.message, /Cannot create shipment for unpaid bank transfer order/i);
        return true;
      }
    );
  });

  // 4. Paid bank-transfer order: eligible
  test("4. Paid bank-transfer order is eligible for shipment creation", async () => {
    inMemoryOrder = createMockOrder({
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
    });

    const result = await createShiprocketOrder(
      "order_mock_123",
      validParcel,
      undefined,
      dummySuccessClient
    );

    assert.ok(result);
    assert.strictEqual(result.shipment?.shipmentState, "ORDER_CREATED");
    assert.strictEqual(result.shipment?.shiprocketOrderId, 11223344);
  });

  // 5. COD order with PENDING payment: eligible when fulfilment status allows
  test("5. COD order with PENDING payment is eligible when confirmed, but blocked if PENDING_PAYMENT", async () => {
    // 5a. Blocked when fulfilment status is PENDING_PAYMENT
    inMemoryOrder = createMockOrder({
      paymentMethod: "COD",
      paymentStatus: "PENDING",
      fulfilmentStatus: "PENDING_PAYMENT",
    });

    await assert.rejects(
      async () => {
        await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
      },
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketValidationError);
        assert.strictEqual(err.statusCode, 400);
        assert.match(err.message, /Order must be confirmed first/i);
        return true;
      }
    );

    // 5b. Eligible when fulfilment status is CONFIRMED
    inMemoryOrder = createMockOrder({
      paymentMethod: "COD",
      paymentStatus: "PENDING",
      fulfilmentStatus: "CONFIRMED",
    });

    const result = await createShiprocketOrder(
      "order_mock_123",
      validParcel,
      undefined,
      dummySuccessClient
    );

    assert.ok(result);
    assert.strictEqual(result.shipment?.shipmentState, "ORDER_CREATED");
    assert.strictEqual(result.shipment?.shiprocketOrderId, 11223344);
  });

  // 6. Cancelled COD order: blocked
  test("6. Cancelled COD order is blocked from shipment creation", async () => {
    const blockedStatuses = ["CANCELLED", "CANCELLATION_REQUESTED", "RETURN_REQUESTED", "RETURNED"];

    for (const status of blockedStatuses) {
      inMemoryOrder = createMockOrder({
        paymentMethod: "COD",
        paymentStatus: "PENDING",
        fulfilmentStatus: status,
      });

      await assert.rejects(
        async () => {
          await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
        },
        (err: unknown) => {
          assert.ok(err instanceof ShiprocketValidationError);
          assert.strictEqual(err.statusCode, 400);
          assert.match(err.message, /Cannot create shipment for order with fulfilment status/i);
          return true;
        }
      );
    }
  });

  // 7. Refunded order: blocked
  test("7. Refunded or failed payment orders are blocked from shipment creation", async () => {
    const blockedPaymentStatuses = [
      "FAILED",
      "CANCELLED",
      "REFUND_PENDING",
      "PARTIALLY_REFUNDED",
      "REFUNDED",
    ];

    for (const status of blockedPaymentStatuses) {
      inMemoryOrder = createMockOrder({
        paymentMethod: "RAZORPAY",
        paymentStatus: status,
        fulfilmentStatus: "CONFIRMED",
      });

      await assert.rejects(
        async () => {
          await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
        },
        (err: unknown) => {
          assert.ok(err instanceof ShiprocketValidationError);
          assert.strictEqual(err.statusCode, 400);
          assert.match(err.message, /Cannot create shipment for order with payment status/i);
          return true;
        }
      );
    }
  });

  // 8. Duplicate shipment creation: blocked
  test("8. Duplicate shipment creation is strictly rejected if order already registered in Shiprocket", async () => {
    // 8a. Already has shiprocketOrderId
    inMemoryOrder = createMockOrder({
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      shipment: {
        shiprocketOrderId: 998877,
        shipmentState: "ORDER_CREATED",
      },
    });

    await assert.rejects(
      async () => {
        await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
      },
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketValidationError);
        assert.strictEqual(err.statusCode, 409);
        assert.match(err.message, /Shipment order has already been created in Shiprocket/i);
        return true;
      }
    );

    // 8b. Already has awbCode
    inMemoryOrder = createMockOrder({
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
      shipment: {
        awbCode: "AWB123456",
        shipmentState: "AWB_ASSIGNED",
      },
    });

    await assert.rejects(
      async () => {
        await createShiprocketOrder("order_mock_123", validParcel, undefined, dummySuccessClient);
      },
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketValidationError);
        assert.strictEqual(err.statusCode, 409);
        assert.match(err.message, /Shipment order has already been created in Shiprocket/i);
        return true;
      }
    );
  });

  // 9. Timeout during shipment creation: reconciliation required
  test("9. Timeout during shipment creation transitions order to RECONCILIATION_REQUIRED", async () => {
    inMemoryOrder = createMockOrder({
      paymentMethod: "RAZORPAY",
      paymentStatus: "PAID",
      fulfilmentStatus: "CONFIRMED",
    });

    const timeoutClient = {
      post: async () => {
        throw new ShiprocketTimeoutError("Shiprocket API request timed out after 10000ms");
      },
    } as unknown as ShiprocketClient;

    const result = await createShiprocketOrder(
      "order_mock_123",
      validParcel,
      undefined,
      timeoutClient
    );

    assert.ok(result);
    assert.strictEqual(
      result.shipment?.shipmentState,
      "RECONCILIATION_REQUIRED",
      "Order must transition to RECONCILIATION_REQUIRED upon ambiguous timeout"
    );
    assert.strictEqual(result.shipment?.requiresReview, true);
    assert.match(result.shipment?.reviewReason || "", /Ambiguous response during CREATE_ORDER/i);
  });

  // 10. Configured pickup location: home
  test("10. Configured pickup location defaults to 'home' and enforces pickup location in production", () => {
    // 10a. Non-production default fallback is 'home'
    (process.env as any).NODE_ENV = "development";
    delete process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION;
    const devConfig = getShiprocketConfig();
    assert.strictEqual(devConfig.defaultPickupLocation, "home");

    // 10b. Explicit setting is respected
    process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION = "home";
    const explicitConfig = getShiprocketConfig();
    assert.strictEqual(explicitConfig.defaultPickupLocation, "home");

    // 10c. In production, missing pickup location throws ShiprocketConfigError
    (process.env as any).NODE_ENV = "production";
    delete process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION;
    assert.throws(
      () => getShiprocketConfig(),
      (err: unknown) => {
        assert.ok(err instanceof ShiprocketConfigError);
        assert.match(err.message, /SHIPROCKET_DEFAULT_PICKUP_LOCATION/i);
        return true;
      }
    );

    // 10d. In production with 'home' configured, config succeeds
    process.env.SHIPROCKET_DEFAULT_PICKUP_LOCATION = "home";
    const prodConfig = getShiprocketConfig();
    assert.strictEqual(prodConfig.defaultPickupLocation, "home");
  });
});
