# Telephony and voice access options

Research date: July 14, 2026. Prices exclude taxes, regulatory fees, STT/TTS, and optional AI inference unless noted. Re-check the provider before committing.

## Recommendation

Ship two access modes:

1. **Browser voice (default/free):** Use the dashboard microphone over HTTPS. There is no phone number or carrier charge. Put the web app behind Tailscale, Cloudflare Access, or another authenticated private route to use it away from home.
2. **Programmable PSTN number (optional):** Use an adapter for callers who must dial from any phone. The included Twilio ConversationRelay adapter is the fastest route to a reliable MVP. Add SignalWire or Bandwidth next for lower steady-state cost.

“Free phone number” has two meanings that should not be confused. Consumer services can offer a $0 number for person-to-person use, while an AI agent needs supported inbound call control plus real-time media or transcription events. The former generally does not provide the latter.

## Options matrix

| Option | Recurring number cost | Programmable live media | Fit |
|---|---:|---|---|
| Browser microphone / WebRTC | $0 | Native browser audio | Best free mode; not reachable by ordinary phone call |
| Google Voice personal | $0 in the US | No supported live media/webhook API | Not suitable as the agent edge |
| TextNow | $0, ad-supported | No supported developer media API | Not suitable as the agent edge |
| Callcentric IP Freedom / SIP URI | $0 | SIP, but no PSTN number | Free for SIP-to-SIP callers only |
| AgentCall free tier | $0 trial tier; advertised limited minutes | Voice/webhooks | Interesting prototype option; young vendor and tight allowance |
| Bandwidth | advertised $0.30/month US local | Bidirectional media streaming | Lowest published number cost; onboarding is more business-oriented |
| SignalWire | $0.50/month US local | SIP, SWML, WebRTC | Strong low-cost candidate and Twilio-like APIs |
| Telnyx | from $1/month local | Call Control, SIP, media streaming | Broad global API and good BYOC path |
| Twilio ConversationRelay | paid number + usage | Managed live STT/TTS WebSocket | Lowest engineering effort; current adapter included |
| Vonage | pay-as-you-go, trial credit | Voice WebSocket | Mature alternative; price depends on region |
| Self-hosted jambonz + SIP carrier | software is open source; carrier still costs | Full SIP/WebRTC/STT/TTS orchestration | Maximum control; too operationally heavy for a single-user MVP |

## Why consumer free numbers are not the default

Google documents a no-charge personal Voice tier and TextNow documents an ad-supported free number. Neither publishes a supported mechanism for an application to answer the call and receive low-latency media/transcript events. Automating their consumer browser or desktop UI would be fragile, violate the security goals, and may violate service terms.

Callcentric's IP Freedom plan is genuinely $0 and supports SIP URI calls, but explicitly does not provide traditional landline/mobile calling. It can be a useful expert-mode adapter for users willing to call a SIP address from a softphone.

## Practical rollout

- **MVP:** browser voice + included Twilio adapter.
- **Cost optimization:** add SignalWire adapter first; its API model is close to Twilio and its published US local number price is low.
- **Higher volume US:** evaluate Bandwidth; the published carrier pricing is compelling, but account approval and messaging compliance can add friction.
- **Global/BYOC:** add Telnyx or jambonz. Jambonz is best treated as an optional gateway, not bundled into the desktop process, because its SBC, media, database, and monitoring stack contradict the low-memory goal.

## Primary sources

- [Google Voice plan comparison](https://support.google.com/voice/answer/16515632)
- [TextNow getting started](https://help.textnow.com/hc/en-us/articles/360043031633-Getting-started-with-TextNow)
- [Callcentric IP Freedom](https://www.callcentric.com/rate/plans/ip_freedom/)
- [Bandwidth Voice API pricing](https://www.bandwidth.com/products/voice-api/)
- [SignalWire voice pricing](https://signalwire.com/pricing/voice)
- [Telnyx number pricing](https://telnyx.com/pricing/numbers)
- [Vonage Voice API pricing](https://www.vonage.com/communications-apis/voice/pricing/)
- [Twilio ConversationRelay](https://www.twilio.com/docs/voice/conversationrelay)
- [jambonz overview](https://docs.jambonz.org/guides/get-started/jambonz-overview)
