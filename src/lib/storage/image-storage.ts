import "server-only";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * NIYAT image storage abstraction.
 *
 * - Cloudinary (recommended for production): images are uploaded to Cloudinary's CDN,
 *   resized on ingest, and delivered with automatic WebP/AVIF format + quality.
 *   Zero VPS disk usage for new uploads.
 * - Local disk (fallback): legacy behaviour, writes to public/uploads/<folder>.
 *
 * Existing "/uploads/..." URLs stored in MongoDB keep working untouched because Nginx
 * (and src/app/uploads/[...path]/route.ts) continue to serve the local directory.
 */

export type ImageStorageProvider = "cloudinary" | "local";

export type DetectedImageType = {
  mime: "image/jpeg" | "image/png" | "image/webp" | "image/avif" | "image/gif";
  ext: ".jpg" | ".png" | ".webp" | ".avif" | ".gif";
};

export interface StoredImage {
  url: string;
  publicId: string;
  provider: ImageStorageProvider;
  bytes: number;
  width?: number;
  height?: number;
  format?: string;
}

export class ImageStorageError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(message: string, statusCode = 500, code = "IMAGE_STORAGE_ERROR") {
    super(message);
    this.name = "ImageStorageError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const LOCAL_MAX_IMAGE_BYTES = 1 * 1024 * 1024; // 1 MB (raw bytes are stored as-is on VPS)
export const CLOUD_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB (Cloudinary resizes on ingest)

interface CloudinaryCredentials {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

/**
 * Reads Cloudinary credentials from either:
 * - CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>, or
 * - CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET
 */
export function getCloudinaryCredentials(): CloudinaryCredentials | null {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();

  if (cloudName && apiKey && apiSecret) {
    return { cloudName, apiKey, apiSecret };
  }

  const url = process.env.CLOUDINARY_URL?.trim();
  if (url) {
    const match = url.match(/^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/);
    if (match) {
      return {
        apiKey: decodeURIComponent(match[1]),
        apiSecret: decodeURIComponent(match[2]),
        cloudName: match[3].trim(),
      };
    }
  }

  return null;
}

export function getImageStorageProvider(): ImageStorageProvider {
  const forced = process.env.IMAGE_STORAGE_PROVIDER?.trim().toLowerCase();
  if (forced === "local") return "local";
  return getCloudinaryCredentials() ? "cloudinary" : "local";
}

export function getMaxUploadBytes(provider: ImageStorageProvider = getImageStorageProvider()): number {
  return provider === "cloudinary" ? CLOUD_MAX_IMAGE_BYTES : LOCAL_MAX_IMAGE_BYTES;
}

/**
 * Detects the real image type from file magic bytes. The browser-supplied MIME type and
 * file extension are never trusted (prevents e.g. HTML/SVG disguised as ".jpg").
 */
export function detectImageType(buffer: Buffer): DetectedImageType | null {
  if (buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: "image/png", ext: ".png" };
  }

  const head6 = buffer.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return { mime: "image/gif", ext: ".gif" };
  }

  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: ".webp" };
  }

  if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brands = buffer.subarray(8, Math.min(buffer.length, 64)).toString("ascii");
    if (brands.includes("avif") || brands.includes("avis")) {
      return { mime: "image/avif", ext: ".avif" };
    }
  }

  return null;
}

export function sanitizeFolder(folder: string | null | undefined): string {
  const safe = String(folder || "products").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  return safe || "products";
}

export function sanitizeBaseName(fileName: string | null | undefined): string {
  const raw = String(fileName || "image");
  const withoutExt = raw.replace(/\.[^.]*$/, "");
  const safe = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return safe || "image";
}

/** Maximum stored dimensions applied by Cloudinary on ingest (aspect ratio preserved, never upscaled). */
function getIngestLimit(folder: string): number {
  return /banner|hero/i.test(folder) ? 2400 : 1600;
}

/**
 * Cloudinary signed-upload signature:
 * SHA-1( "k1=v1&k2=v2..." (params sorted alphabetically, excluding file/api_key/resource_type) + api_secret )
 */
export function signCloudinaryParams(
  params: Record<string, string | number>,
  apiSecret: string
): string {
  const toSign = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return crypto.createHash("sha1").update(toSign + apiSecret).digest("hex");
}

/** Adds automatic format (WebP/AVIF) + automatic quality to a Cloudinary delivery URL. */
export function toOptimizedCloudinaryUrl(secureUrl: string): string {
  if (!/^https:\/\/res\.cloudinary\.com\//i.test(secureUrl)) return secureUrl;
  if (/\/image\/upload\/f_auto,q_auto\//.test(secureUrl)) return secureUrl;
  return secureUrl.replace("/image/upload/", "/image/upload/f_auto,q_auto/");
}

async function uploadToCloudinary(
  buffer: Buffer,
  detected: DetectedImageType,
  folder: string,
  baseName: string,
  creds: CloudinaryCredentials
): Promise<StoredImage> {
  const timestamp = Math.floor(Date.now() / 1000);
  const limit = getIngestLimit(folder);

  const signedParams: Record<string, string | number> = {
    folder: `niyat/${folder}`,
    public_id: `${Date.now()}_${baseName}`,
    timestamp,
    transformation: `c_limit,w_${limit},h_${limit}`,
  };

  const signature = signCloudinaryParams(signedParams, creds.apiSecret);

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(buffer)], { type: detected.mime }), `${baseName}${detected.ext}`);
  form.append("api_key", creds.apiKey);
  for (const [key, value] of Object.entries(signedParams)) {
    form.append(key, String(value));
  }
  form.append("signature", signature);

  let res: Response;
  try {
    res = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(creds.cloudName)}/image/upload`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(30000),
      }
    );
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ImageStorageError(
      `Could not reach Cloudinary image CDN (${reason}). Please try again.`,
      502,
      "UPSTREAM_STORAGE_ERROR"
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    public_id?: string;
    secure_url?: string;
    bytes?: number;
    width?: number;
    height?: number;
    format?: string;
    error?: { message?: string };
  };

  if (!res.ok || !data.secure_url || !data.public_id) {
    const reason = data?.error?.message || `HTTP ${res.status}`;
    throw new ImageStorageError(
      `Cloudinary upload failed: ${reason}`,
      res.status === 400 ? 400 : 502,
      "UPSTREAM_STORAGE_ERROR"
    );
  }

  return {
    url: toOptimizedCloudinaryUrl(data.secure_url),
    publicId: data.public_id,
    provider: "cloudinary",
    bytes: data.bytes ?? buffer.length,
    width: data.width,
    height: data.height,
    format: data.format,
  };
}

async function saveToLocalDisk(
  buffer: Buffer,
  detected: DetectedImageType,
  folder: string,
  baseName: string
): Promise<StoredImage> {
  const baseUploadDir = process.env.UPLOAD_DIR || path.join(process.cwd(), "public", "uploads");
  const uploadDir = path.join(baseUploadDir, folder);
  await fs.mkdir(uploadDir, { recursive: true });

  // Extension is derived from verified magic bytes, never from the client file name.
  const uniqueFileName = `${Date.now()}_${baseName}${detected.ext}`;
  await fs.writeFile(path.join(uploadDir, uniqueFileName), buffer, { mode: 0o644 });

  return {
    url: `/uploads/${folder}/${uniqueFileName}`,
    publicId: `uploads/${folder}/${uniqueFileName}`,
    provider: "local",
    bytes: buffer.length,
  };
}

/**
 * Validates and stores an uploaded image using the active provider.
 * Throws ImageStorageError with an HTTP-appropriate status code on failure.
 */
export async function storeUploadedImage(input: {
  buffer: Buffer;
  fileName: string;
  folder?: string | null;
}): Promise<StoredImage> {
  const provider = getImageStorageProvider();
  const maxBytes = getMaxUploadBytes(provider);

  if (input.buffer.length === 0) {
    throw new ImageStorageError("Uploaded image file is empty.", 400, "BAD_REQUEST");
  }

  if (input.buffer.length > maxBytes) {
    const sizeMB = (input.buffer.length / (1024 * 1024)).toFixed(2);
    const maxMB = Math.round(maxBytes / (1024 * 1024));
    throw new ImageStorageError(
      `Image size (${sizeMB} MB) exceeds the maximum allowed limit of ${maxMB} MB.`,
      400,
      "PAYLOAD_TOO_LARGE"
    );
  }

  const detected = detectImageType(input.buffer);
  if (!detected) {
    throw new ImageStorageError(
      "Unsupported or corrupted image. Only real JPG, PNG, WEBP, AVIF, and GIF files are allowed.",
      400,
      "INVALID_FORMAT"
    );
  }

  const folder = sanitizeFolder(input.folder);
  const baseName = sanitizeBaseName(input.fileName);

  if (provider === "cloudinary") {
    const creds = getCloudinaryCredentials();
    if (!creds) {
      throw new ImageStorageError("Cloudinary credentials are not configured.", 500, "CONFIGURATION_ERROR");
    }
    return uploadToCloudinary(input.buffer, detected, folder, baseName, creds);
  }

  return saveToLocalDisk(input.buffer, detected, folder, baseName);
}
