# Managed multi-Mac service

The managed topology lets every customer use the same public hostname without pointing that hostname at multiple computers. The hostname terminates at one always-online control plane. Each Mac opens an outbound authenticated WebSocket and never exposes a local port.

```text
call to personal Twilio number
          │
          ▼
https://voice.gitpixelpush.com
  central control plane
  ├─ validates Twilio signatures
  ├─ maps dialed number → device ID
  ├─ holds Twilio and OpenAI secrets
  ├─ enforces subscriptions and monthly usage allowances
  ├─ limits calls, AI requests, SMS, and artifacts
  └─ relays Twilio media frames by call ID
          │ outbound WSS /v1/device-relay
          ▼
paired DialDo Mac
  ├─ caller allowlist + scrypt PIN
  ├─ local planner/orchestrator
  ├─ local files, apps, browser and plugins
  └─ local task and audit database
```

Do not run the same Cloudflare hostname as independent tunnels to several Macs. Cloudflare tunnel replicas balance traffic; they do not inspect the Twilio `To` number and select the correct local database. Calls could reach the wrong computer. In managed mode the hostname has exactly one origin: the control plane.

## Deploy the gateway

1. Immediately revoke and replace any Twilio or OpenAI credential that has appeared in chat, source code, logs, or screenshots.
2. Copy `.env.control-plane.example` to `.env.control-plane` on the server. Public signup uses verified Google accounts; invitation codes are no longer needed. Store the Primary Twilio Auth Token in `TWILIO_WEBHOOK_AUTH_TOKEN`, and keep secrets in the deployment secret manager. Follow [public-paid rollout checks](PUBLIC_PAID_ROLLOUT.md) before changing live service.
3. Deploy `Dockerfile.control-plane` on one always-online Linux container with a persistent volume mounted at `/data`. The compose file binds the service to loopback for use behind a reverse proxy. TLS must terminate at the exact `CONTROL_PLANE_PUBLIC_URL`.
4. Point `voice.gitpixelpush.com` at this central service and verify `GET /health`. Remove or disable the old hostname route to port 8787 on the original Mac.
5. Keep one gateway instance while it uses SQLite and in-memory WebSocket presence. Back up `/data/control-plane.sqlite` with SQLite-aware tooling. Multiple replicas require shared routing/presence infrastructure and are intentionally not enabled by this build.
6. In Google Cloud, configure the OAuth consent screen, enable Gmail, Calendar, and Drive APIs, and create an OAuth 2.0 **Web application** client. Add only `https://voice.gitpixelpush.com/v1/auth/google/callback` as the authorized redirect URI, then store its credentials as `GOOGLE_AUTH_CLIENT_ID` and `GOOGLE_AUTH_CLIENT_SECRET`. Account login requests only OpenID, email, and profile. The separate optional Email & Calendar button requests only `gmail.send`, `calendar.events`, and `drive.file`; its refresh token is delivered once to that Mac's Keychain and is not retained in the gateway database.
7. In Stripe, create one recurring USD price for **$9.99/month**, enable the hosted Customer Portal, and add a webhook endpoint at `https://voice.gitpixelpush.com/v1/stripe/webhook` for `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`. Store the resulting secret values as `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, and `STRIPE_WEBHOOK_SECRET`.
8. Configure provider spend alerts, a 15-minute maximum call duration, AI limits and Twilio geographic permissions before public distribution. Request limits alone are not a dollar budget.

## Paid subscription behavior

- DialDo Personal requires **$9.99/month** with no free trial. The previous free cutoff no longer grants access.
- Payment is required before number assignment or paid service use. Stripe Checkout collects the first payment without trial or promotion-code settings.
- A valid `active` subscription with a future period end is required. Trialing, expired and past-due states are blocked; configure `BILLING_GRACE_DAYS=0`. Calls, number claims, AI, artifacts, SMS and relay fail closed. Google sign-in and billing recovery remain available.
- The $9.99 plan defaults to 60 call minutes, 1,000 AI requests, and 50 SMS/MMS notifications per calendar month. These are cost-protection allowances, not unlimited usage. Change the `BILLING_MAX_*` variables only after reviewing real margins.
- Checkout and the Customer Portal are Stripe-hosted; DialDo never receives or stores full card details. Webhook signatures are verified, event IDs prevent duplicate processing, stale subscription events cannot overwrite newer state, and renewal dates are read from Stripe's current item-level billing periods.
- Stripe customers and subscriptions are linked to the immutable DialDo account ID derived from Google's stable `sub` identity, not to an email address or one Mac installation. A reinstall therefore retains paid status even when the Google email address changes.
- Cancellation remains active through the paid period reported by Stripe. This build does not automatically release the dedicated Twilio number on cancellation; establish a clearly disclosed retention/release policy before public launch.

The central API exposes only these product-specific operations:

- `POST /v1/auth/google/start`, `GET /v1/auth/google/callback`, and `POST /v1/auth/google/status`: perform a short-lived, state-checked, PKCE-protected Google account pairing without exposing the client secret to the Mac.
- `POST /v1/access/verify`: backward-compatible confirmation of verified Google identity, with no invitation code. This does not grant payment entitlement.
- `POST /v1/google/start`, `/status`, `/ack`, and `/token`: connect the optional Gmail/Calendar/Drive tools using PKCE, deliver the refresh token once to macOS Keychain, and mint bounded short-lived access tokens without putting the OAuth client secret in the app.
- `GET /v1/account`: return the authenticated device's account, number, and account-level billing state.
- `POST /v1/enroll`: disabled legacy route (410); installations must use Google account onboarding.
- `POST /v1/claim-number`: idempotently reuse a safe unassigned owned number or purchase one number, then bind it to the device.
- `GET /v1/billing`, `POST /v1/billing/checkout`, and `POST /v1/billing/portal`: return the server entitlement or open Stripe-hosted billing.
- `POST /v1/stripe/webhook`: accept only verified Stripe lifecycle events.
- `WSS /v1/device-relay`: carry multiplexed Twilio media frames to and from the paired Mac.
- `/v1/openai/*`: authenticate and proxy only Responses, transcription, and speech requests.
- `POST /v1/twilio/messages`: send rate-limited SMS/MMS only from that device's assigned number.
- `POST /v1/artifacts`: publish a requested screenshot behind a random one-hour URL for MMS.

## Friend installation flow

1. The friend installs and opens the signed/notarized DMG.
2. They continue with Google, then subscribe for $9.99/month through Stripe. Existing paid subscribers skip Checkout. Paid endpoints stay blocked until server-side subscription verification.
3. They enter the exact phone number allowed to call and a spoken PIN. They never see the gateway address or the Twilio and OpenAI keys.
4. The central service verifies Google's signed ID token, binds a random encrypted Mac credential to the stable Google subject, and restores the account's number, subscription, usage, and prior access approval if it already exists.
5. For a paid account, one click derives the caller's North American area code, uses the local home folder, selects the default model, enables SMS completion notifications and launch at login, and claims one dedicated number. It reuses a safe unassigned owned number before purchasing.
6. The final screen guides the user through Accessibility, Application Control (Automation), Screen Recording, and optional Full Disk Access in the correct order. Apple requires the person at the Mac to approve these; no legitimate installer can bypass that interaction. App Management is separate and macOS requests it only when an approved task actually modifies an installed app bundle.
7. DialDo restarts, opens its outbound relay, and becomes reachable at the assigned number while the Mac is awake, online, and logged in.

## Production boundaries

- New verified Google accounts may subscribe without an invitation. Existing account/subscription/number records are preserved. Add account deletion/export support, monetary budgets, abuse detection and operator controls before unrestricted public launch.
- Gmail send access is a sensitive Google OAuth scope. Keep the OAuth app in testing with explicit test users during development; public access may require Google verification, a verified domain, and an accurate privacy policy.
- The gateway is a single stateful instance. A restart disconnects active calls; the Mac reconnects automatically with exponential backoff.
- Phone numbers can require addresses, regulatory bundles, identity verification, or emergency-calling configuration depending on country and number type. Failed purchases are returned clearly.
- The Mac still performs privileged actions. An offline, sleeping, powered-off, logged-out, or FileVault-locked Mac cannot be controlled by the gateway.
- Shared provider accounts centralize spend and blast radius. Use separate provider projects/subaccounts, per-user quotas, and automated suspension before untrusted public enrollment.
