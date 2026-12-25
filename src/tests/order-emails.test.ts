import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import type { IOrder } from "@/models/Order";
import {
  sendOrderConfirmationEmail,
  sendAwbAssignedEmail,
  setEmailTransportForTests,
  isEmailConfigured,
  type EmailMessage,
} from "@/lib/notifications/order-emails";

function createMockOrder(overrides: Partial<IOrder> = {}): IOrder {
  return {
    _id: "65f000000000000000000099",
    orderNumber: "NIY-20261223-4821",
    customer: {
      name: "Aarav Sharma",
      email: "aarav@example.com",
      phone: "9876543210",
    },
    items: [
      {
        productId: "65f000000000000000000001",
        productName: "24K Saffron Face Wash",
        sku: "NY-FW-100",
        sizeLabel: "100 ml",
        unitPricePaise: 49900,
        quantity: 2,
        discountPaise: 0,
        lineTotalPaise: 99800,
      },
    ],
    shippingAddress: {
      recipientName: "Aarav Sharma",
      phone: "9876543210",
      addressLine1: "12 MG Road",
      city: "Guwahati",
      state: "Assam",
      postalCode: "781001",
      country: "IN",
    },
    subtotalPaise: 99800,
    discountPaise: 9800,
    shippingPaise: 0,
    taxPaise: 0,
    totalPaise: 90000,
    currency: "INR",
    coupon: { code: "ROYAL10", discountPaise: 9800 },
    paymentMethod: "RAZORPAY",
    paymentStatus: "PAID",
    fulfilmentStatus: "CONFIRMED",
    shipment: {
      shipmentState: "AWB_ASSIGNED",
      awbCode: "19041990058601",
      courierName: "Delhivery Surface",
      trackingUrl: "https://shiprocket.co/tracking/19041990058601",
    },
    statusHistory: [],
    ...overrides,
  } as unknown as IOrder;
}

describe("Transactional Order & Tracking Emails", () => {
  let sentMessages: EmailMessage[] = [];
  const origResendKey = process.env.RESEND_API_KEY;
  const origSmtpHost = process.env.SMTP_HOST;
  const origEmailFrom = process.env.EMAIL_FROM;
  const origSiteUrl = process.env.SITE_URL;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    sentMessages = [];
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;
    process.env.SITE_URL = "https://www.niyatuae.com";
    setEmailTransportForTests(async (msg) => {
      sentMessages.push(msg);
      return { messageId: "test_msg_1" };
    });
  });

  afterEach(() => {
    setEmailTransportForTests(null);
    globalThis.fetch = origFetch;
    if (origResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = origResendKey;
    if (origSmtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = origSmtpHost;
    if (origEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = origEmailFrom;
    if (origSiteUrl === undefined) delete process.env.SITE_URL;
    else process.env.SITE_URL = origSiteUrl;
  });

  it("gracefully skips sending when no email provider is configured", async () => {
    setEmailTransportForTests(null);
    assert.strictEqual(isEmailConfigured(), false);

    const order = createMockOrder();
    const res = await sendOrderConfirmationEmail(order);
    assert.strictEqual(res.sent, false);
    assert.strictEqual(res.skipped, true);
    assert.strictEqual(res.reason, "email_not_configured");
  });

  it("sends Order Confirmation email once (idempotent) and escapes HTML safely", async () => {
    const order = createMockOrder({
      customer: {
        name: "Aarav <script>alert(1)</script>",
        email: "aarav@example.com",
        phone: "9876543210",
      },
    });

    const first = await sendOrderConfirmationEmail(order);
    assert.strictEqual(first.sent, true);
    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0].to, "aarav@example.com");
    assert.match(sentMessages[0].subject, /Order Confirmed — NIY-20261223-4821/);
    assert.match(sentMessages[0].html, /₹900/);
    assert.match(sentMessages[0].html, /ROYAL10/);
    assert.match(
      sentMessages[0].html,
      /https:\/\/www\.niyatuae\.com\/track-order\?orderNumber=NIY-20261223-4821/
    );
    assert.ok(!sentMessages[0].html.includes("<script>alert(1)</script>"));
    assert.ok(sentMessages[0].html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

    // Repeated call (e.g., verify endpoint + Razorpay webhook) must not duplicate
    const second = await sendOrderConfirmationEmail(order);
    assert.strictEqual(second.sent, false);
    assert.strictEqual(second.skipped, true);
    assert.strictEqual(second.reason, "already_sent");
    assert.strictEqual(sentMessages.length, 1);
  });

  it("sends AWB tracking email once per AWB and allows re-notification on replacement AWB", async () => {
    const order = createMockOrder({
      paymentMethod: "COD",
      paymentStatus: "PENDING",
      totalPaise: 35000,
    });

    const first = await sendAwbAssignedEmail(order);
    assert.strictEqual(first.sent, true);
    assert.strictEqual(sentMessages.length, 1);
    assert.match(sentMessages[0].subject, /19041990058601/);
    assert.match(sentMessages[0].html, /Delhivery Surface/);
    assert.match(sentMessages[0].html, /Cash on Delivery Amount Due: ₹350/);

    // Same AWB should be skipped
    const duplicate = await sendAwbAssignedEmail(order);
    assert.strictEqual(duplicate.sent, false);
    assert.strictEqual(duplicate.reason, "already_sent_for_awb");
    assert.strictEqual(sentMessages.length, 1);

    // Approved AWB reassignment with new AWB should send a new tracking email
    order.shipment!.awbCode = "19041990099999";
    const reassigned = await sendAwbAssignedEmail(order);
    assert.strictEqual(reassigned.sent, true);
    assert.strictEqual(sentMessages.length, 2);
    assert.match(sentMessages[1].subject, /19041990099999/);
  });

  it("dispatches via Resend REST API when RESEND_API_KEY is configured and never throws on provider error", async () => {
    setEmailTransportForTests(null);
    process.env.RESEND_API_KEY = "re_test_mock_key";
    process.env.EMAIL_FROM = "NIYAT Skincare <orders@niyatuae.com>";

    let capturedUrl = "";
    let capturedBody = null as Record<string, unknown> | null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({ id: "re_msg_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const order = createMockOrder();
    const okRes = await sendOrderConfirmationEmail(order);
    assert.strictEqual(okRes.sent, true);
    assert.strictEqual(okRes.provider, "resend");
    assert.strictEqual(okRes.messageId, "re_msg_123");
    assert.strictEqual(capturedUrl, "https://api.resend.com/emails");
    assert.strictEqual(capturedBody?.from, "NIYAT Skincare <orders@niyatuae.com>");

    // Simulate Resend 500 error — must not throw
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "Upstream error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const order2 = createMockOrder({ orderNumber: "NIY-20261223-9999" });
    const failRes = await sendAwbAssignedEmail(order2);
    assert.strictEqual(failRes.sent, false);
    assert.match(failRes.reason || "", /Resend API HTTP 500/);
  });
});
