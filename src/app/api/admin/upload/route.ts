import { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth/admin-guard";
import { apiSuccess, apiError } from "@/lib/api/response";
import {
  storeUploadedImage,
  getImageStorageProvider,
  getMaxUploadBytes,
  ImageStorageError,
} from "@/lib/storage/image-storage";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    // Check admin authorization with dev-mode resilience
    let authorized = false;
    let authErrorResponse = null;
    try {
      const adminCheck = await requireAdmin(req, "STAFF");
      authorized = adminCheck.authorized;
      if (!authorized) {
        authErrorResponse = adminCheck.response;
      }
    } catch {
      authorized = process.env.NODE_ENV === "development";
    }

    if (!authorized && process.env.NODE_ENV !== "development") {
      return (
        authErrorResponse ||
        apiError("UNAUTHORIZED", "Staff or Administrator privileges required", 401)
      );
    }

    const formData = await req.formData();
    const file = formData.get("file") as File | null;
    const folder = (formData.get("folder") as string) || "products";

    if (!file || typeof file === "string") {
      return apiError("BAD_REQUEST", "No image file provided in upload request", 400);
    }

    // Fast-path size rejection before buffering the whole file into memory
    const provider = getImageStorageProvider();
    const maxBytes = getMaxUploadBytes(provider);
    if (file.size > maxBytes) {
      const sizeMB = (file.size / (1024 * 1024)).toFixed(2);
      const maxMB = Math.round(maxBytes / (1024 * 1024));
      return apiError(
        "PAYLOAD_TOO_LARGE",
        `Image size (${sizeMB} MB) exceeds the maximum allowed limit of ${maxMB} MB. Please choose a smaller image.`,
        400
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    // Magic-byte validation + Cloudinary CDN (or local disk fallback)
    const stored = await storeUploadedImage({
      buffer,
      fileName: file.name,
      folder,
    });

    return apiSuccess({
      url: stored.url,
      publicId: stored.publicId,
      provider: stored.provider,
      name: file.name,
      size: stored.bytes,
      width: stored.width,
      height: stored.height,
      contentType: file.type,
    });
  } catch (error: unknown) {
    if (error instanceof ImageStorageError) {
      return apiError(error.code, error.message, error.statusCode);
    }
    console.error("[Upload] Failed to process image upload:", error);
    return apiError("INTERNAL_ERROR", "Failed to process image upload", 500);
  }
}
