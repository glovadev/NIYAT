import { Order, IOrder, IOrderParcelSpecs, FulfilmentStatus, IOrderTrackingActivity } from "@/models/Order";
import { getShiprocketConfig } from "./config";
import { ShiprocketClient } from "./client";
import {
  acquireShipmentLock,
  releaseShipmentLock,
  markReconciliationRequired,
  markShipmentFailed,
} from "./lock";
import {
  ShiprocketError,
  ShiprocketTimeoutError,
  ShiprocketValidationError,
} from "./errors";
import { safeLog, safeError } from "./sanitize";
import { ensureOrderShipmentInitialized } from "./shipment-init";
import {
  createCorrelationId,
  extractShiprocketResponseError,
  classifyShiprocketActionableError,
  recordShiprocketOperationLog,
} from "./operation-logger";
import { generateDeterministicScanKey } from "./webhook-types";
import { sendAwbAssignedEmail } from "@/lib/notifications/order-emails";

export interface CreateShiprocketOrderResponse {
  order_id: number;
  shipment_id: number;
  status: string;
  status_code: number;
  onboarding_completed_now?: number;
  awb_code?: string;
  courier_company_id?: number;
  courier_name?: string;
}

export interface AssignAwbResponse {
  awb_assign_status: number;
  message?: string;
  response?: {
    data?: {
      awb_code?: string;
      awb_assign_error?: string;
      courier_company_id?: number;
      courier_name?: string;
      shipment_id?: number;
      error?: string;
      message?: string;
    };
  };
}

export interface GenerateLabelResponse {
  label_created: number;
  label_url?: string;
  response?: string;
  message?: string;
}

export interface SchedulePickupResponse {
  pickup_status: number;
  message?: string;
  response?: {
    pickup_token_number?: string;
    pickup_scheduled_date?: string;
    data?: string;
    message?: string;
  };
}

export interface GenerateManifestResponse {
  status: number;
  manifest_url?: string;
  message?: string;
}

export interface PrintManifestResponse {
  status: number;
  manifest_url: string;
}

export function buildShiprocketTrackingUrl(awbCode: string): string {
  return `https://shiprocket.co/tracking/${encodeURIComponent(awbCode.trim())}`;
}

function roundRupees(paise: number): number {
  return Number((paise / 100).toFixed(2));
}

export interface ShiprocketOrderPayloadFinancials {
  orderItems: Array<{
    name: string;
    sku: string;
    units: number;
    selling_price: number;
    discount: number;
    tax: number;
  }>;
  sub_total: number;
  shipping_charges: number;
  total_discount: number;
  payableTotalRupees: number;
}

/**
 * Computes and reconciles Shiprocket adhoc order financial fields from authoritative NIYAT Order amounts.
 * Shiprocket computes payable total as: sub_total + shipping_charges - total_discount.
 */
export function buildShiprocketOrderFinancials(order: IOrder): ShiprocketOrderPayloadFinancials {
  if (!Array.isArray(order.items) || order.items.length === 0) {
    throw new ShiprocketValidationError("Order has no line items to dispatch", 400);
  }

  let itemsGrossPaise = 0;
  const orderItems = order.items.map((item) => {
    const legacyItem = item as typeof item & {
      name?: string;
      effectivePricePaise?: number;
      regularPricePaise?: number;
    };
    const unitPaise = Math.max(
      0,
      Number(item.unitPricePaise ?? legacyItem.effectivePricePaise ?? legacyItem.regularPricePaise ?? 0)
    );
    const itemDiscountPaise = Math.max(0, Number(item.discountPaise || 0));
    const units = Math.max(1, Number(item.quantity || 1));
    itemsGrossPaise += unitPaise * units - itemDiscountPaise;

    return {
      name: item.productName || legacyItem.name || "NIYAT Formulation",
      sku: item.sku,
      units,
      selling_price: roundRupees(unitPaise),
      discount: roundRupees(itemDiscountPaise),
      tax: 0,
    };
  });

  const subtotalPaise =
    typeof order.subtotalPaise === "number" ? Math.max(0, order.subtotalPaise) : itemsGrossPaise;
  const shippingPaise =
    typeof order.shippingPaise === "number" ? Math.max(0, order.shippingPaise) : 0;
  const rawDiscountPaise =
    typeof order.discountPaise === "number" ? Math.max(0, order.discountPaise) : 0;
  const effectiveDiscountPaise = Math.min(rawDiscountPaise, subtotalPaise);

  const expectedPayablePaise = subtotalPaise - effectiveDiscountPaise + shippingPaise;
  if (typeof order.totalPaise === "number" && Math.abs(expectedPayablePaise - order.totalPaise) > 1) {
    throw new ShiprocketValidationError(
      `Order financial mismatch: subtotal (${subtotalPaise}) - discount (${effectiveDiscountPaise}) + shipping (${shippingPaise}) = ${expectedPayablePaise} != total (${order.totalPaise})`,
      400
    );
  }

  const sub_total = roundRupees(subtotalPaise);
  const shipping_charges = roundRupees(shippingPaise);
  const total_discount = roundRupees(effectiveDiscountPaise);
  const payableTotalRupees = roundRupees(
    typeof order.totalPaise === "number" ? order.totalPaise : expectedPayablePaise
  );

  return {
    orderItems,
    sub_total,
    shipping_charges,
    total_discount,
    payableTotalRupees,
  };
}

function formatShiprocketDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

/**
 * 1. Create Shipment in Shiprocket
 * Blueprint Rules:
 * - Uses NIYAT orderNumber as deterministic external order_id.
 * - Validates eligibility, config, pickup location, and financials BEFORE acquiring lock.
 * - On ambiguous timeout: marks RECONCILIATION_REQUIRED, never repeats creation blindly.
 */
export async function createShiprocketOrder(
  orderId: string,
  parcel: IOrderParcelSpecs,
  pickupLocationOverride?: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<IOrder> {
  // 1. Fetch order to validate pre-flight eligibility before acquiring lock or dispatching mutation
  const candidateOrder = await Order.findById(orderId);
  if (!candidateOrder) {
    throw new ShiprocketValidationError("Order not found", 404);
  }

  if (candidateOrder.shipment?.shipmentState === "RECONCILIATION_REQUIRED") {
    throw new ShiprocketValidationError(
      "Shipment is in RECONCILIATION_REQUIRED state. Reconcile with Shiprocket before retrying.",
      409
    );
  }

  if (candidateOrder.shipment?.shipmentState === "REASSIGNMENT_BLOCKED") {
    throw new ShiprocketValidationError(
      "Shipment is in REASSIGNMENT_BLOCKED state. Resolve administrative review before proceeding.",
      409
    );
  }

  // 2. Prevent duplicate shipment creation if already created in Shiprocket
  if (
    candidateOrder.shipment?.shiprocketOrderId ||
    candidateOrder.shipment?.awbCode ||
    [
      "CREATING_ORDER",
      "ORDER_CREATED",
      "ASSIGNING_AWB",
      "AWB_ASSIGNED",
      "GENERATING_LABEL",
      "LABEL_GENERATED",
      "SCHEDULING_PICKUP",
      "PICKUP_SCHEDULED",
      "MANIFEST_GENERATING",
      "MANIFEST_GENERATED",
      "LOGISTICS_READY",
    ].includes(candidateOrder.shipment?.shipmentState || "")
  ) {
    throw new ShiprocketValidationError(
      "Shipment order has already been created in Shiprocket for this order",
      409
    );
  }

  if (
    candidateOrder.shipment?.shipmentState === "FAILED" &&
    candidateOrder.shipment.lastFailedStep &&
    candidateOrder.shipment.lastFailedStep !== "CREATE_ORDER"
  ) {
    throw new ShiprocketValidationError(
      `Cannot recreate Shiprocket order: last failed step was '${candidateOrder.shipment.lastFailedStep}'. Retry that step instead.`,
      409
    );
  }

  // 3. Block cancelled or returned orders
  const blockedFulfilment = [
    "CANCELLED",
    "CANCELLATION_REQUESTED",
    "RETURN_REQUESTED",
    "RETURNED",
  ];
  if (blockedFulfilment.includes(candidateOrder.fulfilmentStatus)) {
    throw new ShiprocketValidationError(
      `Cannot create shipment for order with fulfilment status '${candidateOrder.fulfilmentStatus}'`,
      400
    );
  }

  // 4. Block ineligible payment statuses
  const blockedPaymentStatuses = [
    "FAILED",
    "CANCELLED",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
  ];
  if (blockedPaymentStatuses.includes(candidateOrder.paymentStatus)) {
    throw new ShiprocketValidationError(
      `Cannot create shipment for order with payment status '${candidateOrder.paymentStatus}'`,
      400
    );
  }

  // 5. Enforce payment method rules:
  // Prepaid orders (RAZORPAY, BANK_TRANSFER, etc.) MUST be PAID
  if (candidateOrder.paymentMethod === "RAZORPAY" && candidateOrder.paymentStatus !== "PAID") {
    throw new ShiprocketValidationError(
      `Cannot create shipment for unpaid Razorpay order. Payment status is '${candidateOrder.paymentStatus}', expected 'PAID'.`,
      400
    );
  }

  if (candidateOrder.paymentMethod === "BANK_TRANSFER" && candidateOrder.paymentStatus !== "PAID") {
    throw new ShiprocketValidationError(
      `Cannot create shipment for unpaid bank transfer order. Payment status is '${candidateOrder.paymentStatus}', expected 'PAID'.`,
      400
    );
  }

  if (candidateOrder.paymentMethod !== "COD" && candidateOrder.paymentStatus !== "PAID") {
    throw new ShiprocketValidationError(
      `Cannot create shipment for unpaid prepaid order. Payment status is '${candidateOrder.paymentStatus}', expected 'PAID'.`,
      400
    );
  }

  // For COD: initial payment status is typically PENDING. It does NOT require PAID,
  // but fulfilment status must not be PENDING_PAYMENT
  if (candidateOrder.paymentMethod === "COD" && candidateOrder.fulfilmentStatus === "PENDING_PAYMENT") {
    throw new ShiprocketValidationError(
      "Cannot create shipment for COD order with fulfilment status 'PENDING_PAYMENT'. Order must be confirmed first.",
      400
    );
  }

  // 6. Validate customer contact, shipping address, parcel dimensions, config, pickup location, and financials BEFORE acquiring lock
  const recipientName = (
    candidateOrder.shippingAddress?.recipientName ||
    candidateOrder.customer?.name ||
    ""
  ).trim();
  if (!recipientName) {
    throw new ShiprocketValidationError("Customer or recipient name is required to create a shipment", 400);
  }

  const rawPhone = (candidateOrder.shippingAddress?.phone || candidateOrder.customer?.phone || "").replace(/\D/g, "");
  if (rawPhone.length < 10) {
    throw new ShiprocketValidationError("A valid 10-digit customer phone number is required to create a shipment", 400);
  }

  if (
    !candidateOrder.shippingAddress?.addressLine1?.trim() ||
    !candidateOrder.shippingAddress?.city?.trim() ||
    !candidateOrder.shippingAddress?.state?.trim()
  ) {
    throw new ShiprocketValidationError(
      "Complete shipping address (street address, city, and state) is required to create a shipment",
      400
    );
  }

  if (!/^\d{6}$/.test((candidateOrder.shippingAddress?.postalCode || "").trim())) {
    throw new ShiprocketValidationError(
      "A valid 6-digit Indian delivery PIN code is required to create a shipment",
      400
    );
  }

  if (
    !parcel ||
    !Number.isFinite(parcel.weightGrams) ||
    parcel.weightGrams < 10 ||
    parcel.weightGrams > 50000 ||
    !Number.isFinite(parcel.lengthCm) ||
    parcel.lengthCm < 0.5 ||
    !Number.isFinite(parcel.breadthCm) ||
    parcel.breadthCm < 0.5 ||
    !Number.isFinite(parcel.heightCm) ||
    parcel.heightCm < 0.5
  ) {
    throw new ShiprocketValidationError(
      "Valid parcel weight (10g–50,000g) and dimensions (L/B/H >= 0.5cm) are required",
      400
    );
  }

  const config = getShiprocketConfig();
  const pickupLocation = pickupLocationOverride?.trim() || config.defaultPickupLocation;
  if (!pickupLocation) {
    throw new ShiprocketValidationError(
      "No Shiprocket pickup location configured. Please set SHIPROCKET_DEFAULT_PICKUP_LOCATION in your environment variables.",
      400
    );
  }

  const financials = buildShiprocketOrderFinancials(candidateOrder);

  // 7. Acquire CAS shipment lock only after all pre-flight checks pass
  const lock = await acquireShipmentLock(orderId, "CREATING_ORDER", ["IDLE", "FAILED"]);
  if (!lock.acquired) {
    throw new ShiprocketValidationError(lock.error || "Could not acquire shipment lock", 409);
  }

  const order = lock.order!;
  const correlationId = createCorrelationId("CREATE_ORDER");

  const payload = {
    order_id: order.orderNumber,
    order_date: formatShiprocketDate(order.createdAt || new Date()),
    pickup_location: pickupLocation,
    billing_customer_name: recipientName,
    billing_last_name: "",
    billing_address: order.shippingAddress.addressLine1,
    billing_address_2: order.shippingAddress.addressLine2 || "",
    billing_city: order.shippingAddress.city,
    billing_pincode: order.shippingAddress.postalCode,
    billing_state: order.shippingAddress.state,
    billing_country: "India",
    billing_email: order.customer.email || "customer@niyat.in",
    billing_phone: rawPhone.slice(-10),
    shipping_is_billing: true,
    order_items: financials.orderItems,
    payment_method: order.paymentMethod === "COD" ? "COD" : "Prepaid",
    shipping_charges: financials.shipping_charges,
    total_discount: financials.total_discount,
    sub_total: financials.sub_total,
    length: parcel.lengthCm,
    breadth: parcel.breadthCm,
    height: parcel.heightCm,
    weight: parseFloat((parcel.weightGrams / 1000).toFixed(3)),
  };

  try {
    safeLog("Operations", `Creating Shiprocket order for ${order.orderNumber} (corr: ${correlationId})`);
    const res = await client.post<CreateShiprocketOrderResponse>("/orders/create/adhoc", payload, {
      allowRetry: false, // Strict: never retry order creation mutations
    });

    if (!res?.order_id || !res?.shipment_id) {
      const rawErr = extractShiprocketResponseError(res) || "Shiprocket did not return order_id or shipment_id";
      const classified = classifyShiprocketActionableError("CREATE_ORDER", rawErr, 502);
      throw new ShiprocketValidationError(classified.message, classified.httpStatus, "/orders/create/adhoc", res);
    }

    const autoAssignedAwb = res.awb_code || undefined;
    const nextState = autoAssignedAwb ? "AWB_ASSIGNED" : "ORDER_CREATED";

    const updated = await releaseShipmentLock(orderId, lock.operationId, nextState, {
      shiprocketOrderId: res.order_id,
      shiprocketShipmentId: res.shipment_id,
      pickupLocation,
      parcel,
      lastSyncedAt: new Date(),
      currentShippingStatus: autoAssignedAwb ? "AWB Assigned" : "Order Created in Shiprocket",
      currentStatusCode: res.status_code || 0,
      awbCode: autoAssignedAwb,
      courierCompanyId: res.courier_company_id || undefined,
      courierName: res.courier_name || undefined,
      ...(autoAssignedAwb
        ? {
            carrier: res.courier_name || undefined,
            trackingNumber: autoAssignedAwb,
            trackingUrl: buildShiprocketTrackingUrl(autoAssignedAwb),
          }
        : {}),
    });

    await recordShiprocketOperationLog(orderId, {
      operationName: "CREATE_ORDER",
      orderId,
      shiprocketOrderId: res.order_id,
      shiprocketShipmentId: res.shipment_id,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: {
        order_id: res.order_id,
        shipment_id: res.shipment_id,
        status: res.status,
        status_code: res.status_code,
        awb_code: autoAssignedAwb || null,
      },
      result: "SUCCESS",
    });

    if (autoAssignedAwb && updated) {
      await sendAwbAssignedEmail(updated);
    }

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      safeError("Operations", `Order creation timed out for ${order.orderNumber}. Marking RECONCILIATION_REQUIRED.`);
      const reconciledOrder = await markReconciliationRequired(
        orderId,
        lock.operationId,
        "CREATE_ORDER",
        err.message
      );
      await recordShiprocketOperationLog(orderId, {
        operationName: "CREATE_ORDER",
        orderId,
        correlationId,
        attemptCount: 1,
        httpStatus: 504,
        failureReason: err.message,
        result: "TIMEOUT",
      });
      return reconciledOrder!;
    }

    const rawMsg = err instanceof Error ? err.message : String(err);
    const classified = classifyShiprocketActionableError(
      "CREATE_ORDER",
      rawMsg,
      err instanceof ShiprocketError ? err.statusCode : 400
    );
    safeError("Operations", `Order creation failed for ${order.orderNumber}: ${classified.message}`);
    await markShipmentFailed(orderId, lock.operationId, "CREATE_ORDER", classified.message);
    await recordShiprocketOperationLog(orderId, {
      operationName: "CREATE_ORDER",
      orderId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : classified.httpStatus,
      failureReason: classified.message,
      rawResponse: err instanceof ShiprocketError ? err.details : undefined,
      result: "FAILED",
    });
    if (err instanceof ShiprocketError) {
      throw new ShiprocketValidationError(classified.message, classified.httpStatus, err.endpoint, err.details);
    }
    throw new ShiprocketValidationError(classified.message, classified.httpStatus);
  }
}

/**
 * 2. Assign AWB to Shipment
 * Blueprint Rules:
 * - Blocked if shipment is in REASSIGNMENT_BLOCKED or RECONCILIATION_REQUIRED.
 * - Requires Shiprocket order & shipment ID, and no existing active AWB.
 * - Allows retry from FAILED strictly when lastFailedStep is ASSIGN_AWB (or prior AWB absence).
 * - Saves Shiprocket trackingUrl automatically.
 * - On ambiguous timeout: marks RECONCILIATION_REQUIRED, does not clear lock.
 */
export async function assignAwb(
  orderId: string,
  courierCompanyId: number,
  client: ShiprocketClient = new ShiprocketClient(),
  options?: { shippingChargeRupees?: number }
): Promise<IOrder> {
  if (!Number.isInteger(courierCompanyId) || courierCompanyId <= 0) {
    throw new ShiprocketValidationError(
      "AWB assignment failed: Invalid courier partner ID. Run serviceability check to select a valid courier.",
      400
    );
  }

  const currentOrder = await Order.findById(orderId);
  if (!currentOrder || !currentOrder.shipment) {
    throw new ShiprocketValidationError("Shipment has not been initialized for this order", 400);
  }

  const state = currentOrder.shipment.shipmentState || "IDLE";
  if (state === "REASSIGNMENT_BLOCKED") {
    throw new ShiprocketValidationError(
      "Courier reassignment is blocked. A previous AWB was cancelled and requires two-person administrative override.",
      409
    );
  }

  if (state === "RECONCILIATION_REQUIRED") {
    throw new ShiprocketValidationError(
      "Shipment is in RECONCILIATION_REQUIRED state. Reconcile with Shiprocket before assigning AWB.",
      409
    );
  }

  const shipmentId = currentOrder.shipment.shiprocketShipmentId;
  if (!currentOrder.shipment.shiprocketOrderId || !shipmentId) {
    throw new ShiprocketValidationError("Shiprocket shipment ID is missing. Create the order first.", 400);
  }

  if (currentOrder.shipment.awbCode) {
    throw new ShiprocketValidationError(
      `Shipment already has an AWB (${currentOrder.shipment.awbCode}) — AWB is already assigned. Refresh shipment details instead of assigning again.`,
      409
    );
  }

  if (
    state === "FAILED" &&
    currentOrder.shipment.lastFailedStep &&
    currentOrder.shipment.lastFailedStep !== "ASSIGN_AWB"
  ) {
    throw new ShiprocketValidationError(
      `Cannot assign AWB when last failed step is '${currentOrder.shipment.lastFailedStep}'`,
      409
    );
  }

  const lock = await acquireShipmentLock(orderId, "ASSIGNING_AWB", ["ORDER_CREATED", "FAILED"]);
  if (!lock.acquired) {
    throw new ShiprocketValidationError(lock.error || "Could not acquire AWB assignment lock", 409);
  }

  const correlationId = createCorrelationId("ASSIGN_AWB");

  try {
    safeLog("Operations", `Assigning courier ${courierCompanyId} to shipment ${shipmentId} (corr: ${correlationId})`);
    const res = await client.post<AssignAwbResponse>("/courier/assign/awb", {
      shipment_id: shipmentId,
      courier_id: courierCompanyId,
    });

    const data = res?.response?.data;
    const rawAwbError = extractShiprocketResponseError(res);
    const awbCode = typeof data?.awb_code === "string" ? data.awb_code.trim() : "";

    // CRITICAL: Never treat HTTP 200 without an actual AWB number (or with awb_assign_status === 0) as success
    if (!res || res.awb_assign_status === 0 || !awbCode) {
      const reason =
        rawAwbError || "Shiprocket did not return an AWB code in assignment response";
      const classified = classifyShiprocketActionableError(
        "ASSIGN_AWB",
        reason,
        rawAwbError ? 422 : 502
      );
      throw new ShiprocketValidationError(
        classified.message,
        classified.httpStatus,
        "/courier/assign/awb",
        res
      );
    }

    const trackingUrl = buildShiprocketTrackingUrl(awbCode);
    const courierName = data?.courier_name || "Assigned Courier";

    const updated = await releaseShipmentLock(orderId, lock.operationId, "AWB_ASSIGNED", {
      awbCode,
      courierCompanyId: data?.courier_company_id || courierCompanyId,
      courierName,
      carrier: courierName,
      trackingNumber: awbCode,
      trackingUrl,
      lastSyncedAt: new Date(),
      ...(typeof options?.shippingChargeRupees === "number" && options.shippingChargeRupees >= 0
        ? { shippingChargeRupees: options.shippingChargeRupees }
        : {}),
      currentShippingStatus: "AWB Assigned",
      currentStatusCode: 1,
    });

    await recordShiprocketOperationLog(orderId, {
      operationName: "ASSIGN_AWB",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: {
        awb_assign_status: res.awb_assign_status,
        awb_code: awbCode,
        courier_company_id: data?.courier_company_id || courierCompanyId,
        courier_name: courierName,
      },
      result: "SUCCESS",
    });

    if (updated) {
      await sendAwbAssignedEmail(updated);
    }

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      safeError("Operations", `AWB assignment timed out for ${currentOrder.orderNumber}. Marking RECONCILIATION_REQUIRED.`);
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "ASSIGN_AWB", err.message);
      await recordShiprocketOperationLog(orderId, {
        operationName: "ASSIGN_AWB",
        orderId,
        shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
        shiprocketShipmentId: shipmentId,
        correlationId,
        attemptCount: 1,
        httpStatus: 504,
        failureReason: err.message,
        result: "TIMEOUT",
      });
      return reconciled!;
    }

    const rawMsg = err instanceof Error ? err.message : String(err);
    const classified =
      err instanceof ShiprocketValidationError && rawMsg.startsWith("AWB assignment failed")
        ? { message: rawMsg, httpStatus: err.statusCode }
        : classifyShiprocketActionableError(
            "ASSIGN_AWB",
            rawMsg,
            err instanceof ShiprocketError ? err.statusCode : 400
          );

    await markShipmentFailed(orderId, lock.operationId, "ASSIGN_AWB", classified.message);
    await recordShiprocketOperationLog(orderId, {
      operationName: "ASSIGN_AWB",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : classified.httpStatus,
      failureReason: classified.message,
      rawResponse: err instanceof ShiprocketError ? err.details : undefined,
      result: "FAILED",
    });

    if (err instanceof ShiprocketError && !(err instanceof ShiprocketValidationError) && classified.httpStatus >= 500) {
      throw err;
    }
    throw new ShiprocketValidationError(
      classified.message,
      classified.httpStatus,
      err instanceof ShiprocketError ? err.endpoint : "/courier/assign/awb",
      err instanceof ShiprocketError ? err.details : undefined
    );
  }
}

/**
 * 3. Generate Shipping Label
 * Blueprint Rules:
 * - Requires AWB assignment first.
 * - Allows retry from FAILED strictly when lastFailedStep is GENERATE_LABEL.
 * - On ambiguous timeout: marks RECONCILIATION_REQUIRED.
 */
export async function generateShippingLabel(
  orderId: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<IOrder> {
  const currentOrder = await Order.findById(orderId);
  if (!currentOrder || !currentOrder.shipment) {
    throw new ShiprocketValidationError("Shipment not found for this order", 404);
  }

  const state = currentOrder.shipment.shipmentState || "IDLE";
  if (state === "REASSIGNMENT_BLOCKED" || state === "RECONCILIATION_REQUIRED") {
    throw new ShiprocketValidationError(
      `Cannot generate shipping label while shipment is in '${state}' state`,
      409
    );
  }

  const shipmentId = currentOrder.shipment.shiprocketShipmentId;
  if (!shipmentId || !currentOrder.shipment.awbCode) {
    throw new ShiprocketValidationError("AWB must be assigned before generating shipping label.", 400);
  }

  if (
    state === "FAILED" &&
    currentOrder.shipment.lastFailedStep &&
    currentOrder.shipment.lastFailedStep !== "GENERATE_LABEL"
  ) {
    throw new ShiprocketValidationError(
      `Cannot generate label when last failed step is '${currentOrder.shipment.lastFailedStep}'`,
      409
    );
  }

  const lock = await acquireShipmentLock(orderId, "GENERATING_LABEL", ["AWB_ASSIGNED", "FAILED"]);
  if (!lock.acquired) {
    throw new ShiprocketValidationError(lock.error || "Could not acquire label generation lock", 409);
  }

  const correlationId = createCorrelationId("GENERATE_LABEL");

  try {
    safeLog("Operations", `Generating label for shipment ${shipmentId} (corr: ${correlationId})`);
    const res = await client.post<GenerateLabelResponse>("/courier/generate/label", {
      shipment_id: [shipmentId],
    });

    if (!res || res.label_created === 0 || !res.label_url) {
      const reason = extractShiprocketResponseError(res) || "Shiprocket did not return a label URL";
      const classified = classifyShiprocketActionableError("GENERATE_LABEL", reason, 502);
      throw new ShiprocketValidationError(classified.message, classified.httpStatus, "/courier/generate/label", res);
    }

    const updated = await releaseShipmentLock(orderId, lock.operationId, "LABEL_GENERATED", {
      labelUrl: res.label_url,
      lastSyncedAt: new Date(),
      currentShippingStatus: "Label Generated",
      currentStatusCode: 2,
    });

    await recordShiprocketOperationLog(orderId, {
      operationName: "GENERATE_LABEL",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: { label_created: res.label_created, hasLabelUrl: true },
      result: "SUCCESS",
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "GENERATE_LABEL", err.message);
      await recordShiprocketOperationLog(orderId, {
        operationName: "GENERATE_LABEL",
        orderId,
        shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
        shiprocketShipmentId: shipmentId,
        correlationId,
        attemptCount: 1,
        httpStatus: 504,
        failureReason: err.message,
        result: "TIMEOUT",
      });
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "GENERATE_LABEL", errorMsg);
    await recordShiprocketOperationLog(orderId, {
      operationName: "GENERATE_LABEL",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : 400,
      failureReason: errorMsg,
      result: "FAILED",
    });
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 400);
  }
}

/**
 * 4. Schedule Courier Pickup
 * Blueprint Rules:
 * - Requires shipping label generated first.
 * - Validates pickup_date format (YYYY-MM-DD) before lock and sends as array `[pickup_date]` when present.
 * - Allows retry from FAILED strictly when lastFailedStep is SCHEDULE_PICKUP.
 */
export async function scheduleCourierPickup(
  orderId: string,
  pickupDateOverride?: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<IOrder> {
  const trimmedDate = pickupDateOverride?.trim();
  if (trimmedDate && !/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    throw new ShiprocketValidationError("Invalid pickup date format. Expected YYYY-MM-DD.", 400);
  }

  const currentOrder = await Order.findById(orderId);
  if (!currentOrder || !currentOrder.shipment) {
    throw new ShiprocketValidationError("Shipment not found for this order", 404);
  }

  const state = currentOrder.shipment.shipmentState || "IDLE";
  if (state === "REASSIGNMENT_BLOCKED" || state === "RECONCILIATION_REQUIRED") {
    throw new ShiprocketValidationError(
      `Cannot schedule pickup while shipment is in '${state}' state`,
      409
    );
  }

  const shipmentId = currentOrder.shipment.shiprocketShipmentId;
  if (!shipmentId || !currentOrder.shipment.awbCode || !currentOrder.shipment.labelUrl) {
    throw new ShiprocketValidationError(
      "Shipping label must be generated before scheduling pickup.",
      400
    );
  }

  if (
    state === "FAILED" &&
    currentOrder.shipment.lastFailedStep &&
    currentOrder.shipment.lastFailedStep !== "SCHEDULE_PICKUP"
  ) {
    throw new ShiprocketValidationError(
      `Cannot schedule pickup when last failed step is '${currentOrder.shipment.lastFailedStep}'`,
      409
    );
  }

  const lock = await acquireShipmentLock(orderId, "SCHEDULING_PICKUP", ["LABEL_GENERATED", "FAILED"]);
  if (!lock.acquired) {
    throw new ShiprocketValidationError(lock.error || "Could not acquire pickup scheduling lock", 409);
  }

  const correlationId = createCorrelationId("SCHEDULE_PICKUP");

  try {
    safeLog("Operations", `Scheduling pickup for shipment ${shipmentId} (corr: ${correlationId})`);
    const pickupPayload: { shipment_id: number[]; pickup_date?: string[] } = {
      shipment_id: [shipmentId],
    };
    if (trimmedDate) {
      pickupPayload.pickup_date = [trimmedDate];
    }

    const res = await client.post<SchedulePickupResponse>("/courier/generate/pickup", pickupPayload);

    const rawPickupError = extractShiprocketResponseError(res);
    const alreadyScheduled = Boolean(
      rawPickupError &&
        (rawPickupError.toLowerCase().includes("already") ||
          rawPickupError.toLowerCase().includes("in pickup queue"))
    );

    if (res?.pickup_status === 0 && !alreadyScheduled) {
      const classified = classifyShiprocketActionableError(
        "SCHEDULE_PICKUP",
        rawPickupError || "Shiprocket rejected pickup scheduling request",
        422
      );
      throw new ShiprocketValidationError(classified.message, classified.httpStatus, "/courier/generate/pickup", res);
    }

    const tokenNumber =
      res.response?.pickup_token_number ||
      currentOrder.shipment.pickupTokenNumber ||
      (alreadyScheduled ? "ALREADY_SCHEDULED" : undefined);
    const scheduledDate = res.response?.pickup_scheduled_date
      ? new Date(res.response.pickup_scheduled_date)
      : trimmedDate
      ? new Date(`${trimmedDate}T00:00:00.000Z`)
      : currentOrder.shipment.pickupScheduledDate || new Date();

    const updated = await releaseShipmentLock(orderId, lock.operationId, "PICKUP_SCHEDULED", {
      pickupTokenNumber: tokenNumber,
      pickupScheduledDate: scheduledDate,
      lastSyncedAt: new Date(),
      currentShippingStatus: "Pickup Scheduled",
      currentStatusCode: 3,
    });

    await recordShiprocketOperationLog(orderId, {
      operationName: "SCHEDULE_PICKUP",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: {
        pickup_status: res.pickup_status,
        pickup_token_number: tokenNumber || null,
        alreadyScheduled,
      },
      result: "SUCCESS",
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "SCHEDULE_PICKUP", err.message);
      await recordShiprocketOperationLog(orderId, {
        operationName: "SCHEDULE_PICKUP",
        orderId,
        shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
        shiprocketShipmentId: shipmentId,
        correlationId,
        attemptCount: 1,
        httpStatus: 504,
        failureReason: err.message,
        result: "TIMEOUT",
      });
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "SCHEDULE_PICKUP", errorMsg);
    await recordShiprocketOperationLog(orderId, {
      operationName: "SCHEDULE_PICKUP",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : 400,
      failureReason: errorMsg,
      result: "FAILED",
    });
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 400);
  }
}

/**
 * 5. Generate Manifest
 * Blueprint Rules:
 * - Requires pickup workflow completed (PICKUP_SCHEDULED or FAILED on GENERATE_MANIFEST with pickup artifacts).
 */
export async function generateManifest(
  orderId: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<IOrder> {
  const currentOrder = await Order.findById(orderId);
  if (!currentOrder || !currentOrder.shipment) {
    throw new ShiprocketValidationError("Shipment not found for this order", 404);
  }

  const state = currentOrder.shipment.shipmentState || "IDLE";
  if (state === "REASSIGNMENT_BLOCKED" || state === "RECONCILIATION_REQUIRED") {
    throw new ShiprocketValidationError(
      `Cannot generate manifest while shipment is in '${state}' state`,
      409
    );
  }

  const shipmentId = currentOrder.shipment.shiprocketShipmentId;
  const hasPickupCompleted = Boolean(
    currentOrder.shipment.pickupTokenNumber || currentOrder.shipment.pickupScheduledDate
  );
  if (!shipmentId || !currentOrder.shipment.awbCode || !currentOrder.shipment.labelUrl || !hasPickupCompleted) {
    throw new ShiprocketValidationError(
      "Pickup must be scheduled before generating manifest.",
      400
    );
  }

  if (
    state === "FAILED" &&
    currentOrder.shipment.lastFailedStep &&
    currentOrder.shipment.lastFailedStep !== "GENERATE_MANIFEST"
  ) {
    throw new ShiprocketValidationError(
      `Cannot generate manifest when last failed step is '${currentOrder.shipment.lastFailedStep}'`,
      409
    );
  }

  const lock = await acquireShipmentLock(orderId, "MANIFEST_GENERATING", ["PICKUP_SCHEDULED", "FAILED"]);
  if (!lock.acquired) {
    throw new ShiprocketValidationError(lock.error || "Could not acquire manifest generation lock", 409);
  }

  const correlationId = createCorrelationId("GENERATE_MANIFEST");

  try {
    safeLog("Operations", `Generating manifest for shipment ${shipmentId} (corr: ${correlationId})`);
    const res = await client.post<GenerateManifestResponse>("/manifests/generate", {
      shipment_id: [shipmentId],
    });

    if (!res || res.status === 0 || !res.manifest_url) {
      const reason = extractShiprocketResponseError(res) || "Shiprocket did not return a manifest URL";
      const classified = classifyShiprocketActionableError("GENERATE_MANIFEST", reason, 502);
      throw new ShiprocketValidationError(classified.message, classified.httpStatus, "/manifests/generate", res);
    }

    // Strict Rule: Generating a manifest sets shipmentState = LOGISTICS_READY only;
    // it NEVER marks order.fulfilmentStatus = SHIPPED (actual courier pickup/transit scans do that).
    const updated = await releaseShipmentLock(orderId, lock.operationId, "LOGISTICS_READY", {
      manifestUrl: res.manifest_url,
      lastSyncedAt: new Date(),
      currentShippingStatus: "Manifest Generated - Ready for Handover",
      currentStatusCode: 3,
    });

    await recordShiprocketOperationLog(orderId, {
      operationName: "GENERATE_MANIFEST",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: { status: res.status, hasManifestUrl: true },
      result: "SUCCESS",
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "GENERATE_MANIFEST", err.message);
      await recordShiprocketOperationLog(orderId, {
        operationName: "GENERATE_MANIFEST",
        orderId,
        shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
        shiprocketShipmentId: shipmentId,
        correlationId,
        attemptCount: 1,
        httpStatus: 504,
        failureReason: err.message,
        result: "TIMEOUT",
      });
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "GENERATE_MANIFEST", errorMsg);
    await recordShiprocketOperationLog(orderId, {
      operationName: "GENERATE_MANIFEST",
      orderId,
      shiprocketOrderId: currentOrder.shipment.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : 400,
      failureReason: errorMsg,
      result: "FAILED",
    });
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 400);
  }
}

/**
 * 6. Print Manifest (Read-only document retrieval, distinct from manifest generation)
 */
export async function printManifest(
  orderId: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<{ manifestUrl: string }> {
  const currentOrder = await Order.findById(orderId);
  const shiprocketOrderId = currentOrder?.shipment?.shiprocketOrderId;
  if (!shiprocketOrderId) {
    throw new ShiprocketValidationError("Shiprocket order ID missing. Manifest must be generated first.", 400);
  }

  // Guard: printManifest cannot establish that a manifest was generated.
  // It is strictly a read-only printing retrieval for already-generated manifests.
  if (!currentOrder?.shipment?.manifestUrl && currentOrder?.shipment?.shipmentState !== "LOGISTICS_READY") {
    throw new ShiprocketValidationError(
      "Manifest has not been generated for this shipment. Manifest must be generated before printing.",
      400
    );
  }

  const res = await client.post<PrintManifestResponse>("/manifests/print", {
    order_ids: [shiprocketOrderId],
  });

  if (!res.manifest_url) {
    throw new ShiprocketValidationError("Shiprocket did not return a printable manifest URL", 502);
  }

  return { manifestUrl: res.manifest_url };
}

interface ShiprocketTrackingApiResponse {
  tracking_data?: {
    track_status?: number;
    shipment_status?: number;
    shipment_track?: Array<{
      id?: number;
      awb_code?: string;
      courier_company_id?: number;
      shipment_id?: number;
      order_id?: number;
      pickup_date?: string;
      delivered_date?: string;
      current_status?: string;
      edd?: string;
      courier_name?: string;
    }>;
    shipment_track_activities?: Array<{
      date?: string;
      status?: string;
      activity?: string;
      location?: string;
      "sr-status"?: string | number;
      "sr-status-label"?: string;
    }>;
    track_url?: string;
    etd?: string;
    error?: string;
  };
}

const SYNC_FULFILMENT_RANK: Record<string, number> = {
  PENDING_PAYMENT: 0,
  CONFIRMED: 1,
  PROCESSING: 2,
  PACKED: 3,
  SHIPPED: 4,
  OUT_FOR_DELIVERY: 5,
  DELIVERED: 6,
};

/**
 * 7. Live Shipment Tracking Sync (On-demand Refresh & Missed-Webhook Recovery)
 * Fetches live status & checkpoints from Shiprocket, deduplicates scans,
 * updates tracking fields monotonically, and never auto-marks COD orders as PAID.
 */
export async function syncShipmentTracking(
  orderId: string,
  client: ShiprocketClient = new ShiprocketClient()
): Promise<{
  order: IOrder;
  newActivitiesCount: number;
  currentShippingStatus: string;
  lastSyncedAt: Date;
}> {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new ShiprocketValidationError("Order not found", 404);
  }

  const awbCode = order.shipment?.awbCode?.trim();
  const shipmentId = order.shipment?.shiprocketShipmentId;
  if (!awbCode && !shipmentId) {
    throw new ShiprocketValidationError(
      "Cannot sync tracking before a Shiprocket shipment or AWB exists for this order.",
      400
    );
  }

  const correlationId = createCorrelationId("SYNC_TRACKING");
  const endpoint = awbCode
    ? `/courier/track/awb/${encodeURIComponent(awbCode)}`
    : `/courier/track/shipment/${shipmentId}`;

  try {
    const res = await client.get<ShiprocketTrackingApiResponse>(endpoint);
    const trackingData = res?.tracking_data;
    const now = new Date();

    if (!trackingData) {
      throw new ShiprocketValidationError("Shiprocket tracking API returned an empty response", 502, endpoint, res);
    }

    const trackRow = trackingData.shipment_track?.[0];
    const statusId =
      typeof trackingData.shipment_status === "number"
        ? trackingData.shipment_status
        : undefined;
    const rawCurrentStatus =
      trackRow?.current_status?.trim() ||
      order.shipment?.currentShippingStatus ||
      "Tracking Synced";

    const existingActivities: IOrderTrackingActivity[] = order.shipment?.trackingActivities || [];
    const existingKeys = new Set(existingActivities.map((a) => a.scanKey));
    const newActivities: IOrderTrackingActivity[] = [];

    const rawActivities = Array.isArray(trackingData.shipment_track_activities)
      ? trackingData.shipment_track_activities
      : [];

    for (const scan of rawActivities) {
      const keyRes = generateDeterministicScanKey(awbCode || String(shipmentId || ""), scan);
      if (!keyRes.isIncomplete && keyRes.scanKey && !existingKeys.has(keyRes.scanKey)) {
        existingKeys.add(keyRes.scanKey);
        newActivities.push({
          scanKey: keyRes.scanKey,
          date: scan.date!,
          status: scan.status || scan["sr-status-label"] || rawCurrentStatus,
          activity: scan.activity || scan.status || "Tracking Update",
          location: scan.location || "",
          srStatusCode: scan["sr-status"] != null ? Number(scan["sr-status"]) : statusId,
        });
      }
    }

    const setUpdates: Record<string, unknown> = {
      "shipment.lastSyncedAt": now,
      "shipment.currentShippingStatus": rawCurrentStatus,
    };

    if (statusId !== undefined) {
      setUpdates["shipment.currentStatusCode"] = statusId;
    }

    const etdStr = trackingData.etd || trackRow?.edd;
    if (etdStr) {
      const parsedEtd = new Date(etdStr);
      if (!isNaN(parsedEtd.getTime())) {
        setUpdates["shipment.estimatedDeliveryDate"] = parsedEtd;
      }
    }

    if (trackingData.track_url && /^https?:\/\//i.test(trackingData.track_url)) {
      setUpdates["shipment.trackingUrl"] = trackingData.track_url;
    }

    if (trackRow?.courier_name && !order.shipment?.courierName) {
      setUpdates["shipment.courierName"] = trackRow.courier_name;
      setUpdates["shipment.carrier"] = trackRow.courier_name;
    }

    // Monotonic fulfilment progression based on official Shiprocket status IDs
    const currentFulfilment = order.fulfilmentStatus;
    const currentRank = SYNC_FULFILMENT_RANK[currentFulfilment] ?? 0;
    let targetFulfilment: FulfilmentStatus | undefined;

    if (statusId === 7 && currentRank < SYNC_FULFILMENT_RANK.DELIVERED) {
      targetFulfilment = "DELIVERED";
      setUpdates["shipment.deliveredAt"] = trackRow?.delivered_date
        ? new Date(trackRow.delivered_date)
        : now;
    } else if (statusId === 19 && currentRank < SYNC_FULFILMENT_RANK.OUT_FOR_DELIVERY) {
      targetFulfilment = "OUT_FOR_DELIVERY";
    } else if ((statusId === 6 || statusId === 18) && currentRank < SYNC_FULFILMENT_RANK.SHIPPED) {
      targetFulfilment = "SHIPPED";
      if (!order.shipment?.shippedAt) {
        setUpdates["shipment.shippedAt"] = trackRow?.pickup_date
          ? new Date(trackRow.pickup_date)
          : now;
      }
    } else if (statusId === 10 && currentFulfilment !== "DELIVERED") {
      targetFulfilment = "RETURNED";
      setUpdates["shipment.requiresReview"] = true;
      setUpdates["shipment.reviewCategory"] = "CARRIER_EXCEPTION";
      setUpdates["shipment.reviewReason"] = "Package returned to warehouse (RTO Delivered via tracking sync)";
    }

    const updateQuery: Record<string, unknown> = { $set: setUpdates };
    if (newActivities.length > 0) {
      updateQuery.$addToSet = {
        "shipment.trackingActivities": { $each: newActivities },
      };
    }

    if (targetFulfilment && targetFulfilment !== currentFulfilment) {
      setUpdates["fulfilmentStatus"] = targetFulfilment;
      updateQuery.$push = {
        statusHistory: {
          type: "FULFILMENT",
          from: currentFulfilment,
          to: targetFulfilment,
          actorType: "SYSTEM",
          actorId: correlationId,
          reason: `Shiprocket tracking sync: ${rawCurrentStatus} (Status ID: ${statusId ?? "N/A"})`,
          at: now,
        },
      };
    }

    await ensureOrderShipmentInitialized(orderId);
    const updatedOrder = await Order.findByIdAndUpdate(orderId, updateQuery, { new: true });

    await recordShiprocketOperationLog(orderId, {
      operationName: "SYNC_TRACKING",
      orderId,
      shiprocketOrderId: order.shipment?.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: 200,
      rawResponse: {
        shipment_status: statusId ?? null,
        current_status: rawCurrentStatus,
        newActivitiesCount: newActivities.length,
      },
      result: "SUCCESS",
    });

    return {
      order: updatedOrder!,
      newActivitiesCount: newActivities.length,
      currentShippingStatus: rawCurrentStatus,
      lastSyncedAt: now,
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await recordShiprocketOperationLog(orderId, {
      operationName: "SYNC_TRACKING",
      orderId,
      shiprocketOrderId: order.shipment?.shiprocketOrderId,
      shiprocketShipmentId: shipmentId,
      correlationId,
      attemptCount: 1,
      httpStatus: err instanceof ShiprocketError ? err.statusCode : 502,
      failureReason: errorMsg,
      result: err instanceof ShiprocketTimeoutError ? "TIMEOUT" : "FAILED",
    });
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 502, endpoint);
  }
}

