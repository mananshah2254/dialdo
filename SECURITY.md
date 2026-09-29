# Security policy

The latest published DialDo release receives security fixes. Older builds may need to update before a fix can be applied.

Use [GitHub's private vulnerability reporting form](https://github.com/mananshah2254/dialdo/security/advisories/new) for suspected authentication, billing, caller verification, computer-control, data exposure, or credential issues. Include the affected version, reproduction steps, expected behavior, and impact. Use synthetic data and redact any tokens, personal phone numbers, transcripts, and screenshots before sending a report. Do not open a public issue with exploit details.

If a real credential has been exposed, revoke or rotate it at the provider immediately. Removing it from a file or Git commit does not make the credential safe again.

For the implemented controls and known limitations, see [docs/SECURITY.md](docs/SECURITY.md).
