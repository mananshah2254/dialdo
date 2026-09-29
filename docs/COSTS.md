# Cost model

> Historical July 2026 cost estimates below are illustrative, not current provider quotes or a margin guarantee. The current managed plan is $9.99/month with no free trial. Use [September model research](MODEL_RESEARCH.md) and [service checks](PUBLIC_PAID_ROLLOUT.md) for the current model routing and signup flow.

Research updated: July 29, 2026. USD, US local numbers, excluding taxes, regulatory fees, carrier surcharges, and human maintenance.

## Customer price and margin guardrails

DialDo Personal is **$9.99/month per account**, including one active Mac and one dedicated number. Payment is required before a number is assigned; there is no free trial. The default monthly allowances are 60 call minutes, 1,000 managed AI requests, and 50 SMS/MMS notifications, subject to the server-side AI budget. The estimates in this document were prepared before the current Astra routing and should not be used as current profit forecasts.

At Stripe's standard US online-card rate of 2.9% + $0.30, a successful $9.99 domestic-card charge has an estimated $0.59 processing fee. Under the Terra reasoning and local-speech floor below, estimated service cost is roughly $3.42/user/month, leaving about $5.98 gross contribution before refunds, taxes, disputes, support, maintenance, and usage above the assumptions. Cloud speech, screenshot-heavy control, SMS, and hosted search can raise cost materially, so the plan uses measured fair-use limits rather than an unlimited promise.

| Paying users | Subscription revenue | Approx. Stripe fees | Low-cost service estimate | Approx. gross contribution* |
|---:|---:|---:|---:|---:|
| 1 | $9.99 | $0.59 | $3.42 | $5.98 |
| 10 | $99.90 | $5.90 | $34.20 | $59.80 |
| 100 | $999.00 | $58.97 | $342.00 | $598.03 |

\*Before taxes, refunds, disputes, support, maintenance, Railway overages, and unusual high-cost automation.

## Assumptions per user per month

- One computer owner and one dedicated number
- 60 inbound call minutes
- 100 agent requests
- 300,000 LLM input tokens and 50,000 output tokens
- Email notifications by Gmail, not SMS
- Existing computer and internet connection

## Historical low-cost baseline

| Component | Unit price | Monthly/user |
|---|---:|---:|
| Twilio US local number | $1.15/month | $1.15 |
| Inbound voice | $0.0085/minute × 60 | $0.51 |
| Bidirectional Media Streams | $0.0044/minute × 60 | $0.26 |
| GPT-5.6 Terra | $2.00/M input + $12.00/M output | $1.20 |
| Local whisper.cpp + Piper | Open source/local compute | $0.00 API |
| SQLite, Google APIs, local Chrome, Cloudflare Tunnel | Free tiers/local | $0.00 |
| **Total** | | **about $3.42/user/month before cloud speech or unusually heavy visual work** |

## OpenAI API cost by itself

The agent makes one Responses API call to define the goal and first action, then one call after each semantic tool result to evaluate completion or choose a distinct next action. Simple requests therefore normally use two reasoning calls; multi-step requests use more. The implementation records returned input/output tokens on each task and estimates spend using the selected user's model. Under the aggregate token assumption above (100 requests, 300,000 input tokens, 50,000 output tokens per user/month):

| Model | Input / output per 1M tokens | Per request | 1 user | 10 users | 100 users |
|---|---:|---:|---:|---:|---:|
| **GPT-5.6 Terra (routine default)** | **$2.00 / $12.00** | **$0.0120** | **$1.20** | **$12.00** | **$120.00** |
| GPT-5.6 Luna (economy option) | $1.00 / $6.00 | $0.0060 | $0.60 | $6.00 | $60.00 |
| GPT-5.6 Sol (not selected) | $5.00 / $30.00 | $0.0300 | $3.00 | $30.00 | $300.00 |

These are reasoning/tool-routing costs only. DialDo uses Terra for routine planning, and routes complex multi-step or visual work to Astra through execution and recovery. Luna remains available for straightforward, lower-cost usage. Local whisper.cpp and Piper add no OpenAI API charge. Cloud calls use GPT-Transcribe for normal commands and the fast configured model for short PIN/approval turns. TTS-1 is billed separately. Actual speech cost varies with captured speech, output length, retries, and current provider pricing; use OpenAI's usage dashboard rather than treating the estimates below as an invoice.

Current web research adds the provider's web-search tool charge plus model tokens. Screenshot-guided UI fallback uses GPT-6 Astra image input at high detail for each coordinate-selection step and an independent verification pass before claiming success, so it can cost materially more than semantic actions and has no honest fixed per-task estimate without the screenshot dimensions and step count. The implementation caps it at 12 visual steps, resizes screenshots to 1152 pixels, and uses it only when semantic tools cannot do the job. Review actual API usage before enabling it broadly.

Cloud OpenAI accuracy-first transcription and TTS raise the Terra-floor practical total to roughly $3.87–$4.37/user/month depending on how much the caller and agent talk. Screenshot-heavy visual work is additional. Twilio ConversationRelay replaces the custom speech pipeline but adds $0.07/minute and exceeds the subscription price at the stated 60-minute workload.

| Users | Local speech | Cloud speech estimate | ConversationRelay |
|---:|---:|---:|---:|
| 1 | $3.42 | $3.87–$4.37 | >$7 |
| 10 | $34.20 | $38.70–$43.70 | >$70 |
| 100 | $342 | $387–$437 | >$700 |

The earlier SignalWire floor of about $1.20/user is a carrier-cost comparison, not the selected end-to-end path: its published number and inbound rates are lower, but its documented cXML stream path does not establish the same drop-in bidirectional audio contract used by this MVP. Add a tested SignalWire Realtime adapter before relying on that figure.

## One-time setup

- Software: $0.
- Twilio trial/deposit: provider-dependent; budget $5–$20 of prepaid credit.
- Stable domain: optional, commonly $10–$20/year. A Cloudflare Tunnel can use an existing domain.
- Local speech: $0 license cost, but model downloads typically consume hundreds of MB to several GB and use CPU/RAM.
- macOS Accessibility/Automation permissions: $0 but require local approval.

## Cost controls

- Default to email notifications; US application-to-person SMS may require registration and carrier fees.
- Keep call recording disabled. This project stores transcripts, not audio.
- Use GPT-5.6 Terra at low reasoning for routine planning; GPT-6 Astra owns complex execution, recovery, and visual verification with low/medium reasoning.
- Cap tool output and transcript context, and use local speech on machines that can sustain it.
- Set provider spend alerts and maximum call duration in the provider console.

## Price sources

- [Stripe standard payments pricing](https://stripe.com/pricing)
- [Stripe hosted Customer Portal](https://docs.stripe.com/customer-management/integrate-customer-portal)
- [Twilio US voice and Media Streams pricing](https://www.twilio.com/en-us/voice/pricing/us)
- [SignalWire voice pricing](https://signalwire.com/pricing/voice)
- [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- [TTS-1 pricing](https://developers.openai.com/api/docs/models/tts-1)
- [OpenAI transcription models](https://developers.openai.com/api/docs/models/gpt-4o-mini-transcribe)
