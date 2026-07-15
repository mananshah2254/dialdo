# Cost model

Research date: July 14, 2026. USD, US local numbers, excluding taxes, regulatory fees, carrier surcharges, and human maintenance.

## Customer price and margin guardrails

DialDo Personal is **free through August 15, 2026**, then **$4.99/month per Mac and dedicated number**. No card is required during the launch period; customers can optionally add one early, with billing beginning after the free cutoff. The included fair-use limits are 60 call minutes, 1,000 managed AI requests, and 50 SMS/MMS notifications per calendar month.

At Stripe's standard US online-card rate of 2.9% + $0.30, a successful $4.99 domestic-card charge has an estimated $0.44 processing fee and leaves about $4.55 before refunds, taxes, disputes, carrier, AI, speech, hosting, and support. Under the Luna-only floor below, estimated service cost is roughly $2.52/user/month, leaving about $2.03 gross contribution. Terra/Sol recovery, visual UI work, cloud speech, SMS, and hosted search can raise that materially, so the $4.99 plan needs measured fair-use limits rather than an unlimited promise.

| Paying users | Subscription revenue | Approx. Stripe fees | Low-cost service estimate | Approx. gross contribution* |
|---:|---:|---:|---:|---:|
| 1 | $4.99 | $0.44 | $2.52 | $2.03 |
| 10 | $49.90 | $4.45 | $25.20 | $20.25 |
| 100 | $499.00 | $44.47 | $252.00 | $202.53 |

\*Before taxes, refunds, disputes, support, maintenance, Railway overages, and unusual high-cost automation.

## Assumptions per user per month

- One computer owner and one dedicated number
- 60 inbound call minutes
- 100 agent requests
- 300,000 LLM input tokens and 50,000 output tokens
- Email notifications by Gmail, not SMS
- Existing computer and internet connection

## Selected low-cost production path

| Component | Unit price | Monthly/user |
|---|---:|---:|
| Twilio US local number | $1.15/month | $1.15 |
| Inbound voice | $0.0085/minute × 60 | $0.51 |
| Bidirectional Media Streams | $0.0044/minute × 60 | $0.26 |
| GPT-5.6 Luna floor | $1.00/M input + $6.00/M output | $0.60 |
| Local whisper.cpp + Piper | Open source/local compute | $0.00 API |
| SQLite, Google APIs, local Chrome, Cloudflare Tunnel | Free tiers/local | $0.00 |
| **Total** | | **about $2.52/user/month before Terra/Sol or cloud speech** |

## OpenAI API cost by itself

The agent makes one Responses API call to define the goal and first action, then one call after each semantic tool result to evaluate completion or choose a distinct next action. Simple requests therefore normally use two reasoning calls; multi-step requests use more. The implementation records returned input/output tokens on each task and estimates spend using the selected user's model. Under the aggregate token assumption above (100 requests, 300,000 input tokens, 50,000 output tokens per user/month):

| Model | Input / output per 1M tokens | Per request | 1 user | 10 users | 100 users |
|---|---:|---:|---:|---:|---:|
| **GPT-5.6 Luna (quick default)** | **$1.00 / $6.00** | **$0.006** | **$0.60** | **$6.00** | **$60.00** |
| GPT-5.6 Terra (complex/visual) | $2.50 / $15.00 | $0.015 | $1.50 | $15.00 | $150.00 |
| GPT-5.6 Sol (recovery only) | $5.00 / $30.00 | $0.030 | $3.00 | $30.00 | $300.00 |

These are reasoning/tool-routing costs only. Local whisper.cpp and Piper add no OpenAI API charge. The accuracy-first default is `gpt-4o-transcribe`; OpenAI currently lists its audio/text token rates at twice the corresponding `gpt-4o-mini-transcribe` rates. TTS-1 is billed separately. Actual speech cost varies with captured speech, output length, retries, and current provider pricing; use OpenAI's usage dashboard rather than treating the estimates below as an invoice. Choose the mini transcription model only when lower cost matters more than phone-line accuracy.

Current web research adds the provider's web-search tool charge plus model tokens. Screenshot-guided UI fallback uses GPT-5.6 Terra image input at high detail for each coordinate-selection step and a low-detail independent verification pass before claiming success, so it can cost materially more than semantic actions and has no honest fixed per-task estimate without the screenshot dimensions and step count. The implementation caps it at 12 visual steps, resizes screenshots to 1152 pixels, and uses it only when semantic tools cannot do the job. Review actual API usage before enabling it broadly.

Cloud OpenAI speech raises the Luna-floor practical total to roughly $2.97–$3.47/user/month depending on how much the agent talks. Terra/Sol and visual work are additional. Twilio ConversationRelay replaces the custom speech pipeline but adds $0.07/minute and exceeds the subscription price at the stated 60-minute workload.

| Users | Local speech | Cloud speech estimate | ConversationRelay |
|---:|---:|---:|---:|
| 1 | $2.52 | $2.97–$3.47 | >$6 |
| 10 | $25.20 | $29.70–$34.70 | >$60 |
| 100 | $252 | $297–$347 | >$600 |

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
- Use GPT-5.6 Luna for quick plans, Terra only for chained/visual work, and Sol only for failed or rejected-completion recovery.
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
