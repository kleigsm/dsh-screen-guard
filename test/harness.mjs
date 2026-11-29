/**
 * Standalone harness for dsh-screen-guard 0.2.0 host logic.
 * Runs without DSH: a mock cordis ctx plus the real overlay process.
 * Verifies: risky-shell detection, pause guard (desktop/shell), injected-input
 * reporting through the low-level hooks, audit log, and the web routes.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const home = mkdtempSync(join(tmpdir(), "screen-guard-test-"));
process.env.DSH_HOME = home;
const logDir = join(home, "audit-logs");
const auditPath = join(logDir, "audit.jsonl");

const routes = [];
const guards = [];
const handlers = {};
const effects = [];
const cancellations = [];
const cancelController = {
  cancel(request) {
    cancellations.push(request);
    return { accepted: true };
  },
};

const connection = {
  requestRejection(request) {
    return request?.headers?.["x-test-deny"] === "1" ? 401 : undefined;
  },
};

const ctx = {
  logger: null,
  tools: {
    guard(fn) {
      guards.push(fn);
      return () => {};
    },
  },
  on(event, fn) {
    handlers[event] = fn;
    return () => {};
  },
  inject(_services, cb) {
    cb({
      webServer: {
        register(route) {
          routes.push(route);
          return () => {};
        },
        protocol: "http:",
      },
      get(name) {
        return name === "connection" ? connection : undefined;
      },
    });
  },
  get(name) {
    if (name === "sessionController") return cancelController;
    if (name === "connection") return connection;
    return undefined;
  },
  effect(cb) {
    const cleanup = cb();
    if (typeof cleanup === "function") effects.push(cleanup);
  },
};

const mod = await import(new URL("../index.js", import.meta.url).href);
mod.apply(ctx, { hotkey: "Ctrl+Alt+F9", prewarm: false, idleHideMs: 3000, injectWatch: true, logDir });
console.log(`apply: ${guards.length} guard(s), ${routes.length} route(s), ${Object.keys(handlers).length} handler(s)`);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
function readAudit() {
  try {
    return readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}
async function waitFor(predicate, timeout = 20000, interval = 200) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return true;
    await sleep(interval);
  }
  return false;
}
function pressHotkey() {
  const code = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class __HK { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }';
[__HK]::keybd_event(0x11,0,0,[UIntPtr]::Zero);
[__HK]::keybd_event(0x12,0,0,[UIntPtr]::Zero);
[__HK]::keybd_event(0x78,0,0,[UIntPtr]::Zero);
Start-Sleep -Milliseconds 60;
[__HK]::keybd_event(0x78,0,2,[UIntPtr]::Zero);
[__HK]::keybd_event(0x12,0,2,[UIntPtr]::Zero);
[__HK]::keybd_event(0x11,0,2,[UIntPtr]::Zero);
`;
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", code], { stdio: "ignore", windowsHide: true });
}
function injectKey() {
  const code = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class __IK { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }';
[__IK]::keybd_event(0x87,0,0,[UIntPtr]::Zero);
Start-Sleep -Milliseconds 60;
[__IK]::keybd_event(0x87,0,2,[UIntPtr]::Zero);
`;
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", code], { stdio: "ignore", windowsHide: true });
}
function mockResponse() {
  const response = {
    status: 0,
    payload: "",
    writeHead(status) {
      response.status = status;
    },
    end(payload) {
      response.payload = String(payload ?? "");
      response.done();
    },
  };
  response.done = () => {};
  response.finished = new Promise((done) => {
    response.done = done;
  });
  return response;
}
function routeOf(suffix) {
  return routes.find((route) => String(route.path).endsWith(suffix));
}
async function callState(headers = {}) {
  const route = routeOf("/state");
  const response = mockResponse();
  await route.handler({ method: "GET", headers }, response);
  await response.finished;
  return { status: response.status, body: JSON.parse(response.payload) };
}
async function callControl(action, headers = {}) {
  const route = routeOf("/control");
  const request = Readable.from([Buffer.from(JSON.stringify({ action }))]);
  request.method = "POST";
  request.headers = headers;
  const response = mockResponse();
  await route.handler(request, response);
  await response.finished;
  return { status: response.status, body: JSON.parse(response.payload) };
}

try {
  // 1. A risky shell command must be detected, shown and logged.
  const execute = handlers["tools/execute"];
  const result = await execute(
    {
      name: "pwsh",
      arguments: { command: 'python -c "import pyautogui; pyautogui.click()" --password=Hunter2' },
      callId: "call-1",
      agent: { id: "test-session" },
      signal: new AbortController().signal,
    },
    async () => ({ isError: false, content: [] }),
  );
  console.log(`shell execute ok=${!result.isError}`);
  const rawAudit = readFileSync(auditPath, "utf8");
  console.log(`audit-in-custom-dir=${rawAudit.includes('"kind":"boot"')} redacted=${!rawAudit.includes("Hunter2")}`);

  const ready = await waitFor(() => readAudit().some((entry) => entry.kind === "overlay" && entry.state === "ready"));
  const readyEntry = readAudit().find((entry) => entry.kind === "overlay" && entry.state === "ready");
  console.log(`overlay ready=${ready} injectWatch=${readyEntry?.injectWatch}`);
  console.log(`shell events: ${readAudit().filter((entry) => entry.kind.startsWith("shell-")).map((entry) => entry.kind).join(",")}`);

  // 1b. A script file that contains the automation code, invoked without any keyword.
  const scriptDir = join(home, "scripts");
  mkdirSync(scriptDir, { recursive: true });
  const scriptPath = join(scriptDir, "click.py");
  writeFileSync(scriptPath, "import pyautogui\npyautogui.click()\n", "utf8");
  await execute(
    {
      name: "pwsh",
      arguments: { command: `python "${scriptPath}"`, workdir: home },
      callId: "call-2",
      agent: { id: "test-session" },
      signal: new AbortController().signal,
    },
    async () => ({ isError: false, content: [] }),
  );
  const scriptEvent = readAudit().find((entry) => entry.kind === "shell-start" && entry.source === "script");
  console.log(`script scan source=${scriptEvent?.source} pattern=${scriptEvent?.pattern} script=${scriptEvent?.script}`);

  // 2. Injected input (a real low-level hook event) must be recorded.
  injectKey();
  const injected = await waitFor(() => readAudit().some((entry) => entry.kind === "injected-input"), 8000);
  const injectionEntry = readAudit().find((entry) => entry.kind === "injected-input");
  console.log(`injected detected=${injected} process=${injectionEntry?.process} window=${injectionEntry?.window?.slice(0, 40)}`);

  // 3. Guard must allow while running, deny the right things after pause.
  console.log(`guard idle desktop: ${guards[0]({ name: "mcp__windows__Click", arguments: {}, callId: "g0" }) ?? "allow"}`);

  pressHotkey();
  const paused = await waitFor(() => readAudit().some((entry) => entry.kind === "pause" && entry.source === "hotkey"), 8000);
  console.log(`paused by hotkey=${paused}`);
  console.log(`guard paused desktop: ${guards[0]({ name: "mcp__windows__Click", arguments: {}, callId: "g1" }) ? "DENY" : "allow"}`);
  console.log(`guard paused benign shell: ${guards[0]({ name: "pwsh", arguments: { command: "echo hello" }, callId: "g2" }) ? "DENY" : "allow"}`);
  console.log(`guard paused risky shell: ${guards[0]({ name: "pwsh", arguments: { command: 'python -c "import pyautogui"' }, callId: "g3" }) ? "DENY" : "allow"}`);
  console.log(`guard paused script shell: ${guards[0]({ name: "pwsh", arguments: { command: `python "${scriptPath}"`, workdir: home }, callId: "g4" }) ? "DENY" : "allow"}`);

  // 4. Web routes: the host gate must refuse unadmitted requests, then the
  // panel's own requests must go through.
  const deniedState = await callState({ "x-test-deny": "1" });
  console.log(`/state denied ${deniedState.status}`);
  const deniedControl = await callControl("resume", { "x-test-deny": "1" });
  console.log(`/control denied ${deniedControl.status}`);
  const state = await callState();
  console.log(`/state ${state.status} paused=${state.body.paused} activity=${state.body.activity} ops=${state.body.operations.length}`);
  const resumed = await callControl("resume");
  console.log(`/control resume ${resumed.status} paused=${resumed.body.paused}`);

  // 5. Mute / unmute / restart controls.
  const muted = await callControl("mute");
  console.log(`/control mute ${muted.status} active=${muted.body.muteUntil > Date.now()}`);
  const unmuted = await callControl("unmute");
  console.log(`/control unmute ${unmuted.status} active=${unmuted.body.muteUntil > Date.now()}`);
  const cancelled = await callControl("cancel-turn");
  console.log(`/control cancel-turn ${cancelled.status} cancelled=${cancelled.body.cancelled} session=${cancellations[0]?.sessionId}`);
  const stopped = await callControl("stop-now");
  console.log(`/control stop-now ${stopped.status} paused=${stopped.body.paused} cancelled=${stopped.body.cancelled} cancelReady=${stopped.body.cancelReady}`);
  const resumedAgain = await callControl("resume");
  console.log(`/control resume2 ${resumedAgain.status} paused=${resumedAgain.body.paused}`);
  const restarted = await callControl("restart-overlay");
  console.log(`/control restart ${restarted.status} overlay=${restarted.body.overlay}`);
  await sleep(2500);

  // Allow the overlay to settle, then dispose.
  await sleep(800);
  console.log("audit kinds:", readAudit().map((entry) => entry.kind).join(","));
} finally {
  for (const cleanup of effects) {
    try {
      cleanup();
    } catch {
      /* ignore */
    }
  }
  await sleep(1500);
}
