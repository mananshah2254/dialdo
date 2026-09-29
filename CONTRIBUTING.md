# Contributing to DialDo

DialDo is a Mac app and managed phone gateway that can act on a real computer. Small, focused changes with clear verification are easiest to review.

## Get started

1. Use Node.js 22.12 or newer and run `npm ci`.
2. Copy `.env.example` to `.env` only if a local integration needs configuration. The app can run in demo mode without provider keys.
3. Run `npm run check` before opening a pull request.
4. Explain the behavior changed, the Mac or gateway path affected, and how you tested it.

macOS automation and signed packaging require a Mac. Tests for the planner, billing, and gateway can run without live provider credentials. `npm run test:live` can make paid API calls; do not run it against production accounts for a contribution.

## Safety and privacy

- Never commit API keys, OAuth secrets, phone numbers belonging to users, call transcripts, screenshots containing personal data, database files, or signing certificates.
- Use fake credentials and synthetic data in tests and examples.
- Do not weaken caller authentication, subscription checks, task confirmation, workspace limits, or completion verification without explaining the security effect.
- Report vulnerabilities privately through [GitHub's vulnerability form](https://github.com/mananshah2254/dialdo/security/advisories/new), following [SECURITY.md](SECURITY.md). Do not publish exploit details in an issue.

By submitting a contribution, you agree that it may be distributed under this repository's [AGPL-3.0-only license](LICENSE). The DialDo name and logo are not separately licensed as trademarks.
