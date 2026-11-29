/**
 * dsh-screen-guard — host half.
 *
 * Makes DSH's desktop control visible, auditable and interruptible:
 *
 *   1. VISIBLE   While any desktop-control tool (`mcp__windows__*` by default)
 *      is actually dispatching, a click-through WinForms overlay shows an orange
 *      frame around every monitor plus a top-center banner naming the state.
 *   2. RECORDED  Every desktop call (start + outcome, duration, argument summary)
 *      is appended to `~/.dsh/screen-guard/audit.jsonl`, and the recent tail is
 *      served to the Web UI pill.
 *   3. PAUSABLE  A global hotkey (default Ctrl+Alt+Esc) — handled by the overlay
 *      helper — toggles a host-owned pause flag. While paused, a global
 *      `tools.guard()` denies every desktop tool before dispatch, so the model
 *      cannot keep fighting the user for the mouse. The same pause/resume is
 *      also exposed to the Web UI through a cookie-gated route.
 *
 * Disciplines: apply() never throws; only node:* imports; all registrations go
 * through ctx.on / ctx.effect / ctx.inject so unloading the plugin tears down
 * the helper process and the routes.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ID = "dsh-screen-guard";
const VERSION = "0.4.3";
const HERE = fileURLToPath(new URL(".", import.meta.url));
const OVERLAY_SCRIPT = join(HERE, "overlay.ps1");

const DEFAULTS = {
  enabled: true,
  hotkey: "Ctrl+Alt+Esc",
  stopHotkey: "Ctrl+Alt+Shift+Esc",
  toolPrefixes: ["mcp__windows__", "pilot_", "computer_", "desktop_"],
  shellTools: ["pwsh", "bash"],
  shellPatterns: [
    "pyautogui",
    "pywinauto",
    "pynput",
    "keybd_event",
    "mouse_event",
    "sendinput",
    "setcursorpos",
    "sendkeys",
    "wscript\\.shell",
    "start-process",
    "explorer\\.exe",
    "mstsc",
    "nircmd",
    "autohotkey",
    "uiautomation",
    "appactivate",
    "windows\\.forms",
    "user32\\.dll",
    "ctypes\\.windll",
    "imagegrab",
    "bitblt",
    "printwindow",
    "gdigrab",
    "savescreenshot",
    "screenshot",
    "\\bmss\\b",
  ],
  injectWatch: true,
  injectKeyBanner: false,
  excludeFromCapture: true,
  cancelOnPause: false,
  logDir: "",
  logRotations: 3,
  redactSensitive: true,
  idleHideMs: 12000,
  logMaxBytes: 4 * 1024 * 1024,
  prewarm: true,
};

const MAX_BODY_BYTES = 4096;
const MAX_RECENT = 40;
const STATE_ROUTE = "/dsh-screen-guard/state";
const CONTROL_ROUTE = "/dsh-screen-guard/control";

export const inject = ["tools"];

const KEY_CODES = {
  escape: 0x1b,
  esc: 0x1b,
  space: 0x20,
  tab: 0x09,
  enter: 0x0d,
  backspace: 0x08,
  delete: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
};
for (let index = 1; index <= 12; index += 1) KEY_CODES[`f${index}`] = 0x6f + index;

const TEXT = {
  activeTitle: (tool) => (tool ? `DSH 正在操作屏幕 · ${tool}` : "DSH 正在操作屏幕"),
  activeHint: (label) => `按 ${label} 暂停 · Press ${label} to pause`,
  pausedTitle: "已暂停 · DSH 不能操作屏幕",
  pausedHint: (label) => `按 ${label} 恢复 · Press ${label} to resume`,
  pausedBusyTitle: "已暂停（当前操作仍在进行）",
  pausedBusyHint: (label) => `当前调用不会被打断 · 点面板「停止当前任务」可立即结束 · 按 ${label} 恢复`,
  denied: (label) =>
    `屏幕守护已暂停桌面操作（用户按了 ${label}）。现在禁止任何桌面控制工具执行。` +
    `请立即停止操作屏幕，并告诉用户：桌面操作已暂停，按 ${label} 或点击 DSH 界面里的“继续”即可恢复。`,
  shellTitle: (tool) => `DSH 正在通过命令行操作电脑${tool ? ` · ${tool}` : ""}`,
  shellHint: (label, hit, source) => `匹配 ${hit}${source === "script" ? "（脚本内容）" : ""} · 按 ${label} 暂停`,
  injectedTitle: "检测到程序正在模拟输入",
  injectedHint: (processName) =>
    `${processName ? `前台窗口：${processName} · ` : ""}不是 DSH 桌面工具发起的 · 可能来自脚本或其他自动化`,
  pausedInjectedTitle: "已暂停，仍检测到模拟输入",
  pausedInjectedHint: (label, processName) =>
    `${processName ? `前台窗口：${processName} · ` : ""}按 ${label} 恢复 · 若不是你或 DSH 发起的，请检查其他自动化工具`,
  deniedShell: (label, hit, source) =>
    `屏幕守护已暂停，而且这条命令看起来会直接操作电脑（匹配 ${hit}${source === "script" ? "（脚本内容）" : ""}）。` +
    `请停止该命令；恢复请按 ${label} 或点击 DSH 面板的“继续”。`,
};

/** A logger that cannot throw. */
function makeLogger(ctx) {
  let sink = null;
  try {
    const candidate = ctx?.logger;
    sink = typeof candidate === "function" ? candidate(PACKAGE_ID) : candidate ?? null;
  } catch {
    sink = null;
  }
  return (message) => {
    try {
      if (sink !== null && typeof sink.warn === "function") sink.warn(`[${PACKAGE_ID}] ${message}`);
      else if (sink !== null && typeof sink.info === "function") sink.info(`[${PACKAGE_ID}] ${message}`);
      else console.warn(`[${PACKAGE_ID}] ${message}`);
    } catch {
      /* logging must never break the boot */
    }
  };
}

function dshHome() {
  const fromEnvironment = String(process.env.DSH_HOME ?? "").trim();
  return fromEnvironment === "" ? join(homedir(), ".dsh") : fromEnvironment;
}

function parseHotkey(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") return null;
  const parts = text
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length < 2) return null;
  const keyPart = parts.pop();
  let mods = 0;
  for (const part of parts) {
    if (part === "ctrl" || part === "control") mods |= 0x0002;
    else if (part === "alt" || part === "option") mods |= 0x0001;
    else if (part === "shift") mods |= 0x0004;
    else if (part === "win" || part === "meta" || part === "super") mods |= 0x0008;
    else return null;
  }
  let vk = KEY_CODES[keyPart];
  if (vk === undefined && /^[a-z]$/.test(keyPart)) vk = keyPart.toUpperCase().charCodeAt(0);
  if (vk === undefined && /^[0-9]$/.test(keyPart)) vk = keyPart.charCodeAt(0);
  if (vk === undefined) return null;
  const names = [];
  if (mods & 0x0002) names.push("Ctrl");
  if (mods & 0x0001) names.push("Alt");
  if (mods & 0x0004) names.push("Shift");
  if (mods & 0x0008) names.push("Win");
  names.push(keyPart.length === 1 ? keyPart.toUpperCase() : keyPart.charAt(0).toUpperCase() + keyPart.slice(1));
  return { mods, vk, label: names.join("+") };
}

function normalizeConfig(raw) {
  const config = { ...DEFAULTS };
  if (raw !== null && typeof raw === "object") {
    if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
    if (typeof raw.hotkey === "string") config.hotkey = raw.hotkey;
    if (typeof raw.stopHotkey === "string") config.stopHotkey = raw.stopHotkey;
    if (Array.isArray(raw.toolPrefixes)) {
      const prefixes = raw.toolPrefixes.filter((entry) => typeof entry === "string" && entry !== "");
      if (prefixes.length > 0) config.toolPrefixes = prefixes;
    }
    if (Array.isArray(raw.shellTools)) {
      const tools = raw.shellTools.filter((entry) => typeof entry === "string" && entry !== "");
      if (tools.length > 0) config.shellTools = tools;
    }
    if (Array.isArray(raw.shellPatterns)) {
      const patterns = raw.shellPatterns.filter((entry) => typeof entry === "string" && entry !== "");
      if (patterns.length > 0) config.shellPatterns = patterns;
    }
    if (typeof raw.injectWatch === "boolean") config.injectWatch = raw.injectWatch;
    if (typeof raw.injectKeyBanner === "boolean") config.injectKeyBanner = raw.injectKeyBanner;
    if (typeof raw.excludeFromCapture === "boolean") config.excludeFromCapture = raw.excludeFromCapture;
    if (typeof raw.cancelOnPause === "boolean") config.cancelOnPause = raw.cancelOnPause;
    if (typeof raw.logDir === "string") config.logDir = raw.logDir;
    if (Number.isFinite(raw.logRotations) && raw.logRotations >= 0 && raw.logRotations <= 20) {
      config.logRotations = Math.floor(raw.logRotations);
    }
    if (typeof raw.redactSensitive === "boolean") config.redactSensitive = raw.redactSensitive;
    if (Number.isFinite(raw.idleHideMs) && raw.idleHideMs >= 1000) config.idleHideMs = raw.idleHideMs;
    if (Number.isFinite(raw.logMaxBytes) && raw.logMaxBytes >= 65536) config.logMaxBytes = raw.logMaxBytes;
    if (typeof raw.prewarm === "boolean") config.prewarm = raw.prewarm;
  }
  return config;
}

function summarizeArguments(args) {
  try {
    if (args === undefined) return "";
    const text = typeof args === "string" ? args : JSON.stringify(args);
    if (typeof text !== "string") return "";
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
  } catch {
    return "";
  }
}

function summarizeCommand(command) {
  const text = String(command ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

function decodeBase64(text) {
  try {
    return Buffer.from(String(text ?? ""), "base64").toString("utf8");
  } catch {
    return "";
  }
}

const SCRIPT_TOKEN =
  /(?:^|[\s"'`(])((?:[A-Za-z]:[\\/])?[^"'`\s()]+\.(?:py|ps1|psm1|bat|cmd|vbs|js|mjs))(?=$|[\s"'`),;])/gi;
const scriptCache = new Map();

function scriptCandidates(command) {
  if (typeof command !== "string" || command === "") return [];
  const found = new Set();
  SCRIPT_TOKEN.lastIndex = 0;
  let match = SCRIPT_TOKEN.exec(command);
  while (match !== null) {
    const token = match[1];
    if (!token.includes("://")) found.add(token);
    if (found.size >= 4) break;
    match = SCRIPT_TOKEN.exec(command);
  }
  return [...found];
}

function readScriptText(candidate, workdir) {
  try {
    const absolute = isAbsolute(candidate) ? candidate : workdir ? resolve(workdir, candidate) : "";
    if (absolute === "") return null;
    const info = statSync(absolute);
    if (!info.isFile() || info.size > 128 * 1024) return null;
    const key = `${absolute}|${info.mtimeMs}|${info.size}`;
    const cached = scriptCache.get(key);
    if (cached !== undefined) return cached;
    const text = readFileSync(absolute, "utf8");
    scriptCache.set(key, text);
    if (scriptCache.size > 64) {
      const oldest = scriptCache.keys().next().value;
      if (oldest !== undefined) scriptCache.delete(oldest);
    }
    return text;
  } catch {
    return null;
  }
}

function shortToolName(name) {
  if (typeof name !== "string") return "";
  const index = name.lastIndexOf("__");
  return index >= 0 ? name.slice(index + 2) : name;
}

function expandPath(value) {
  let text = String(value ?? "").trim();
  if (text === "") return "";
  text = text.replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole);
  if (text === "~") return homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) return join(homedir(), text.slice(2));
  return text;
}

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
}

function createGuard(ctx, config, warn) {
  const hotkey = parseHotkey(config.hotkey) ?? parseHotkey(DEFAULTS.hotkey);
  const stopHotkey = parseHotkey(config.stopHotkey) ?? parseHotkey(DEFAULTS.stopHotkey);
  const baseDirectory = join(dshHome(), "screen-guard");
  const statePath = join(baseDirectory, "state.json");
  const configuredLogDir = readLogDirOverride();
  let logDirectory = baseDirectory;
  if (configuredLogDir.trim() !== "") {
    const expanded = expandPath(configuredLogDir);
    logDirectory = isAbsolute(expanded) ? expanded : resolve(baseDirectory, expanded);
  }
  try {
    mkdirSync(logDirectory, { recursive: true });
  } catch {
    logDirectory = baseDirectory;
  }
  const auditPath = join(logDirectory, "audit.jsonl");

  function readLogDirOverride() {
    try {
      const parsed = JSON.parse(readFileSync(join(baseDirectory, "settings.json"), "utf8"));
      if (typeof parsed?.logDir === "string" && parsed.logDir.trim() !== "") return parsed.logDir;
    } catch {
      /* no override or unreadable settings file */
    }
    return config.logDir;
  }
  const disposers = [];
  const inflight = new Map();
  const inflightShell = new Map();
  const shellRegexps = [];
  for (const pattern of config.shellPatterns) {
    try {
      shellRegexps.push({ source: pattern, regexp: new RegExp(pattern, "i") });
    } catch {
      /* an invalid user pattern is ignored, not fatal */
    }
  }

  let child = null;
  let ready = false;
  let starting = false;
  let startTimer = null;
  let pending = [];
  let hotkeyOk = false;
  let stopHotkeyOk = false;
  let injectWatchOk = false;
  let overlayError = null;
  let restartCount = 0;
  let manualRestart = false;
  let disposed = false;
  let writesSinceCheck = 0;
  let paused = readPaused();
  let muteUntil = 0;
  let active = 0;
  let activeShell = 0;
  let lastTool = "";
  let lastShellTool = "";
  let lastInjection = null;
  let injectionEpisodeStart = 0;
  let lastActiveSessionId = null;
  let lastAt = null;
  let hideTimer = null;
  let prewarmTimer = null;
  const recent = [];

  function ensureDirectory() {
    try {
      mkdirSync(baseDirectory, { recursive: true });
      if (logDirectory !== baseDirectory) mkdirSync(logDirectory, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  function readPaused() {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      return parsed?.paused === true;
    } catch {
      return false;
    }
  }

  function persistPaused() {
    try {
      if (!ensureDirectory()) return;
      const payload = JSON.stringify({ paused, updatedAt: new Date().toISOString() });
      const temp = `${statePath}.tmp`;
      writeFileSync(temp, payload, "utf8");
      renameSync(temp, statePath);
    } catch {
      /* persistence is best-effort */
    }
  }

  function rotateAuditIfNeeded() {
    if (++writesSinceCheck < 200) return;
    writesSinceCheck = 0;
    try {
      if (fileSize(auditPath) < config.logMaxBytes) return;
      const directory = dirname(auditPath);
      const rotations = config.logRotations;
      if (rotations <= 0) {
        writeFileSync(auditPath, "", "utf8");
        return;
      }
      for (let index = rotations - 1; index >= 1; index -= 1) {
        const from = join(directory, `audit.${index}.jsonl`);
        const to = join(directory, `audit.${index + 1}.jsonl`);
        if (!existsSync(from)) continue;
        try {
          if (existsSync(to)) unlinkSync(to);
          renameSync(from, to);
        } catch {
          /* keep the older file if it cannot move */
        }
      }
      const first = join(directory, "audit.1.jsonl");
      try {
        if (existsSync(first)) unlinkSync(first);
      } catch {
        /* ignore */
      }
      renameSync(auditPath, first);
    } catch {
      /* rotation must never break logging */
    }
  }

  function redactText(text) {
    if (!config.redactSensitive) return text;
    try {
      return String(text ?? "").replace(
        /((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
        "$1***",
      );
    } catch {
      return text;
    }
  }

  function sanitizeEntry(entry) {
    const copy = { ...entry };
    for (const key of ["command", "args", "window"]) {
      if (typeof copy[key] === "string") copy[key] = redactText(copy[key]);
    }
    return copy;
  }

  function appendAudit(entry) {
    try {
      if (!ensureDirectory()) return;
      rotateAuditIfNeeded();
      appendFileSync(auditPath, `${JSON.stringify({ ts: new Date().toISOString(), ...sanitizeEntry(entry) })}\n`, "utf8");
    } catch {
      /* audit failures are not a runtime problem */
    }
  }

  function pushRecent(entry) {
    recent.unshift(sanitizeEntry(entry));
    if (recent.length > MAX_RECENT) recent.length = MAX_RECENT;
  }

  function overlayStatus() {
    if (ready) return "ready";
    if (child !== null && starting) return "starting";
    if (overlayError !== null) return "failed";
    return "stopped";
  }

  function send(command) {
    if (child === null) {
      pending.push(command);
      if (pending.length > 20) pending.shift();
      return;
    }
    if (!ready) {
      pending.push(command);
      if (pending.length > 20) pending.shift();
      return;
    }
    try {
      child.stdin.write(`${command}\n`);
    } catch {
      /* the pipe may already be gone; the exit handler restarts on demand */
    }
  }

  function flushPending() {
    const queued = pending;
    pending = [];
    for (const command of queued) send(command);
  }

  function encoded(text) {
    return Buffer.from(String(text ?? ""), "utf8").toString("base64");
  }

  function showActive(tool) {
    send(`show\t${encoded(TEXT.activeTitle(tool))}\t${encoded(TEXT.activeHint(hotkey.label))}`);
  }

  function showPaused() {
    send(`paused\t${encoded(TEXT.pausedTitle)}\t${encoded(TEXT.pausedHint(hotkey.label))}`);
  }

  function showPausedBusy() {
    send(`paused\t${encoded(TEXT.pausedBusyTitle)}\t${encoded(TEXT.pausedBusyHint(hotkey.label))}`);
  }

  function scheduleHide(delay = config.idleHideMs) {
    if (hideTimer !== null) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (paused || active > 0 || activeShell > 0) return;
      send("hide");
    }, Math.max(800, delay));
    if (typeof hideTimer.unref === "function") hideTimer.unref();
  }

  function handleOverlayLine(line) {
    const text = String(line ?? "").trim();
    if (text === "") return;
    if (text === "hotkey-ok") {
      hotkeyOk = true;
      return;
    }
    if (text === "hotkey-fail") {
      hotkeyOk = false;
      warn(`the global hotkey ${hotkey.label} is already taken by another program; use the Web UI button instead`);
      return;
    }
    if (text === "hotkey-stop-ok") {
      stopHotkeyOk = true;
      return;
    }
    if (text === "hotkey-stop-fail") {
      stopHotkeyOk = false;
      warn(`the stop hotkey ${stopHotkey.label} is already taken by another program; use the Web UI button instead`);
      return;
    }
    if (text === "inject-ok") {
      injectWatchOk = true;
      return;
    }
    if (text === "inject-fail") {
      injectWatchOk = false;
      warn("could not install the low-level input hooks; scripted mouse/keyboard input will not be reported");
      return;
    }
    if (text.startsWith("inject\t")) {
      const parts = text.split("\t");
      if (parts.length >= 4) onInjectedInput(parts[1], decodeBase64(parts[2]), decodeBase64(parts[3]));
      return;
    }
    if (text === "ready") {
      ready = true;
      starting = false;
      overlayError = null;
      restartCount = 0;
      if (startTimer !== null) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      flushPending();
      appendAudit({
        kind: "overlay",
        state: "ready",
        hotkey: hotkey.label,
        stopHotkey: stopHotkey.label,
        stopHotkeyOk,
        injectWatch: injectWatchOk,
        pid: child?.pid ?? null,
      });
      if (paused) showPaused();
      else if (active > 0) showActive(lastTool);
      return;
    }
    if (text === "hotkey") {
      setPaused(!paused, "hotkey");
      return;
    }
    if (text === "hotkey-stop") {
      stopNow("hotkey-stop");
      return;
    }
  }

  function failOverlay(message) {
    overlayError = message;
    warn(`desktop overlay failed: ${message}`);
    appendAudit({ kind: "overlay", state: "failed", error: message });
  }

  function ensureOverlay() {
    if (disposed || !config.enabled) return;
    if (child !== null || starting) return;
    starting = true;
    overlayError = null;
    let proc;
    try {
      proc = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-STA",
          "-File",
          OVERLAY_SCRIPT,
          "-Mods",
          String(hotkey.mods),
          "-Vk",
          String(hotkey.vk),
          "-StopMods",
          String(stopHotkey.mods),
          "-StopVk",
          String(stopHotkey.vk),
          "-ExcludeCapture",
          config.excludeFromCapture ? "1" : "0",
        ],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      starting = false;
      failOverlay(String(error));
      return;
    }
    child = proc;

    startTimer = setTimeout(() => {
      startTimer = null;
      if (!ready && child === proc) {
        starting = false;
        failOverlay("the overlay helper did not become ready within 20 seconds");
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }
    }, 20000);
    if (typeof startTimer.unref === "function") startTimer.unref();

    try {
      proc.stdout.setEncoding("utf8");
    } catch {
      /* ignore */
    }
    let buffer = "";
    proc.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleOverlayLine(line);
        index = buffer.indexOf("\n");
      }
    });

    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    proc.on("error", (error) => {
      if (child === proc) {
        child = null;
        ready = false;
        starting = false;
      }
      failOverlay(String(error?.message ?? error));
    });

    proc.on("exit", () => {
      const wasReady = ready;
      if (child === proc) {
        child = null;
        ready = false;
        starting = false;
      }
      if (startTimer !== null) {
        clearTimeout(startTimer);
        startTimer = null;
      }
      if (disposed) return;
      if (manualRestart) {
        manualRestart = false;
        appendAudit({ kind: "overlay", state: "restart", wasReady });
        return;
      }
      if (!wasReady) failOverlay(stderr.trim() || "the overlay helper exited before it became ready");
      appendAudit({ kind: "overlay", state: "exit", wasReady });
      if (paused && restartCount < 2) {
        restartCount += 1;
        const retry = setTimeout(() => {
          if (!disposed && child === null) ensureOverlay();
        }, 4000);
        if (typeof retry.unref === "function") retry.unref();
      }
    });
  }

  function restartOverlay() {
    if (disposed) return;
    const proc = child;
    manualRestart = proc !== null;
    if (proc !== null) {
      child = null;
      ready = false;
      starting = false;
      pending = [];
      try {
        proc.stdin.write("exit\n");
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, 1200);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }
    const restartTimer = setTimeout(() => {
      if (!disposed) ensureOverlay();
    }, 700);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
    appendAudit({ kind: "overlay", state: "restart-requested" });
  }

  function setPaused(next, source) {
    if (paused === next) return;
    const busyNow = active > 0 || activeShell > 0;
    paused = next;
    persistPaused();
    appendAudit({ kind: next ? "pause" : "resume", source, busy: next ? busyNow : false });
    pushRecent({ ts: Date.now(), kind: next ? "pause" : "resume", source });
    ensureOverlay();
    if (next) {
      if (config.cancelOnPause && (active > 0 || activeShell > 0)) cancelActiveSession("pause");
      if (active > 0 || activeShell > 0) showPausedBusy();
      else showPaused();
    } else if (ready) {
      showActive(lastTool);
      scheduleHide(2500);
    }
  }

  function isCancelReady() {
    try {
      return typeof ctx?.get?.("sessionController")?.cancel === "function";
    } catch {
      return false;
    }
  }

  function cancelActiveSession(source = "panel") {
    const sessionId = lastActiveSessionId;
    if (sessionId === null) {
      appendAudit({ kind: "cancel-turn", ok: false, reason: "no-active-session", source });
      return false;
    }
    try {
      const controller = typeof ctx?.get === "function" ? ctx.get("sessionController") : undefined;
      if (controller === null || controller === undefined || typeof controller.cancel !== "function") {
        appendAudit({ kind: "cancel-turn", ok: false, reason: "service-unavailable", session: sessionId, source });
        return false;
      }
      controller.cancel({ sessionId });
      appendAudit({ kind: "cancel-turn", ok: true, session: sessionId, source });
      pushRecent({ ts: Date.now(), kind: "cancel", session: sessionId });
      return true;
    } catch (error) {
      appendAudit({ kind: "cancel-turn", ok: false, error: String(error), session: sessionId, source });
      warn(`could not cancel the active turn: ${String(error)}`);
      return false;
    }
  }

  function stopNow(source) {
    if (!paused) setPaused(true, source);
    const cancelled = cancelActiveSession(source);
    appendAudit({ kind: "stop", source, cancelled });
    return cancelled;
  }

  function isDesktopTool(execution) {
    const name = execution?.name;
    if (typeof name !== "string") return false;
    return config.toolPrefixes.some((prefix) => name.startsWith(prefix));
  }

  function shellCommandOf(execution) {
    const args = execution?.arguments;
    if (args !== null && typeof args === "object") {
      for (const key of ["command", "cmd", "script"]) {
        if (typeof args[key] === "string" && args[key] !== "") return args[key];
      }
    }
    return typeof args === "string" ? args : "";
  }

  function firstShellPattern(command) {
    if (typeof command !== "string" || command === "") return null;
    for (const candidate of shellRegexps) {
      if (candidate.regexp.test(command)) return candidate.source;
    }
    return null;
  }

  function workdirOf(execution) {
    const args = execution?.arguments;
    if (args !== null && typeof args === "object") {
      for (const key of ["workdir", "cwd", "dir"]) {
        if (typeof args[key] === "string" && args[key] !== "") return args[key];
      }
    }
    return "";
  }

  function shellRiskOf(execution) {
    if (typeof execution?.name !== "string") return null;
    if (!config.shellTools.includes(execution.name)) return null;
    const command = shellCommandOf(execution);
    if (command === "") return null;
    const direct = firstShellPattern(command);
    if (direct !== null) return { pattern: direct, source: "command", file: null };
    const workdir = workdirOf(execution);
    for (const candidate of scriptCandidates(command)) {
      const text = readScriptText(candidate, workdir);
      if (text === null) continue;
      const hit = firstShellPattern(text);
      if (hit !== null) return { pattern: hit, source: "script", file: candidate };
    }
    return null;
  }

  function isRiskyShell(execution) {
    return shellRiskOf(execution) !== null;
  }

  function showShell(tool, hit, source) {
    send(
      `show\t${encoded(TEXT.shellTitle(shortToolName(tool)))}\t${encoded(TEXT.shellHint(hotkey.label, hit || "shell", source))}`,
    );
  }

  function beginShell(execution) {
    activeShell += 1;
    lastShellTool = execution.name;
    if (typeof execution.agent?.id === "string") lastActiveSessionId = execution.agent.id;
    const command = shellCommandOf(execution);
    const risk = shellRiskOf(execution) ?? { pattern: "shell", source: "command", file: null };
    inflightShell.set(execution.callId, { startedAt: Date.now(), pattern: risk.pattern, source: risk.source });
    ensureOverlay();
    if (!paused) showShell(execution.name, risk.pattern, risk.source);
    appendAudit({
      kind: "shell-start",
      tool: execution.name,
      pattern: risk.pattern,
      source: risk.source,
      script: risk.file,
      command: summarizeCommand(command),
      session: execution.agent?.id ?? null,
    });
  }

  function endShell(execution, result) {
    activeShell = Math.max(0, activeShell - 1);
    const record = inflightShell.get(execution.callId);
    inflightShell.delete(execution.callId);
    const ok = result?.isError !== true;
    const ms = record === undefined ? 0 : Math.max(0, Date.now() - record.startedAt);
    appendAudit({ kind: "shell-end", tool: execution.name, ok, ms, session: execution.agent?.id ?? null });
    pushRecent({
      ts: Date.now(),
      kind: "shell",
      tool: shortToolName(execution.name),
      ok,
      ms,
      pattern: record?.pattern ?? "",
      args: summarizeCommand(shellCommandOf(execution)),
    });
    if (paused) {
      if (active === 0 && activeShell === 0) showPaused();
      return;
    }
    if (ok) showShell(execution.name, record?.pattern || "shell", record?.source || "command");
    scheduleHide();
  }

  function onInjectedInput(kind, processName, windowTitle) {
    if (!config.injectWatch) return;
    if (Date.now() < muteUntil) return;
    const now = Date.now();
    lastInjection = { at: now, kind, process: processName, window: windowTitle };
    if (now - injectionEpisodeStart > 4000) {
      injectionEpisodeStart = now;
      appendAudit({
        kind: "injected-input",
        event: kind,
        process: processName,
        window: summarizeCommand(windowTitle),
        during: active > 0 ? lastTool : activeShell > 0 ? lastShellTool : null,
        paused,
      });
      pushRecent({
        ts: now,
        kind: "inject",
        event: kind,
        process: processName || "unknown",
        window: summarizeCommand(windowTitle),
        paused,
      });
    }
    if (paused) {
      ensureOverlay();
      send(`paused\t${encoded(TEXT.pausedInjectedTitle)}\t${encoded(TEXT.pausedInjectedHint(hotkey.label, processName))}`);
      return;
    }
    if (active > 0 || activeShell > 0) return;
    if (kind === "key" && config.injectKeyBanner !== true) return;
    ensureOverlay();
    send(`show\t${encoded(TEXT.injectedTitle)}\t${encoded(TEXT.injectedHint(processName))}`);
    scheduleHide(8000);
  }

  function beginDesktop(execution) {
    active += 1;
    lastTool = shortToolName(execution.name);
    lastAt = Date.now();
    if (typeof execution.agent?.id === "string") lastActiveSessionId = execution.agent.id;
    inflight.set(execution.callId, { startedAt: lastAt, tool: execution.name });
    ensureOverlay();
    if (!paused) showActive(lastTool);
    appendAudit({
      kind: "start",
      tool: execution.name,
      session: execution.agent?.id ?? null,
      args: summarizeArguments(execution.arguments),
    });
  }

  function endDesktop(execution, result) {
    active = Math.max(0, active - 1);
    const record = inflight.get(execution.callId);
    inflight.delete(execution.callId);
    const ok = result?.isError !== true;
    const ms = record === undefined ? 0 : Math.max(0, Date.now() - record.startedAt);
    appendAudit({ kind: "end", tool: execution.name, ok, ms, session: execution.agent?.id ?? null });
    pushRecent({
      ts: Date.now(),
      kind: "tool",
      tool: shortToolName(execution.name),
      ok,
      ms,
      args: summarizeArguments(execution.arguments),
    });
    if (paused) {
      if (active === 0 && activeShell === 0) showPaused();
      return;
    }
    if (ok) showActive(lastTool);
    scheduleHide();
  }

  function stateSnapshot() {
    return {
      ok: true,
      version: VERSION,
      enabled: config.enabled,
      paused,
      hotkey: hotkey.label,
      hotkeyOk,
      stopHotkey: stopHotkey.label,
      stopHotkeyOk,
      cancelReady: isCancelReady(),
      injectWatch: injectWatchOk,
      overlay: overlayStatus(),
      overlayError,
      active,
      activity: active > 0 ? "desktop" : activeShell > 0 ? "shell" : null,
      lastTool,
      lastAt,
      lastInjection,
      muteUntil,
      canCancel: active > 0 || activeShell > 0,
      operations: recent.slice(0, 30),
      logPath: auditPath,
      updatedAt: Date.now(),
    };
  }

  function respond(response, status, body) {
    try {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(payload),
      });
      response.end(payload);
    } catch {
      /* the socket may already be gone */
    }
  }

  /**
   * Ask the host's own request gate before serving a route. DSH's Connection
   * service runs both its Host/Origin fence and its browser login; a missing
   * gate is treated as a refusal so an older host can never expose these
   * routes by accident.
   */
  function hostAdmission(scoped, request) {
    try {
      const connection =
        (typeof scoped?.get === "function" ? scoped.get("connection") : undefined) ??
        (typeof ctx?.get === "function" ? ctx.get("connection") : undefined);
      const gate = connection?.requestRejection;
      if (typeof gate !== "function") return 401;
      const rejection = gate.call(connection, request);
      return typeof rejection === "number" ? rejection : null;
    } catch {
      return 401;
    }
  }

  function readBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      request.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text === "" ? {} : JSON.parse(text));
        } catch (error) {
          reject(error);
        }
      });
      request.on("error", reject);
    });
  }

  function registerRoutes() {
    if (typeof ctx?.inject !== "function") return;
    try {
      ctx.inject(["webServer"], (scoped) => {
        if (typeof scoped?.webServer?.register !== "function") return;
        try {
          const stateRoute = scoped.webServer.register({
            kind: "exact",
            path: STATE_ROUTE,
            handler: (request, response) => {
              try {
                const rejection = hostAdmission(scoped, request);
                if (rejection !== null) {
                  respond(response, rejection, { error: "not admitted" });
                  return;
                }
                if (request.method !== "GET") {
                  respond(response, 405, { error: "method not allowed" });
                  return;
                }
                respond(response, 200, stateSnapshot());
              } catch (error) {
                respond(response, 500, { error: String(error) });
              }
            },
          });
          disposers.push(stateRoute);
        } catch (error) {
          warn(`could not register ${STATE_ROUTE}: ${String(error)}`);
        }
        try {
          const controlRoute = scoped.webServer.register({
            kind: "exact",
            path: CONTROL_ROUTE,
            handler: (request, response) => {
              const rejection = hostAdmission(scoped, request);
              if (rejection !== null) {
                respond(response, rejection, { error: "not admitted" });
                return;
              }
              if (request.method !== "POST") {
                respond(response, 405, { error: "method not allowed" });
                return;
              }
              readBody(request).then(
                (body) => {
                  try {
                    const action = body?.action;
                    const allowed = [
                      "pause",
                      "resume",
                      "toggle",
                      "mute",
                      "unmute",
                      "restart-overlay",
                      "cancel-turn",
                      "stop-now",
                    ];
                    if (!allowed.includes(action)) {
                      respond(response, 400, {
                        error:
                          "expected { action: 'pause' | 'resume' | 'toggle' | 'mute' | 'unmute' | 'restart-overlay' | 'cancel-turn' | 'stop-now' }",
                      });
                      return;
                    }
                    if (action === "pause") setPaused(true, "panel");
                    else if (action === "resume") setPaused(false, "panel");
                    else if (action === "toggle") setPaused(!paused, "panel");
                    else if (action === "mute") muteUntil = Date.now() + 10 * 60 * 1000;
                    else if (action === "unmute") muteUntil = 0;
                    else if (action === "stop-now") {
                      const cancelled = stopNow("panel");
                      respond(response, 200, { ...stateSnapshot(), cancelled });
                      return;
                    } else if (action === "cancel-turn") {
                      const cancelled = cancelActiveSession("panel");
                      respond(response, 200, { ...stateSnapshot(), cancelled });
                      return;
                    } else restartOverlay();
                    respond(response, 200, stateSnapshot());
                  } catch (error) {
                    respond(response, 500, { error: String(error) });
                  }
                },
                (error) => respond(response, 400, { error: String(error) }),
              );
            },
          });
          disposers.push(controlRoute);
        } catch (error) {
          warn(`could not register ${CONTROL_ROUTE}: ${String(error)}`);
        }
      });
    } catch (error) {
      warn(`could not inject the web server: ${String(error)}`);
    }
  }

  function installDispatchHooks() {
    try {
      if (typeof ctx?.tools?.guard === "function") {
        const off = ctx.tools.guard((execution) => {
          if (!paused) return undefined;
          if (isDesktopTool(execution)) return TEXT.denied(hotkey.label);
          const risk = shellRiskOf(execution);
          if (risk !== null) return TEXT.deniedShell(hotkey.label, risk.pattern, risk.source);
          return undefined;
        });
        disposers.push(off);
      }
    } catch (error) {
      warn(`could not install the pause guard: ${String(error)}`);
    }

    try {
      const off = ctx.on("tools/execute", async (execution, next) => {
        const desktop = isDesktopTool(execution);
        const shell = !desktop && isRiskyShell(execution);
        if (!desktop && !shell) return next();
        try {
          if (desktop) beginDesktop(execution);
          else beginShell(execution);
        } catch {
          /* an observation failure must not fail the tool call */
        }
        try {
          const result = await next();
          try {
            if (desktop) endDesktop(execution, result);
            else endShell(execution, result);
          } catch {
            /* same */
          }
          return result;
        } catch (error) {
          try {
            if (desktop) endDesktop(execution, { isError: true });
            else endShell(execution, { isError: true });
          } catch {
            /* same */
          }
          throw error;
        }
      });
      disposers.push(off);
    } catch (error) {
      warn(`could not observe tool dispatch: ${String(error)}`);
    }
  }

  function dispose() {
    disposed = true;
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (prewarmTimer !== null) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
    if (startTimer !== null) {
      clearTimeout(startTimer);
      startTimer = null;
    }
    for (const off of disposers.splice(0)) {
      try {
        off();
      } catch {
        /* the owning context may already be gone */
      }
    }
    const proc = child;
    child = null;
    ready = false;
    starting = false;
    if (proc !== null) {
      try {
        proc.stdin.write("exit\n");
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, 1500);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }
  }

  if (!config.enabled) {
    return {
      config,
      state: () => stateSnapshot(),
      ensureOverlay,
      dispose,
    };
  }

  ensureDirectory();
  appendAudit({
    kind: "boot",
    version: VERSION,
    hotkey: hotkey.label,
    stopHotkey: stopHotkey.label,
    paused,
    cancelReady: isCancelReady(),
  });

  installDispatchHooks();
  registerRoutes();

  if (config.prewarm) {
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      ensureOverlay();
    }, 1200);
    if (typeof prewarmTimer.unref === "function") prewarmTimer.unref();
  }

  return {
    config,
    state: () => stateSnapshot(),
    ensureOverlay,
    setPaused,
    dispose,
  };
}

/**
 * Plugin entry point. Never throws.
 * @param ctx host cordis context
 * @param config the loader row's config
 */
export function apply(ctx, config) {
  try {
    const warn = makeLogger(ctx);
    const resolved = normalizeConfig(config);
    const guard = createGuard(ctx, resolved, warn);
    if (typeof ctx?.effect === "function") {
      ctx.effect(() => () => guard.dispose());
    }
  } catch (error) {
    try {
      console.warn(`[${PACKAGE_ID}] disabled: ${String(error)}`);
    } catch {
      /* nothing left to do */
    }
  }
}
