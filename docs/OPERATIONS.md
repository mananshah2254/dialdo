# Deployment and operations

## Managed fleet deployment

For more than one Mac, deploy the central service from `Dockerfile.control-plane` and follow `docs/MANAGED_SERVICE.md`. The shared hostname must point only to that service. Each Mac uses `PHONE_MODE=managed` and connects outbound; it does not run a public Cloudflare Tunnel. Keep the gateway's SQLite database on a persistent volume, run one replica, monitor `/health`, and test both device-online and device-offline call behavior after every release.

## Production checklist

1. Install Node.js 22.5 or newer. SQLite is launched with Node's `--experimental-sqlite` flag on Node 22; newer Node releases may no longer require the flag. Copy `.env.example` to `.env` and set `NODE_ENV=production`.
2. Set `OPENAI_API_KEY`. Start with `SPEECH_PROVIDER=openai`; switch to local speech only after benchmarking the machine.
3. Create a named Cloudflare Tunnel pointing to `http://127.0.0.1:8787`. A quick tunnel changes URL after restart and is unsuitable for the phone webhook.
4. Set `PUBLIC_BASE_URL`, Twilio credentials, and `PHONE_MODE=twilio-media`. Run `npm run doctor`.
5. In the dashboard, use **Users & numbers → Onboard user** for the guarded one-form path. It reuses an unassigned owned number before purchasing, configures the webhook, and creates the profile atomically. Terminal-only deployments may use `npm run users -- add` and `npm run provision:twilio -- --user=<id>`; purchasing requires the explicit `--purchase` flag.
6. Build and test with `npm run check`. On macOS, run `npm run install:service` to install the per-user LaunchAgent.
7. In the local dashboard's Setup view, grant CallPilot Accessibility and Automation for supported app control, Full Disk Access only when the user's chosen workspace requires it, and Screen Recording only for screenshot-guided visual control. App Management is only relevant if a requested workflow installs, updates, or deletes another application bundle. Restart CallPilot after changing Screen Recording permission.
8. Configure provider spend alerts, call-duration limits, and an operational contact.
9. Edit `workflows.json` so morning/evening app names, websites, repository directory, and media links match the owner. Defaults are examples and continue past missing optional apps.

## Google email and calendar

Create a Google Cloud OAuth Desktop client, enable Gmail and Calendar APIs, and add the client ID/secret to `.env`. Start CallPilot and open `http://127.0.0.1:8787/auth/google/start?user=<id>`. Each refresh token is stored in macOS Keychain under service `google-refresh-token`, account `callpilot:<id>`.

Only `gmail.send`, `calendar.events`, and `drive.file` scopes are requested. The app cannot read the mailbox or calendar; Drive access is limited to files created or opened by this app under Google's `drive.file` scope.

## Local speech

Install whisper.cpp and Piper separately, download models from their official projects, then set JSON-array commands such as:

```dotenv
SPEECH_PROVIDER=local
LOCAL_WHISPER_COMMAND=["whisper-cli","-m","/absolute/ggml-base.en.bin","-f","{input}","-nt"]
LOCAL_PIPER_COMMAND=["piper","--model","/absolute/en_US-lessac-medium.onnx","--output_raw"]
LOCAL_PIPER_SAMPLE_RATE=22050
```

Benchmark latency before production. On an underpowered machine, cloud speech is usually faster and more accurate.

## Monitoring and recovery

- Health probe: `GET /health` returns only `{ "ok": true }`.
- Local task/audit database: `agentic-calls-data/callpilot.sqlite` with WAL enabled.
- LaunchAgent logs: `agentic-calls-data/logs/`.
- Service status: `launchctl print gui/$(id -u)/com.callpilot.agent`.
- Back up the SQLite file only while the process is stopped, or use SQLite's online backup tooling including WAL state.
- Test a real call after every tunnel, provider, macOS, Chrome, Node, or model change.
- Test MMS delivery before relying on render screenshots. It requires an MMS-capable Twilio number, `PUBLIC_BASE_URL`, and the `/public-artifacts/` tunnel path; temporary links expire after one hour.
- If Homebrew upgrades Node, macOS may treat the versioned executable as a new permission target. Re-check the exact executable path shown in Setup.

## Maintenance

Review dependency and provider changes monthly, run `npm audit` and `npm run check`, rotate API keys, inspect failed tasks, prune old audit records, and re-test Accessibility/browser automation after OS updates. Budget engineering time: roughly 1–3 hours/month for a personal deployment and materially more for 100 users.
