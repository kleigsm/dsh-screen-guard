# dsh-screen-guard

[![npm](https://img.shields.io/npm/v/dsh-screen-guard?color=4d6bfe)](https://www.npmjs.com/package/dsh-screen-guard)

让 DSH 操作电脑屏幕这件事**看得见、记得下、随时拦得住**（Windows）。

DSH 的桌面能力默认没有任何屏幕提示；更隐蔽的是——即使不用 Windows-MCP，`pwsh` 里跑一段 `pyautogui` / `ctypes` 脚本、或者一个 skill 自带脚本，一样能直接动鼠标键盘。这个插件覆盖三层：

1. **桌面工具**：`mcp__windows__*`，以及配置里的其他桌面插件前缀（`pilot_` / `computer_` / `desktop_`）。
2. **高风险命令行**：`pwsh` / `bash` 里出现 `pyautogui`、`keybd_event`、`SendKeys`、`Start-Process`、`ImageGrab`、`BitBlt` 等关键词时提示并记录（暂停时一并拦截）。命令里引用的 `.py` / `.ps1` 等脚本文件也会被读取检查，覆盖“`python click.py` 命令本身没有关键词”的情况。
3. **模拟输入钩子**：提示助手进程挂 `WH_KEYBOARD_LL` / `WH_MOUSE_LL`，用 `LLKHF_INJECTED` / `LLMHF_INJECTED` 识别“程序模拟的输入”——不管来源是脚本、别的插件还是哪个 skill，都会提示并记录前台窗口。

提示层是**置顶、鼠标穿透、不抢焦点**的：屏幕四周出现一圈 DSH 蓝色边框，顶部出现横幅，最后一次活动 12 秒后自动收起。全屏应用在前台时横幅自动收起（只保留边框），退出全屏恢复。

提示层使用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` 做**截图隔离**：人能看到边框和横幅，但 DSH 自己截图、`pyautogui` 截屏、系统截图/录屏里都不会出现它们——模型的视觉不会被边框污染，也不会被横幅挡住内容。需要录进画面时把 `excludeFromCapture` 设为 `false`。

## 功能

- **屏幕提示**：桌面工具、命中关键词的命令行、检测到的模拟输入，三种活动都有明确横幅。
- **操作记录**：桌面调用、命令行、模拟输入、暂停/恢复写入审计日志（开始/结果、耗时、参数摘要、会话 id）。
- **暂停 / 紧急停止**：`Ctrl+Alt+Esc` 暂停后续桌面操作；`Ctrl+Alt+Shift+Esc` 是紧急停止（暂停 + `session.cancel` 取消当前回合）。面板的「结束桌面操作」做同样的事，`cancelOnPause: true` 可让暂停热键也取消回合。
- **面板**：DSH 窗口右下角盾牌浮标显示状态、最近 30 条记录、暂停/继续、结束桌面操作、重启提示进程、静音注入提示；点击面板外或按 Esc 关闭。
- **低上下文成本**：不注册任何模型工具，也不注入 system prompt 段落。

## 环境要求

- Windows 10 2004+ 或 Windows 11（截图隔离依赖 `WDA_EXCLUDEFROMCAPTURE`）
- Windows PowerShell 5.1（`powershell.exe`）
- dsh `>= 0.2.2-rc.1`

## 安装

从 GitHub：

```powershell
dsh plugin --profile <你的 profile> add github:kleigsm/dsh-screen-guard
```

从 npm：

```powershell
dsh plugin --profile <你的 profile> add dsh-screen-guard
```

本地开发目录：

```powershell
dsh plugin --profile <你的 profile> add <仓库目录的绝对路径>
```

装好后 DSH 右下角出现「屏幕守护」浮标即生效。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `screen-guard` 行的 config，例如：

```yaml
- id: screen-guard
  name: dsh-screen-guard
  config:
    hotkey: Ctrl+Alt+Esc              # 暂停/恢复热键
    stopHotkey: Ctrl+Alt+Shift+Esc    # 紧急停止：暂停 + 取消当前回合
    toolPrefixes:                      # 第一层：哪些工具算“桌面操作”
      - mcp__windows__
      - pilot_
      - computer_
      - desktop_
    shellTools: [pwsh, bash]           # 第二层：检查哪些命令行工具
    shellPatterns:                     # 命中任意一条就提示/暂停时拦截
      - pyautogui
      - pywinauto
      - keybd_event
      - mouse_event
      - sendkeys
      - start-process
      - imagegrab
      - bitblt
      - "windows\\.forms"
    injectWatch: true                  # 第三层：模拟输入钩子
    injectKeyBanner: false             # 键盘注入（如中文输入法）只记录、不弹横幅
    excludeFromCapture: true           # 截图/录屏中隐藏提示层（人仍可见）
    cancelOnPause: false               # true = 暂停时同时取消当前回合
    logDir: ""                         # 默认 %USERPROFILE%\.dsh\screen-guard；可设 D:\logs\screen-guard
    logMaxBytes: 4194304
    logRotations: 3                    # 保留 audit.1..3；0 = 超限时截断
    redactSensitive: true              # 日志里的 password/token 等自动掩码
    idleHideMs: 12000
    prewarm: true                      # 开机预热提示进程（热键可立即使用）
```

## 记录文件位置

默认 `%USERPROFILE%\.dsh\screen-guard\audit.jsonl`，可放任意盘。两种覆盖方式（优先级从高到低）：

1. `%USERPROFILE%\.dsh\screen-guard\settings.json`：
   ```json
   { "logDir": "D:\\logs\\screen-guard" }
   ```
   改完重载插件（或重启 DSH）生效。
2. 上面的 `config.logDir`。

`logDir` 支持 `%ENV%` 和 `~`；相对路径按 `.dsh\screen-guard` 解析。日志按 `logMaxBytes` 轮转，保留 `logRotations` 份；`state.json`（暂停状态，几十字节）仍在 `.dsh\screen-guard`。

## 工作原理

- Host 半 `index.js`：监听 `tools/execute` 观测桌面/命令行调用；`tools.guard()` 在暂停时拒绝调用；Web 路由先经过 DSH `connection.requestRejection` 的 Host/Origin + 登录准入，再提供状态与面板控制；审计日志独立于会话记录。
- `overlay.ps1`：WinForms 提示层、全局热键、低层键鼠钩子；与 Host 通过行协议通信。
- `client.js`：`shell.overlay` 中的浮标与最近记录面板。
- `test/harness.mjs`：不启动 DSH 的 Host 逻辑测试（mock ctx + 真实提示进程）。

## 已验证

在 Windows 11 + dsh 0.2.2-rc.1 上实测：

- 真实 `mcp__windows__Screenshot`：边框 + 横幅出现，审计记录 start/end（参数摘要、耗时、成功）。
- 热键与面板暂停/恢复：审计记录 `source:"hotkey"` / `"panel"`；暂停时桌面工具被 `tools.guard()` 拒绝。
- 截图隔离：关闭隔离时 GDI 截图能截到整圈边框，开启后 GDI/Pillow 抓屏均看不到提示层；窗口 `affinity=0x11` 且可见。
- 模拟输入：独立进程注入按键时，无 DSH 工具在跑也能记录 `injected-input`（含前台窗口）。
- 脚本扫描：`python click.py`（命令无关键词、脚本含 `pyautogui`）识别为 `source:"script"`。
- 面板控制：暂停/继续、结束桌面操作（暂停 + `session.cancel`）、重启提示进程、静音注入提示均通过。
- 日志：自定义 `logDir` 生效，`password=...` 自动脱敏；日志轮转可用。

**0.4.0**

- 紧急停止热键 `Ctrl+Alt+Shift+Esc` 注册成功（`stopHotkeyOk:true`）；启动日志 `cancelReady:true`。
- 面板「结束桌面操作」= 暂停 + 取消当前回合；取消接口不可用时会在面板里提示。
- 点击面板外或按 Esc 关闭；徽标改为盾牌 + 状态点 + 8px 圆角，使用 DSH 主题色。

运行测试：

```powershell
node test/harness.mjs
```

## 已知边界

- 仅支持 Windows。
- 第二层是**启发式**：关键词能覆盖常见脚本形态，但混淆/编译后的程序可能绕过；UIAutomation（如 `pywinauto` 通过 UIA Invoke）不产生注入输入，第三层也看不到。
- 低层钩子看不到发往**更高权限窗口**（管理员/UAC）的输入；用户自己的 AutoHotkey、远程桌面注入会被识别为“模拟输入”，只能拿到前台目标窗口，拿不到注入来源进程。中文输入法（搜狗等）也可能用 `SendInput` 注入按键，默认只记日志、不弹横幅；需要时把 `injectKeyBanner` 设为 `true`。
- `run_in_background` 启动的脚本在工具返回后不再算 in-flight：面板「结束桌面操作」覆盖不到，需要在 DSH 的后台任务里结束。
- 截图隔离依赖 Windows 10 2004+；极旧系统或个别特殊采集实现可能仍会截到提示层；它也会让屏幕录像/共享看不到提示。
- **安全边界**：插件与 agent 同用户同权限，agent 可以修改插件文件、杀提示进程、删日志或禁用插件。它是可见性与礼貌刹车，不是防恶意 agent 的安全机制；HTTP 路由已接入 DSH 宿主准入（Host/Origin + 登录），但同用户 agent 仍可改文件；需要更强隔离时，把插件装到 agent 写不到的位置（只读 ACL/独立账号）并做完整性校验。
- 审计日志含命令/参数/窗口标题摘要（默认已脱敏常见密码/token），请按需清理。
- 提示进程常驻约几十 MB；`prewarm: false` 可改为首次需要时才启动。

## License

[MIT](LICENSE)

## 贡献

Issue / PR 欢迎。提交前请运行 `node test/harness.mjs`；涉及 `overlay.ps1` 的改动请在 Windows 上手工验证提示层与截图隔离。
