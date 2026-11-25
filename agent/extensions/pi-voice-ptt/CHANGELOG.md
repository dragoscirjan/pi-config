# @dragoscirjan/pi-voice-ptt

## Unreleased

- Accept stable rpiv-voice and rpiv-i18n versions >=2.15.0 instead of pinning voice to 2.15.0.
- Keep upstream API contract checks and reject unsupported voice versions before loading native modules.
- Update dependency install hints and add version-range regression coverage.

## 1.0.0

- Initial npm package for the additive hold-Space dictation companion.
- Reuses the existing rpiv-voice command and live rpiv-i18n locale.
- Adds cancellation, transcript acceptance checks, and regression coverage.
