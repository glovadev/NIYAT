import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  detectImageType,
  getCloudinaryCredentials,
  getImageStorageProvider,
  getMaxUploadBytes,
  signCloudinaryParams,
  storeUploadedImage,
  toOptimizedCloudinaryUrl,
  ImageStorageError,
  CLOUD_MAX_IMAGE_BYTES,
  LOCAL_MAX_IMAGE_BYTES,
} from "@/lib/storage/image-storage";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fakePng = () => Buffer.concat([PNG_HEADER, Buffer.alloc(64, 1)]);
const fakeJpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const fakeWebp = () =>
  Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
const fakeAvif = () =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypavif"), Buffer.alloc(32)]);

const ENV_KEYS = [
  "CLOUDINARY_URL",
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "IMAGE_STORAGE_PROVIDER",
  "UPLOAD_DIR",
] as const;

describe("Image Storage (Cloudinary CDN + Local Fallback)", () => {
  const originalEnv: Record<string, string | undefined> = {};
  const originalFetch = globalThis.fetch;
  let tmpDir = "";

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "niyat-uploads-"));
    process.env.UPLOAD_DIR = tmpDir;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("detects real image types from magic bytes and rejects disguised files", () => {
    assert.deepStrictEqual(detectImageType(fakePng()), { mime: "image/png", ext: ".png" });
    assert.deepStrictEqual(detectImageType(fakeJpeg()), { mime: "image/jpeg", ext: ".jpg" });
    assert.deepStrictEqual(detectImageType(fakeWebp()), { mime: "image/webp", ext: ".webp" });
    assert.deepStrictEqual(detectImageType(fakeAvif()), { mime: "image/avif", ext: ".avif" });
    assert.strictEqual(detectImageType(Buffer.from("<html><script>alert(1)</script></html>")), null);
    assert.strictEqual(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  });

  it("selects Cloudinary only when credentials exist, and supports CLOUDINARY_URL", () => {
    assert.strictEqual(getImageStorageProvider(), "local");
    assert.strictEqual(getMaxUploadBytes(), LOCAL_MAX_IMAGE_BYTES);

    process.env.CLOUDINARY_URL = "cloudinary://123456:s3cr3t@niyat-demo";
    assert.deepStrictEqual(getCloudinaryCredentials(), {
      apiKey: "123456",
      apiSecret: "s3cr3t",
      cloudName: "niyat-demo",
    });
    assert.strictEqual(getImageStorageProvider(), "cloudinary");
    assert.strictEqual(getMaxUploadBytes(), CLOUD_MAX_IMAGE_BYTES);

    process.env.IMAGE_STORAGE_PROVIDER = "local";
    assert.strictEqual(getImageStorageProvider(), "local");
  });

  it("computes Cloudinary signatures with sorted params and appends f_auto,q_auto to delivery URLs", () => {
    const params = { timestamp: 1700000000, folder: "niyat/products", public_id: "abc" };
    const expected = crypto
      .createHash("sha1")
      .update("folder=niyat/products&public_id=abc&timestamp=1700000000" + "secret")
      .digest("hex");
    assert.strictEqual(signCloudinaryParams(params, "secret"), expected);

    assert.strictEqual(
      toOptimizedCloudinaryUrl("https://res.cloudinary.com/demo/image/upload/v1/niyat/products/a.jpg"),
      "https://res.cloudinary.com/demo/image/upload/f_auto,q_auto/v1/niyat/products/a.jpg"
    );
    assert.strictEqual(toOptimizedCloudinaryUrl("/uploads/products/a.jpg"), "/uploads/products/a.jpg");
  });

  it("uploads to Cloudinary with a valid signature, never sending the API secret, and returns the CDN URL", async () => {
    process.env.CLOUDINARY_CLOUD_NAME = "niyat-demo";
    process.env.CLOUDINARY_API_KEY = "key_123";
    process.env.CLOUDINARY_API_SECRET = "super_secret_value";

    let capturedUrl = "";
    let capturedForm: FormData | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedForm = init?.body as FormData;
      return new Response(
        JSON.stringify({
          public_id: "niyat/products/1700_face_wash",
          secure_url: "https://res.cloudinary.com/niyat-demo/image/upload/v17/niyat/products/1700_face_wash.png",
          bytes: 54321,
          width: 1200,
          height: 1200,
          format: "png",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const stored = await storeUploadedImage({
      buffer: fakePng(),
      fileName: "Face Wash (Final).png",
      folder: "products",
    });

    assert.strictEqual(capturedUrl, "https://api.cloudinary.com/v1_1/niyat-demo/image/upload");
    const form = capturedForm as unknown as FormData;
    assert.ok(form);
    assert.strictEqual(form.get("api_key"), "key_123");
    assert.strictEqual(form.get("folder"), "niyat/products");
    assert.strictEqual(form.get("transformation"), "c_limit,w_1600,h_1600");
    assert.match(String(form.get("public_id")), /^\d+_face_wash_final$/);
    assert.strictEqual(form.get("api_secret"), null, "API secret must never be transmitted");

    const expectedSignature = signCloudinaryParams(
      {
        folder: String(form.get("folder")),
        public_id: String(form.get("public_id")),
        timestamp: String(form.get("timestamp")),
        transformation: String(form.get("transformation")),
      },
      "super_secret_value"
    );
    assert.strictEqual(form.get("signature"), expectedSignature);

    assert.strictEqual(stored.provider, "cloudinary");
    assert.strictEqual(stored.publicId, "niyat/products/1700_face_wash");
    assert.strictEqual(
      stored.url,
      "https://res.cloudinary.com/niyat-demo/image/upload/f_auto,q_auto/v17/niyat/products/1700_face_wash.png"
    );

    // Nothing written to the VPS disk
    const entries = await fs.readdir(tmpDir);
    assert.strictEqual(entries.length, 0);
  });

  it("uses a larger ingest limit for banners and surfaces Cloudinary errors as 502 without disk fallback", async () => {
    process.env.CLOUDINARY_URL = "cloudinary://key:secret@niyat-demo";

    let transformation = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      transformation = String((init?.body as FormData).get("transformation"));
      return new Response(JSON.stringify({ error: { message: "Invalid Signature" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => storeUploadedImage({ buffer: fakeJpeg(), fileName: "hero.jpg", folder: "hero_banners" }),
      (err: unknown) =>
        err instanceof ImageStorageError &&
        err.statusCode === 502 &&
        /Cloudinary upload failed: Invalid Signature/.test(err.message)
    );
    assert.strictEqual(transformation, "c_limit,w_2400,h_2400");
    assert.strictEqual((await fs.readdir(tmpDir)).length, 0);
  });

  it("falls back to local disk when Cloudinary is not configured, using a verified extension", async () => {
    const stored = await storeUploadedImage({
      buffer: fakeJpeg(),
      fileName: "evil.html",
      folder: "../../products",
    });

    assert.strictEqual(stored.provider, "local");
    assert.match(stored.url, /^\/uploads\/products\/\d+_evil\.jpg$/);
    const files = await fs.readdir(path.join(tmpDir, "products"));
    assert.strictEqual(files.length, 1);
    assert.match(files[0], /\.jpg$/);
  });

  it("rejects oversized and non-image uploads before storing", async () => {
    await assert.rejects(
      () =>
        storeUploadedImage({
          buffer: Buffer.concat([PNG_HEADER, Buffer.alloc(LOCAL_MAX_IMAGE_BYTES)]),
          fileName: "big.png",
        }),
      (err: unknown) => err instanceof ImageStorageError && err.code === "PAYLOAD_TOO_LARGE"
    );

    await assert.rejects(
      () => storeUploadedImage({ buffer: Buffer.from("not really an image at all"), fileName: "x.png" }),
      (err: unknown) => err instanceof ImageStorageError && err.code === "INVALID_FORMAT"
    );
  });
});
