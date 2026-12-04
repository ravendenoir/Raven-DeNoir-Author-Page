# Raven DeNoir direct print store

The site stays on GitHub Pages. These three Supabase Edge Functions (project `raven-print-store`) handle the private parts:

| Function | Job |
|---|---|
| `create-checkout` | Reads the newest published `data.json`, checks the book is on the sales page with a valid price, opens a Stripe-hosted Checkout (U.S. shipping only). |
| `stripe-webhook` | Verifies Stripe's signature, creates exactly one order per Checkout session, sends the receipt and the owner alert, records refunds made in Stripe. |
| `admin-orders` | The admin's Print Orders desk. Only a GitHub token that can publish this repo gets in. |

Prices come only from each book's Full Catalog record (`pbPrice`, `hcPrice`, `onSalesPage`). Store settings live in `data.json` → `printStore`.

Secrets (set in Supabase, never in this repo): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, optional `RESEND_API_KEY`, `MAIL_FROM`, `OWNER_EMAIL`, and `LIVE_CHECKOUT_ENABLED` (must be `true`, together with store status Live, before a live key can take payments).
