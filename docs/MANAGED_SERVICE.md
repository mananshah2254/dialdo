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
  ├─ limits calls, AI requests, SMS, and artifacts
  └─ relays Twilio media frames by call ID
          │ outbound WSS /v1/device-relay
          ▼
paired CallPilot Mac
  ├─ caller allowlist + scrypt PIN
  ├─ local planner/orchestrator
  ├─ local files, apps, browser and plugins
  └─ local task and audit database
```

Do not run the same Cloudflare hostname as independent tunnels to several Macs. Cloudflare tunnel replicas balance traffic; they do not inspect the Twilio `To` number and select the correct local database. Calls could reach the wrong computer. In managed mode the hostname has exactly one origin: the control plane.

## Deploy the gateway

1. Immediately revoke and replace any Twilio or OpenAI credential that has appeared in chat, source code, logs, or screenshots.
2. Copy `.env.control-plane.example` to `.env.control-plane` on the server. Generate a long random `CONTROL_PLANE_ENROLLMENT_CODE`, store the Primary Twilio Auth Token in `TWILIO_WEBHOOK_AUTH_TOKEN`, and keep every value in the deployment secret manager.
3. Deploy `Dockerfile.control-plane` on one always-online Linux container with a persistent volume mounted at `/data`. The compose file binds the service to loopback for use behind a reverse proxy. TLS must terminate at the exact `CONTROL_PLANE_PUBLIC_URL`.
4. Point `voice.gitpixelpush.com` at this central service and verify `GET /health`. Remove or disable the old hostname route to port 8787 on the original Mac.
5. Keep one gateway instance while it uses SQLite and in-memory WebSocket presence. Back up `/data/control-plane.sqlite` with SQLite-aware tooling. Multiple replicas require shared routing/presence infrastructure and are intentionally not enabled by this build.
6. Configure provider spend alerts, a 15-minute maximum call duration, an AI request limit, and Twilio geographic permissions before distributing invitations.

The central API exposes only these product-specific operations:

- `POST /v1/enroll`: enroll a random per-installation device credential using the owner-issued invitation code.
- `POST /v1/claim-number`: idempotently reuse a safe unassigned owned number or purchase one number, then bind it to the device.
- `WSS /v1/device-relay`: carry multiplexed Twilio media frames to and from the paired Mac.
- `/v1/openai/*`: authenticate and proxy only Responses, transcription, and speech requests.
- `POST /v1/twilio/messages`: send rate-limited SMS/MMS only from that device's assigned number.
- `POST /v1/artifacts`: publish a requested screenshot behind a random one-hour URL for MMS.

## Friend installation flow

1. The friend installs and opens the signed/notarized DMG.
2. They enter only the owner-issued access code, the exact phone number allowed to call, and a spoken PIN, then accept the concise transcription and number-charge notice. They never see the gateway address or the Twilio and OpenAI keys.
3. One click derives the caller's North American area code when available (otherwise using the service default), uses the local macOS account name and home folder, selects the managed gateway and low-cost model, enables SMS completion notifications and launch at login, enrolls the Mac, and claims a dedicated number. It reuses any safe unassigned owned number before purchasing and falls back to another available US number when the preferred area has no inventory.
4. Number assignment is idempotent per device, so retries do not buy another number.
5. The final screen opens Accessibility, App Management, Screen Recording, and optional Full Disk Access. Apple requires the person at the Mac to approve these; no legitimate installer can bypass that interaction.
6. CallPilot restarts, opens its outbound relay, and becomes reachable at the assigned number while the Mac is awake, online, and logged in.

## Production boundaries

- The current enrollment code is an owner-issued beta invitation. Rotate it if it leaks. A public self-service launch should replace it with accounts, email verification, single-use invitations, abuse detection, per-user budgets, billing, and an operator console.
- The gateway is a single stateful instance. A restart disconnects active calls; the Mac reconnects automatically with exponential backoff.
- Phone numbers can require addresses, regulatory bundles, identity verification, or emergency-calling configuration depending on country and number type. Failed purchases are returned clearly.
- The Mac still performs privileged actions. An offline, sleeping, powered-off, logged-out, or FileVault-locked Mac cannot be controlled by the gateway.
- Shared provider accounts centralize spend and blast radius. Use separate provider projects/subaccounts, per-user quotas, and automated suspension before untrusted public enrollment.
