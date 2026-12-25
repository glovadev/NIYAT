import "server-only";
import { z } from "zod";

export const DEV_FALLBACK_JWT_SECRET = "niyat_jwt_secret_dev_key_2026_983748293472";

const serverEnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  MONGODB_URI: z.string().default(""),
  SITE_URL: z.string().default("http://localhost:3000"),
  JWT_SECRET: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().default("niyat-29baf"),
  FIREBASE_CLIENT_EMAIL: z.string().optional(),
  FIREBASE_PRIVATE_KEY: z.string().optional(),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  // Shiprocket logistics configuration (Optional for normal application startup)
  SHIPROCKET_API_EMAIL: z.string().email().optional(),
  SHIPROCKET_API_PASSWORD: z.string().min(6).optional(),
  SHIPROCKET_DEFAULT_PICKUP_LOCATION: z.string().optional(),
  SHIPROCKET_WAREHOUSE_PIN: z
    .string()
    .regex(/^\d{6}$/, "Must be a 6-digit Indian PIN code")
    .optional(),
  SHIPROCKET_WEBHOOK_SECRET: z.string().min(8).optional(),
  LOGISTICS_CRON_SECRET: z.string().min(8).optional(),
  // Transactional email configuration (Resend API or SMTP — optional)
  EMAIL_PROVIDER: z.enum(["auto", "resend", "smtp"]).optional(),
  EMAIL_FROM: z.string().optional(),
  EMAIL_REPLY_TO: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().optional(),
  SMTP_SECURE: z.string().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // Image storage (Cloudinary CDN — optional; falls back to local public/uploads)
  IMAGE_STORAGE_PROVIDER: z.enum(["auto", "cloudinary", "local"]).optional(),
  CLOUDINARY_URL: z.string().optional(),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
});

export type ServerEnv = Omit<z.infer<typeof serverEnvSchema>, "JWT_SECRET"> & {
  JWT_SECRET: string;
};

/**
 * Resolves the cryptographic JWT signing secret.
 * Fails closed in production if JWT_SECRET is missing, shorter than 16 chars,
 * uses a placeholder, or equals the non-production development fallback.
 */
export function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  const isProduction = process.env.NODE_ENV === "production";

  if (isProduction) {
    if (
      !configured ||
      configured.length < 16 ||
      configured === DEV_FALLBACK_JWT_SECRET ||
      configured.toLowerCase().includes("placeholder")
    ) {
      throw new Error(
        "CRITICAL SECURITY ERROR: JWT_SECRET must be explicitly configured (minimum 16 characters, non-default) in production."
      );
    }
    return configured;
  }

  return configured || DEV_FALLBACK_JWT_SECRET;
}

function validateServerEnv(): ServerEnv {
  const result = serverEnvSchema.safeParse(process.env);

  if (!result.success) {
    const formatted = result.error.format();
    const errorDetails = Object.entries(formatted)
      .filter(([key]) => key !== "_errors")
      .map(([key, value]) => ` - ${key}: ${(value as { _errors: string[] })?._errors?.join(", ")}`)
      .join("\n");

    throw new Error(
      `\n❌ Invalid server environment configuration:\n${errorDetails}\n`
    );
  }

  const envObj = { ...result.data } as unknown as ServerEnv;
  Object.defineProperty(envObj, "JWT_SECRET", {
    get: getJwtSecret,
    set(val: string | undefined) {
      if (typeof val === "string") {
        process.env.JWT_SECRET = val;
      }
    },
    enumerable: true,
    configurable: true,
  });

  return envObj;
}

export const serverEnv = validateServerEnv();
