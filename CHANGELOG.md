# Changelog

## 1.0.0 - 2026-12-30

- First public Pi package release of Goal Guard.
- Persist pending reminders across session reloads/process restarts.
- Support Pi 1.12 request-local custom messages (e.g. `inject-current-time`) during reminder injection validation.
- Split transport deadlines: Jev screen 30s, Flash maintain/review 60s, incoming precheck 15s.
- Incoming precheck failures no longer disarm the session; schema handling tolerates harmless JSON serialization drift.
- Package entry resolves the project root dynamically from the Pi extension context (`ctx.cwd`).
