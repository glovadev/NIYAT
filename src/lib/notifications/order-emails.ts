import "server-only";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { Order, type IOrder } from "@/models/Order";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  from?: string;
  replyTo?: string;
}

export interface EmailSendResult {
  sent: boolean;
  skipped?: boolean;
  provider?: "resend" | "smtp" | "custom";
  messageId?: string;
  reason?: string;
}

export type EmailTransportFn = (msg: EmailMessage) => Promise<{ messageId?: string }>;

let customTransportForTests: EmailTransportFn | null = null;

export function setEmailTransportForTests(fn: EmailTransportFn | null): void {
  customTransportForTests = fn;
}

const PLACEHOLDER_EMAILS = new Set([
  "customer@niyat.in",
  "guest@niyat.in",
  "noreply@niyat.in",
]);

function sanitizeHeaderValue(input: string): string {
  return input.replace(/[\r\n]+/g, " ").trim();
}

function extractEmailAddress(addr: string): string {
  const clean = sanitizeHeaderValue(addr);
  const match = clean.match(/<([^<>]+)>/);
  return (match ? match[1] : clean).trim();
}

function isValidRecipientEmail(email?: string | null): email is string {
  if (!email || typeof email !== "string") return false;
  const trimmed = email.trim().toLowerCase();
  if (PLACEHOLDER_EMAILS.has(trimmed)) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed);
}

function escapeHtml(value: unknown): string {
  const str = String(value ?? "");
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatInr(paise: number): string {
  const rupees = (Number(paise || 0) / 100).toFixed(2);
  return `₹${rupees.replace(/\.00$/, "")}`;
}

function getSiteUrl(): string {
  const raw =
    process.env.SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    "https://www.niyatuae.com";
  return raw.replace(/\/+$/, "");
}

function resolveActiveProvider(): "custom" | "resend" | "smtp" | null {
  if (customTransportForTests) return "custom";

  const forced = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
  const hasResend = Boolean(process.env.RESEND_API_KEY?.trim());
  const hasSmtp = Boolean(
    process.env.SMTP_HOST?.trim() &&
      process.env.SMTP_USER?.trim() &&
      process.env.SMTP_PASS?.trim()
  );

  if (forced === "resend") return hasResend ? "resend" : null;
  if (forced === "smtp") return hasSmtp ? "smtp" : null;

  if (hasResend) return "resend";
  if (hasSmtp) return "smtp";
  return null;
}

export function isEmailConfigured(): boolean {
  return resolveActiveProvider() !== null;
}

function resolveFromHeader(): string {
  const configured = process.env.EMAIL_FROM?.trim() || process.env.EMAIL_FROM_ADDRESS?.trim();
  if (configured) return sanitizeHeaderValue(configured);
  const smtpUser = process.env.SMTP_USER?.trim();
  if (smtpUser && smtpUser.includes("@")) {
    return `NIYAT Skincare <${sanitizeHeaderValue(smtpUser)}>`;
  }
  return "NIYAT Skincare <orders@niyatuae.com>";
}

async function sendViaResend(msg: EmailMessage): Promise<{ messageId?: string }> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is not configured");
  }

  const from = msg.from || resolveFromHeader();
  const replyTo = msg.replyTo || process.env.EMAIL_REPLY_TO?.trim() || undefined;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [sanitizeHeaderValue(msg.to)],
      ...(replyTo ? { reply_to: sanitizeHeaderValue(replyTo) } : {}),
      subject: sanitizeHeaderValue(msg.subject),
      html: msg.html,
      text: msg.text,
    }),
    signal: AbortSignal.timeout(15000),
  });

  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    name?: string;
  };

  if (!res.ok) {
    throw new Error(
      `Resend API HTTP ${res.status}: ${data?.message || data?.name || "Failed to send email"}`
    );
  }

  return { messageId: data.id };
}

function wrapBase64(content: string): string {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  return b64.replace(/(.{76})/g, "$1\r\n");
}

function encodeRfc2047Subject(subject: string): string {
  const clean = sanitizeHeaderValue(subject);
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function buildMimeMessage(msg: EmailMessage, fromHeader: string, replyTo?: string): {
  raw: string;
  messageId: string;
} {
  const boundary = `niyat_${crypto.randomBytes(12).toString("hex")}`;
  const domain = extractEmailAddress(fromHeader).split("@")[1] || "niyatuae.com";
  const messageId = `<${crypto.randomUUID()}@${domain}>`;

  const headers = [
    `From: ${sanitizeHeaderValue(fromHeader)}`,
    `To: <${extractEmailAddress(msg.to)}>`,
    ...(replyTo ? [`Reply-To: ${sanitizeHeaderValue(replyTo)}`] : []),
    `Subject: ${encodeRfc2047Subject(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  const body = [
    ...headers,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(msg.text),
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(msg.html),
    "",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  // RFC 5321 transparency (dot-stuffing)
  const dotStuffed = body.replace(/(^|\r\n)\./g, "$1..");
  return { raw: dotStuffed, messageId };
}

class SmtpLineReader {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private waiters: Array<{
    resolve: (res: { code: number; text: string }) => void;
    reject: (err: Error) => void;
  }> = [];
  private currentLines: string[] = [];
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (err: Error) => this.failAll(err));
    socket.on("close", () =>
      this.failAll(new Error("SMTP connection closed unexpectedly"))
    );
    socket.on("timeout", () =>
      this.failAll(new Error("SMTP connection timed out"))
    );
  }

  private failAll(err: Error): void {
    this.closedError = err;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      w?.reject(err);
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\r\n")) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      this.currentLines.push(line);
      // Multi-line SMTP responses have '-' at index 3 (e.g., "250-STARTTLS"); final line has ' ' or end
      if (/^\d{3}(?: |$)/.test(line)) {
        const code = parseInt(line.slice(0, 3), 10);
        const text = this.currentLines.join("\n");
        this.currentLines = [];
        const waiter = this.waiters.shift();
        if (waiter) {
          waiter.resolve({ code, text });
        }
      }
    }
  }

  nextResponse(): Promise<{ code: number; text: string }> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async command(cmd: string, expectedCodes: number[]): Promise<{ code: number; text: string }> {
    const promise = this.nextResponse();
    this.socket.write(`${cmd}\r\n`);
    const res = await promise;
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP error (${res.code}): ${res.text}`);
    }
    return res;
  }
}

async function sendViaSmtp(msg: EmailMessage): Promise<{ messageId?: string }> {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  if (!host || !user || !pass) {
    throw new Error("SMTP_HOST, SMTP_USER, and SMTP_PASS are required for SMTP transport");
  }

  const port = parseInt(process.env.SMTP_PORT?.trim() || "465", 10);
  const implicitTls =
    process.env.SMTP_SECURE?.trim()
      ? process.env.SMTP_SECURE.trim().toLowerCase() === "true"
      : port === 465;

  const fromHeader = msg.from || resolveFromHeader();
  const fromEnvelope = extractEmailAddress(fromHeader);
  const toEnvelope = extractEmailAddress(msg.to);
  const replyTo = msg.replyTo || process.env.EMAIL_REPLY_TO?.trim() || undefined;

  let socket: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
    const conn = implicitTls
      ? tls.connect({ host, port, servername: host }, () => resolve(conn))
      : net.connect({ host, port }, () => resolve(conn));
    conn.setTimeout(15000);
    conn.once("error", reject);
  });

  const reader = new SmtpLineReader(socket);

  try {
    const greeting = await reader.nextResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.text}`);
    }

    const ehloRes = await reader.command("EHLO niyatuae.com", [250]);

    if (!implicitTls && /STARTTLS/i.test(ehloRes.text)) {
      await reader.command("STARTTLS", [220]);
      socket.removeAllListeners();
      const rawSocket = socket as net.Socket;
      socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const secureConn = tls.connect(
          { socket: rawSocket, servername: host },
          () => resolve(secureConn)
        );
        secureConn.setTimeout(15000);
        secureConn.once("error", reject);
      });
      reader.attach(socket);
      await reader.command("EHLO niyatuae.com", [250]);
    }

    await reader.command("AUTH LOGIN", [334]);
    await reader.command(Buffer.from(user, "utf8").toString("base64"), [334]);
    await reader.command(Buffer.from(pass, "utf8").toString("base64"), [235]);

    await reader.command(`MAIL FROM:<${fromEnvelope}>`, [250]);
    await reader.command(`RCPT TO:<${toEnvelope}>`, [250, 251]);
    await reader.command("DATA", [354]);

    const { raw, messageId } = buildMimeMessage(msg, fromHeader, replyTo);
    const dataDone = reader.nextResponse();
    socket.write(`${raw}\r\n.\r\n`);
    const dataRes = await dataDone;
    if (dataRes.code !== 250) {
      throw new Error(`SMTP DATA rejected (${dataRes.code}): ${dataRes.text}`);
    }

    await reader.command("QUIT", [221]).catch(() => undefined);
    return { messageId };
  } finally {
    socket.destroy();
  }
}

export async function dispatchTransactionalEmail(
  msg: EmailMessage
): Promise<EmailSendResult> {
  if (!isValidRecipientEmail(msg.to)) {
    return { sent: false, skipped: true, reason: "invalid_or_missing_recipient_email" };
  }

  const provider = resolveActiveProvider();
  if (!provider) {
    return { sent: false, skipped: true, reason: "email_not_configured" };
  }

  if (provider === "custom" && customTransportForTests) {
    const res = await customTransportForTests(msg);
    return { sent: true, provider: "custom", messageId: res.messageId };
  }

  if (provider === "resend") {
    const res = await sendViaResend(msg);
    return { sent: true, provider: "resend", messageId: res.messageId };
  }

  const res = await sendViaSmtp(msg);
  return { sent: true, provider: "smtp", messageId: res.messageId };
}

export function buildOrderConfirmationEmailContent(order: IOrder): {
  subject: string;
  html: string;
  text: string;
} {
  const siteUrl = getSiteUrl();
  const customerName =
    order.customer?.name || order.shippingAddress?.recipientName || "Valued Patron";
  const trackUrl = `${siteUrl}/track-order?orderNumber=${encodeURIComponent(order.orderNumber)}`;
  const accountOrderUrl = `${siteUrl}/account/orders/${encodeURIComponent(order.orderNumber)}`;

  const paymentBadge =
    order.paymentMethod === "COD"
      ? `Cash on Delivery — Payable on Delivery: ${formatInr(order.totalPaise)}`
      : `Paid Online via Razorpay (${formatInr(order.totalPaise)})`;

  const itemsHtml = (order.items || [])
    .map(
      (item) => `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #EAE5DC;color:#0A261D;font-size:14px;">
          <strong>${escapeHtml(item.productName)}</strong>
          ${item.sizeLabel ? `<div style="font-size:12px;color:#6B7280;">${escapeHtml(item.sizeLabel)}</div>` : ""}
        </td>
        <td style="padding:10px 8px;border-bottom:1px solid #EAE5DC;color:#0A261D;font-size:14px;text-align:center;">
          ×${Number(item.quantity)}
        </td>
        <td style="padding:10px 0;border-bottom:1px solid #EAE5DC;color:#0A261D;font-size:14px;text-align:right;font-weight:600;">
          ${formatInr(item.lineTotalPaise)}
        </td>
      </tr>`
    )
    .join("");

  const itemsText = (order.items || [])
    .map(
      (item) =>
        `- ${item.productName}${item.sizeLabel ? ` (${item.sizeLabel})` : ""} x${item.quantity}: ${formatInr(item.lineTotalPaise)}`
    )
    .join("\n");

  const addr = order.shippingAddress;
  const addressLine = [
    addr?.recipientName,
    addr?.addressLine1,
    addr?.addressLine2,
    `${addr?.city || ""}, ${addr?.state || ""} - ${addr?.postalCode || ""}`,
    addr?.phone ? `Phone: +91 ${addr.phone}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const subject = `Order Confirmed — ${order.orderNumber} | NIYAT Skincare`;

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background-color:#FCFAF6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0A261D;">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px;">
    <div style="background:linear-gradient(135deg,#061B14,#0A261D);border:1px solid #D4AF37;border-radius:16px 16px 0 0;padding:28px 24px;text-align:center;">
      <div style="letter-spacing:0.25em;font-size:24px;font-weight:700;color:#FFFFFF;font-family:Georgia,serif;">NIYAT</div>
      <div style="letter-spacing:0.2em;font-size:10px;color:#D4AF37;margin-top:4px;text-transform:uppercase;">Royal Apothecary • Order Confirmation</div>
    </div>

    <div style="background:#FFFFFF;border:1px solid #EAE5DC;border-top:none;border-radius:0 0 16px 16px;padding:28px 24px;">
      <p style="margin:0 0 12px;font-size:16px;">Dear <strong>${escapeHtml(customerName)}</strong>,</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#374151;">
        Thank you for choosing NIYAT. Your order <strong>${escapeHtml(order.orderNumber)}</strong> is confirmed and our fulfilment team in Goalpara, Assam is preparing your formulations for dispatch.
      </p>

      <div style="background:#FCFAF6;border:1px solid #EAE5DC;border-radius:12px;padding:14px 16px;margin-bottom:20px;font-size:13px;">
        <div><strong>Order ID:</strong> ${escapeHtml(order.orderNumber)}</div>
        <div style="margin-top:4px;"><strong>Payment:</strong> ${escapeHtml(paymentBadge)}</div>
      </div>

      <h3 style="font-size:14px;text-transform:uppercase;letter-spacing:0.08em;color:#0A261D;margin:20px 0 8px;">Order Summary</h3>
      <table style="width:100%;border-collapse:collapse;">
        <tbody>${itemsHtml}</tbody>
      </table>

      <table style="width:100%;margin-top:12px;font-size:13px;color:#374151;">
        <tr>
          <td style="padding:4px 0;">Subtotal</td>
          <td style="padding:4px 0;text-align:right;">${formatInr(order.subtotalPaise)}</td>
        </tr>
        ${
          order.discountPaise > 0
            ? `<tr>
                <td style="padding:4px 0;color:#065F46;">Discount${order.coupon?.code ? ` (${escapeHtml(order.coupon.code)})` : ""}</td>
                <td style="padding:4px 0;text-align:right;color:#065F46;">-${formatInr(order.discountPaise)}</td>
              </tr>`
            : ""
        }
        <tr>
          <td style="padding:4px 0;">Shipping</td>
          <td style="padding:4px 0;text-align:right;">${order.shippingPaise > 0 ? formatInr(order.shippingPaise) : "Free"}</td>
        </tr>
        <tr>
          <td style="padding:10px 0 0;border-top:1px solid #EAE5DC;font-size:15px;font-weight:700;color:#0A261D;">Total</td>
          <td style="padding:10px 0 0;border-top:1px solid #EAE5DC;font-size:15px;font-weight:700;color:#0A261D;text-align:right;">${formatInr(order.totalPaise)}</td>
        </tr>
      </table>

      <h3 style="font-size:14px;text-transform:uppercase;letter-spacing:0.08em;color:#0A261D;margin:22px 0 8px;">Delivery Address</h3>
      <div style="font-size:13px;line-height:1.6;color:#374151;white-space:pre-line;background:#FCFAF6;border-radius:10px;padding:12px 14px;border:1px solid #EAE5DC;">${escapeHtml(addressLine)}</div>

      <div style="text-align:center;margin:28px 0 12px;">
        <a href="${escapeHtml(trackUrl)}" style="display:inline-block;background:#0A261D;color:#FCF6BA;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.06em;text-transform:uppercase;padding:13px 26px;border-radius:999px;border:1px solid #D4AF37;">
          Track Your Order
        </a>
      </div>
      <div style="text-align:center;font-size:12px;margin-bottom:8px;">
        <a href="${escapeHtml(accountOrderUrl)}" style="color:#0A261D;text-decoration:underline;">View full order details in your NIYAT account</a>
      </div>

      <hr style="border:none;border-top:1px solid #EAE5DC;margin:24px 0 14px;" />
      <p style="margin:0;font-size:12px;color:#6B7280;text-align:center;line-height:1.5;">
        We will send you another update with your courier partner &amp; AWB tracking number as soon as your parcel is assigned.<br/>
        Need help? Call NIYAT Enterprise Customer Care at <strong>+91 70023 45970</strong> (Mon–Sat, 9 AM – 7 PM IST).
      </p>
    </div>
  </div>
</body>
</html>`;

  const text = [
    `NIYAT SKINCARE — ORDER CONFIRMED (${order.orderNumber})`,
    "",
    `Dear ${customerName},`,
    `Thank you for your order! Your NIYAT order ${order.orderNumber} is confirmed and being prepared for dispatch.`,
    "",
    `Payment: ${paymentBadge}`,
    "",
    "ITEMS:",
    itemsText,
    "",
    `Subtotal: ${formatInr(order.subtotalPaise)}`,
    ...(order.discountPaise > 0 ? [`Discount: -${formatInr(order.discountPaise)}`] : []),
    `Shipping: ${order.shippingPaise > 0 ? formatInr(order.shippingPaise) : "Free"}`,
    `Total: ${formatInr(order.totalPaise)}`,
    "",
    "DELIVERY ADDRESS:",
    addressLine,
    "",
    `Track your order: ${trackUrl}`,
    `Account order details: ${accountOrderUrl}`,
    "",
    "Customer Care: +91 70023 45970 (NIYAT Enterprise, Goalpara, Assam 783101)",
  ].join("\n");

  return { subject, html, text };
}

export function buildAwbAssignedEmailContent(order: IOrder): {
  subject: string;
  html: string;
  text: string;
} {
  const siteUrl = getSiteUrl();
  const customerName =
    order.customer?.name || order.shippingAddress?.recipientName || "Valued Patron";
  const awbCode = order.shipment?.awbCode || order.shipment?.trackingNumber || "";
  const courierName =
    order.shipment?.courierName || order.shipment?.carrier || "Authorized Courier Partner";
  const niyatTrackUrl = `${siteUrl}/track-order?orderNumber=${encodeURIComponent(order.orderNumber)}`;
  const externalTrackUrl =
    order.shipment?.trackingUrl && /^https:\/\//i.test(order.shipment.trackingUrl)
      ? order.shipment.trackingUrl
      : null;

  const etaText = order.shipment?.estimatedDeliveryDate
    ? new Date(order.shipment.estimatedDeliveryDate).toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
      })
    : null;

  const codReminder =
    order.paymentMethod === "COD" && order.paymentStatus !== "PAID"
      ? `Cash on Delivery Amount Due: ${formatInr(order.totalPaise)}`
      : "Prepaid Order (No amount payable on delivery)";

  const subject = `Shipment Assigned — Order ${order.orderNumber} (AWB: ${awbCode}) | NIYAT Skincare`;

  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background-color:#FCFAF6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0A261D;">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px;">
    <div style="background:linear-gradient(135deg,#061B14,#0A261D);border:1px solid #D4AF37;border-radius:16px 16px 0 0;padding:28px 24px;text-align:center;">
      <div style="letter-spacing:0.25em;font-size:24px;font-weight:700;color:#FFFFFF;font-family:Georgia,serif;">NIYAT</div>
      <div style="letter-spacing:0.2em;font-size:10px;color:#D4AF37;margin-top:4px;text-transform:uppercase;">Courier &amp; AWB Tracking Assigned</div>
    </div>

    <div style="background:#FFFFFF;border:1px solid #EAE5DC;border-top:none;border-radius:0 0 16px 16px;padding:28px 24px;">
      <p style="margin:0 0 12px;font-size:16px;">Dear <strong>${escapeHtml(customerName)}</strong>,</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#374151;">
        Great news! Your NIYAT order <strong>${escapeHtml(order.orderNumber)}</strong> has been assigned to our courier partner and is being prepared for pickup and dispatch.
      </p>

      <div style="background:#FCFAF6;border:1px solid #D4AF37;border-radius:12px;padding:16px 18px;margin-bottom:22px;font-size:14px;line-height:1.7;">
        <div><strong>Order Number:</strong> ${escapeHtml(order.orderNumber)}</div>
        <div><strong>Courier Partner:</strong> ${escapeHtml(courierName)}</div>
        <div><strong>AWB Tracking Number:</strong> <span style="font-family:monospace;font-weight:700;">${escapeHtml(awbCode)}</span></div>
        ${etaText ? `<div><strong>Estimated Delivery:</strong> ${escapeHtml(etaText)}</div>` : ""}
        <div><strong>Payment:</strong> ${escapeHtml(codReminder)}</div>
      </div>

      <div style="text-align:center;margin:26px 0 14px;">
        <a href="${escapeHtml(niyatTrackUrl)}" style="display:inline-block;background:#0A261D;color:#FCF6BA;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.06em;text-transform:uppercase;padding:13px 26px;border-radius:999px;border:1px solid #D4AF37;">
          Track Shipment Live on NIYAT
        </a>
      </div>
      ${
        externalTrackUrl
          ? `<div style="text-align:center;font-size:12px;margin-bottom:10px;">
              <a href="${escapeHtml(externalTrackUrl)}" style="color:#0A261D;text-decoration:underline;">Open direct courier tracking page</a>
            </div>`
          : ""
      }

      <hr style="border:none;border-top:1px solid #EAE5DC;margin:24px 0 14px;" />
      <p style="margin:0;font-size:12px;color:#6B7280;text-align:center;line-height:1.5;">
        Tracking scans may take a few hours to appear while your parcel awaits courier pickup.<br/>
        Need assistance? Call NIYAT Enterprise Customer Care at <strong>+91 70023 45970</strong> (Mon–Sat, 9 AM – 7 PM IST).
      </p>
    </div>
  </div>
</body>
</html>`;

  const text = [
    `NIYAT SKINCARE — SHIPMENT & AWB ASSIGNED (${order.orderNumber})`,
    "",
    `Dear ${customerName},`,
    `Your NIYAT order ${order.orderNumber} has been assigned to a courier partner!`,
    "",
    `Courier Partner: ${courierName}`,
    `AWB Tracking Number: ${awbCode}`,
    ...(etaText ? [`Estimated Delivery: ${etaText}`] : []),
    `Payment: ${codReminder}`,
    "",
    `Track your shipment on NIYAT: ${niyatTrackUrl}`,
    ...(externalTrackUrl ? [`Direct courier tracking: ${externalTrackUrl}`] : []),
    "",
    "Customer Care: +91 70023 45970 (NIYAT Enterprise, Goalpara, Assam 783101)",
  ].join("\n");

  return { subject, html, text };
}

/**
 * Sends an idempotent Order Confirmation email once an order is CONFIRMED
 * (immediately for COD orders, or upon verified payment capture for Razorpay orders).
 * Never throws: any email failure is logged safely without disrupting checkout/webhooks.
 */
export async function sendOrderConfirmationEmail(
  order: IOrder
): Promise<EmailSendResult> {
  try {
    const recipient = order.customer?.email;
    if (!isValidRecipientEmail(recipient)) {
      return { sent: false, skipped: true, reason: "invalid_or_missing_recipient_email" };
    }

    if (order.confirmationEmailSentAt) {
      return { sent: false, skipped: true, reason: "already_sent" };
    }

    if (!isEmailConfigured()) {
      return { sent: false, skipped: true, reason: "email_not_configured" };
    }

    const claimedAt = new Date();
    const useDbAtomicClaim =
      mongoose.connection.readyState === 1 &&
      Boolean(order._id) &&
      typeof Order.findOneAndUpdate === "function";

    if (useDbAtomicClaim) {
      const claimed = await Order.findOneAndUpdate(
        {
          _id: order._id,
          $or: [
            { confirmationEmailSentAt: { $exists: false } },
            { confirmationEmailSentAt: null },
          ],
        },
        { $set: { confirmationEmailSentAt: claimedAt } },
        { new: true }
      );
      if (!claimed) {
        return { sent: false, skipped: true, reason: "already_sent" };
      }
    }

    try {
      const content = buildOrderConfirmationEmailContent(order);
      const result = await dispatchTransactionalEmail({
        to: recipient,
        ...content,
      });

      if (result.sent) {
        order.confirmationEmailSentAt = claimedAt;
      }
      return result;
    } catch (sendErr) {
      if (useDbAtomicClaim) {
        await Order.updateOne(
          { _id: order._id },
          { $unset: { confirmationEmailSentAt: 1 } }
        ).catch(() => undefined);
      }
      throw sendErr;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[OrderEmails] Failed to send order confirmation email for ${order.orderNumber}: ${message}`
    );
    return { sent: false, reason: message };
  }
}

/**
 * Sends an idempotent AWB / Tracking Assigned email when a valid AWB code is assigned
 * to an order's shipment. Deduplicates per AWB code so retries don't double-send, while
 * allowing a new notification if a cancelled AWB is legitimately reassigned.
 * Never throws.
 */
export async function sendAwbAssignedEmail(
  order: IOrder
): Promise<EmailSendResult> {
  try {
    const recipient = order.customer?.email;
    const awbCode = order.shipment?.awbCode?.trim();

    if (!awbCode) {
      return { sent: false, skipped: true, reason: "missing_awb_code" };
    }

    if (!isValidRecipientEmail(recipient)) {
      return { sent: false, skipped: true, reason: "invalid_or_missing_recipient_email" };
    }

    if (order.awbAssignedEmailAwb === awbCode) {
      return { sent: false, skipped: true, reason: "already_sent_for_awb" };
    }

    if (!isEmailConfigured()) {
      return { sent: false, skipped: true, reason: "email_not_configured" };
    }

    const claimedAt = new Date();
    const useDbAtomicClaim =
      mongoose.connection.readyState === 1 &&
      Boolean(order._id) &&
      typeof Order.findOneAndUpdate === "function";

    if (useDbAtomicClaim) {
      const claimed = await Order.findOneAndUpdate(
        {
          _id: order._id,
          awbAssignedEmailAwb: { $ne: awbCode },
        },
        {
          $set: {
            awbAssignedEmailSentAt: claimedAt,
            awbAssignedEmailAwb: awbCode,
          },
        },
        { new: true }
      );
      if (!claimed) {
        return { sent: false, skipped: true, reason: "already_sent_for_awb" };
      }
    }

    try {
      const content = buildAwbAssignedEmailContent(order);
      const result = await dispatchTransactionalEmail({
        to: recipient,
        ...content,
      });

      if (result.sent) {
        order.awbAssignedEmailSentAt = claimedAt;
        order.awbAssignedEmailAwb = awbCode;
      }
      return result;
    } catch (sendErr) {
      if (useDbAtomicClaim) {
        await Order.updateOne(
          { _id: order._id, awbAssignedEmailAwb: awbCode },
          { $unset: { awbAssignedEmailSentAt: 1, awbAssignedEmailAwb: 1 } }
        ).catch(() => undefined);
      }
      throw sendErr;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[OrderEmails] Failed to send AWB tracking email for ${order.orderNumber}: ${message}`
    );
    return { sent: false, reason: message };
  }
}
