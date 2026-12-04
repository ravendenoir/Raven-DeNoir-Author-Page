// Stripe sends payment notifications here. Every notification is signature-checked.
// One paid order per Checkout session, no matter how many times Stripe repeats the notification.
import { db, stripe, sendEmail, emailShell, orderTable, shipBlock, escHtml, money, loadCatalog, settingsFrom, OWNER_EMAIL } from "../_shared/store.ts";

const WH_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const enc = new TextEncoder();

async function verify(payload: string, header: string | null): Promise<boolean> {
  if (!WH_SECRET || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]).filter((p) => p.length === 2 && p[0] === "t"));
  const t = parts.t;
  const sigs = header.split(",").filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(WH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => s.length === hex.length && [...s].reduce((a, c, i) => a | (c.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

async function recordPaidSession(sessionId: string) {
  const s = await stripe("GET", `checkout/sessions/${sessionId}`, { expand: ["line_items"] });
  if (s.metadata?.store !== "raven-print" || s.payment_status !== "paid") return "ignored";
  const li = s.line_items?.data?.[0];
  const ship = s.shipping_details || s.collected_information?.shipping_details || {};
  const a = ship.address || {};
  const qty = li?.quantity ?? 1;
  const unit = li?.price?.unit_amount ?? Number(s.metadata.unit_cents);
  const row = {
    stripe_session_id: s.id,
    stripe_payment_intent: typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id,
    livemode: !!s.livemode,
    status: a.country && a.country !== "US" ? "needs_review" : "paid",
    book_id: s.metadata.book_id,
    book_title: String(li?.description || "").replace(/\s*\((Paperback|Hardcover)\)$/, "") || s.metadata.book_id,
    format: s.metadata.format,
    quantity: qty,
    unit_amount_cents: unit,
    subtotal_cents: s.amount_subtotal,
    shipping_cents: s.shipping_cost?.amount_total ?? 0,
    tax_cents: s.total_details?.amount_tax ?? 0,
    total_cents: s.amount_total,
    currency: s.currency,
    buyer_email: s.customer_details?.email ?? null,
    buyer_name: s.customer_details?.name ?? null,
    ship_name: ship.name ?? null,
    ship_line1: a.line1 ?? null, ship_line2: a.line2 ?? null, ship_city: a.city ?? null,
    ship_state: a.state ?? null, ship_postal: a.postal_code ?? null, ship_country: a.country ?? null,
    paid_at: new Date((s.created ?? Date.now() / 1000) * 1000).toISOString(),
  };
  // The unique session id makes a repeat notification a no-op.
  const inserted = await db("POST", "orders?on_conflict=stripe_session_id", row, "resolution=ignore-duplicates,return=representation");
  if (!inserted || !inserted.length) return "duplicate";
  const o = inserted[0];

  let support = "", window = "";
  try { const st = settingsFrom(await loadCatalog()); support = st.supportEmail; window = st.shippingWindow; } catch (_) { /* keep going */ }
  const first = (o.buyer_name || "").split(" ")[0];
  const receipt = emailShell("Thank you for your order", `
<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">${first ? escHtml(first) + ", t" : "T"}hank you for ordering direct. Your order number is <strong>${escHtml(o.order_no)}</strong>.</p>
${orderTable(o)}${shipBlock(o)}
<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">${escHtml(window || "Your book ships soon")}. You'll get another email with tracking as soon as it's on the way.</p>`, support);
  await sendEmail(o.id, "receipt", o.buyer_email, `Your Raven DeNoir order ${o.order_no}`, receipt, support || undefined);

  if (OWNER_EMAIL) {
    const alert = emailShell(`New order ${o.order_no}`, `
<p style="font-family:Arial,sans-serif;font-size:14px">${o.livemode ? "" : "<strong>TEST MODE.</strong> "}${escHtml(o.book_title)} (${escHtml(o.format)}) × ${o.quantity}, ${money(o.total_cents)} paid.</p>
${shipBlock(o)}<p style="font-family:Arial,sans-serif;font-size:14px">Next: place the Amazon author-copy order, then add the Amazon order number and tracking in the admin's Orders section.</p>`, "");
    await sendEmail(o.id, "owner_alert", OWNER_EMAIL, `${o.livemode ? "" : "[TEST] "}New print order ${o.order_no}: ${o.book_title}`, alert);
  }
  return "created";
}

async function recordRefund(charge: any) {
  if (charge.metadata?.store !== "raven-print" && !charge.payment_intent) return "ignored";
  const pi = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  if (!pi) return "ignored";
  const rows = await db("GET", `orders?stripe_payment_intent=eq.${encodeURIComponent(pi)}&select=id,total_cents,refund_cents`);
  if (!rows?.length) return "ignored";
  const o = rows[0];
  const refunded = charge.amount_refunded ?? 0;
  if (refunded <= o.refund_cents) return "unchanged";
  await db("PATCH", `orders?id=eq.${o.id}`, {
    refund_cents: refunded,
    status: refunded >= o.total_cents ? "refunded" : "partially_refunded",
    refunded_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  return "refund recorded";
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const payload = await req.text();
  if (!(await verify(payload, req.headers.get("stripe-signature")))) return new Response("Bad signature", { status: 400 });
  const evt = JSON.parse(payload);
  // Remember each event id; a repeat is acknowledged and skipped.
  const seen = await db("POST", "stripe_events?on_conflict=event_id", { event_id: evt.id, type: evt.type }, "resolution=ignore-duplicates,return=representation");
  if (!seen || !seen.length) return new Response(JSON.stringify({ ok: true, result: "repeat event" }), { status: 200 });
  try {
    let result = "ignored";
    if (evt.type === "checkout.session.completed" || evt.type === "checkout.session.async_payment_succeeded") result = await recordPaidSession(evt.data.object.id);
    else if (evt.type === "charge.refunded") result = await recordRefund(evt.data.object);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  } catch (e) {
    console.error(e);
    // Let Stripe retry later; forget the event so the retry is processed.
    await db("DELETE", `stripe_events?event_id=eq.${encodeURIComponent(evt.id)}`).catch(() => {});
    return new Response("Error", { status: 500 });
  }
});
