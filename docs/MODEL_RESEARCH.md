# DialDo model and cost research

Checked September 8, 2026. USD; planning scenarios, not measurements of production users or a profit guarantee.

## Recommendation

Routine requests use **GPT-5.6 Terra**; complex computer-use requests, visual control, verification, and recovery use **GPT-6 Astra** end-to-end. Normal call turns use **GPT-Transcribe**; short PIN/approval turns use the independently configurable fast transcriber. Check runtime settings before treating source defaults as production telemetry.

Keep Terra for routine low-latency work and use Astra only when the request is multi-step, visual, or needs recovery. Luna remains an optional economy preference for simple requests. These are documented capability assessments, not measured DialDo outcomes. [Model catalog](https://developers.openai.com/api/docs/models), [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), [Astra](https://developers.openai.com/api/docs/guides/latest-model), [transcription migration guide](https://developers.openai.com/cookbook/examples/migrating_from_whisper_to_gpt_transcribe).

Original GPT-4 is older, text-only and has an 8,192-token context: it is not a sensible upgrade for screenshot-guided control. GPT-4.1 is a different model with image input and custom tools. [GPT-4](https://developers.openai.com/api/docs/models/gpt-4), [GPT-4.1](https://developers.openai.com/api/docs/models/gpt-4.1).

## Action-model API cost per user/month

Monthly totals include all calls and billable tool/screenshot input and output/reasoning tokens. Individual requests stay within short-context pricing. No cache discounts, cache-write charges, Fast mode, audio or hosted-tool fees are included.

| Model | Input / output per 1M tokens | Light: 0.3M / 0.05M | Mixed: 1M / 0.15M | Heavy: 5M / 0.5M |
| --- | ---: | ---: | ---: | ---: |
| Original GPT-4 | $30 / $60 | $12.00 | $39.00 | $180.00 |
| GPT-4.1 | $2 / $8 | $1.00 | $3.20 | $14.00 |
| GPT-5.6 Luna | $0.20 / $1.20 | $0.12 | $0.38 | $1.60 |
| GPT-5.6 Terra | $2 / $12 | $1.20 | $3.80 | $16.00 |
| GPT-5.6 Sol | $4 / $20 | $2.20 | $7.00 | $30.00 |
| GPT-6 Astra | $10 / $50 | $5.50 | $17.50 | $75.00 |

Formula: input tokens / 1M × input rate + output tokens / 1M × output rate. Equal tokens isolate pricing, not task success: models may use different step counts and reasoning. Sol pricing is promotional through at least November 21, 2026. [OpenAI pricing](https://developers.openai.com/api/docs/pricing).

## Other costs and margin

- 60 inbound minutes: US local number $1.15 + calls $0.51 + Media Streams $0.264 = **$1.924/user** before fees. [Twilio Voice](https://www.twilio.com/en-us/voice/pricing/us).
- GPT-Transcribe: about $0.27 for 60 minutes at $0.0045/minute. TTS-1: $0.225 for an illustrative 15,000 characters. The fast approval path remains configurable because the new model has no legacy log-probability field. [Pricing](https://developers.openai.com/api/docs/pricing), [transcription migration guide](https://developers.openai.com/cookbook/examples/migrating_from_whisper_to_gpt_transcribe).
- 50 one-segment US SMS messages: starting at $0.415 plus carrier/registration fees. Long SMS, MMS and international destinations differ. [Twilio SMS](https://www.twilio.com/en-us/sms/pricing/us).
- $9.99 domestic-card subscription: approximately $0.59 processing + $0.07 pay-as-you-go Billing fees. [Stripe Payments](https://stripe.com/pricing), [Stripe Billing](https://stripe.com/billing/pricing).

With these assumptions, Terra service costs approximately **$4.78 light / $7.38 mixed / $19.58 heavy per user**, plus hosting, carrier fees, taxes, hosted search, retries, refunds and support. These are not upper bounds. With N users and H dollars shared monthly hosting, add H/N per user. At H=$10 (illustrative, not a Railway quote), light usage totals approximately $14.78 for 1 user, $57.84 for 10 and $488.40 for 100.

## Keeping $9.99 viable

Existing allowances are 60 call minutes, 1,000 AI requests, 50 notifications, and a server-enforced **$3 monthly AI budget** per account. The gateway estimates a request before forwarding it, reserves that estimate for concurrent calls, records returned token/audio spend, and pauses new AI work at the cap; phone, hosting, and Stripe fees remain separate.

Prefer local files/APIs and semantic browser tools; use screenshots when necessary. Stop calls promptly and keep speech concise. Benchmark PDF summaries, browser downloads, attachments and recovery for actual success, latency and total spend. A stronger model cannot repair missing tools or permissions by itself.

Preserve task-scoped authorization, cancellation, outcome verification and protection against instructions embedded in pages/documents. [Computer-use safety guidance](https://developers.openai.com/api/docs/guides/tools-computer-use#run-safely).
