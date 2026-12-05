// POST { bookId, format } -> { url } of a Stripe-hosted Checkout page.
// Price, title and cover are read from the published catalog record at the moment of checkout.
import { cors, json, loadCatalog, priceCents, settingsFrom, stripe, isLiveKey, FORMATS, SITE, type Format } from "../_shared/store.ts";

const LIVE_ALLOWED = Deno.env.get("LIVE_CHECKOUT_ENABLED") === "true";
const abs = (u: string) => (/^https?:\/\//i.test(u) ? u : u ? SITE + (u.startsWith("/") ? "" : "/") + u : "");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "Method not allowed" }, 405);
  try {
    const { bookId, format, returnPath } = await req.json().catch(() => ({}));
    // Back-out from Stripe returns the reader to the book page they came from (only paths on this site).
    const back = typeof returnPath === "string" && /^\/books\/[a-z0-9-]+\/?$/.test(returnPath) ? returnPath : "/books/";
    if (typeof bookId !== "string" || !(format in FORMATS)) return json(req, { error: "Choose a book and a format." }, 400);

    const data = await loadCatalog();
    const st = settingsFrom(data);
    if (st.status === "off") return json(req, { error: "Direct sales are closed right now." }, 403);
    // Live payments stay off until Raven approves and flips both switches.
    if (isLiveKey() && (!LIVE_ALLOWED || st.status !== "live")) return json(req, { error: "Direct sales open soon." }, 403);

    const book = (data.catalog || []).find((b: any) => b && b.id === bookId);
    if (!book || book.onSalesPage !== true) return json(req, { error: "This book isn't available for direct sale right now." }, 404);
    const unit = priceCents(book[FORMATS[format as Format]]);
    if (!unit) return json(req, { error: `The ${format} isn't available for direct sale.` }, 404);

    let shipCents = 0;
    if (!st.shippingIncluded) {
      const s = priceCents(st.shippingRate);
      if (s === null && String(st.shippingRate).trim() !== "0") return json(req, { error: "Shipping isn't set up yet." }, 503);
      shipCents = s ?? 0;
    }
    const fmtName = format === "paperback" ? "Paperback" : "Hardcover";
    const terms = [st.shippingTerms, st.refundTerms].filter(Boolean).join(" ");
    const cover = abs(book.coverUrl || "");

    // Sales tax: Stripe Tax works it out after the reader enters a shipping address, using Raven's registrations.
    // Prices are tax-exclusive, so tax shows as its own line. Codes: txcd_35010000 Books, txcd_92010001 Shipping.

    const session = await stripe("POST", "checkout/sessions", {
      mode: "payment",
      submit_type: "pay",
      line_items: [{
        quantity: 1,
        adjustable_quantity: { enabled: true, minimum: 1, maximum: st.maxQuantity },
        price_data: {
          currency: "usd",
          unit_amount: unit,
          tax_behavior: "exclusive",
          product_data: {
            tax_code: "txcd_35010000",
            name: `${book.title} (${fmtName})`,
            description: `By Raven DeNoir. ${st.shippingWindow}.`,
            ...(cover ? { images: [cover] } : {}),
            metadata: { book_id: book.id, format },
          },
        },
      }],
      ...(st.stripeTax ? { automatic_tax: { enabled: true } } : {}),
      shipping_address_collection: { allowed_countries: ["US"] },
      shipping_options: [{
        shipping_rate_data: {
          type: "fixed_amount",
          display_name: st.shippingIncluded ? "Shipping included" : "Standard U.S. shipping",
          fixed_amount: { amount: shipCents, currency: "usd" },
          tax_behavior: "exclusive",
          tax_code: "txcd_92010001",
          delivery_estimate: { minimum: { unit: "week", value: st.shipMinWeeks }, maximum: { unit: "week", value: st.shipMaxWeeks } },
        },
      }],
      custom_text: {
        shipping_address: { message: "Ships to U.S. addresses only. Print books are printed and shipped to you directly." },
        ...(terms ? { submit: { message: terms.slice(0, 1200) } } : {}),
      },
      metadata: { store: "raven-print", book_id: book.id, format, unit_cents: String(unit), shipping_cents: String(shipCents) },
      payment_intent_data: { description: `Raven DeNoir: ${book.title} (${fmtName})`, metadata: { store: "raven-print", book_id: book.id, format } },
      success_url: `${SITE}/print/thanks/?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}${back}`,
    });
    return json(req, { url: session.url });
  } catch (e) {
    console.error(e, (e as any)?.stripe);
    return json(req, { error: "Checkout couldn't start. Please try again in a moment." }, 500);
  }
});
