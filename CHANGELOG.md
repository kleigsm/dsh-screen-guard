# Changelog

## 0.3.0 — 2026-11-28

- Pause now distinguishes an in-flight call: the banner says “当前操作仍在进行” and falls back to plain paused when the call ends (`pause` audit gets `busy`).
- High-risk shell detection also reads `.py` / `.ps1` / `.cmd` scripts referenced by the command (`source: "script"`), closing the `python click.py` gap.
- Added screenshot-related patterns: `imagegrab`, `bitblt`, `printwindow`, `gdigrab`, `savescreenshot`, `screenshot`, `\bmss\b`.
- Panel: restart overlay, mute injection alerts for 10 minutes, stop current turn (`session.cancel`), full English copy for pause sources.
- Fullscreen apps hide the banner (border remains); display/work-area changes re-fit the overlay every 2 seconds.
- `state.json` writes atomically; `cancelOnPause` can make the hotkey cancel the turn.
- Logs: configurable `logDir` (settings.json override), N-generation rotation, and sensitive-value redaction (`redactSensitive`).

## 0.2.0 — 2026-11-28

- Blue DSH theme for the border and banner.
- Capture exclusion via `WDA_EXCLUDEFROMCAPTURE`, so agent screenshots and recordings do not include the guard.
- High-risk shell-command layer (`pwsh` / `bash` keyword heuristics, pause-time denial).
- Injected-input layer (`WH_KEYBOARD_LL` / `WH_MOUSE_LL`, `LLKHF_INJECTED` / `LLMHF_INJECTED`).
- Panel recent-activity list, mute controls, and overlay restart.

## 0.1.0 — 2026-11-28

- Initial release: desktop-tool overlay, global hotkey pause/resume, audit log, Web panel.
