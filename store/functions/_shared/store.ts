// Shared code for Raven DeNoir's direct print store (Supabase Edge Functions).
// The catalog record in data.json (edited in the admin's Full Catalog) is the only source of prices.

export const SITE = Deno.env.get("SITE_URL") ?? "https://ravendenoir.com";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
export const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
export const STRIPE_VERSION = "2024-06-20";

export const ALLOWED_ORIGINS = [
  "https://ravendenoir.com",
  "https://www.ravendenoir.com",
  "https://ravendenoir.github.io",
];

export function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") ?? "";
  const ok = ALLOWED_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) || o === "null";
  return {
    "Access-Control-Allow-Origin": ok ? (o || "*") : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "content-type, x-admin-token",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

export const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(req) } });

// ---------- prices ----------
// A price is valid only if it is a plain dollar amount between $1.00 and $500.00 with at most 2 decimals.
// Blank, zero, negative, text, or anything else returns null and never becomes a purchasable option.
export function priceCents(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(/^\$/, "");
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const c = Math.round(parseFloat(s) * 100);
  return c >= 100 && c <= 50000 ? c : null;
}

export const FORMATS = { paperback: "pbPrice", hardcover: "hcPrice" } as const;
export type Format = keyof typeof FORMATS;

export type StoreSettings = {
  status: "off" | "preview" | "live";
  shippingRate: string;
  shippingIncluded: boolean;
  shipMinWeeks: number;
  shipMaxWeeks: number;
  stripeTax: boolean;
  shippingWindow: string;
  shippingTerms: string;
  refundTerms: string;
  supportEmail: string;
  maxQuantity: number;
};

export function settingsFrom(data: any): StoreSettings {
  const s = (data && data.printStore) || {};
  const int = (v: unknown, d: number, lo: number, hi: number) => {
    const n = parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : d;
  };
  // Author copies print and ship from Amazon in weeks, not days.
  const min = int(s.shipMinWeeks, 4, 1, 12);
  const max = Math.max(min, int(s.shipMaxWeeks, 7, 1, 16));
  return {
    status: s.status === "live" ? "live" : s.status === "off" ? "off" : "preview",
    shippingRate: String(s.shippingRate ?? ""),
    shippingIncluded: !!s.shippingIncluded,
    shipMinWeeks: min,
    shipMaxWeeks: max,
    shippingWindow: String(s.shippingWindow || `Arrives in about ${min}–${max} weeks`),
    // Sales tax is calculated by Stripe Tax from the reader's shipping address, only where Raven is registered.
    stripeTax: s.taxMode === "stripe",
    shippingTerms: String(s.shippingTerms || ""),
    refundTerms: String(s.refundTerms || ""),
    supportEmail: String(s.supportEmail || ""),
    maxQuantity: int(s.maxQuantity, 3, 1, 10),
  };
}

// Always read the newest published data.json (cache-busted), never a stale copy.
export async function loadCatalog(): Promise<any> {
  const r = await fetch(`${SITE}/data.json?nocache=${Date.now()}`, { headers: { "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`Could not read the catalog (${r.status})`);
  return await r.json();
}

// ---------- Stripe (REST, form-encoded) ----------
function encode(obj: any, prefix = "", out: string[] = []): string[] {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? encode(x, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(x))}`)));
    else if (typeof v === "object") encode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

export async function stripe(method: string, path: string, body?: any, idempotencyKey?: string) {
  if (!STRIPE_KEY) throw new Error("Stripe key not set");
  const headers: Record<string, string> = { Authorization: `Bearer ${STRIPE_KEY}`, "Stripe-Version": STRIPE_VERSION };
  let url = `https://api.stripe.com/v1/${path}`;
  let payload: string | undefined;
  if (body && method === "GET") url += (url.includes("?") ? "&" : "?") + encode(body).join("&");
  else if (body) { payload = encode(body).join("&"); headers["content-type"] = "application/x-www-form-urlencoded"; }
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const r = await fetch(url, { method, headers, body: payload });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j?.error?.message || `Stripe error ${r.status}`), { stripe: j?.error });
  return j;
}

export const isLiveKey = () => STRIPE_KEY.startsWith("sk_live_") || STRIPE_KEY.startsWith("rk_live_");

// ---------- database (PostgREST with the service role; tables are closed to the public) ----------
export async function db(method: string, path: string, body?: unknown, prefer?: string) {
  const headers: Record<string, string> = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error(`Database error ${r.status}: ${t}`);
  return t ? JSON.parse(t) : null;
}

// ---------- email (Resend). Without a key, the email is saved as "not_sent" so nothing is lost. ----------
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
export const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Raven DeNoir <orders@ravendenoir.com>";
export const OWNER_EMAIL = Deno.env.get("OWNER_EMAIL") ?? "";

export async function sendEmail(orderId: number | null, kind: string, to: string, subject: string, html: string, replyTo?: string) {
  let status = "not_sent", detail = "Email service not connected yet";
  if (RESEND_KEY && to) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${RESEND_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
      });
      const j = await r.json().catch(() => ({}));
      status = r.ok ? "sent" : "failed";
      detail = r.ok ? `id ${j.id ?? ""}` : (j.message || `HTTP ${r.status}`);
    } catch (e) { status = "failed"; detail = String((e as Error).message); }
  }
  await db("POST", "order_emails", { order_id: orderId, kind, to_email: to || "(none)", subject, html, status, detail });
  return status;
}

export const money = (c: number) => `$${(c / 100).toFixed(2)}`;
export const escHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function emailShell(title: string, inner: string, support: string) {
  return `<!doctype html><html><body style="margin:0;background:#f7f3ea;font-family:Georgia,serif;color:#1a1714">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fffdf8;border:1px solid #d9c9a3">
<tr><td style="background:#0b0b0b;padding:22px 28px;color:#c9a24a;font-size:20px;letter-spacing:4px;text-align:center">RAVEN DENOIR</td></tr>
<tr><td style="padding:28px">
<h1 style="margin:0 0 16px;font-size:22px;font-weight:normal">${escHtml(title)}</h1>
${inner}
<p style="margin:28px 0 0;font-family:Arial,sans-serif;font-size:12px;color:#7a7064">Questions about your order? ${support ? `Email <a href="mailto:${escHtml(support)}" style="color:#8b6b1f">${escHtml(support)}</a> or reply to this email.` : "Reply to this email."}<br>Raven DeNoir · ravendenoir.com</p>
</td></tr></table></td></tr></table></body></html>`;
}

export function orderTable(o: any) {
  const row = (a: string, b: string, bold = false) => `<tr><td style="padding:6px 0;font-family:Arial,sans-serif;font-size:14px${bold ? ";font-weight:bold" : ""}">${a}</td><td align="right" style="padding:6px 0;font-family:Arial,sans-serif;font-size:14px${bold ? ";font-weight:bold" : ""}">${b}</td></tr>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e6dcc4;border-bottom:1px solid #e6dcc4;margin:12px 0">
${row(`${escHtml(o.book_title)} (${escHtml(o.format)}) × ${o.quantity}`, money(o.subtotal_cents))}
${row("Shipping", o.shipping_cents ? money(o.shipping_cents) : "Included")}
${o.tax_cents ? row("Tax", money(o.tax_cents)) : ""}
${row("Total paid", money(o.total_cents), true)}
</table>`;
}

export function shipBlock(o: any) {
  return `<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;margin:12px 0"><strong>Shipping to</strong><br>${escHtml(o.ship_name)}<br>${escHtml(o.ship_line1)}${o.ship_line2 ? "<br>" + escHtml(o.ship_line2) : ""}<br>${escHtml(o.ship_city)}, ${escHtml(o.ship_state)} ${escHtml(o.ship_postal)}</p>`;
}
