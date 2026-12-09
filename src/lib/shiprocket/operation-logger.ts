import crypto from "crypto";
import { Order, IShiprocketOperationLog } from "@/models/Order";
import { sanitizePayload, safeLog, safeError } from "./sanitize";
import { ensureOrderShipmentInitialized } from "./shipment-init";

export type ShiprocketOperationName =
  | "CREATE_ORDER"
  | "CHECK_SERVICEABILITY"
  | "ASSIGN_AWB"
  | "GENERATE_LABEL"
  | "SCHEDULE_PICKUP"
  | "GENERATE_MANIFEST"
  | "PRINT_MANIFEST"
  | "CANCEL_AWB"
  | "SYNC_TRACKING"
  | "RECONCILE";

export interface ClassifiedShiprocketError {
  code: string;
  message: string;
  httpStatus: number;
}

/**
 * Generates a unique request correlation ID for tracing Shiprocket operations across logs and DB audit records.
 */
export function createCorrelationId(operation: ShiprocketOperationName): string {
  return `sr_${operation.toLowerCase()}_${crypto.randomUUID().slice(0, 12)}`;
}

/**
 * Extracts nested error messages commonly returned inside HTTP 200 or 4xx Shiprocket API payloads.
 */
export function extractShiprocketResponseError(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;

  // Shiprocket /courier/assign/awb error structure:
  // { awb_assign_status: 0, response: { data: { awb_assign_error: "..." } } }
  const responseObj =
    record.response && typeof record.response === "object"
      ? (record.response as Record<string, unknown>)
      : null;
  const responseData =
    responseObj?.data && typeof responseObj.data === "object"
      ? (responseObj.data as Record<string, unknown>)
      : null;

  const candidates = [
    responseData?.awb_assign_error,
    responseData?.error,
    responseData?.message,
    responseObj?.message,
    typeof record.response === "string" ? record.response : undefined,
    record.awb_assign_error,
    record.message,
    record.error,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  if (record.errors && typeof record.errors === "object") {
    const flattened = Object.entries(record.errors as Record<string, unknown>)
      .map(([field, val]) => `${field}: ${Array.isArray(val) ? val.join(", ") : String(val)}`)
      .join("; ");
    if (flattened) return flattened;
  }

  return null;
}

/**
 * Converts raw Shiprocket failure strings into actionable, admin-friendly messages and accurate HTTP status codes.
 */
export function classifyShiprocketActionableError(
  operation: ShiprocketOperationName,
  rawMessage: string,
  fallbackStatus = 400
): ClassifiedShiprocketError {
  const clean = (rawMessage || "").trim();
  const lower = clean.toLowerCase();
  const opPrefix =
    operation === "ASSIGN_AWB"
      ? "AWB assignment failed"
      : operation === "CREATE_ORDER"
      ? "Order creation failed"
      : operation === "GENERATE_LABEL"
      ? "Label generation failed"
      : operation === "SCHEDULE_PICKUP"
      ? "Pickup scheduling failed"
      : operation === "GENERATE_MANIFEST"
      ? "Manifest generation failed"
      : operation === "SYNC_TRACKING"
      ? "Tracking sync failed"
      : "Shiprocket operation failed";

  if (lower.includes("kyc") || lower.includes("verify your account") || lower.includes("verification pending")) {
    return {
      code: "SHIPROCKET_KYC_REQUIRED",
      message: `${opPrefix}: Shiprocket requires KYC verification on your account before assigning couriers.`,
      httpStatus: 403,
    };
  }

  if (
    lower.includes("insufficient") ||
    lower.includes("wallet") ||
    lower.includes("balance") ||
    lower.includes("recharge") ||
    lower.includes("low balance")
  ) {
    return {
      code: "SHIPROCKET_INSUFFICIENT_WALLET",
      message: `${opPrefix}: Insufficient Shiprocket wallet balance. Recharge your wallet and retry.`,
      httpStatus: 402,
    };
  }

  if (
    lower.includes("already assigned") ||
    lower.includes("awb already") ||
    lower.includes("already generated") ||
    lower.includes("already exists")
  ) {
    return {
      code: "SHIPROCKET_ALREADY_ASSIGNED",
      message:
        operation === "ASSIGN_AWB"
          ? "Shipment already has an AWB. Refresh shipment details instead of assigning again."
          : `${opPrefix}: ${clean}`,
      httpStatus: 409,
    };
  }

  if (
    lower.includes("not serviceable") ||
    lower.includes("unserviceable") ||
    lower.includes("no courier") ||
    lower.includes("serviceability")
  ) {
    return {
      code: "SHIPROCKET_COURIER_UNAVAILABLE",
      message: `${opPrefix}: Selected courier is not serviceable for this destination or parcel weight. Check serviceability and select another courier.`,
      httpStatus: 422,
    };
  }

  if (lower.includes("invalid courier") || lower.includes("courier_id") || lower.includes("courier id")) {
    return {
      code: "SHIPROCKET_INVALID_COURIER",
      message: `${opPrefix}: Invalid courier partner ID. Run serviceability check to choose an active courier.`,
      httpStatus: 400,
    };
  }

  if (lower.includes("invalid shipment") || lower.includes("shipment_id") || lower.includes("shipment not found")) {
    return {
      code: "SHIPROCKET_INVALID_SHIPMENT",
      message: `${opPrefix}: Invalid or missing Shiprocket shipment ID. Reconcile shipment with Shiprocket before retrying.`,
      httpStatus: 404,
    };
  }

  if (lower.includes("pickup location") || lower.includes("pickup_location")) {
    return {
      code: "SHIPROCKET_INVALID_PICKUP_LOCATION",
      message: `${opPrefix}: Shiprocket pickup location is invalid or inactive. Verify SHIPROCKET_DEFAULT_PICKUP_LOCATION.`,
      httpStatus: 400,
    };
  }

  return {
    code: "SHIPROCKET_OPERATION_ERROR",
    message: clean ? `${opPrefix}: ${clean}` : `${opPrefix}: Unexpected response from Shiprocket.`,
    httpStatus: fallbackStatus,
  };
}

/**
 * Records a sanitized structured Shiprocket operation log both to stdout/stderr
 * and into the bounded `order.shipment.operationLogs` audit ledger (max 30 entries).
 *
 * Strictly strips passwords, tokens, secrets, and sensitive customer payment fields.
 */
export async function recordShiprocketOperationLog(
  orderId: string,
  entry: Omit<IShiprocketOperationLog, "timestamp" | "sanitizedResponse"> & {
    rawResponse?: unknown;
  }
): Promise<void> {
  const sanitizedResponse =
    entry.rawResponse !== undefined
      ? (sanitizePayload(entry.rawResponse) as Record<string, unknown> | unknown)
      : undefined;

  const logEntry: IShiprocketOperationLog = {
    operationName: entry.operationName,
    orderId: String(orderId),
    shiprocketOrderId: entry.shiprocketOrderId,
    shiprocketShipmentId: entry.shiprocketShipmentId,
    correlationId: entry.correlationId,
    attemptCount: entry.attemptCount ?? 1,
    httpStatus: entry.httpStatus,
    sanitizedResponse,
    failureReason: entry.failureReason,
    result: entry.result,
    timestamp: new Date(),
  };

  const logSummary = {
    operationName: logEntry.operationName,
    orderId: logEntry.orderId,
    shiprocketOrderId: logEntry.shiprocketOrderId,
    shiprocketShipmentId: logEntry.shiprocketShipmentId,
    correlationId: logEntry.correlationId,
    attemptCount: logEntry.attemptCount,
    httpStatus: logEntry.httpStatus,
    result: logEntry.result,
    failureReason: logEntry.failureReason,
    timestamp: logEntry.timestamp.toISOString(),
  };

  if (logEntry.result === "SUCCESS") {
    safeLog("OperationAudit", `${logEntry.operationName} succeeded for order ${orderId}`, logSummary);
  } else {
    safeError("OperationAudit", `${logEntry.operationName} ${logEntry.result} for order ${orderId}`, logSummary);
  }

  try {
    await Order.updateOne(
      { _id: orderId, shipment: { $ne: null } },
      {
        $push: {
          "shipment.operationLogs": {
            $each: [logEntry],
            $slice: -30,
          },
        },
      }
    );
  } catch {
    try {
      await ensureOrderShipmentInitialized(orderId);
      await Order.updateOne(
        { _id: orderId },
        {
          $push: {
            "shipment.operationLogs": {
              $each: [logEntry],
              $slice: -30,
            },
          },
        }
      );
    } catch {
      // Non-fatal: logging must never mask or crash the primary operation outcome
    }
  }
}
