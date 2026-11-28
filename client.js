/**
 * dsh-screen-guard — Web client half.
 *
 * A compact floating pill in the frame-wide `shell.overlay` slot:
 *   * idle: subtle status dot + "屏幕守护";
 *   * while a desktop tool runs: amber dot + the tool name;
 *   * paused: warning dot + "已暂停"; click to expand the recent audit trail
 *     and pause / resume from the panel (the desktop hotkey also works).
 *
 * The host owns every fact; this module only polls `/dsh-screen-guard/state`
 * and mutates through the cookie-gated `/dsh-screen-guard/control` route.
 */
window.__ModuleLoader__.load({
  id: "dsh-screen-guard",
  factory(require) {
    const React = require("react");
    const h = React.createElement;

    const STATE_URL = "/dsh-screen-guard/state";
    const CONTROL_URL = "/dsh-screen-guard/control";
    const POLL_MS = 1500;

    const COLORS = {
      surface: "var(--dsw-alias-bg-overlay, #ffffff)",
      border: "var(--dsw-alias-border-l1, rgba(20,24,32,.14))",
      borderStrong: "var(--dsw-alias-border-l2, rgba(20,24,32,.24))",
      text: "var(--dsw-alias-label-primary, #171a20)",
      muted: "var(--dsw-alias-label-secondary, #61656e)",
      accent: "var(--dsw-alias-brand-primary, #2f6fed)",
      warn: "var(--dsw-alias-state-warn-primary, #b7791f)",
      ok: "var(--dsw-alias-state-success-primary, #1f9d61)",
      error: "var(--dsw-alias-state-error-primary, #c7433a)",
    };

    const COPY = {
      zh: {
        name: "屏幕守护",
        paused: "已暂停",
        acting: "操作中",
        offline: "未连接",
        title: "屏幕守护",
        hotkeyLabel: "热键",
        statusIdle: (hotkey) => `空闲 · 按 ${hotkey} 可随时暂停`,
        statusActive: (tool, hotkey) => `正在操作屏幕${tool ? "：" + tool : ""} · 按 ${hotkey} 暂停`,
        statusPaused: "已暂停：DSH 的桌面操作会被拦截",
        hotkeyUnavailable: "（热键未就绪，请用下方按钮恢复）",
        overlayFailed: "桌面提示未启动：",
        recent: "最近操作",
        none: "暂无桌面操作记录",
        pause: "暂停桌面操作",
        resume: "继续桌面操作",
        log: "记录文件",
        expand: "展开屏幕守护",
        collapse: "收起屏幕守护",
        live: "正在操作",
        denied: "被屏幕守护拦截",
        shelling: "命令行",
        statusShell: (tool, hotkey) => `正在通过命令行操作${tool ? " · " + tool : ""} · 按 ${hotkey} 暂停`,
        injected: "模拟输入",
        statusInjected: (processName) => `检测到模拟输入${processName ? " · " + processName : ""}`,
        sourceHotkey: "热键",
        sourcePanel: "面板",
        restart: "重启提示进程",
        mute: "静音注入提示 10 分钟",
        unmute: "取消静音",
        muted: "注入提示已静音 10 分钟",
        stopTask: "结束桌面操作",
        stopLabel: "结束热键",
        stopFailed: "已暂停；但取消当前回合失败，请在 DSH 里点 Stop。",
        cancelUnavailable: "取消接口暂不可用；点击会先暂停后续操作。",
        noActiveTurn: "当前没有可停止的回合",
      },
      en: {
        name: "Screen Guard",
        paused: "Paused",
        acting: "Acting",
        offline: "Offline",
        title: "Screen Guard",
        hotkeyLabel: "Hotkey",
        statusIdle: (hotkey) => `Idle · press ${hotkey} to pause anytime`,
        statusActive: (tool, hotkey) => `Operating the screen${tool ? ": " + tool : ""} · press ${hotkey} to pause`,
        statusPaused: "Paused: desktop actions are blocked",
        hotkeyUnavailable: " (hotkey unavailable; use the button below)",
        overlayFailed: "Desktop overlay is not running: ",
        recent: "Recent actions",
        none: "No desktop action recorded yet",
        pause: "Pause desktop control",
        resume: "Resume desktop control",
        log: "Audit log",
        expand: "Expand Screen Guard",
        collapse: "Collapse Screen Guard",
        live: "Operating",
        denied: "Blocked by Screen Guard",
        shelling: "Shell",
        statusShell: (tool, hotkey) => `Operating through the shell${tool ? " · " + tool : ""} · press ${hotkey} to pause`,
        injected: "Injected input",
        statusInjected: (processName) => `Simulated input detected${processName ? " · " + processName : ""}`,
        sourceHotkey: "Hotkey",
        sourcePanel: "Panel",
        restart: "Restart overlay",
        mute: "Mute injection alerts (10 min)",
        unmute: "Unmute injection alerts",
        muted: "Injection alerts muted for 10 minutes",
        stopTask: "End desktop operation",
        stopLabel: "Stop hotkey",
        stopFailed: "Paused, but cancelling the turn failed. Use DSH's Stop button.",
        cancelUnavailable: "Cancel API unavailable; clicking still pauses future actions.",
        noActiveTurn: "No active turn to stop",
      },
    };

    function copyOf(ctx) {
      try {
        const service = typeof ctx?.get === "function" ? ctx.get("locale") : null;
        const snapshot = service?.getLocale?.();
        if (snapshot && typeof snapshot.active === "string" && snapshot.active !== "") {
          return String(snapshot.active).toLowerCase().indexOf("zh") === 0 ? COPY.zh : COPY.en;
        }
      } catch {
        /* the optional locale service may be absent */
      }
      try {
        const language = String((typeof navigator !== "undefined" && navigator.language) || "en");
        return language.toLowerCase().indexOf("zh") === 0 ? COPY.zh : COPY.en;
      } catch {
        return COPY.en;
      }
    }

    function clockOf(ts) {
      try {
        return new Date(ts).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
      } catch {
        return "";
      }
    }

    function useGuardState() {
      const [snapshot, setSnapshot] = React.useState(null);
      const [error, setError] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        let timer = null;
        async function load() {
          try {
            const response = await fetch(STATE_URL, { cache: "no-store", headers: { accept: "application/json" } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            if (alive) {
              setSnapshot(body);
              setError(null);
            }
          } catch (caught) {
            if (alive) setError(String(caught?.message ?? caught));
          }
          if (alive) timer = setTimeout(load, POLL_MS);
        }
        load();
        return () => {
          alive = false;
          if (timer !== null) clearTimeout(timer);
        };
      }, []);
      return { snapshot, error };
    }

    async function control(action) {
      const response = await fetch(CONTROL_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ action }),
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
      return body;
    }

    function dotStyle(color, glow) {
      return {
        width: 8,
        height: 8,
        borderRadius: "50%",
        background: color,
        flex: "none",
        boxShadow: glow ? `0 0 0 3px ${color}22` : "none",
      };
    }

    function operationRow(operation, index, t) {
      if (operation?.kind === "pause" || operation?.kind === "resume") {
        const source = operation.source === "hotkey" ? t.sourceHotkey : t.sourcePanel;
        return h(
          "div",
          { key: `k${index}`, style: { display: "flex", gap: 8, alignItems: "baseline" } },
          h("span", { style: { fontVariantNumeric: "tabular-nums", color: COLORS.muted, flex: "none" } }, clockOf(operation.ts)),
          h("span", { style: { color: operation.kind === "pause" ? COLORS.warn : COLORS.ok } }, operation.kind === "pause" ? "已暂停" : "已恢复"),
          h("span", { style: { color: COLORS.muted } }, `(${source})`),
        );
      }
      if (operation?.kind === "inject") {
        return h(
          "div",
          { key: `i${index}`, style: { display: "flex", gap: 8, alignItems: "baseline" } },
          h("span", { style: { fontVariantNumeric: "tabular-nums", color: COLORS.muted, flex: "none" } }, clockOf(operation.ts)),
          h("span", { style: { color: COLORS.warn, fontWeight: 500, flex: "none" } }, t.injected),
          h(
            "span",
            {
              title: operation.window || "",
              style: { color: COLORS.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
            },
            operation.process || "",
          ),
        );
      }
      const ok = operation?.ok !== false;
      return h(
        "div",
        { key: `t${index}`, style: { display: "grid", gridTemplateColumns: "auto 1fr auto", gap: "2px 8px", alignItems: "baseline" } },
        h("span", { style: { fontVariantNumeric: "tabular-nums", color: COLORS.muted } }, clockOf(operation.ts)),
        h(
          "span",
          { style: { color: COLORS.text, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
          (operation.kind === "shell" ? `${t.shelling} · ` : "") + (operation.tool || "desktop"),
        ),
        h(
          "span",
          { style: { color: ok ? COLORS.ok : COLORS.error, fontVariantNumeric: "tabular-nums" } },
          ok ? "✓" : "✕",
          operation.ms ? ` ${operation.ms}ms` : "",
        ),
        h(
          "span",
          {
            style: {
              gridColumn: "2 / span 2",
              color: COLORS.muted,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            },
            title: operation.args || "",
          },
          operation.args || "",
        ),
      );
    }

    function ShieldIcon() {
      return h(
        "svg",
        {
          width: 16,
          height: 16,
          viewBox: "0 0 64 64",
          "aria-hidden": true,
          style: { display: "block", flex: "none" },
        },
        h("path", {
          d: "M32 7l19 7.6v14.1C51 42 42.6 51.3 32 56 21.4 51.3 13 42 13 28.7V14.6L32 7z",
          fill: "currentColor",
          fillOpacity: 0.16,
          stroke: "currentColor",
          strokeWidth: 4,
          strokeLinejoin: "round",
        }),
        h("circle", { cx: 32, cy: 30, r: 5, fill: "currentColor" }),
      );
    }

    function GuardPill(props) {
      const ctx = props.__ctx;
      const t = copyOf(ctx);
      const { snapshot, error } = useGuardState();
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [actionError, setActionError] = React.useState(null);
      const [hover, setHover] = React.useState(false);
      const pillRef = React.useRef(null);
      const cardRef = React.useRef(null);

      React.useEffect(() => {
        if (!open) return undefined;
        function onPointerDown(event) {
          const target = event.target;
          if (cardRef.current?.contains(target) || pillRef.current?.contains(target)) return;
          setOpen(false);
        }
        function onKeyDown(event) {
          if (event.key === "Escape") setOpen(false);
        }
        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown);
        return () => {
          document.removeEventListener("pointerdown", onPointerDown, true);
          document.removeEventListener("keydown", onKeyDown);
        };
      }, [open]);

      const paused = snapshot?.paused === true;
      const acting = Number(snapshot?.active ?? 0) > 0;
      const shelling = snapshot?.activity === "shell";
      const injected =
        snapshot?.lastInjection != null &&
        Number.isFinite(snapshot.lastInjection.at) &&
        Date.now() - snapshot.lastInjection.at < 10000;
      const muted = Number(snapshot?.muteUntil ?? 0) > Date.now();
      const hotkey = snapshot?.hotkey || "Ctrl+Alt+Esc";
      const dot = paused ? COLORS.warn : acting || shelling || injected ? COLORS.accent : COLORS.ok;
      const smallButtonStyle = {
        flex: 1,
        height: 26,
        borderRadius: 8,
        border: `1px solid ${COLORS.border}`,
        background: "transparent",
        color: COLORS.muted,
        cursor: busy ? "default" : "pointer",
        font: "inherit",
        fontSize: 11,
      };

      async function run(action) {
        if (busy) return;
        setBusy(true);
        setActionError(null);
        try {
          const body = await control(action);
          if ((action === "cancel-turn" || action === "stop-now") && body && body.cancelled === false) {
            setActionError(action === "stop-now" ? t.stopFailed : t.noActiveTurn);
            return;
          }
          if (body) setActionError(null);
        } catch (caught) {
          setActionError(String(caught?.message ?? caught));
        } finally {
          setBusy(false);
        }
      }

      const offline = error && snapshot === null;
      const statusText = offline
        ? t.offline
        : paused
          ? t.paused
          : shelling
            ? t.shelling
            : acting
              ? t.acting
              : injected
                ? t.injected
                : "";
      const statusTone = paused ? COLORS.warn : injected ? COLORS.accent : COLORS.muted;
      const iconColor = offline ? COLORS.muted : paused ? COLORS.warn : COLORS.accent;
      const stopHotkey = snapshot?.stopHotkey || "Ctrl+Alt+Shift+Esc";

      const statusLine = offline
        ? t.offline
        : paused
          ? t.statusPaused + (snapshot?.hotkeyOk === false ? t.hotkeyUnavailable : "")
          : shelling
            ? t.statusShell(snapshot?.lastTool || "", hotkey)
            : acting
              ? t.statusActive(snapshot?.lastTool || "", hotkey)
              : injected
                ? t.statusInjected(snapshot?.lastInjection?.process || "")
                : t.statusIdle(hotkey);

      const overlayBad = snapshot !== null && snapshot.overlay !== "ready" && snapshot.enabled !== false;

      const pill = h(
        "div",
        {
          ref: pillRef,
          role: "button",
          tabIndex: 0,
          "aria-expanded": open,
          "aria-label": open ? t.collapse : t.expand,
          title: statusLine,
          onClick: () => setOpen((value) => !value),
          onKeyDown: (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setOpen((value) => !value);
            }
          },
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            display: "flex",
            alignItems: "center",
            gap: 7,
            height: 28,
            padding: "0 9px 0 8px",
            borderRadius: 8,
            border: `1px solid ${hover ? COLORS.borderStrong : COLORS.border}`,
            background: hover ? "var(--dsw-alias-bg-layer-2, #f5f6f8)" : COLORS.surface,
            color: COLORS.text,
            boxShadow: "0 2px 10px rgba(0,0,0,.08)",
            cursor: "pointer",
            userSelect: "none",
            fontSize: 12,
            lineHeight: "28px",
            whiteSpace: "nowrap",
            transition: "background 120ms ease, border-color 120ms ease",
          },
        },
        h(
          "span",
          { style: { position: "relative", display: "flex", width: 16, height: 16, color: iconColor } },
          h(ShieldIcon, null),
          h("span", {
            style: {
              position: "absolute",
              right: -2,
              bottom: -2,
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: dot,
              border: `1.5px solid ${COLORS.surface}`,
            },
          }),
        ),
        h("span", { style: { fontWeight: 500 } }, t.name),
        statusText ? h("span", { style: { color: statusTone } }, statusText) : null,
        h("span", { style: { color: COLORS.muted, fontSize: 8, marginLeft: 1 } }, open ? "▲" : "▼"),
      );

      if (!open) {
        return h("div", { style: { position: "fixed", right: 16, bottom: 18, zIndex: 80, pointerEvents: "auto" } }, pill);
      }

      const operations = Array.isArray(snapshot?.operations) ? snapshot.operations.slice(0, 8) : [];

      const card = h(
        "div",
        {
          ref: cardRef,
          style: {
            width: 360,
            maxHeight: 500,
            overflow: "auto",
            borderRadius: 12,
            border: `1px solid ${COLORS.border}`,
            background: COLORS.surface,
            color: COLORS.text,
            boxShadow: "0 12px 40px rgba(0,0,0,.2)",
            padding: 14,
            fontSize: 12,
            lineHeight: 1.5,
          },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8 } },
          h("span", { style: { color: iconColor, display: "flex" } }, h(ShieldIcon, null)),
          h("strong", { style: { fontSize: 13, flex: 1 } }, t.title),
          h("span", { style: { color: COLORS.muted } }, `${t.hotkeyLabel} ${hotkey}`),
        ),
        h(
          "div",
          { style: { color: paused ? COLORS.warn : acting ? COLORS.accent : COLORS.muted, marginBottom: 6 } },
          statusLine,
        ),
        h(
          "div",
          { style: { color: COLORS.muted, marginBottom: 6, fontSize: 11 } },
          `${t.stopLabel} ${stopHotkey}`,
        ),
        overlayBad
          ? h(
              "div",
              { style: { color: COLORS.warn, marginBottom: 6, overflowWrap: "anywhere" } },
              `${t.overlayFailed}${snapshot.overlayError || snapshot.overlay}`,
            )
          : null,
        h("div", { style: { height: 1, background: COLORS.border, margin: "8px 0" } }),
        h("div", { style: { color: COLORS.muted, marginBottom: 6 } }, t.recent),
        operations.length === 0
          ? h("div", { style: { color: COLORS.muted, padding: "8px 0" } }, t.none)
          : h("div", { style: { display: "grid", gap: 8 } }, ...operations.map((operation, index) => operationRow(operation, index, t))),
        h(
          "div",
          { style: { display: "flex", gap: 8, marginTop: 12 } },
          h(
            "button",
            {
              type: "button",
              disabled: busy,
              onClick: () => run(paused ? "resume" : "pause"),
              style: {
                flex: 1,
                height: 30,
                borderRadius: 8,
                border: `1px solid ${COLORS.border}`,
                background: paused ? COLORS.accent : "transparent",
                color: paused ? "#fff" : COLORS.text,
                cursor: busy ? "default" : "pointer",
                font: "inherit",
                fontSize: 12,
              },
            },
            paused ? t.resume : t.pause,
          ),
          h(
            "button",
            {
              type: "button",
              onClick: () => setOpen(false),
              style: {
                height: 30,
                padding: "0 12px",
                borderRadius: 8,
                border: `1px solid ${COLORS.border}`,
                background: "transparent",
                color: COLORS.muted,
                cursor: "pointer",
                font: "inherit",
                fontSize: 12,
              },
            },
            "×",
          ),
        ),
        h(
          "div",
          { style: { display: "flex", gap: 8, marginTop: 8 } },
          h(
            "button",
            {
              type: "button",
              disabled: busy,
              onClick: () => run("restart-overlay"),
              style: smallButtonStyle,
            },
            t.restart,
          ),
          h(
            "button",
            {
              type: "button",
              disabled: busy,
              onClick: () => run(muted ? "unmute" : "mute"),
              style: smallButtonStyle,
            },
            muted ? t.unmute : t.mute,
          ),
        ),
        muted ? h("div", { style: { color: COLORS.muted, marginTop: 6 } }, t.muted) : null,
        snapshot?.canCancel
          ? h(
              "button",
              {
                type: "button",
                disabled: busy,
                onClick: () => run("stop-now"),
                style: {
                  width: "100%",
                  height: 30,
                  marginTop: 8,
                  borderRadius: 8,
                  border: `1px solid ${COLORS.border}`,
                  background: "transparent",
                  color: COLORS.error,
                  cursor: busy ? "default" : "pointer",
                  font: "inherit",
                  fontSize: 12,
                },
              },
              t.stopTask,
            )
          : null,
        snapshot?.canCancel && snapshot.cancelReady === false
          ? h("div", { style: { color: COLORS.muted, marginTop: 4, fontSize: 11 } }, t.cancelUnavailable)
          : null,
        actionError
          ? h("div", { style: { color: COLORS.error, marginTop: 8, overflowWrap: "anywhere" } }, actionError)
          : null,
        snapshot?.logPath
          ? h(
              "div",
              {
                title: snapshot.logPath,
                style: {
                  color: COLORS.muted,
                  marginTop: 10,
                  paddingTop: 8,
                  borderTop: `1px solid ${COLORS.border}`,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
              `${t.log}：${snapshot.logPath}`,
            )
          : null,
      );

      return h(
        "div",
        {
          style: {
            position: "fixed",
            right: 16,
            bottom: 18,
            zIndex: 80,
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 8,
            pointerEvents: "auto",
          },
        },
        card,
        pill,
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("shell.overlay", () =>
          ctx.slots.register(
            { name: "shell.overlay", id: "dsh-screen-guard", order: 30 },
            function ScreenGuardSlot() {
              return h(GuardPill, { __ctx: ctx });
            },
          ),
        );
      },
    };
  },
});
