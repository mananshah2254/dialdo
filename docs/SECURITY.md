# Security, privacy, and caveats

This software can operate a real computer. Treat the public phone number, tunnel, API credentials, plugin code, and local user account as privileged infrastructure.

## Controls implemented

- Twilio HTTP and WebSocket signature validation in production.
- Caller E.164 allowlist plus a spoken PIN. The PIN is redacted from transcripts.
- Read tools run directly. Before the first external or dangerous action, DialDo asks for one explicit spoken confirmation of the complete task objective; that approval expires after two minutes and covers only that task's remaining planned steps. Planner chains and owner-authored semantic workflows are independently capped at twelve actions.
- Only one side-effecting workflow can hold the local Mac control lease at a time. A second confirmed call fails clearly instead of interleaving app control, file writes, messages, or power actions.
- Complex workflows carry explicit completion criteria. After every action, the planner records `met`, `unmet`, or `blocked` with evidence; a successful tool call alone is not considered proof of the whole outcome.
- Ambiguous or conflicting approval language is not accepted. “Yes, but don’t,” “not now,” “wait,” and equivalent phrases cancel the pending action. Three failed PIN attempts lock that call session.
- Workspace path confinement, HTTPS-only web navigation, no shell interpolation, bounded output, and workflow command allowlisting.
- The default workspace is the DialDo project directory, not the user's home directory. Expand it deliberately only when broader file access is required.
- Local-only dashboard/API when traffic carries proxy headers; optional bearer token for deliberate remote dashboard access.
- Google OAuth state validation and refresh-token storage in macOS Keychain.
- SQLite audit events for authentication and every proposed, started, cancelled, and completed tool call.
- Structured-log redaction for tokens and authorization headers.
- The dashboard never returns PIN hashes or API credentials. User creation accepts a plaintext PIN only over the loopback-only API and immediately stores a salted scrypt hash.
- Purchasing a phone number requires a separate confirmation dialog and the exact typed phrase `PURCHASE` before the paid provider request is sent.

## Credential handling

Never paste production credentials into chat, issue trackers, screenshots, or source files. If a credential is exposed, revoke it at the provider immediately rather than merely deleting the message. Store replacements only in the ignored local `.env` file, restrict that file to the local account, and enable provider spend alerts. The dashboard exposes only configured/not-configured status.

For Twilio, `TWILIO_AUTH_TOKEN` authenticates REST API operations. `TWILIO_WEBHOOK_AUTH_TOKEN` must be the account's Primary Auth Token used to validate incoming voice webhooks; it may be the same value. Keeping them separate supports secondary REST credentials without weakening webhook authentication.

In managed mode, Twilio, OpenAI, Stripe, Google OAuth client credentials, and the private invitation code belong only in the central deployment secret manager. Google sign-in uses a short-lived state value and PKCE verifier; the server validates Google's signed ID token and keys the account by its stable `sub` claim rather than mutable email. New accounts must then pass the rate-limited invitation-code gate before number claims, calls, AI, SMS, Google tools, artifacts, or the device relay are enabled. The raw invitation code is never stored on the Mac; only account approval is persisted. Optional Gmail/Calendar/Drive authorization uses a separate PKCE attempt: the refresh token is delivered over the authenticated device channel, stored in macOS Keychain, acknowledged, and removed from gateway memory; later refreshes return only short-lived access tokens. A Mac receives a random installation ID and 256-bit device token, encrypted with macOS secure storage. The gateway accepts that credential only for its bounded relay, AI, SMS, Google-token, account, status, and artifact APIs. Never embed the device token, invitation code, or shared provider keys in the DMG or frontend JavaScript.

## Material residual risks

- Caller ID can be spoofed. The PIN reduces but does not eliminate impersonation; anyone who hears it can replay it.
- Speech transcription can turn “do not send” into “send.” The initial task-wide confirmation reduces interruptions but gives every described substep authority at once, so names, dates, amounts, recipients, and destructive outcomes must be stated clearly in that initial confirmation.
- Adaptive VAD, contextual prompting, confidence metadata, and hallucination filtering reduce false commands but cannot recover information lost in 8 kHz telephone audio. Quiet speech, speakerphone echo, poor cellular service, accents, and uncommon names can still require repetition.
- Prompt injection can arrive through web pages, files, email, or calendar content. Tool output is untrusted data; never let content override tool policy.
- macOS Accessibility permission is extremely powerful. A compromised process with it can type, click, or read UI content.
- macOS Automation permission lets DialDo control supported applications. App Management is separate and should be approved only if an explicit workflow needs to install, update, or delete another application bundle. Review both after every major macOS or app update.
- Screen Recording exposes whatever is visible on the desktop to the configured visual model when the fallback tool runs. Keep sensitive windows closed and disable this permission if visual control is unnecessary.
- Read-only desktop inspection can send frontmost-app and window-title metadata to the reasoning model as tool results. Window titles can contain sensitive names even when no screenshot is taken.
- Visual completion is checked by a second model pass and repeated clicks/types are bounded, but this reduces rather than eliminates false success, false failure, and wrong-target actions.
- Requested MMS screenshots are copied behind a random 256-bit capability URL and stop resolving after one hour. The image still passes through Cloudflare and Twilio and may remain on the recipient's phone or in provider retention systems.
- Emergency lockdown asks visible apps to quit, clears supported Chromium/Safari history databases, and locks even when an app reports a quit warning. Unsaved-work prompts can prevent an app from closing. Firefox history is deliberately not deleted because its `places.sqlite` database also contains bookmarks.
- Conditional shutdown is intentionally conservative: the visual model must see explicit completion at at least 90% confidence. Transcription, hidden progress windows, misleading UI, and vision errors can still produce the wrong status; do not use it for safety-critical workloads.
- General user-level command execution is powerful even without `sudo`. It is separately confirmed, runs without a shell, blocks privilege-escalation and raw disk/power utilities, and should still be disabled or replaced by an allowlist for third-party users.
- Plugins run inside the trusted Node process. Only install reviewed code. For multi-tenant service, move tool execution into per-user sandboxed workers.
- The extraction browser uses a fresh isolated profile. Visible UI fallback can use an already signed-in desktop browser. For entertainment services it may select the highlighted/recent profile or the first visible non-Kids profile; it still stops immediately at login, PIN, parental controls, CAPTCHA, MFA, or payment.
- SQLite is local and not end-to-end encrypted. Protect the macOS account and disk with FileVault; rotate/delete history according to policy.

## Legal and policy caveats

- The app announces that it is an automated assistant. It does not enable audio recording by default, but it does store transcripts.
- Recording, transcription, biometric voice processing, and automated-call laws vary. Some jurisdictions require every participant's consent. Obtain jurisdiction-specific legal advice and add an explicit consent gate before enabling recording or serving third parties.
- Email invitations and SMS are external communications. Respect anti-spam rules, Google API policies, Twilio acceptable-use rules, and recipient consent.
- Do not use this system for emergency calling, safety-critical control, financial transfers, medical decisions, or secrets without purpose-built controls and human review.

## Platform limitations

- iMessage has no general supported server API. AppleScript/UI scripting is fragile, requires a logged-in GUI session, and may break with macOS updates; therefore it is not enabled as a default notification channel.
- When the computer is offline, asleep, powered down, or the tunnel/service has stopped, calls cannot reach the agent.
- A locked Mac can run file/API tasks, but UI automation may fail or target the wrong window. LaunchAgents run only while the user is logged in.
- A phone call cannot wake a Mac whose local service and network are suspended. Reliable wake-from-sleep requires separately configured Wake-on-LAN or Apple-supported wake behavior and another always-online device; DialDo does not pretend otherwise.
- Browser and app layouts, selectors, modal windows, CAPTCHAs, MFA prompts, consent dialogs, downloads, and rate limits can cause automation failures. “General computer control” is broad but not universal or suitable for unattended irreversible work.
- After DialDo speaks a completed, failed, cancelled, or denied outcome, it ends the Twilio session immediately. A dropped network connection can still prevent the final sentence from being heard, but the call-duration limit remains as a backstop.
- API quotas depend on account tier. Add retry/backoff and provider alerts before high-volume deployment.
