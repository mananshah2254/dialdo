# Architecture

## Managed multi-Mac deployment

```text
PSTN caller → personal Twilio number → shared control plane hostname
                                             │ number → device route
                                             │ shared OpenAI/Twilio credentials
                                             ▼
                                  outbound authenticated device WSS
                                             │
                                             ▼
                                    DialDo on the user's Mac
                               orchestrator → plugins → local computer
```

This is the distribution architecture. One public gateway owns the hostname and multiplexes calls by an opaque call ID to the Mac bound to the dialed number. Provider secrets remain on the gateway. Device tokens are random, stored encrypted by macOS, and accepted only for the limited AI, SMS, artifact, status, and relay endpoints. See `docs/MANAGED_SERVICE.md`.

## Self-hosted single-Mac deployment

```text
PSTN caller
  │
  ▼
Personal Twilio number ─ signed webhook ─► /twilio/voice
  │                                  │
  ├─ ConversationRelay ─────────────► /voice-stream
  │                                  or
  └─ bidirectional PCMU stream ─────► /media-stream
                                         │
                    adaptive VAD + contextual STT + TTS
                                         │
                                         ▼
                            number → UserProfile
                     workspace / model / OAuth / notifier
                                         │
                                  Orchestrator
                           allowlist → PIN → plan
                                         │
                               risk/confirmation gate
                                         │
         ┌───────────────┬───────────────┼──────────────┬────────────────┐
         ▼               ▼               ▼              ▼                ▼
 files/documents   macOS/Chrome    Gmail/SMS/Calendar  plugins     visual fallback
         │               │               │              │                │
         └───────────────┴───────────────┼──────────────┴────────────────┘
                                         │
                    strategy + goal criteria + evidence ledger
        (one task approval, recovery model, twelve-action limit)
                                 ▼
                      SQLite audit + notification
```

The self-hosted public tunnel exposes phone webhooks, WebSockets, and unguessable one-hour image artifacts used only for requested MMS screenshots. The dashboard and simulator remain loopback-only. Managed mode replaces the per-Mac tunnel with an authenticated outbound device relay; it never exposes a remote shell and does not pretend an offline device is reachable.

The plugin boundary is `ToolDefinition`: JSON schema, description, risk classification, and an async executor. The orchestrator owns confirmation and audit policy, so tools cannot opt themselves out of those checks. The first side effect pauses for one spoken approval of the full task objective; later side effects in that same bounded plan inherit the approval, and completion produces one short outcome confirmation.

For a new free-form request, the planner is forced to define an objective, an adaptable ordered strategy, observable success criteria, safe assumptions, and one first action. After each result it must use the structured `advance_goal` contract to assess every criterion from evidence, then either finish or choose exactly one next action. The orchestrator preserves the immutable caller request, required terminal outcomes, file and target evidence, assessments, and full action ledger across the chain. A separate engine-owned audit rejects completion when, for example, WhatsApp merely opened but no sent attachment was verified.

Deterministic semantic tools remain the primary path because they are faster, cheaper, and less sensitive to UI changes. Terra is the routine planner; complex requests are routed to Astra, which remains the task owner through screen actions, verification, and recovery. Live planning uses low reasoning, Astra recovery uses medium reasoning, and independent visual verification uses low reasoning because Astra has no no-reasoning mode. Luna remains an economy option for straightforward requests. A duplicate proposal or unsupported completion claim is sent back for one distinct recovery instead of being executed or accepted; three distinct failures or twelve executed actions end the run. Side-effecting workflows share one local Mac control lease, preventing concurrent calls or user profiles from interleaving computer changes while a chain is active.

Terminal task states are also terminal call states. ConversationRelay sends Twilio's explicit `end` event and hands the final sentence to its action callback; bidirectional Media Streams wait for the final playback marker, close the stream, and continue directly to `<Hangup>`. Managed Macs forward a bounded `call_end` envelope through the authenticated device relay so the gateway closes the corresponding Twilio stream only.

Screenshot-guided control uses `OPENAI_COMPUTER_MODEL` only when the task depends on an unfamiliar visible interface. It can open the named app, uses a higher-detail resized screenshot for coordinate selection, and requires a separate completion-verification pass before success. Complex requests are routed to `gpt-6-astra` and remain on that model through execution, verification, and recovery; routine requests use the cheaper Terra model. Screenshots are removed from the local temporary directory when the tool exits.

For Twilio Media Streams, the local turn detector maintains an adaptive noise floor and a 360 ms pre-roll ring, requires sustained speech to open a turn, and uses a longer silence window so compound commands are not split at a brief pause. Full commands, PINs, and confirmation replies use the accuracy-first transcription model. Cloud transcription receives the previous caller command as bounded context plus product/file vocabulary. Token confidence and explicit hallucination filters reject prompt leakage and common silence completions before orchestration. Only duration, amplitude, confidence, model, and rejection reason are logged; raw audio and transcript text are not added to application logs.
