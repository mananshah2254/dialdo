# DialDo for macOS

## Upgrading from the previous product name

The first DialDo launch detects the previous Application Support folder, copies its encrypted settings and history, migrates the SQLite database, and duplicates the existing Electron safe-storage credential under the DialDo Keychain identity. The assigned phone number, device token, workflows, and audit history therefore remain attached to the same Mac. macOS may ask once for permission to read the previous Keychain item; choose **Always Allow**. Because DialDo has its own bundle identity, macOS can require Accessibility, Automation, and Screen Recording to be approved again. DialDo keeps the previous files as a rollback copy and never prints or writes the Keychain secret in plaintext.

The Mac app is the recommended installation for end users. Computer control must execute on the user's own Mac, so a web-only product cannot replace the local agent. A hosted web control plane can be added later for account and fleet administration without moving file or UI execution off-device.

## Install

The public installer supports Apple Silicon Macs running macOS 12 or newer. The architecture-specific build avoids macOS warnings about Intel helper components.

1. Download the latest `DialDo-<version>.dmg` from the public release page. Open it and drag DialDo to Applications.
2. For an unsigned development build, Control-click DialDo in Finder, choose **Open**, then confirm. Do not instruct users to disable Gatekeeper globally.
3. Complete guided activation: sign in with Google, subscribe to DialDo Personal for $9.99/month, wait for payment verification, then enter the phone number allowed to call and choose a 4–12 digit voice PIN. DialDo requests only `openid`, email, and profile during account creation; Gmail, Calendar, and Drive remain separate optional integrations. Once the gateway verifies an active subscription, the app derives the preferred area code, uses the Mac owner's home folder, enables SMS completion notifications and launch at login, pairs the Mac, and safely reuses or purchases one dedicated number. Twilio, OpenAI, Cloudflare, service-address, model, workspace, and notification fields are not shown to the installer.
   - The Google account owns the DialDo subscription and personal number. Reinstalling on a replacement Mac with the same account moves that number and entitlement to the replacement and disables the previous Mac session. DialDo Personal includes one active Mac and one number per account.
   - The gateway checks the Google account's active paid subscription immediately before assigning or purchasing a Twilio number. Unpaid or expired subscriptions cannot claim a number.
   - During activation, macOS may ask for the Mac login password so DialDo can protect its random installation credential in Keychain. Enter the normal Mac login password and choose **Always Allow**. Onboarding writes the protected settings once, so a stable signed release should require only this one approval.
   - Ad-hoc development builds do not have a stable Apple signing identity. macOS can therefore ask again after each rebuild because it cannot prove the replacement app is the same publisher. This cannot be bypassed securely in application code; Developer ID signing and notarization are the production fix.
4. In **System Settings → Privacy & Security**, grant DialDo only the permissions needed for the enabled tools:
   - Accessibility for keyboard, mouse, app, brightness, and volume control.
   - App Management only when an approved task installs, updates, or removes an application bundle. Ordinary opening and control use Accessibility and Automation instead.
   - Automation when macOS asks to control Finder, browsers, Mail, or other apps. The onboarding button sends a harmless Finder request first so DialDo appears in this pane.
   - Screen Recording for screenshot-guided tasks and render checks.
   - Full Disk Access only when the selected workflow must reach protected folders. Prefer a normal workspace without it.
5. Finish setup. DialDo restarts and remains in the menu bar. Launch at Login is enabled automatically so remote calls work after the next login.

The Mac must be powered on, awake, connected to the internet, and logged into the correct macOS user. A locked screen permits some file and background actions but blocks many visual tasks. FileVault prevents all execution until the Mac has been unlocked after a restart.

## Advanced local profile setup

The public managed plan provides one active Mac and one personal number per Google account. The **Users & numbers → Onboard user** form is for advanced self-hosted installations with the owner's own Twilio credentials; it does not add a second number to a paid managed account. The local administrator supplies the person's name, exact approved calling number, spoken PIN, workspace on this Mac, preferred US area code, model, and notification destination. One final action then:

1. checks the shared Twilio account for an unused voice-capable number in that area code;
2. reuses it when possible, avoiding another purchase;
3. otherwise buys the first available voice/SMS number after explicit charge acknowledgment;
4. points its incoming voice webhook at DialDo; and
5. stores the enabled profile with a hashed PIN and isolated workspace.

Provisioning is serialized so two clicks cannot race for one number. Each submission has an idempotency identifier, so retrying after a lost response returns the completed profile instead of buying another number. If the local profile cannot be stored after a new purchase, DialDo attempts to release that just-purchased number.

Computer permissions are granted once to the DialDo app on each Mac, not separately per profile. Accessibility uses Apple's native trust request, and Screen Recording performs a minimal capture preflight so macOS registers DialDo before showing the Settings pane. Apple still requires a person physically at that Mac to approve these permissions and the app may need to restart afterward. App Management is not a general app-control permission—it protects updating or deleting installed app bundles—so normal DialDo setup uses Accessibility and Automation instead. For truly separate users controlling their own computers, install DialDo on each Mac and run the owner setup there; do not point multiple remote computers at one local agent instance.

## Shared service and self-hosted mode

For distribution, use managed mode. Every Mac connects outbound to the one shared gateway hostname, and the dialed number selects the correct device. Provider keys never enter the DMG or the friend's Mac. See [Managed multi-Mac service](MANAGED_SERVICE.md).

The advanced self-hosted mode remains available for an owner who wants one Mac to receive Twilio directly:

Use one Twilio voice number per user. Point each number's incoming voice webhook to:

```text
https://YOUR-STABLE-HOSTNAME/twilio/voice
```

The Cloudflare Tunnel hostname must forward to `http://localhost:8787`. Paste the tunnel token into the setup assistant; DialDo supplies it to the bundled `cloudflared` process through its environment, writes local logs with owner-only permissions, and restarts the tunnel if it exits.

Do not copy shared provider credentials to customer Macs. Managed mode keeps them on the authenticated gateway and rate-limits the narrow proxy operations. Shared accounts still create a common spending and abuse boundary, so maintain provider alerts, geographic restrictions, and per-user budgets for every enrollment.

An existing legacy `com.callpilot.agent` LaunchAgent may already own port 8787. DialDo checks for that exact service, stops it with `launchctl`, waits for the port, and retries. A different process is left untouched and produces a startup error instead. The legacy `com.callpilot.tunnel` may remain active during migration; do not run it together with DialDo's token-managed tunnel permanently.

## Build locally

Building requires Node.js 22.12 or newer. End users installing the DMG do not need Node.js.

```bash
npm install
npm run check
npm run pack:mac
npm run dist:mac
```

`pack:mac` creates `release/mac-arm64/DialDo.app`. `dist:mac` creates the DMG. The build downloads the pinned Cloudflare Tunnel binary, verifies its SHA-256 digest, and packages it as an app resource.

## Sign and notarize for other users

For public distribution, use an Apple Developer Program account and a **Developer ID Application** certificate. Supply electron-builder's Apple notarization credentials in the build environment (App Store Connect API key, key ID, and issuer ID), then run `npm run dist:mac`. Never put signing credentials in `.env`, source control, or the application bundle.

Before release, verify the artifact:

```bash
hdiutil verify release/DialDo-<version>.dmg
codesign --verify --deep --strict --verbose=2 release/mac-arm64/DialDo.app
spctl --assess --type execute --verbose=2 release/mac-arm64/DialDo.app
```

An ad-hoc or unsigned development build is appropriate only for local testing. It will trigger Gatekeeper and cannot provide a polished installation experience for external users.

## Operational boundaries

- Phone audio and transcripts may contain mistakes. DialDo requests one explicit confirmation of the overall task before its first side effect, then runs the approved substeps without repeated prompts. Keep high-impact requests precise because that one approval covers the described chain.
- Call recording and transcription laws vary by jurisdiction. Configure disclosure and consent for every location in which calls may originate or be received.
- Browser and UI automation can fail after layout changes, sign-outs, unexpected modal windows, CAPTCHAs, permission prompts, or network errors. DialDo inspects app state first, bounds repeated actions, and independently checks visible completion, but it still stops instead of guessing at credentials, payments, and ambiguous destructive actions.
- Ordinary Netflix-style profile selection is treated as a reversible default: DialDo uses the highlighted/recent profile or first visible non-Kids profile and continues. It never guesses credentials, profile PINs, parental controls, or payment decisions.
- iMessage has no general-purpose supported server API. Use SMS or email for dependable completion notifications; AppleScript-based Messages automation is local, permission-dependent, and unsuitable as the only channel.
- Provider rate limits, number availability, Twilio country rules, Cloudflare availability, and OpenAI model pricing can change. Review the operations and cost documents before each release.
- Full computer control is inherently high risk. Keep caller allowlists exact, use unique PINs, protect the Twilio account with MFA, keep macOS updated, review plugins, and audit completed actions.
