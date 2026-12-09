/**
 * Safe, non-destructive migration script to normalize legacy Order documents
 * where `shipment` is `null` or missing (`$exists: false`).
 *
 * Usage:
 *   Dry-run (default, read-only):
 *     npx tsx scripts/repair-null-shipments.ts
 *
 *   Apply repair:
 *     npx tsx scripts/repair-null-shipments.ts --apply
 *
 * Safety guarantees:
 * - Only touches documents matching `{ $or: [{ shipment: null }, { shipment: { $exists: false } }] }`.
 * - Never modifies existing shipment objects, customer data, payment records, or order items.
 * - Idempotent: running multiple times produces zero duplicate changes.
 */
import dotenv from "dotenv";
import path from "path";
import mongoose from "mongoose";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

import { connectToDatabase } from "../src/lib/db/mongoose";
import { repairLegacyNullShipments } from "../src/lib/shiprocket/shipment-init";

async function main() {
  const apply = process.argv.includes("--apply");
  console.log(`[RepairNullShipments] Starting in ${apply ? "APPLY" : "DRY-RUN"} mode...`);

  await connectToDatabase();
  const result = await repairLegacyNullShipments({ dryRun: !apply });

  console.log(
    JSON.stringify(
      {
        mode: result.dryRun ? "DRY_RUN" : "APPLIED",
        matchedLegacyOrders: result.matchedCount,
        repairedOrders: result.modifiedCount,
      },
      null,
      2
    )
  );

  if (result.dryRun && result.matchedCount > 0) {
    console.log(
      `[RepairNullShipments] Re-run with --apply to initialize shipment objects on ${result.matchedCount} legacy orders.`
    );
  }

  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error("[RepairNullShipments] Failed:", err instanceof Error ? err.message : String(err));
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
