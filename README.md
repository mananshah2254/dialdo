# DialDo

**Call your Mac from anywhere and ask it to complete a task.**

DialDo gives each user a personal phone number connected to their Mac. The user calls that number, speaks naturally, confirms the overall task once, and DialDo carries out the requested work on the computer. When the task finishes, DialDo gives a short spoken result and can send a completion notification.

Examples:

- “Find the newest PDF in Downloads, summarize it, and save the summary on my Desktop.”
- “Open WhatsApp and send the budget PDF to Manan.”
- “Research five coffee machines and save the results in an Excel file.”
- “Open YouTube, search for a football stream, and play one result.”
- “Find the Q3 presentation and email it to me.”

> **Status:** DialDo 0.2.7 is the current public Mac release. Managed signup uses Google sign-in and a $9.99/month subscription before number assignment; there is no invitation code or free trial. The signed installer and update feed are published in [DialDo downloads](https://github.com/mananshah2254/dialdo-downloads/releases/latest). See [model research](docs/MODEL_RESEARCH.md) and [service checks](docs/PUBLIC_PAID_ROLLOUT.md).

[Website](https://dialdo.com) · [Download the latest DialDo for Mac](https://github.com/mananshah2254/dialdo-downloads/releases/latest/download/DialDo-for-Mac.dmg) · [Architecture](docs/ARCHITECTURE.md) · [Security](docs/SECURITY.md) · [Costs](docs/COSTS.md)

## How it works

```text
User calls their personal number
              │
              ▼
        Twilio answers
              │
              ▼
   Railway gateway receives the call
              │
              ▼
  Gateway finds the Mac assigned to that number
              │ encrypted outbound WebSocket
              ▼
       DialDo on the user's Mac
              │
        ┌─────┴─────┐
        ▼           ▼
 OpenAI understands  Local tools control files,
 and plans the task  apps, browser and macOS
        └─────┬─────┘
              ▼
     Result is checked and saved
              │
              ▼
 Call ends and the user is notified
```

The important idea is that **the public phone service and the private computer are separated**:

- The always-online gateway receives calls and keeps shared service credentials.
- The Mac makes an outbound authenticated connection to the gateway.
- The gateway does not expose a remote shell or directly browse the user’s files.
- Files, applications, browser sessions, task history, and computer actions stay on the Mac.

## What happens during a call

1. **Routing:** Twilio sends the called number to the DialDo gateway.
2. **Device lookup:** The gateway maps that personal number to one approved DialDo account and Mac.
3. **Authentication:** DialDo checks the caller’s exact phone number and spoken PIN.
4. **Transcription:** OpenAI converts the caller’s speech into text. Full commands, PINs, and confirmations use the accuracy-first transcription model.
5. **Understanding:** The agent turns the request into an objective, ordered steps, and clear success conditions.
6. **One confirmation:** Before the first side effect, DialDo briefly describes the complete task and asks for one confirmation. Approved steps in that same task do not ask repeatedly.
7. **Local execution:** Plugins search files, read PDFs, create documents, control apps, use Chrome, send messages, or call connected services.
8. **Verification:** DialDo checks tool evidence before saying the task is complete. Opening WhatsApp alone, for example, does not prove that a file was sent.
9. **Completion:** DialDo speaks a short result, sends the configured notification, records the audit result, and ends the call.

## Technology used and why

| Technology | What it does | Why DialDo uses it |
|---|---|---|
| **Electron** | Packages the dashboard and local agent as a Mac application | Users receive one normal Mac app and do not need to install Node.js |
| **TypeScript + Node.js** | Runs the agent, APIs, tools, and desktop background service | One strongly typed language can power both the desktop app and gateway |
| **Express** | Provides local and gateway HTTP endpoints | It is small, familiar, and easy to extend |
| **Twilio** | Supplies personal phone numbers and live call audio | It has reliable programmable calling, signed webhooks, and number APIs |
| **OpenAI transcription** | Converts telephone audio into text | Cloud speech is more accurate for names and multi-step requests than a small local model |
| **OpenAI Responses API** | Plans tasks, chooses tools, and evaluates results | It supports structured tool calls and multi-step reasoning |
| **OpenAI text-to-speech** | Produces the agent’s short spoken replies | It keeps the phone conversation natural without making the Mac synthesize audio |
| **Railway + Docker** | Keeps the shared gateway online | Calls must be answered even when no website or developer computer is open |
| **WebSockets** | Relays live audio and call events between the gateway and the correct Mac | A Mac can connect outward without opening a public inbound port |
| **SQLite** | Stores accounts and subscriptions on the gateway and task history locally | It is lightweight and requires no separate database server for the current single-instance gateway |
| **Google OAuth** | Provides Google sign-in and optional Gmail, Calendar, and Drive permissions | Users can keep one account identity across reinstalls without sharing a password |
| **Stripe** | Runs Checkout, subscriptions, and the billing portal | DialDo never needs to store card numbers |
| **Playwright + macOS automation** | Controls existing Chrome sessions and approved Mac applications | Semantic tools are fast; visual automation remains available for unfamiliar interfaces |
| **pdf-parse, docx, ExcelJS** | Reads PDFs and creates Word or Excel files | Documents can be handled directly instead of relying on fragile screen clicks |
| **Pino** | Writes structured application logs | Logs stay compact and useful for debugging |
| **Vitest** | Runs automated tests | Fast tests help protect authentication, billing, routing, and automation logic |
| **Cloudflare** | Provides HTTPS/DNS for the public domains and hosts the marketing site | It keeps TLS and static hosting simple and inexpensive |
| **GitHub Releases** | Hosts the downloadable DMG installer | It provides a stable public download with file integrity information |
| **electron-updater** | Checks, downloads, and installs signed updates inside DialDo | Users install the updater-enabled version once, then future releases need one restart click |

## Why we designed it this way

### Local execution

Computer control happens on the user’s Mac because that is where their files, logged-in applications, and permissions already exist. Uploading the entire desktop to a cloud machine would cost more and expose much more private information.

### One shared gateway

Every Mac cannot use the same hostname independently. The gateway receives the dialed Twilio number, selects the correct device, and relays only that call to that device. This lets many users share the infrastructure while keeping separate numbers, accounts, PINs, subscriptions, and computers.

### Semantic tools first

DialDo prefers direct tools such as “find a file,” “extract a PDF,” or “create a Word document.” These are faster, cheaper, and more reliable than clicking through an application visually. Screenshot-guided control is a bounded fallback when no direct integration exists.

### Different AI models for different jobs

GPT-Transcribe handles normal phone commands with contextual vocabulary hints; the fast transcriber remains configurable for short PIN and approval turns. Terra keeps simple calls responsive. Multi-step or visual tasks automatically move to GPT-6 Astra and stay there through execution, verification, and recovery. The managed gateway enforces a $3 monthly AI budget per account and pauses new AI work before it can create surprise usage.

### Plugin architecture

Every capability is a plugin with:

- a unique name;
- a plain-language description;
- a JSON input schema;
- a risk level; and
- an execution function.

The orchestrator applies confirmation, limits, logging, and completion checks around every plugin. New tools can therefore be added without rewriting the phone or security layers.

## Current capabilities

- Personal Twilio number per user
- Google sign-in, paid subscription, allowed caller, and spoken PIN
- Real-time call transcription and short spoken responses
- File search with fuzzy filename matching
- PDF and text extraction, summaries, notes, Word documents, and Excel workbooks
- Application launching and bounded macOS control
- Chrome browsing and web research
- Gmail sending, Calendar events, and app-created Drive files after Google authorization
- SMS/MMS and email completion notifications
- WhatsApp contact and file-send workflow with visible completion checks
- Predefined multi-step workflows from `workflows.json`
- Local task history, evidence, estimated AI usage, and structured logs
- Stripe subscription and usage-limit enforcement
- Automatic restoration of an existing account and assigned number after reinstall
- Signed in-app updates with download progress and one-click restart

## Installation flow (public-paid release)

1. Download [DialDo-for-Mac.dmg](https://github.com/mananshah2254/dialdo-downloads/releases/latest/download/DialDo-for-Mac.dmg).
2. Open the DMG and drag **DialDo** into **Applications**.
3. Open DialDo and continue with Google.
4. Subscribe through Stripe for $9.99/month, or restore your existing paid subscription by signing into the same Google account.
5. Enter the phone number allowed to call and choose a spoken PIN.
6. Claim the personal number offered by DialDo.
7. Approve Accessibility, Automation, Screen Recording, and any optional file access required for the tasks you want to run.
8. Call the assigned number while the Mac is awake, online, and logged in.

Apple may still show the normal first-open confirmation for an app downloaded from the internet. The public installer should not require disabling Gatekeeper or using a Control-click workaround.

## Beginner development setup

### Requirements

- macOS for computer-control features
- Node.js 22.12 or newer
- npm
- `rg` (ripgrep) for fast file-content search
- Git

### Start the local app

```bash
git clone https://github.com/mananshah2254/dialdo.git
cd dialdo
npm ci
cp .env.example .env
npm run dev
```

DialDo can start without provider credentials using its deterministic demo agent. Real phone calls, cloud transcription, Gmail, and notifications require the corresponding credentials in `.env`.

Never commit `.env`. It is already excluded by `.gitignore`.

### Useful commands

| Command | Purpose |
|---|---|
| `npm run dev` | Build and open the Electron desktop app |
| `npm run dev:server` | Run only the local background server |
| `npm run dev:control-plane` | Run the public gateway locally for development |
| `npm run doctor` | Check local configuration and provider readiness |
| `npm test` | Run the automated test suite |
| `npm run check` | Type-check, validate browser JavaScript, and run all tests |
| `npm run test:live` | Exercise configured live providers and real integrations |
| `npm run dist:mac` | Build the Apple Silicon Mac installer |
| `npm run dist:mac:x64` | Build the Intel Mac installer |
| `npm run release:mac` | Build, sign, notarize, staple, and prepare the Apple Silicon installer and update feed |

`npm run test:live` can make real paid API requests. Use test credentials and provider spending limits.

### Desktop updates

Version 0.2.4 is the one-time bridge release that adds the updater. A Mac running 0.2.3 or older must install 0.2.4 manually once. After that, DialDo checks the public production release feed after startup and every six hours. The user can also open **Setup → Software Update** or choose **Check for Updates…** from the menu-bar icon. DialDo downloads only a signed release, shows progress, and installs it after the user clicks **Restart and update**.

Each update release must include `DialDo-<version>.zip`, its `.blockmap`, and `latest-mac.yml` in addition to the public DMG. Do not publish a draft or prerelease as the production update feed. The release script validates the Developer ID signature, submits the app and DMG to Apple, staples the notarization ticket, and regenerates update metadata from the final ZIP.

## Environment configuration

Start with `.env.example` for a self-hosted Mac or `.env.control-plane.example` for the shared gateway.

The main groups are:

| Group | Important variables |
|---|---|
| Local service | `PORT`, `DATA_DIR`, `WORKSPACE_ROOT`, `LOG_LEVEL` |
| Caller security | `ALLOWED_CALLERS`, `PAIRING_PIN`, `REQUIRE_PIN` |
| Twilio | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `PHONE_MODE` |
| OpenAI | `OPENAI_API_KEY`, planning models, transcription model, and TTS settings |
| Google | OAuth client ID, secret, redirect URI, and optional refresh token |
| Notifications | `NOTIFY_CHANNEL`, `NOTIFY_TO`, and optional email webhook |
| Managed device | `CONTROL_PLANE_URL`, `DEVICE_ID`, `DEVICE_TOKEN` |
| Billing | Stripe key, price, webhook secret, grace period, and monthly limits |

Store production secrets in Railway or another deployment secret manager. Do not put keys in source code, screenshots, support messages, or release files. If a key is exposed, rotate it immediately.

## Managed gateway deployment

The production gateway is built from `Dockerfile.control-plane` and configured by `railway.json`.

At a high level:

1. Deploy the Dockerfile to one Railway service.
2. Attach a persistent volume at `/data` for the gateway SQLite database.
3. Add the variables from `.env.control-plane.example` as Railway secrets.
4. Point the HTTPS voice hostname to that service.
5. Configure Twilio voice webhooks to `/twilio/voice`.
6. Configure the Google OAuth callback.
7. Configure the Stripe webhook and hosted Customer Portal.
8. Confirm `GET /health` reports the required services as configured.

The current service runs one gateway instance because active device presence is held in memory and account data is stored in SQLite. Multiple gateway replicas require shared presence/routing and a network database.

Read [Managed service deployment](docs/MANAGED_SERVICE.md) before changing production infrastructure.

## Project structure

```text
src/
  desktop.ts                 Electron app and Mac lifecycle
  control-plane.ts           Public managed gateway
  device-relay.ts            Authenticated gateway-to-Mac connection
  orchestrator.ts            Planning, approval, execution and verification
  speech.ts / audio.ts       Transcription, speech and phone audio handling
  security.ts                Caller, PIN, path and action policy
  billing.ts                 Stripe entitlement and usage rules
  integrations/google.ts     Gmail, Calendar and Drive authorization
  plugins/                   Files, documents, apps, browser and workflows

public/                      Local dashboard and onboarding interface
tests/                       Automated unit and integration tests
docs/                        Detailed architecture, security and operations
scripts/                     Packaging and Mac service helpers
workflows.json               Editable multi-step workflow definitions
Dockerfile.control-plane     Production gateway container
railway.json                 Railway build and health-check configuration
```

## Adding a plugin

Register a `ToolDefinition` in the plugin registry. This simplified example creates a safe read-only tool:

```ts
registry.register({
  name: "project_status",
  description: "Read the current status of a project.",
  risk: "read",
  inputSchema: {
    type: "object",
    properties: {
      project: { type: "string" }
    },
    required: ["project"],
    additionalProperties: false
  },
  async execute(input) {
    return {
      ok: true,
      summary: `${input.project} is ready.`
    };
  }
});
```

The agent receives the schema automatically. The orchestrator still controls risk, confirmation, time limits, evidence, and audit logging.

## Security model

DialDo can control a real computer, so security is part of the architecture rather than an optional feature.

- The called number must belong to an enabled DialDo profile.
- The caller must match an exact E.164 allowlist entry.
- Spoken PINs are stored as scrypt hashes, not plain text.
- Twilio HTTP requests and streams are signature-checked.
- Each Mac receives a random device credential stored in macOS Keychain.
- Managed Macs connect outward; the gateway does not expose a general remote shell.
- File tools are restricted to the configured workspace.
- Processes use argument arrays instead of interpolated shell commands.
- Side effects receive one bounded task-wide confirmation.
- Visual automation stops at passwords, CAPTCHA, payments, security settings, destructive ambiguity, or its action limit.
- Google permissions are requested separately and refresh tokens are delivered to the Mac’s Keychain.
- Stripe Checkout handles card information outside DialDo.
- Application logs do not contain raw call audio.
- Every tool action and completion decision is recorded in the local audit history.

Third-party plugins run as trusted local code. Review them before installation.

## Known limitations and important caveats

- **Mac availability:** DialDo cannot control a Mac that is powered off, sleeping, offline, logged out, or locked by FileVault.
- **macOS permissions:** Apple requires the person at the Mac to approve Accessibility, Automation, Screen Recording, and protected folders. A legitimate installer cannot bypass those prompts.
- **UI automation:** Websites and applications change. Visual workflows can fail on pop-ups, profile selectors, CAPTCHA, expired sessions, or redesigned interfaces.
- **Transcription:** Telephone audio, accents, background noise, and unusual filenames can cause mistakes. Sensitive targets should be repeated or verified.
- **Irreversible actions:** Deletion, sending messages, purchases, security settings, and power operations need conservative handling and may be refused.
- **Call laws:** Recording and transcription laws differ by location. DialDo does not intentionally retain raw call audio, but operators must provide any legally required disclosure or consent.
- **iMessage:** Apple does not provide a normal public server API for arbitrary iMessage automation. Support is limited and less reliable than SMS, Gmail, or approved integrations.
- **Google verification:** Public Gmail access may require Google OAuth verification, a verified domain, and accurate privacy disclosures.
- **Phone regulations:** Number availability, identity checks, emergency-address rules, taxes, and messaging registration vary by country.
- **Operating cost:** Dedicated numbers, call minutes, speech, AI, SMS, hosting, card processing, and support are ongoing costs.
- **Mac distribution:** Public builds are Developer ID signed and notarized, but each new release must still pass the documented signature, notarization, and Gatekeeper checks before publication.
- **Scaling:** The gateway is one stateful instance. Larger deployments require a shared database, shared device presence, abuse controls, account deletion/export, monitoring, backups, and incident procedures.

## Testing and release checklist

Before publishing a build:

```bash
npm ci
npm run check
npm audit
npm run doctor
npm run dist:mac
```

Then verify:

1. The DMG opens and contains `DialDo.app` directly.
2. A clean Mac can complete Google sign-in, paid subscription verification, number claim, PIN setup, and permissions.
3. Railway `/health` reports the expected production revision and configured providers.
4. A signed Twilio webhook routes the assigned number to the correct device.
5. Stripe Checkout, webhook processing, subscription state, and Customer Portal work.
6. A real phone call can authenticate, execute a harmless task, notify the user, and hang up.
7. The website download button points to the verified release asset.
8. The release checksum matches the published DMG.

## Further documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Managed multi-Mac service](docs/MANAGED_SERVICE.md)
- [Mac installation and distribution](docs/DIALDO_MAC.md)
- [Security and caveats](docs/SECURITY.md)
- [Operations](docs/OPERATIONS.md)
- [Cost model](docs/COSTS.md)
- [Telephony options](docs/telephony-options.md)

## License and contributions

DialDo's source code is licensed under [AGPL-3.0-only](LICENSE), Copyright © 2026 Manan Shah. You may study, modify, and self-host it under that license. The managed DialDo service remains a paid offering because it supplies phone numbers, hosted call routing, AI usage, billing, and support; this repository does not include production credentials or customer data. The DialDo name and logo are not offered as a separate trademark license.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and pull-request guidance. Report security issues privately using [GitHub's vulnerability reporting](https://github.com/mananshah2254/dialdo/security/advisories/new), following [SECURITY.md](SECURITY.md); do not open a public issue containing an exploit or credential.

The separate marketing website is maintained in the [`dialdo-site`](https://github.com/mananshah2254/dialdo-site) repository. Public installers are published through [`dialdo-downloads`](https://github.com/mananshah2254/dialdo-downloads).
