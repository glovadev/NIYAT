import mongoose from "mongoose";
import { Order, IOrderShipment } from "@/models/Order";

/**
 * Creates a fresh normalized default shipment subdocument for NIYAT orders.
 * Guarantees every nested shipment path (parcel, awbCode, trackingActivities, etc.)
 * exists on a valid object rather than `null`.
 */
export function createDefaultShipment(): IOrderShipment {
  return {
    shipmentState: "IDLE",
    trackingActivities: [],
    carrierCancellations: [],
    awbCancellations: [],
    operationLogs: [],
    requiresReview: false,
  };
}

/**
 * Atomically initializes `shipment` on an existing Order document ONLY if
 * `shipment` is currently `null` or missing (`$exists: false`).
 *
 * Concurrency & Data-Safety Guarantees:
 * - Never overwrites an existing shipment object (matches 0 docs if already initialized).
 * - Prevents MongoDB Plan executor error:
 *   "Cannot create field '<nested>' in element {shipment: null}"
 * - Safe to invoke repeatedly (idempotent) before any nested `shipment.*` update.
 */
export async function ensureOrderShipmentInitialized(
  orderId: string | mongoose.Types.ObjectId,
  session?: mongoose.ClientSession
): Promise<boolean> {
  const filter = {
    _id: orderId,
    $or: [{ shipment: null }, { shipment: { $exists: false } }],
  };

  const update = {
    $set: {
      shipment: createDefaultShipment(),
    },
  };

  const result = await Order.updateOne(
    filter,
    update,
    session ? { session } : undefined
  );

  return (result?.modifiedCount ?? 0) > 0;
}

/**
 * Returns true if the shipment object contains meaningful logistics activity
 * beyond the default empty IDLE container.
 */
export function hasInitializedShipmentProgress(shipment?: IOrderShipment | null): boolean {
  if (!shipment) return false;
  return Boolean(
    shipment.shiprocketOrderId ||
      shipment.shiprocketShipmentId ||
      shipment.awbCode ||
      shipment.trackingNumber ||
      shipment.courierName ||
      shipment.carrier ||
      (shipment.shipmentState && shipment.shipmentState !== "IDLE")
  );
}

/**
 * Controlled, non-destructive repair utility for legacy Order documents where `shipment` is null or missing.
 * Preserves all customer, payment, item, and statusHistory fields untouched.
 */
export async function repairLegacyNullShipments(options?: {
  dryRun?: boolean;
}): Promise<{
  dryRun: boolean;
  matchedCount: number;
  modifiedCount: number;
}> {
  const dryRun = options?.dryRun ?? true;
  const filter = {
    $or: [{ shipment: null }, { shipment: { $exists: false } }],
  };

  const matchedCount = await Order.countDocuments(filter);
  if (dryRun || matchedCount === 0) {
    return { dryRun, matchedCount, modifiedCount: 0 };
  }

  const res = await Order.updateMany(filter, {
    $set: {
      shipment: createDefaultShipment(),
    },
  });

  return {
    dryRun: false,
    matchedCount,
    modifiedCount: res.modifiedCount ?? 0,
  };
}
