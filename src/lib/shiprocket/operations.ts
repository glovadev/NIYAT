import { Order, IOrder, IOrderParcelSpecs } from "@/models/Order";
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
  response: {
    data: {
      awb_code: string;
      courier_company_id: number;
      courier_name: string;
      shipment_id: number;
    };
  };
}

export interface GenerateLabelResponse {
  label_created: number;
  label_url: string;
  response?: string;
}

export interface SchedulePickupResponse {
  pickup_status: number;
  response: {
    pickup_token_number: string;
    pickup_scheduled_date?: string;
    data?: string;
  };
}

export interface GenerateManifestResponse {
  status: number;
  manifest_url: string;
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

  // 6. Validate Shiprocket configuration, pickup location, and financials BEFORE acquiring lock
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

  const payload = {
    order_id: order.orderNumber,
    order_date: formatShiprocketDate(order.createdAt || new Date()),
    pickup_location: pickupLocation,
    billing_customer_name: order.shippingAddress?.recipientName || order.customer.name,
    billing_last_name: "",
    billing_address: order.shippingAddress.addressLine1,
    billing_address_2: order.shippingAddress.addressLine2 || "",
    billing_city: order.shippingAddress.city,
    billing_pincode: order.shippingAddress.postalCode,
    billing_state: order.shippingAddress.state,
    billing_country: "India",
    billing_email: order.customer.email || "customer@niyat.in",
    billing_phone: order.shippingAddress?.phone || order.customer.phone,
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
    safeLog("Operations", `Creating Shiprocket order for ${order.orderNumber}`);
    const res = await client.post<CreateShiprocketOrderResponse>("/orders/create/adhoc", payload, {
      allowRetry: false, // Strict: never retry order creation mutations
    });

    const autoAssignedAwb = res.awb_code || undefined;
    const nextState = autoAssignedAwb ? "AWB_ASSIGNED" : "ORDER_CREATED";

    const updated = await releaseShipmentLock(orderId, lock.operationId, nextState, {
      shiprocketOrderId: res.order_id,
      shiprocketShipmentId: res.shipment_id,
      pickupLocation,
      parcel,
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
      return reconciledOrder!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    safeError("Operations", `Order creation failed for ${order.orderNumber}: ${errorMsg}`);
    await markShipmentFailed(orderId, lock.operationId, "CREATE_ORDER", errorMsg);
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 400);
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
  client: ShiprocketClient = new ShiprocketClient()
): Promise<IOrder> {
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
      `AWB (${currentOrder.shipment.awbCode}) is already assigned to this shipment`,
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

  try {
    safeLog("Operations", `Assigning courier ${courierCompanyId} to shipment ${shipmentId}`);
    const res = await client.post<AssignAwbResponse>("/courier/assign/awb", {
      shipment_id: shipmentId,
      courier_id: courierCompanyId,
    });

    const data = res.response?.data;
    if (!data?.awb_code) {
      throw new ShiprocketValidationError("Shiprocket did not return an AWB code in assignment response", 502);
    }

    const trackingUrl = buildShiprocketTrackingUrl(data.awb_code);

    const updated = await releaseShipmentLock(orderId, lock.operationId, "AWB_ASSIGNED", {
      awbCode: data.awb_code,
      courierCompanyId: data.courier_company_id || courierCompanyId,
      courierName: data.courier_name,
      carrier: data.courier_name,
      trackingNumber: data.awb_code,
      trackingUrl,
      currentShippingStatus: "AWB Assigned",
      currentStatusCode: 1,
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      safeError("Operations", `AWB assignment timed out for ${currentOrder.orderNumber}. Marking RECONCILIATION_REQUIRED.`);
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "ASSIGN_AWB", err.message);
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "ASSIGN_AWB", errorMsg);
    throw err instanceof ShiprocketError ? err : new ShiprocketValidationError(errorMsg, 400);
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

  try {
    safeLog("Operations", `Generating label for shipment ${shipmentId}`);
    const res = await client.post<GenerateLabelResponse>("/courier/generate/label", {
      shipment_id: [shipmentId],
    });

    if (!res.label_url) {
      throw new ShiprocketValidationError("Shiprocket did not return a label URL", 502);
    }

    const updated = await releaseShipmentLock(orderId, lock.operationId, "LABEL_GENERATED", {
      labelUrl: res.label_url,
      currentShippingStatus: "Label Generated",
      currentStatusCode: 2,
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "GENERATE_LABEL", err.message);
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "GENERATE_LABEL", errorMsg);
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

  try {
    safeLog("Operations", `Scheduling pickup for shipment ${shipmentId}`);
    const pickupPayload: { shipment_id: number[]; pickup_date?: string[] } = {
      shipment_id: [shipmentId],
    };
    if (trimmedDate) {
      pickupPayload.pickup_date = [trimmedDate];
    }

    const res = await client.post<SchedulePickupResponse>("/courier/generate/pickup", pickupPayload);

    const tokenNumber = res.response?.pickup_token_number;
    const scheduledDate = res.response?.pickup_scheduled_date
      ? new Date(res.response.pickup_scheduled_date)
      : trimmedDate
      ? new Date(`${trimmedDate}T00:00:00.000Z`)
      : new Date();

    const updated = await releaseShipmentLock(orderId, lock.operationId, "PICKUP_SCHEDULED", {
      pickupTokenNumber: tokenNumber,
      pickupScheduledDate: scheduledDate,
      currentShippingStatus: "Pickup Scheduled",
      currentStatusCode: 3,
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "SCHEDULE_PICKUP", err.message);
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "SCHEDULE_PICKUP", errorMsg);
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

  try {
    safeLog("Operations", `Generating manifest for shipment ${shipmentId}`);
    const res = await client.post<GenerateManifestResponse>("/manifests/generate", {
      shipment_id: [shipmentId],
    });

    if (!res.manifest_url) {
      throw new ShiprocketValidationError("Shiprocket did not return a manifest URL", 502);
    }

    const updated = await releaseShipmentLock(orderId, lock.operationId, "LOGISTICS_READY", {
      manifestUrl: res.manifest_url,
      currentShippingStatus: "Manifest Generated - Ready for Handover",
      currentStatusCode: 3,
    });

    return updated!;
  } catch (err: unknown) {
    if (err instanceof ShiprocketTimeoutError) {
      const reconciled = await markReconciliationRequired(orderId, lock.operationId, "GENERATE_MANIFEST", err.message);
      return reconciled!;
    }

    const errorMsg = err instanceof Error ? err.message : String(err);
    await markShipmentFailed(orderId, lock.operationId, "GENERATE_MANIFEST", errorMsg);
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

