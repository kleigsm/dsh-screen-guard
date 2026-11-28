# DSH Screen Guard — desktop overlay helper.
#
# Runs a small always-safe WinForms overlay:
#   * a thin orange border around every monitor while DSH is operating the screen,
#   * a compact top-center banner naming the current state and the hotkey,
#   * a global hotkey that toggles "pause" and is reported back to the host over stdout.
#   * click-through and no-activate: it never steals focus or a click.
#
# Protocol (one command per line on stdin; every text field is base64(UTF-8)):
#   show\t<b64 title>\t<b64 hint>
#   paused\t<b64 title>\t<b64 hint>
#   hide
#   exit
# stdout lines: hotkey-ok | hotkey-fail | ready | hotkey | bye
#
# Usage: powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File overlay.ps1 -Mods 3 -Vk 27

param(
  [int]$Mods = 3,
  [int]$Vk = 27,
  [int]$StopMods = 7,
  [int]$StopVk = 27,
  [int]$DemoSeconds = 0,
  [int]$ExcludeCapture = 1
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$source = @'
using System;
using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace DshScreenGuard
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    internal static class Native
    {
        public const int WM_HOTKEY = 0x0312;
        public const int WS_EX_TRANSPARENT = 0x20;
        public const int WS_EX_TOOLWINDOW = 0x80;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    }

    internal sealed class HotkeyWindow : NativeWindow
    {
        public const int HotkeyId = 0x5347;
        public const int StopHotkeyId = 0x5348;
        public event Action Pressed;
        public event Action StopPressed;

        public HotkeyWindow()
        {
            CreateHandle(new CreateParams());
        }

        public bool Register(uint mods, uint vk)
        {
            return Native.RegisterHotKey(this.Handle, HotkeyId, mods, vk);
        }

        public bool RegisterStop(uint mods, uint vk)
        {
            return Native.RegisterHotKey(this.Handle, StopHotkeyId, mods, vk);
        }

        public void Unregister()
        {
            try { Native.UnregisterHotKey(this.Handle, HotkeyId); } catch { }
            try { Native.UnregisterHotKey(this.Handle, StopHotkeyId); } catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Native.WM_HOTKEY)
            {
                int id = m.WParam.ToInt32();
                if (id == StopHotkeyId)
                {
                    Action stop = this.StopPressed;
                    if (stop != null) stop();
                    return;
                }
                Action handler = this.Pressed;
                if (handler != null) handler();
                return;
            }
            base.WndProc(ref m);
        }
    }

    internal delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    internal struct KbdLlHookStruct
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MsLlHookStruct
    {
        public int x;
        public int y;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr extraInfo;
    }

    /**
     * Watches for SYNTHETIC keyboard/mouse input (LLKHF_INJECTED / LLMHF_INJECTED).
     * Physical input is never reported, so this catches pyautogui, ctypes
     * mouse_event, SendInput, AutoHotkey and any desktop-control plugin — even
     * when the injection comes from a shell script the host cannot see through.
     * Reports at most one event per 1.2 s, with the current foreground window.
     */
    internal static class InjectWatcher
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_SYSKEYDOWN = 0x0104;

        private static IntPtr keyboardHook = IntPtr.Zero;
        private static IntPtr mouseHook = IntPtr.Zero;
        private static LowLevelProc keyboardProc;
        private static LowLevelProc mouseProc;
        private static int pending;              // 0 = none, 1 = key, 2 = mouse
        private static long lastEmitTicks;
        private static bool started;

        public static bool Start()
        {
            if (started) return true;
            try
            {
                keyboardProc = new LowLevelProc(KeyboardProc);
                mouseProc = new LowLevelProc(MouseProc);
                keyboardHook = Native.SetWindowsHookEx(WH_KEYBOARD_LL, keyboardProc, IntPtr.Zero, 0);
                mouseHook = Native.SetWindowsHookEx(WH_MOUSE_LL, mouseProc, IntPtr.Zero, 0);
                started = keyboardHook != IntPtr.Zero || mouseHook != IntPtr.Zero;
            }
            catch
            {
                started = false;
            }
            return started;
        }

        public static void Stop()
        {
            try { if (keyboardHook != IntPtr.Zero) Native.UnhookWindowsHookEx(keyboardHook); } catch { }
            try { if (mouseHook != IntPtr.Zero) Native.UnhookWindowsHookEx(mouseHook); } catch { }
            keyboardHook = IntPtr.Zero;
            mouseHook = IntPtr.Zero;
            started = false;
        }

        private static IntPtr KeyboardProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    int message = wParam.ToInt32();
                    if (message == WM_KEYDOWN || message == WM_SYSKEYDOWN)
                    {
                        KbdLlHookStruct info = (KbdLlHookStruct)Marshal.PtrToStructure(lParam, typeof(KbdLlHookStruct));
                        if ((info.flags & 0x10u) != 0u)
                        {
                            Interlocked.Exchange(ref pending, 1);
                        }
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(keyboardHook, nCode, wParam, lParam);
        }

        private static IntPtr MouseProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    MsLlHookStruct info = (MsLlHookStruct)Marshal.PtrToStructure(lParam, typeof(MsLlHookStruct));
                    if ((info.flags & 0x1u) != 0u)
                    {
                        Interlocked.Exchange(ref pending, 2);
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(mouseHook, nCode, wParam, lParam);
        }

        /** Called on the UI thread; emits at most one event per 1.2 s. */
        public static void Poll(Action<string, string, string> emit)
        {
            if (!started) return;
            int kind = Interlocked.Exchange(ref pending, 0);
            if (kind == 0) return;
            long now = DateTime.UtcNow.Ticks;
            if (now - lastEmitTicks < TimeSpan.TicksPerMillisecond * 1200) return;
            lastEmitTicks = now;
            string processName = "";
            string windowTitle = "";
            try
            {
                IntPtr hwnd = Native.GetForegroundWindow();
                if (hwnd != IntPtr.Zero)
                {
                    uint pid;
                    Native.GetWindowThreadProcessId(hwnd, out pid);
                    try { processName = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { }
                    StringBuilder sb = new StringBuilder(512);
                    Native.GetWindowText(hwnd, sb, sb.Capacity);
                    windowTitle = sb.ToString();
                }
            }
            catch { }
            emit(kind == 1 ? "key" : "mouse", processName, windowTitle);
        }
    }

    internal static class Fonts
    {
        public static Font Make(float size, FontStyle style)
        {
            foreach (string family in new string[] { "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI" })
            {
                try { return new Font(family, size, style); }
                catch { }
            }
            return new Font(SystemFonts.MessageBoxFont.FontFamily, size, style);
        }
    }

    internal sealed class MarkerForm : Form
    {
        public bool Pulse;

        public MarkerForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.Magenta;
            TransparencyKey = Color.Magenta;
            SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint, true);
            Bounds = SystemInformation.VirtualScreen;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (Program.ExcludeFromCapture)
            {
                try { Native.SetWindowDisplayAffinity(this.Handle, 0x11); } catch { }
            }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.None;
            Color inner = Pulse ? Color.FromArgb(77, 107, 254) : Color.FromArgb(60, 90, 230);
            foreach (Screen screen in Screen.AllScreens)
            {
                Rectangle sb = screen.Bounds;
                Rectangle r = new Rectangle(sb.X - this.Left + 2, sb.Y - this.Top + 2, sb.Width - 4, sb.Height - 4);
                using (Pen outer = new Pen(Color.FromArgb(150, 185, 255), 3f))
                using (Pen middle = new Pen(Color.FromArgb(95, 130, 255), 4f))
                using (Pen corner = new Pen(inner, 5f))
                {
                    g.DrawRectangle(outer, r);
                    r.Inflate(-3, -3);
                    g.DrawRectangle(middle, r);
                    r.Inflate(-4, -4);
                    g.DrawRectangle(corner, r);
                }
            }
        }
    }

    internal sealed class BannerForm : Form
    {
        private readonly Label title;
        private readonly Label hint;
        private readonly Panel accent;

        public BannerForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.FromArgb(22, 22, 22);
            Opacity = 1.0;
            Width = 600;
            Height = 80;
            Padding = new Padding(0);

            accent = new Panel();
            accent.Left = 0;
            accent.Top = 0;
            accent.Width = 6;
            accent.Height = Height;
            accent.BackColor = Color.FromArgb(77, 107, 254);

            title = new Label();
            title.Left = 20;
            title.Top = 10;
            title.Width = Width - 40;
            title.Height = 32;
            title.ForeColor = Color.White;
            title.Font = Fonts.Make(11.5f, FontStyle.Bold);
            title.TextAlign = ContentAlignment.MiddleLeft;
            title.BackColor = Color.Transparent;

            hint = new Label();
            hint.Left = 20;
            hint.Top = 44;
            hint.Width = Width - 40;
            hint.Height = 24;
            hint.ForeColor = Color.FromArgb(188, 188, 188);
            hint.Font = Fonts.Make(9f, FontStyle.Regular);
            hint.TextAlign = ContentAlignment.MiddleLeft;
            hint.BackColor = Color.Transparent;

            Controls.Add(accent);
            Controls.Add(title);
            Controls.Add(hint);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            if (Program.ExcludeFromCapture)
            {
                try { Native.SetWindowDisplayAffinity(this.Handle, 0x11); } catch { }
            }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public void Present(string titleText, string hintText, bool pausedState)
        {
            title.Text = titleText;
            hint.Text = hintText;
            accent.BackColor = pausedState ? Color.FromArgb(240, 176, 40) : Color.FromArgb(77, 107, 254);
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            this.Left = wa.Left + (wa.Width - Width) / 2;
            this.Top = wa.Top + 20;
            if (!this.Visible) this.Show();
        }
    }

    internal sealed class Overlay
    {
        public MarkerForm Marker;
        public BannerForm Banner;

        private string lastTitle = "";
        private string lastHint = "";
        private bool lastPaused;
        private bool bannerSuppressed;
        private Rectangle lastWorkingArea = Rectangle.Empty;

        public Overlay()
        {
            Marker = new MarkerForm();
            Banner = new BannerForm();
        }

        public void ShowActive(string title, string hint)
        {
            lastTitle = title;
            lastHint = hint;
            lastPaused = false;
            Marker.Show();
            Marker.Pulse = true;
            Marker.Invalidate();
            Banner.Present(title, hint, false);
            bannerSuppressed = false;
            ApplyFullscreen();
        }

        public void ShowPaused(string title, string hint)
        {
            lastTitle = title;
            lastHint = hint;
            lastPaused = true;
            Marker.Hide();
            Banner.Present(title, hint, true);
            bannerSuppressed = false;
        }

        public void HideAll()
        {
            Marker.Hide();
            Banner.Hide();
        }

        /** Re-check display bounds and fullscreen foreground; hides the banner on fullscreen apps. */
        public void Maintain()
        {
            Rectangle virtualScreen = SystemInformation.VirtualScreen;
            if (Marker.Bounds != virtualScreen)
            {
                Marker.Bounds = virtualScreen;
                Marker.Invalidate();
            }
            Rectangle working = Screen.PrimaryScreen.WorkingArea;
            if (Banner.Visible && working != lastWorkingArea)
            {
                Banner.Present(lastTitle, lastHint, lastPaused);
            }
            lastWorkingArea = working;
            ApplyFullscreen();
        }

        private void ApplyFullscreen()
        {
            if (lastPaused) return;
            bool fullscreen = IsFullscreenForeground();
            if (fullscreen && Banner.Visible)
            {
                Banner.Hide();
                bannerSuppressed = true;
            }
            else if (!fullscreen && bannerSuppressed)
            {
                Banner.Present(lastTitle, lastHint, false);
                bannerSuppressed = false;
            }
        }

        private static bool IsFullscreenForeground()
        {
            try
            {
                IntPtr hwnd = Native.GetForegroundWindow();
                if (hwnd == IntPtr.Zero) return false;
                uint pid;
                Native.GetWindowThreadProcessId(hwnd, out pid);
                if ((uint)System.Diagnostics.Process.GetCurrentProcess().Id == pid) return false;
                StringBuilder cls = new StringBuilder(256);
                Native.GetClassName(hwnd, cls, cls.Capacity);
                string name = cls.ToString();
                if (name == "Progman" || name == "WorkerW" || name == "Shell_TrayWnd" || name == "Shell_SecondaryTrayWnd") return false;
                RECT rect;
                if (!Native.GetWindowRect(hwnd, out rect)) return false;
                Rectangle bounds = Screen.FromHandle(hwnd).Bounds;
                return rect.Left <= bounds.Left + 1
                    && rect.Top <= bounds.Top + 1
                    && rect.Right >= bounds.Right - 1
                    && rect.Bottom >= bounds.Bottom - 1;
            }
            catch
            {
                return false;
            }
        }

        public void CloseAll()
        {
            try { Marker.Close(); } catch { }
            try { Banner.Close(); } catch { }
        }
    }

    public static class Program
    {
        private static readonly ConcurrentQueue<string> Queue = new ConcurrentQueue<string>();
        private static volatile bool stop;
        private static Overlay overlay;
        private static HotkeyWindow hotkey;
        private static bool hotkeyRegistered;

        /** When true, every overlay window is excluded from screen capture (WDA_EXCLUDEFROMCAPTURE). */
        internal static bool ExcludeFromCapture = true;

        [STAThread]
        public static int Run(uint mods, uint vk, uint stopMods, uint stopVk, int demoSeconds, int excludeCapture)
        {
            ExcludeFromCapture = excludeCapture != 0;
            try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            overlay = new Overlay();
            hotkey = new HotkeyWindow();
            hotkey.Pressed += delegate { Console.Out.WriteLine("hotkey"); Console.Out.Flush(); };
            hotkey.StopPressed += delegate { Console.Out.WriteLine("hotkey-stop"); Console.Out.Flush(); };
            try { hotkeyRegistered = hotkey.Register(mods, vk); } catch { hotkeyRegistered = false; }
            Console.Out.WriteLine(hotkeyRegistered ? "hotkey-ok" : "hotkey-fail");
            bool stopRegistered = false;
            try { stopRegistered = hotkey.RegisterStop(stopMods, stopVk); } catch { stopRegistered = false; }
            Console.Out.WriteLine(stopRegistered ? "hotkey-stop-ok" : "hotkey-stop-fail");
            bool injectOk = InjectWatcher.Start();
            Console.Out.WriteLine(injectOk ? "inject-ok" : "inject-fail");
            Console.Out.Flush();

            Thread reader = new Thread(ReadInput);
            reader.IsBackground = true;
            reader.Start();

            System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
            timer.Interval = 40;
            timer.Tick += delegate { Tick(); };
            timer.Start();

            System.Windows.Forms.Timer injectTimer = new System.Windows.Forms.Timer();
            injectTimer.Interval = 150;
            injectTimer.Tick += delegate
            {
                InjectWatcher.Poll(delegate(string kind, string processName, string windowTitle)
                {
                    Console.Out.WriteLine("inject\t" + kind + "\t" + B64(processName) + "\t" + B64(windowTitle));
                    Console.Out.Flush();
                });
            };
            injectTimer.Start();

            System.Windows.Forms.Timer maintainTimer = new System.Windows.Forms.Timer();
            maintainTimer.Interval = 2000;
            maintainTimer.Tick += delegate { try { overlay.Maintain(); } catch { } };
            maintainTimer.Start();

            if (demoSeconds > 0)
            {
                System.Windows.Forms.Timer demo = new System.Windows.Forms.Timer();
                demo.Interval = Math.Max(1, demoSeconds) * 1000;
                demo.Tick += delegate { demo.Stop(); stop = true; };
                demo.Start();
                Queue.Enqueue("show\t" + B64("DSH 正在操作屏幕") + "\t" + B64("按 Ctrl+Alt+Esc 暂停 · Press Ctrl+Alt+Esc to pause"));
            }

            Console.Out.WriteLine("ready");
            Console.Out.Flush();

            Application.Run();

            timer.Stop();
            injectTimer.Stop();
            maintainTimer.Stop();
            InjectWatcher.Stop();
            try { hotkey.Unregister(); } catch { }
            overlay.CloseAll();
            Console.Out.WriteLine("bye");
            Console.Out.Flush();
            return 0;
        }

        private static void ReadInput()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    Queue.Enqueue(line);
                }
            }
            catch { }
            Queue.Enqueue("exit");
        }

        private static void Tick()
        {
            string line;
            while (Queue.TryDequeue(out line))
            {
                if (line == "exit") { stop = true; continue; }
                string[] parts = line.Split('\t');
                if (parts.Length >= 3 && parts[0] == "show")
                {
                    overlay.ShowActive(Decode(parts[1]), Decode(parts[2]));
                }
                else if (parts.Length >= 3 && parts[0] == "paused")
                {
                    overlay.ShowPaused(Decode(parts[1]), Decode(parts[2]));
                }
                else if (parts.Length >= 1 && parts[0] == "hide")
                {
                    overlay.HideAll();
                }
            }
            if (stop)
            {
                stop = false;
                Application.ExitThread();
            }
        }

        private static string B64(string text)
        {
            return Convert.ToBase64String(Encoding.UTF8.GetBytes(text));
        }

        private static string Decode(string encoded)
        {
            try { return Encoding.UTF8.GetString(Convert.FromBase64String(encoded)); }
            catch { return ""; }
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp -ReferencedAssemblies System.Windows.Forms, System.Drawing

try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

exit [DshScreenGuard.Program]::Run([uint32]$Mods, [uint32]$Vk, [uint32]$StopMods, [uint32]$StopVk, $DemoSeconds, $ExcludeCapture)
