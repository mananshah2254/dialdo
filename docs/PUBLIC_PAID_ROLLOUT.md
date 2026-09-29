# Public paid service checks

Updated September 29, 2026. DialDo 0.2.7 is published as a signed/notarized Mac release, the managed gateway is deployed, and the website links to the current installer. Use this checklist for future changes and periodic operations checks; it does not assert that a live paid purchase was completed during the release verification.

## Flow

Google sign-in → $9.99/month Checkout → server confirms active subscription → caller/PIN and number claim → macOS permissions. Returning paid customers skip Checkout. Number and billing follow Google's stable subject, not a changing email or installation ID.

No invitation code or free trial for new customers. Legacy code-only enrollment returns 410 and requires an updated app and Google sign-in. Verified Google accounts migrate automatically. Existing Stripe trials are not forcibly ended or charged by this code; review any legacy trial accounts individually. Canceling renewal retains access until paid expiry.

## Deployment checklist

1. Back up SQLite with SQLite-aware tooling and retain a tested restore path. Never delete account or number assignments for this update.
2. Set `BILLING_ENABLED=true`, `BILLING_MONTHLY_PRICE_CENTS=999`, `BILLING_CURRENCY=usd`, `BILLING_GRACE_DAYS=0`. Startup rejects other values. Obsolete codes may be removed; `BILLING_FREE_UNTIL` no longer grants access.
3. Check real Stripe Price: active USD 999 cents, monthly recurring, no trial. Checkout validates it. Verify webhook signing secret/events and delivery history. Redirects are not proof of payment.
4. Check Google OAuth publishing status. Basic sign-in and optional Gmail/Calendar scopes have different review requirements; test-user restrictions must not block public signup.
5. Run automated checks and Stripe test-mode purchase, failure, cancellation/renewal and reinstall tests. Do not test charges against live customer cards.
6. Build/sign/notarize new installer and updater artifacts; update the website's download and price text. Source and release assets are public; provider credentials and customer data stay in private secret stores and databases.
7. Deploy during a quiet period: this single-instance gateway restart disconnects active calls. Verify health and a controlled phone task afterward.

## Safeguards

- Google identity and payment are separate. Sign-in alone cannot invoke paid services.
- Calls, number claims, AI, notifications, artifacts, Workspace tokens and relay require paid entitlement.
- Active state needs a valid future expiry; trials and failed-payment grace do not grant service.
- Pending checkout is persisted per account with stable Stripe idempotency metadata across retries/restarts/reinstalls. Sessions expire at 31 minutes, new attempts start after 32 minutes. If initial creation is uncertain and delayed beyond Stripe's minimum expiry window, the user may need to wait for that attempt to expire.
- Superseded subscription IDs are retired to prevent delayed events overwriting replacements. Webhook signatures and duplicate IDs are checked.

## Ongoing work and unverified flows

- The gateway health check confirms Stripe and Google are configured, but it does not prove a complete paid signup. Run a Stripe test-mode purchase, cancellation, renewal, reinstall, and signed-installer acceptance flow before treating those paths as verified end to end.
- Entitlement uses signed subscription status/expiry. Periodic reconciliation and explicit invoice/refund/dispute handling remain additional hardening; missed webhooks may delay activation or renewal.
- The gateway enforces a per-account estimated AI dollar budget as well as request limits. Compare those estimates with provider invoices and adjust allowances before increasing broad complex automation at $9.99.
- Set canceled-number retention policy; numbers currently keep incurring rent after cancellation.
- Provide account export/deletion support, public support contact, monitoring, abuse response and backups as the service grows.
- Apple permissions need local approval. An offline/asleep/locked desktop cannot be universally controlled.

See [model research](MODEL_RESEARCH.md). The current app routes routine requests to Terra and complex or visual work to Astra.
