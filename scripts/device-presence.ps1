<#
  AI Agent Studio - presence helper for Windows.

  Two jobs, both of them about the user being able to reach the agent without
  switching to the browser:

    -Mode presence   A tray icon, a global hotkey that starts a spoken command,
                     and Esc-Esc as a stop. It prints one line per event on
                     stdout; device-worker.mjs reads those lines and does the
                     network work, so this script holds no token and no policy.

    -Mode record     Record N seconds from the default microphone to a .wav
                     file and exit. The worker resamples it and posts it.

  Nothing here is installed: it uses the Windows APIs the machine already has
  (user32, winmm, WinForms), so the worker stays a single file with no
  npm install.

  Events printed in presence mode:
    ready                 the tray and the hotkey are live
    hotkey                the global hotkey was pressed
    voice                 "Record a voice command" was chosen from the tray
    stop                  "Stop input now" was chosen from the tray
    esc2                  Esc was pressed twice quickly
    quit                  the user chose Exit
#>
param(
  [ValidateSet('presence', 'record')]
  [string]$Mode = 'presence',
  [string]$Out = '',
  [int]$Seconds = 6,
  [string]$Hotkey = 'CTRL+ALT+SPACE'
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# record: N seconds of the default microphone, through the MCI wave device.
# ---------------------------------------------------------------------------
if ($Mode -eq 'record') {
  if (-not $Out) { Write-Output 'record-failed no output path'; exit 1 }
  Add-Type -Namespace Aias -Name Mci -MemberDefinition @'
[DllImport("winmm.dll", CharSet = CharSet.Auto)]
public static extern int mciSendString(string command, System.Text.StringBuilder buffer, int bufferSize, System.IntPtr hwndCallback);
'@
  $buf = New-Object System.Text.StringBuilder 512
  $send = { param($cmd) [void][Aias.Mci]::mciSendString($cmd, $buf, 512, [IntPtr]::Zero) }
  try {
    & $send 'open new type waveaudio alias aiasrec'
    # Ask for 16 kHz mono 16-bit. A driver may ignore this; the worker reads the
    # file's own header and resamples, so a different rate is not a failure.
    & $send 'set aiasrec time format milliseconds'
    & $send 'set aiasrec channels 1 samplespersec 16000 bitspersample 16'
    & $send 'record aiasrec'
    Start-Sleep -Milliseconds ([Math]::Max(500, $Seconds * 1000))
    & $send 'stop aiasrec'
    if (Test-Path $Out) { Remove-Item $Out -Force -ErrorAction SilentlyContinue }
    & $send ("save aiasrec `"{0}`"" -f $Out)
    & $send 'close aiasrec'
  } catch {
    try { & $send 'close aiasrec' } catch { }
    Write-Output ("record-failed {0}" -f $_.Exception.Message)
    exit 1
  }
  if (-not (Test-Path $Out)) { Write-Output 'record-failed no file written'; exit 1 }
  Write-Output ("recorded {0} {1}" -f $Out, (Get-Item $Out).Length)
  exit 0
}

# ---------------------------------------------------------------------------
# presence: tray icon + global hotkey + Esc-Esc, on one WinForms message loop.
# ---------------------------------------------------------------------------
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using System.Drawing;

public class AiasPresenceForm : Form
{
    public const int WM_HOTKEY = 0x0312;
    public Action<string> Emit = delegate { };

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_HOTKEY) Emit("hotkey");
        base.WndProc(ref m);
    }

    protected override bool ShowWithoutActivation { get { return true; } }
}

public static class AiasPresence
{
    const int WH_KEYBOARD_LL = 13;
    const int WM_KEYDOWN = 0x0100;
    const uint VK_ESCAPE = 0x1B;

    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string lpModuleName);

    delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

    static LowLevelKeyboardProc _proc;
    static IntPtr _hook = IntPtr.Zero;
    static DateTime _lastEsc = DateTime.MinValue;
    static AiasPresenceForm _form;
    static NotifyIcon _tray;

    static void Emit(string what)
    {
        try { Console.WriteLine(what); Console.Out.Flush(); } catch { }
    }

    // A double Escape is the panic gesture: it has to work whatever window has
    // focus, including a full-screen app the agent is driving.
    static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0 && wParam == (IntPtr)WM_KEYDOWN)
        {
            int vk = Marshal.ReadInt32(lParam);
            if ((uint)vk == VK_ESCAPE)
            {
                DateTime now = DateTime.UtcNow;
                if ((now - _lastEsc).TotalMilliseconds < 700)
                {
                    _lastEsc = DateTime.MinValue;
                    Emit("esc2");
                }
                else
                {
                    _lastEsc = now;
                }
            }
        }
        return CallNextHookEx(_hook, nCode, wParam, lParam);
    }

    public static void Run(uint mods, uint vk)
    {
        Application.EnableVisualStyles();
        _form = new AiasPresenceForm();
        _form.Emit = Emit;
        _form.Text = "AI Agent Studio";
        _form.WindowState = FormWindowState.Minimized;
        _form.ShowInTaskbar = false;
        _form.FormBorderStyle = FormBorderStyle.FixedToolWindow;
        _form.Opacity = 0;

        _form.Load += delegate
        {
            bool hotkeyOk = RegisterHotKey(_form.Handle, 1, mods, vk);
            _proc = Hook;
            _hook = SetWindowsHookEx(WH_KEYBOARD_LL, _proc, GetModuleHandle(null), 0);

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("Record a voice command", null, delegate { Emit("voice"); });
            menu.Items.Add("Stop input now (Esc Esc)", null, delegate { Emit("stop"); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Exit", null, delegate { Emit("quit"); Application.Exit(); });

            _tray = new NotifyIcon();
            _tray.Icon = SystemIcons.Application;
            _tray.Text = "AI Agent Studio - agent ready";
            _tray.ContextMenuStrip = menu;
            _tray.Visible = true;
            _tray.DoubleClick += delegate { Emit("voice"); };

            Emit(hotkeyOk ? "ready" : "ready-nohotkey");
        };

        Application.Run(_form);

        try { UnregisterHotKey(_form.Handle, 1); } catch { }
        if (_hook != IntPtr.Zero) { try { UnhookWindowsHookEx(_hook); } catch { } }
        if (_tray != null) { _tray.Visible = false; _tray.Dispose(); }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms, System.Drawing

# Hotkey string -> Win32 modifiers + virtual key code.
$mods = 0
$key = 'SPACE'
foreach ($part in ($Hotkey -split '\+')) {
  $p = $part.Trim().ToUpperInvariant()
  switch ($p) {
    'CTRL'   { $mods = $mods -bor 2 }
    'CONTROL'{ $mods = $mods -bor 2 }
    'ALT'    { $mods = $mods -bor 1 }
    'SHIFT'  { $mods = $mods -bor 4 }
    'WIN'    { $mods = $mods -bor 8 }
    ''       { }
    default  { $key = $p }
  }
}

$vk = 0x20
if ($key -match '^F([1-9]|1[0-2])$') {
  $vk = 0x70 + ([int]$Matches[1] - 1)
} elseif ($key.Length -eq 1) {
  $vk = [int][char]$key
} elseif ($key -eq 'SPACE') {
  $vk = 0x20
} else {
  $map = @{ 'ENTER' = 0x0D; 'TAB' = 0x09; 'ESC' = 0x1B; 'ESCAPE' = 0x1B; 'INSERT' = 0x2D; 'HOME' = 0x24; 'END' = 0x23 }
  if ($map.ContainsKey($key)) { $vk = $map[$key] } else { $vk = 0x20 }
}

[AiasPresence]::Run([uint32]$mods, [uint32]$vk)
