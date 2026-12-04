// Private order desk for the admin console. Only someone holding a GitHub token that can
// publish Raven's site (the same token the admin already uses) gets in.
import { cors, json, db, stripe, sendEmail, emailShell, orderTable, escHtml, money, loadCatalog, settingsFrom } from "../_shared/store.ts";

const REPO = "ravendenoir/Raven-DeNoir-Author-Page";
const okCache = new Map<string, number>();

async function sha(s: string) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function authorized(token: string | null) {
  if (!token || token.length < 20) return false;
  const k = await sha(token);
  if ((okCache.get(k) ?? 0) > Date.now()) return true;
  const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "raven-print-store" } });
  if (!r.ok) return false;
  const j = await r.json();
  const ok = !!(j.permissions && (j.permissions.push || j.permissions.admin));
  if (ok) okCache.set(k, Date.now() + 10 * 60 * 1000);
  return ok;
}

const trackLink = (carrier: string, num: string, url: string) => {
  if (/^https?:\/\//i.test(url || "")) return url;
  const n = encodeURIComponent((num || "").trim());
  if (!n) return "";
  const c = (carrier || "").toLowerCase();
  if (c.includes("usps")) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`;
  if (c.includes("ups")) return `https://www.ups.com/track?tracknum=${n}`;
  if (c.includes("fedex")) return `https://www.fedex.com/fedextrack/?trknbr=${n}`;
  if (c.includes("dhl")) return `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`;
  return "";
};

const EDITABLE = ["amazon_order_number", "tracking_carrier", "tracking_number", "tracking_url", "notes"];
// Dates Raven copies from Amazon's author-copy order (YYYY-MM-DD, or blank to clear).
const DATES = ["amazon_ordered_on", "eta_start", "eta_end"];
const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v));
const prettyDate = (v: string) => new Date(v + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const etaText = (o: any) => o.eta_start && o.eta_end && o.eta_start !== o.eta_end ? `${prettyDate(o.eta_start)} to ${prettyDate(o.eta_end)}` : o.eta_end || o.eta_start ? prettyDate(o.eta_end || o.eta_start) : "";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
  if (!(await authorized(req.headers.get("x-admin-token")))) return json(req, { error: "Not authorized. Check the GitHub token in the admin's Settings." }, 401);
  try {
    const { action, id, fields, amount, note, issueInStripe } = await req.json().catch(() => ({}));

    if (action === "list") {
      const orders = await db("GET", "orders?select=*&order=paid_at.desc&limit=200");
      const emails = await db("GET", "order_emails?select=id,order_id,kind,to_email,subject,status,detail,created_at&order=created_at.desc&limit=600");
      return json(req, { orders, emails });
    }
    if (action === "email") {
      const rows = await db("GET", `order_emails?id=eq.${Number(id)}&select=html,subject`);
      return json(req, rows?.[0] ?? {});
    }

    const rows = await db("GET", `orders?id=eq.${Number(id)}&select=*`);
    if (!rows?.length) return json(req, { error: "Order not found" }, 404);
    const o = rows[0];
    let support = "";
    try { support = settingsFrom(await loadCatalog()).supportEmail; } catch (_) { /* ok */ }

    if (action === "update") {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      for (const k of EDITABLE) if (fields && k in fields) patch[k] = String(fields[k] ?? "").slice(0, 300) || null;
      for (const k of DATES) if (fields && k in fields) {
        const v = String(fields[k] ?? "").trim();
        if (v && !isDate(v)) return json(req, { error: "Dates must be real calendar dates." }, 400);
        patch[k] = v || null;
      }
      const s = (patch.eta_start ?? o.eta_start) as string | null, e = (patch.eta_end ?? o.eta_end) as string | null;
      if (s && e && s > e) return json(req, { error: "The earliest arrival date is after the latest one." }, 400);
      if (patch.amazon_order_number && o.status === "paid") patch.status = "ordered";
      // A hand-set status other than "new" is never overwritten by a save.
      const out = await db("PATCH", `orders?id=eq.${o.id}`, patch, "return=representation");
      return json(req, { order: out[0] });
    }

    // Raven sets the stage by hand: new, ordered on Amazon, on hold, shipped, completed, cancelled.
    if (action === "status") {
      const allowed = ["paid", "ordered", "on_hold", "shipped", "completed", "cancelled", "needs_review"];
      const next = String((fields && fields.status) || "");
      if (!allowed.includes(next)) return json(req, { error: "Pick a status from the list." }, 400);
      const patch: Record<string, unknown> = { status: next, updated_at: new Date().toISOString() };
      if (next === "shipped" && !o.shipped_at) patch.shipped_at = new Date().toISOString();
      if (fields && typeof fields.notes === "string") patch.notes = fields.notes.slice(0, 300) || null;
      const out = await db("PATCH", `orders?id=eq.${o.id}`, patch, "return=representation");
      return json(req, { order: out[0] });
    }

    if (action === "ship") {
      const link = trackLink(o.tracking_carrier, o.tracking_number, o.tracking_url);
      if (!o.tracking_number && !link) return json(req, { error: "Add a tracking number first." }, 400);
      const html = emailShell("Your book is on the way", `
<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">Good news: order <strong>${escHtml(o.order_no)}</strong> has shipped.</p>
${orderTable(o)}
<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">${o.tracking_carrier ? escHtml(o.tracking_carrier) + " tracking: " : "Tracking: "}<strong>${escHtml(o.tracking_number || "")}</strong></p>
${etaText(o) ? `<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">Estimated arrival: <strong>${escHtml(etaText(o))}</strong></p>` : ""}
${link ? `<p><a href="${escHtml(link)}" style="display:inline-block;background:#0b0b0b;color:#c9a24a;padding:12px 22px;text-decoration:none;font-family:Arial,sans-serif;font-size:13px;letter-spacing:2px">TRACK YOUR PACKAGE</a></p>` : ""}`, support);
      const status = await sendEmail(o.id, "shipping_update", o.buyer_email, `Your Raven DeNoir order ${o.order_no} has shipped`, html, support || undefined);
      const out = await db("PATCH", `orders?id=eq.${o.id}`, { status: o.refund_cents >= o.total_cents || o.status === "completed" ? o.status : "shipped", shipped_at: new Date().toISOString(), updated_at: new Date().toISOString() }, "return=representation");
      return json(req, { order: out[0], email: status });
    }

    if (action === "refund") {
      const cents = Math.round(Number(amount) * 100);
      const left = o.total_cents - o.refund_cents;
      if (!Number.isFinite(cents) || cents <= 0 || cents > left) return json(req, { error: `Enter an amount up to ${money(left)}.` }, 400);
      if (issueInStripe) {
        if (!o.stripe_payment_intent) return json(req, { error: "No Stripe payment on this order." }, 400);
        await stripe("POST", "refunds", { payment_intent: o.stripe_payment_intent, amount: cents, metadata: { order_no: o.order_no } }, `refund-${o.id}-${o.refund_cents}-${cents}`);
      }
      // Stripe's own refund notification may land first; never count the same refund twice.
      const fresh = (await db("GET", `orders?id=eq.${o.id}&select=refund_cents`))?.[0]?.refund_cents ?? o.refund_cents;
      const total = Math.max(fresh, o.refund_cents + cents);
      const out = await db("PATCH", `orders?id=eq.${o.id}`, {
        refund_cents: total, refund_note: String(note || "").slice(0, 300) || o.refund_note,
        status: total >= o.total_cents ? "refunded" : "partially_refunded",
        refunded_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }, "return=representation");
      const html = emailShell("Your refund", `<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">We've refunded <strong>${money(cents)}</strong> for order <strong>${escHtml(o.order_no)}</strong>. Refunds usually appear on your statement within 5 to 10 business days.</p>`, support);
      const status = await sendEmail(o.id, "refund", o.buyer_email, `Refund for your Raven DeNoir order ${o.order_no}`, html, support || undefined);
      return json(req, { order: out[0], email: status });
    }

    return json(req, { error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json(req, { error: String((e as Error).message || e) }, 500);
  }
});
