# Changelog

## 0.4.4 — 2026-11-30

- Lower `engines.dsh` to `>=0.2.2-rc.1` so the current DSH desktop (0.2.2-rc.5) can load the plugin. That release already exposes `connection.requestRejection`, so the host gate and fail-closed behavior are unchanged from 0.4.3.
- No functional changes beyond the version range.

## 0.4.3 — 2026-11-30

- Every `/state` and `/control` request now goes through DSH's host admission gate (`connection.requestRejection`): its Host/Origin fence and browser login run before the plugin answers, and a host without the gate is refused instead of allowed.
- `engines.dsh` is now `>=0.2.3`, the first host version with that gate.
- This closes the HTTP-route access disclosure added to the marketplace entry; the catalog description can be updated to remove it.

## 0.4.2 — 2026-11-29

- Keyboard injections without any active DSH tool are now **logged but not shown as a banner** by default (`injectKeyBanner: false`). This removes the false positive caused by Chinese IMEs such as Sogou, which use `SendInput`/`keybd_event` while composing text.
- Mouse injections continue to show the banner; set `injectKeyBanner: true` to restore the old always-banner behavior for keys.

## 0.4.1 — 2026-11-28

- Raise the badge (`bottom: 64px`) so it no longer covers the composer’s context/status line.

## 0.4.0 — 2026-11-28

- Emergency stop hotkey `Ctrl+Alt+Shift+Esc`: pauses future actions and calls `session.cancel` for the active turn.
- Panel button renamed to “结束桌面操作” and now performs pause + cancel in one click; it reports when the cancel API is unavailable.
- Clicking anywhere outside the panel (or pressing Escape) closes it; the panel no longer requires a second click on the badge.
- Badge restyled to match DSH: shield glyph, status dot, 8px radius, theme surface/border tokens, hover state and chevron.
- Boot/audit now record `stopHotkey`, `cancelReady` and cancel outcomes.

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
