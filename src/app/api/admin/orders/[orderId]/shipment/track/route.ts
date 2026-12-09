import { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth/admin-guard";
import { connectToDatabase } from "@/lib/db/mongoose";
import { syncShipmentTracking, resolveShiprocketHttpStatus } from "@/lib/shiprocket";
import { apiSuccess, apiError } from "@/lib/api/response";

export const dynamic = "force-dynamic";

async function handleSyncTracking(
  req: NextRequest,
  { params }: { params: Promise<{ orderId: string }> }
) {
  try {
    const adminCheck = await requireAdmin(req, "STAFF");
    if (!adminCheck.authorized) return adminCheck.response!;

    await connectToDatabase();
    const { orderId } = await params;

    const result = await syncShipmentTracking(orderId);

    return apiSuccess({
      orderNumber: result.order.orderNumber,
      fulfilmentStatus: result.order.fulfilmentStatus,
      currentShippingStatus: result.currentShippingStatus,
      newActivitiesCount: result.newActivitiesCount,
      lastSyncedAt: result.lastSyncedAt,
      shipment: result.order.shipment,
      message:
        result.newActivitiesCount > 0
          ? `Tracking refreshed: ${result.newActivitiesCount} new checkpoint(s) synced.`
          : `Tracking synchronized (${result.currentShippingStatus}).`,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : "Failed to synchronize shipment tracking";
    return apiError("TRACKING_SYNC_FAILED", msg, resolveShiprocketHttpStatus(error, 400));
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ orderId: string }> }
) {
  return handleSyncTracking(req, context);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ orderId: string }> }
) {
  return handleSyncTracking(req, context);
}
