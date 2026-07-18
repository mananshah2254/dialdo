# DialDo

DialDo is a local-first desktop and web voice agent. Every user has a dedicated inbound number and isolated profile. The dialed number selects that user's workspace, callers, PIN, model, Google account, notifications, and audit history before any tool can run.

For distribution, one shared gateway hostname routes each dialed number to the correct Mac over an outbound authenticated WebSocket. Twilio, OpenAI, Stripe, and Google OAuth client credentials stay on the gateway; each installer receives a random device credential after verified Google account sign-in.

The same dashboard is also a standalone local web app. Its microphone button provides a zero-carrier-cost browser voice mode. See the researched [telephony options](docs/telephony-options.md) before choosing a number provider.

## What works

- Real inbound calls through either Twilio ConversationRelay or lower-cost bidirectional Media Streams
- Accuracy-first phone speech using `gpt-4o-transcribe` for full commands and `gpt-4o-mini-transcribe` only for short PIN/confirmation turns, with adaptive noise calibration, clipped-word pre-roll, contextual vocabulary, confidence filtering, and optional local whisper.cpp/Piper adapters. Task planning remains on the cheaper Nano/Mini models.
- Live conversational transcripts and interruptible responses
- Caller allowlisting, spoken PIN authentication, signed Twilio webhooks/WebSockets, and confirmation for side effects
- Goal-directed task execution with an ordered outcome strategy, explicit success criteria, evidence after every step, safe recovery, one bounded task-wide approval before side effects, and a twelve-action outer loop guard
- Concise conversational call behavior: short greetings, natural confirmations, three PIN attempts, expiring approvals, barge-in support, and 16-word maximum replies
- Recursive file discovery, PDF/text reading and summarization, append-safe notes, file moves/copies/trash, and real Word document creation
- Confidence-based spoken filename matching, including prefixes, separators, minor transcription errors, and newest Finder copies, with clarification across genuinely different matches
- Current web research saved to a sourced document or formatted Excel workbook, isolated Chrome automation, fuzzy email attachments, SMS, and optional connected Gmail, Calendar, and app-created Drive files
- Safe dictation into existing text, Markdown, and Word documents without replacing prior content or leaving an editor open
- Read-only desktop/app/window inspection, semantic macOS controls, and screenshot-guided app control with an independent completion check as a last-resort fallback
- Atomic emergency lockdown and conservative render/export/download checks with conditional shutdown or a temporary MMS screenshot
- OpenAI Responses API tool selection, with a credential-free deterministic demo agent fallback
- Local WAL-mode SQLite task and audit database
- Per-user phone-number routing, scrypt-hashed PINs, workspaces, models, OAuth tokens, notifications, and OpenAI usage estimates
- Gmail, SMS, or generic email-webhook completion notifications
- Desktop dashboard plus an in-app simulator for testing without a phone account
- A redesigned animated local control center with per-user numbers, live permissions, costs, tools, health, and audit history
- Managed multi-Mac routing through one shared hostname, Google account pairing followed by a rate-limited invitation code, automatic number claiming, and restricted shared OpenAI/SMS proxy endpoints

## Run locally

Requires Node.js 22.12 or newer and `rg` (ripgrep) for content search.

```bash
npm install
cp .env.example .env
npm run dev
```

Run `npm run doctor` before going live. On macOS, `npm run install:service` builds and installs a per-user LaunchAgent so DialDo restarts automatically after login.

For the service without the Electron window, use `npm run dev:server`, then open [http://127.0.0.1:8787](http://127.0.0.1:8787).

## Install the Mac app

Build the Apple Silicon installer with `npm run dist:mac`, the Intel installer with `npm run dist:mac:x64`, or both with `npm run dist:mac:all`. Distribute the matching architecture-specific installer so current Apple Silicon macOS releases do not warn about bundled Intel helpers. First run asks for Google account sign-in, the phone allowed to call, and a voice PIN. DialDo automatically selects the managed gateway, local owner and home folder, area code, low-cost model, SMS notifications, launch at login, and dedicated number before showing the unavoidable macOS permission buttons. Provider keys are never copied to the destination Mac, and Node.js is not required there.

If the older `com.callpilot.agent` LaunchAgent already owns port 8787, the Mac app recognizes and stops that exact legacy service before retrying. It never terminates an unrelated process using the port.

See [Mac app installation and distribution](docs/DIALDO_MAC.md) and [managed multi-Mac deployment](docs/MANAGED_SERVICE.md). Public distribution requires Apple Developer ID signing and notarization; a local unsigned build must be opened with Finder's **Open** command.

## Administration dashboard

The local dashboard is the primary control plane. It includes:

- User creation and editing with personal workspaces, approved callers, voice PINs, model selection, and notifications
- One-click onboarding that reuses an unassigned owned Twilio number when possible, otherwise purchases the first available number in the chosen area code, configures its webhook, and creates the isolated profile atomically
- Per-user personal-number inventory search and an explicit two-step Twilio purchase confirmation
- User access disabling that preserves tasks and audit history
- Actual OpenAI input/output tokens and estimated spend by task and user
- Local-speech and cloud-speech monthly projections
- Call simulator, history, tool inventory, provider health, and integration setup

The dashboard API is loopback-only by default. Do not publish it on the public internet. The public tunnel should route only Twilio webhook/media paths and the random, one-hour `/public-artifacts/` image path used for requested MMS screenshots.

## High-impact workflows

DialDo can chain the common away-from-keyboard jobs directly: fuzzy-find a presentation and email it to the profile address; summarize a meeting PDF and text the actual summary; research current pricing into a sourced Excel workbook; append dictation without overwriting a note; open media, control volume/brightness, manage apps; or run an owner-defined morning/evening routine. Each free-form request becomes an objective, an adaptable ordered strategy, and observable completion criteria, so suggested clicks are treated as context rather than a script. After every action the planner must label every criterion `met`, `unmet`, or `blocked` and cite direct tool evidence before it can finish. Semantic tools handle these cheaply and reliably. `visual_computer_task` can open an unfamiliar signed-in app, inspect screenshots, operate it, and run a separate visible-outcome check only when semantic tools cannot do the job.

Budget mode uses GPT-5.4 Nano for quick planning and GPT-5.4 Mini only for chained, screenshot-guided, or recovery work. The engine still keeps the original request, required outcomes, criteria, file paths, and action evidence in explicit task memory. This lower-cost configuration is intended for short, clearly described tasks; long, ambiguous, or heavily visual workflows may need clarification or stop before completion. One side-effecting workflow holds the local Mac control lease at a time, so simultaneous callers cannot interleave app, file-write, messaging, or power actions.

WhatsApp file delivery has a dedicated semantic tool: it fuzzy-resolves the requested local file, opens the exact contact or group, handles the macOS file picker, sends once, and requires visual proof of the sent file bubble. Merely opening WhatsApp can never satisfy a send request.

PDF-to-Desktop summaries are one bounded semantic action when the source is known: DialDo fuzzy-resolves the filename, extracts the PDF without screen scraping, covers the full document (chunking unusually long text), creates a new non-overwriting `.txt` summary on the real Desktop, and opens the requested files. If only a filename is known, it searches first. Image-only scans stop with an OCR-needed result.

`workflows.json` supports both legacy allowlisted commands and 1–12 semantic `steps`. The included `morning_setup` and `evening_mode` templates use built-in Mac apps, bounded volume/brightness controls, and one YouTube result. Edit them to match the owner's actual routine.

The full bounded task objective is described and confirmed once before its first side effect; that approval covers only the planned substeps of that task and never a later unrelated request. Visual operation stops at credentials, CAPTCHA, purchases, permissions, security settings, deletion, power controls, ambiguity, repeated actions without progress, or its step limit. Those boundaries are deliberate.

Call confirmations name the actual effect and target—such as “send an email to boss@example.com”—instead of exposing internal tool names. Conflicting language such as “yes, but don’t” cancels. A short “Working on it” cue is played after authorization for longer workflows; final replies report only the outcome.

The Media Streams path keeps 360 ms of audio before speech detection so initial consonants and short filenames are not clipped, adapts its threshold to the call's noise floor, waits through natural pauses, and uses a stricter sustained threshold for barge-in while the agent is speaking. The transcription prompt includes the prior caller command for continuity, but known silence hallucinations and prompt leakage are rejected before they can reach the agent. A rejected utterance gets one short repeat request instead of silence. Common plans expose only the relevant capability schemas to the model, reducing prompt size while retaining a full-tool fallback for genuinely vague requests.

## Connect a phone number

1. Create a named Cloudflare Tunnel to port 8787 and set its stable HTTPS origin as `PUBLIC_BASE_URL`.
2. Set `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`. Choose `PHONE_MODE=twilio-media` for the lowest ongoing cost or `twilio-relay` for the simplest managed speech path.
3. Recommended: open **Users & numbers → Onboard user**, enter the identity, exact approved caller, PIN, local workspace, and preferred US area code, acknowledge the provider charge, then click **Create user & connect number**. DialDo first reuses an unassigned owned number in that area code; only if none exists does it purchase one. It configures the webhook and stores the profile in the same guarded request. Retrying the same request cannot purchase a duplicate number.
4. For terminal-only installations, create a user manually. The PIN is read from the environment so it does not appear in shell arguments or process listings:

```bash
DIALDO_USER_PIN=2468 npm run users -- add \
  --id=alice --name="Alice" --callers=+13125550101 \
  --workspace=/Users/alice/Documents --model=gpt-5.4-nano \
  --notify=email --notify-to=alice@example.com
```

5. Search for numbers without buying one: `npm run provision:twilio -- --user=alice --area-code=312`.
6. Purchase and assign the first result only when ready: `npm run provision:twilio -- --user=alice --area-code=312 --purchase`.
7. Repeat for every user, restart DialDo, then call each assigned number.

Twilio requires the ConversationRelay WebSocket to use `wss://`. Keep the tunnel URL stable in production. The app validates signed Twilio HTTP webhooks whenever both the auth token and public URL are configured.

## Security model

- Each profile has its own exact E.164 caller allowlist and scrypt-hashed spoken PIN. An unassigned dialed number is denied.
- Tools declare `read`, `external`, or `dangerous` risk. Anything above read-only requires an explicit “confirm” utterance for that specific proposed action.
- Built-in file tools are constrained to `WORKSPACE_ROOT`; paths cannot escape it.
- Processes are spawned with argument arrays and no shell interpolation.
- URLs are limited to HTTPS links. Screenshot-guided control is a fallback and refuses credentials, payments, permission/security changes, deletion, and power controls.
- `.env` is ignored by Git. Google refresh tokens are stored per user in macOS Keychain; managed setup uses the gateway only for OAuth exchange and short-lived access-token refresh. SQLite task history remains local under `DATA_DIR`.

Third-party plugins are trusted local code. Review them before installation; the runtime does not provide a hardened OS sandbox around plugin JavaScript.

## Add a plugin

Create a `ToolDefinition` and register it in `createRegistry()` in `src/plugins/builtins.ts`:

```ts
registry.register({
  name: "my_workflow",
  description: "Run a predefined, bounded workflow.",
  risk: "external",
  inputSchema: {
    type: "object",
    properties: { project: { type: "string" } },
    required: ["project"],
    additionalProperties: false
  },
  async execute(input, context) {
    return { ok: true, summary: `Finished ${input.project}` };
  }
});
```

The schema is exposed to the agent automatically, the risk policy is enforced by the orchestrator, and every invocation is included in the local audit trail.

## Architecture

```text
Phone → Twilio number → ConversationRelay or Media Streams
                           ⇅ signed secure WebSocket tunnel
                    Local DialDo service
                     ├─ allowlist + PIN + confirmation policy
                     ├─ agent brain / intent routing
                     ├─ plugin tool registry
                     ├─ SQLite audit store
                     ├─ Google + browser + OS integrations
                     └─ email / SMS notifier
```

## Verify

```bash
npm run check
```

Twilio setup follows the current official [ConversationRelay WebSocket message contract](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages) and [`<ConversationRelay>` reference](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay).

Read [Mac app setup](docs/DIALDO_MAC.md), [costs](docs/COSTS.md), [security and caveats](docs/SECURITY.md), [operations](docs/OPERATIONS.md), and the [architecture](docs/ARCHITECTURE.md) before exposing the service.
