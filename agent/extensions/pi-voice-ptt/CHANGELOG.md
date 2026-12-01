# @dragoscirjan/pi-voice-ptt

## Unreleased

- Share activation/deactivation across running Pi instances on this computer and restore arming in new sessions.
- Keep microphone capture local to the focused editor; shutdown/reload does not disable other instances.
- Add atomic machine-local activation storage, live synchronization and cross-instance lifecycle coverage.

- Accept stable rpiv-voice and rpiv-i18n versions >=2.15.0 instead of pinning voice to 2.15.0.
- Keep upstream API contract checks and reject unsupported voice versions before loading native modules.
- Update dependency install hints and add version-range regression coverage.

## 1.0.0

- Initial npm package for the additive hold-Space dictation companion.
- Reuses the existing rpiv-voice command and live rpiv-i18n locale.
- Adds cancellation, transcript acceptance checks, and regression coverage.
