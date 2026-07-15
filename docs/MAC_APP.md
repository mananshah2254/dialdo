# CallPilot for macOS

The Mac app is the recommended installation for end users. Computer control must execute on the user's own Mac, so a web-only product cannot replace the local agent. A hosted web control plane can be added later for account and fleet administration without moving file or UI execution off-device.

## Install

CallPilot has separate installers for Apple Silicon and Intel Macs running macOS 12 or newer. Use the matching installer; the architecture-specific Apple Silicon build avoids macOS warnings about Intel helper components.

1. On an Apple Silicon Mac, open `CallPilot-0.1.0-arm64.dmg`; on an older Intel Mac, open `CallPilot-0.1.0-x64.dmg`. Drag CallPilot to Applications.
2. For an unsigned development build, Control-click CallPilot in Finder, choose **Open**, then confirm. Do not instruct users to disable Gatekeeper globally.
3. Complete the one-minute activation form: enter the owner-issued access code, the phone number allowed to call, and a 4–12 digit voice PIN. CallPilot automatically uses the managed gateway, derives the preferred area code, assigns the Mac owner's name and home folder, selects the low-cost model, enables SMS completion notifications and launch at login, enrolls the Mac, and safely reuses or purchases one dedicated number. Twilio, OpenAI, Cloudflare, service-address, model, workspace, and notification fields are not shown to the installer.
   - During activation, macOS may ask for the Mac login password so CallPilot can protect its random installation credential in Keychain. Enter the normal Mac login password and choose **Always Allow**. Onboarding writes the protected settings once, so a stable signed release should require only this one approval.
   - Ad-hoc development builds do not have a stable Apple signing identity. macOS can therefore ask again after each rebuild because it cannot prove the replacement app is the same publisher. This cannot be bypassed securely in application code; Developer ID signing and notarization are the production fix.
4. In **System Settings → Privacy & Security**, grant CallPilot only the permissions needed for the enabled tools:
   - Accessibility for keyboard, mouse, app, brightness, and volume control.
   - App Management so CallPilot can open and manage supported applications during an approved task.
   - Automation when macOS asks to control Finder, browsers, Mail, or other apps. The onboarding button sends a harmless Finder request first so CallPilot appears in this pane.
   - Screen Recording for screenshot-guided tasks and render checks.
   - Full Disk Access only when the selected workflow must reach protected folders. Prefer a normal workspace without it.
5. Finish setup. CallPilot restarts and remains in the menu bar. Launch at Login is enabled automatically so remote calls work after the next login.

The Mac must be powered on, awake, connected to the internet, and logged into the correct macOS user. A locked screen permits some file and background actions but blocks many visual tasks. FileVault prevents all execution until the Mac has been unlocked after a restart.

## Onboard another user

Open **Users & numbers → Onboard user**. The local administrator supplies the person's name, exact approved calling number, spoken PIN, workspace on this Mac, preferred US area code, model, and notification destination. One final action then:

1. checks the shared Twilio account for an unused voice-capable number in that area code;
2. reuses it when possible, avoiding another purchase;
3. otherwise buys the first available voice/SMS number after explicit charge acknowledgment;
4. points its incoming voice webhook at CallPilot; and
5. stores the enabled profile with a hashed PIN and isolated workspace.

Provisioning is serialized so two clicks cannot race for one number. Each submission has an idempotency identifier, so retrying after a lost response returns the completed profile instead of buying another number. If the local profile cannot be stored after a new purchase, CallPilot attempts to release that just-purchased number.

Computer permissions are granted once to the CallPilot app on each Mac, not separately per profile. Accessibility uses Apple's native trust request, and Screen Recording performs a minimal capture preflight so macOS registers CallPilot before showing the Settings pane. Apple still requires a person physically at that Mac to approve these permissions and the app may need to restart afterward. App Management is not a general app-control permission—it protects updating or deleting installed app bundles—so normal CallPilot setup uses Accessibility and Automation instead. For truly separate users controlling their own computers, install CallPilot on each Mac and run the owner setup there; do not point multiple remote computers at one local agent instance.

## Shared service and self-hosted mode

For distribution, use managed mode. Every Mac connects outbound to the one shared gateway hostname, and the dialed number selects the correct device. Provider keys never enter the DMG or the friend's Mac. See [Managed multi-Mac service](MANAGED_SERVICE.md).

The advanced self-hosted mode remains available for an owner who wants one Mac to receive Twilio directly:

Use one Twilio voice number per user. Point each number's incoming voice webhook to:

```text
https://YOUR-STABLE-HOSTNAME/twilio/voice
```

The Cloudflare Tunnel hostname must forward to `http://localhost:8787`. Paste the tunnel token into the setup assistant; CallPilot supplies it to the bundled `cloudflared` process through its environment, writes local logs with owner-only permissions, and restarts the tunnel if it exits.

Do not copy shared provider credentials to customer Macs. Managed mode keeps them on the authenticated gateway and rate-limits the narrow proxy operations. Shared accounts still create a common spending and abuse boundary, so use provider alerts, geographic restrictions, and per-user budgets before public enrollment.

An existing legacy `com.callpilot.agent` LaunchAgent may already own port 8787. CallPilot checks for that exact service, stops it with `launchctl`, waits for the port, and retries. A different process is left untouched and produces a startup error instead. The legacy `com.callpilot.tunnel` may remain active during migration; do not run it together with CallPilot's token-managed tunnel permanently.

## Build locally

Building requires Node.js 22.12 or newer. End users installing the DMG do not need Node.js.

```bash
npm install
npm run check
npm run pack:mac
npm run dist:mac
```

`pack:mac` creates `release/mac-arm64/CallPilot.app`. `dist:mac` creates the DMG. The build downloads the pinned Cloudflare Tunnel binary, verifies its SHA-256 digest, and packages it as an app resource.

## Sign and notarize for other users

For public distribution, use an Apple Developer Program account and a **Developer ID Application** certificate. Supply electron-builder's Apple notarization credentials in the build environment (App Store Connect API key, key ID, and issuer ID), then run `npm run dist:mac`. Never put signing credentials in `.env`, source control, or the application bundle.

Before release, verify the artifact:

```bash
hdiutil verify release/CallPilot-0.1.0-arm64.dmg
codesign --verify --deep --strict --verbose=2 release/mac-arm64/CallPilot.app
spctl --assess --type execute --verbose=2 release/mac-arm64/CallPilot.app
```

An ad-hoc or unsigned development build is appropriate only for local testing. It will trigger Gatekeeper and cannot provide a polished installation experience for external users.

## Operational boundaries

- Phone audio and transcripts may contain mistakes. CallPilot requests one explicit confirmation of the overall task before its first side effect, then runs the approved substeps without repeated prompts. Keep high-impact requests precise because that one approval covers the described chain.
- Call recording and transcription laws vary by jurisdiction. Configure disclosure and consent for every location in which calls may originate or be received.
- Browser and UI automation can fail after layout changes, sign-outs, unexpected modal windows, CAPTCHAs, permission prompts, or network errors. CallPilot inspects app state first, bounds repeated actions, and independently checks visible completion, but it still stops instead of guessing at credentials, payments, and ambiguous destructive actions.
- Ordinary Netflix-style profile selection is treated as a reversible default: CallPilot uses the highlighted/recent profile or first visible non-Kids profile and continues. It never guesses credentials, profile PINs, parental controls, or payment decisions.
- iMessage has no general-purpose supported server API. Use SMS or email for dependable completion notifications; AppleScript-based Messages automation is local, permission-dependent, and unsuitable as the only channel.
- Provider rate limits, number availability, Twilio country rules, Cloudflare availability, and OpenAI model pricing can change. Review the operations and cost documents before each release.
- Full computer control is inherently high risk. Keep caller allowlists exact, use unique PINs, protect the Twilio account with MFA, keep macOS updated, review plugins, and audit completed actions.
