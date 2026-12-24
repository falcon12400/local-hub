# desktop-gateway 下層驅動（Windows PowerShell 5.1）。
# 只做「機械動作」：列視窗、截圖、讀 UIA、點擊、打字、按鍵。
# 能不能做由上層 Node（src/policy.mjs）決定，這裡不做任何政策判斷。
# 協定：stdin 每行一個 JSON {id, op, ...}；stdout 每行一個 JSON {id, ok, result | error}。
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DG {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int size);

  public static string Text(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static bool Exists(IntPtr h) { return IsWindow(h); }

  public static List<IntPtr> TopWindows() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      int cloaked = 0; DwmGetWindowAttribute(h, 14, out cloaked, 4); // DWMWA_CLOAKED
      if (cloaked != 0) return true;
      if (Text(h).Length == 0) return true;
      list.Add(h); return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string Capture(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    int w = r.Right - r.Left, ht = r.Bottom - r.Top;
    if (w <= 0 || ht <= 0) throw new Exception("視窗大小為 0（可能已最小化）");
    using (var bmp = new Bitmap(w, ht, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) { IntPtr hdc = g.GetHdc(); PrintWindow(h, hdc, 2); g.ReleaseHdc(hdc); } // PW_RENDERFULLCONTENT
      using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
    }
  }

  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);

  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    if (GetForegroundWindow() == h) return true;
    // 不再用 Alt（會啟動選單列、吃掉下一個按鍵）。改用 AttachThreadInput 取得前景權限
    uint dummy; uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out dummy), me = GetCurrentThreadId();
    bool attached = fg != me && AttachThreadInput(fg, me, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    if (attached) AttachThreadInput(fg, me, false);
    System.Threading.Thread.Sleep(120);
    if (GetForegroundWindow() == h) return true;
    // 退而求其次：送一個沒有程式在用的 F24，取得「最後輸入」的前景權限，再試一次
    Key(new ushort[] { 0x87 });
    SetForegroundWindow(h);
    System.Threading.Thread.Sleep(150);
    return GetForegroundWindow() == h;
  }

  static INPUT KeyIn(ushort vk, ushort scan, uint flags) { var i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
  static INPUT MouseIn(uint flags) { var i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; return i; }

  // 按一組組合鍵：依序按下，再反序放開
  public static void Key(ushort[] vks) {
    var list = new List<INPUT>();
    foreach (var vk in vks) list.Add(KeyIn(vk, 0, 0));
    for (int k = vks.Length - 1; k >= 0; k--) list.Add(KeyIn(vks[k], 0, 2)); // KEYEVENTF_KEYUP
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }

  [DllImport("imm32.dll")] static extern IntPtr ImmGetDefaultIMEWnd(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  const uint WM_IME_CONTROL = 0x0283; const int IMC_GETOPENSTATUS = 0x0005, IMC_SETOPENSTATUS = 0x0006;

  // 打字：用 Unicode 方式送出每個字（不經剪貼簿）。
  // 打字期間暫時關閉目標視窗的輸入法（例如注音），否則全形標點會被輸入法暫存、順序錯亂；打完恢復原狀。
  public static void Type(IntPtr h, string text) {
    IntPtr ime = ImmGetDefaultIMEWnd(h);
    IntPtr was = IntPtr.Zero;
    if (ime != IntPtr.Zero) { was = SendMessage(ime, WM_IME_CONTROL, (IntPtr)IMC_GETOPENSTATUS, IntPtr.Zero); SendMessage(ime, WM_IME_CONTROL, (IntPtr)IMC_SETOPENSTATUS, IntPtr.Zero); }
    try {
      foreach (char c in text) {
        INPUT[] arr;
        if (c == '\n') arr = new INPUT[] { KeyIn(0x0D, 0, 0), KeyIn(0x0D, 0, 2) };       // 換行用 Enter 鍵
        else if (c == '\r') continue;
        else arr = new INPUT[] { KeyIn(0, c, 4), KeyIn(0, c, 4 | 2) };                    // KEYEVENTF_UNICODE (+KEYUP)
        SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
        System.Threading.Thread.Sleep(5);
      }
    } finally {
      System.Threading.Thread.Sleep(50);
      if (ime != IntPtr.Zero && was != IntPtr.Zero) SendMessage(ime, WM_IME_CONTROL, (IntPtr)IMC_SETOPENSTATUS, was);
    }
  }

  public static void Click(int x, int y) { ClickEx(x, y, "left", 1); }

  // 螢幕座標點擊：button = left | right | middle；count = 1（單擊）或 2（雙擊）
  public static void ClickEx(int x, int y, string button, int count) {
    uint down = 0x0002, up = 0x0004;                       // LEFT
    if (button == "right") { down = 0x0008; up = 0x0010; }
    else if (button == "middle") { down = 0x0020; up = 0x0040; }
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(30);
    for (int i = 0; i < count; i++) {
      var arr = new INPUT[] { MouseIn(down), MouseIn(up) };
      SendInput(2, arr, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(40);
    }
  }

  // 滾輪：在 (x, y) 捲動，clicks 正數往上、負數往下（一格 = 120）
  public static void Scroll(int x, int y, int clicks) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(30);
    var i = MouseIn(0x0800); i.u.mi.mouseData = (uint)(clicks * 120);
    SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
  }

  // 拖曳：從 (x1, y1) 按住左鍵移到 (x2, y2) 放開
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1); System.Threading.Thread.Sleep(50);
    SendInput(1, new INPUT[] { MouseIn(0x0002) }, Marshal.SizeOf(typeof(INPUT)));
    for (int s = 1; s <= 10; s++) { SetCursorPos(x1 + (x2 - x1) * s / 10, y1 + (y2 - y1) * s / 10); System.Threading.Thread.Sleep(20); }
    SendInput(1, new INPUT[] { MouseIn(0x0004) }, Marshal.SizeOf(typeof(INPUT)));
  }

  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  // 整個桌面截圖（所有螢幕）。回傳 PNG 與左上角座標（多螢幕時可能是負的）
  public static string CaptureScreen(out int left, out int top, out int width, out int height) {
    left = GetSystemMetrics(76); top = GetSystemMetrics(77); width = GetSystemMetrics(78); height = GetSystemMetrics(79); // SM_X/Y/CX/CYVIRTUALSCREEN
    using (var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(left, top, 0, 0, new Size(width, height));
      using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
    }
  }
  public static IntPtr Foreground() { return GetForegroundWindow(); }

  // ---- 視窗狀態（v0.4）：不動滑鼠 ----
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  public static bool Minimized(IntPtr h) { return IsIconic(h); }
  public static bool Maximized(IntPtr h) { return IsZoomed(h); }
  public static bool Visible(IntPtr h) { return IsWindowVisible(h); }
  public static void Restore(IntPtr h) { ShowWindow(h, 9); }   // SW_RESTORE：最小化或最大化都回到一般大小
  public static void Maximize(IntPtr h) { ShowWindow(h, 3); }  // SW_MAXIMIZE
}
'@
[DG]::SetProcessDPIAware() | Out-Null

$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]

function Win-Info([IntPtr]$h) {
  $procId = [uint32]0; [DG]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
  $pname = ''; try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName + '.exe' } catch {}
  $r = New-Object DG+RECT; [DG]::GetWindowRect($h, [ref]$r) | Out-Null
  [ordered]@{ windowId = [int64]$h; pid = [int]$procId; process = $pname.ToLower(); title = [DG]::Text($h); className = [DG]::Cls($h)
    rect = @{ left = $r.Left; top = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top } }
}

function Win-State([IntPtr]$h) {
  $wi = Win-Info $h
  [ordered]@{ windowId = $wi.windowId; title = $wi.title; process = $wi.process; pid = $wi.pid
    minimized = [DG]::Minimized($h); maximized = [DG]::Maximized($h); visible = [DG]::Visible($h)
    foreground = ([DG]::Foreground() -eq $h)
    x = $wi.rect.left; y = $wi.rect.top; width = $wi.rect.width; height = $wi.rect.height }
}

function Elem-Info($e, $origin) {
  $c = $e.Current
  $b = $c.BoundingRectangle
  $val = $null
  if (-not $c.IsPassword) { try { $val = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {} }
  if ($val -and $val.Length -gt 200) { $val = $val.Substring(0, 200) + '…' }
  $nm = $c.Name; if ($nm -and $nm.Length -gt 120) { $nm = $nm.Substring(0, 120) + '…' }
  $rect = $null
  if (-not $b.IsEmpty -and -not [double]::IsInfinity($b.Left)) { $rect = @{ x = [int]($b.Left - $origin.left); y = [int]($b.Top - $origin.top); w = [int]$b.Width; h = [int]$b.Height } }
  [ordered]@{ type = $c.ControlType.ProgrammaticName -replace '^ControlType\.', ''; name = $nm; automationId = $c.AutomationId; value = $val
    isPassword = $c.IsPassword; enabled = $c.IsEnabled; focused = $c.HasKeyboardFocus; pid = $c.ProcessId; rect = $rect }
}

function Read-Tree([IntPtr]$h, [int]$maxDepth, [int]$maxNodes) {
  $origin = (Win-Info $h).rect
  $root = $AE::FromHandle($h)
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $out = New-Object System.Collections.Generic.List[object]
  $stack = New-Object System.Collections.Generic.Stack[object]
  $stack.Push(@($root, 0, -1))
  while ($stack.Count -gt 0 -and $out.Count -lt $maxNodes) {
    $item = $stack.Pop(); $e = $item[0]; $d = $item[1]; $parent = $item[2]
    $info = Elem-Info $e $origin; $info.depth = $d; $info.parent = $parent; $idx = $out.Count; $info.index = $idx
    $out.Add($info)
    if ($d -ge $maxDepth) { continue }
    $kids = New-Object System.Collections.Generic.List[object]
    $k = $walker.GetFirstChild($e)
    while ($k -ne $null -and $kids.Count -lt 200) { $kids.Add($k); $k = $walker.GetNextSibling($k) }
    for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], ($d + 1), $idx)) }
  }
  @{ origin = $origin; nodes = $out; truncated = ($stack.Count -gt 0) }
}

function Chrome-Url([IntPtr]$h) {
  $root = $AE::FromHandle($h)
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Edit)
  foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
    $n = $e.Current.Name
    if ($n -eq '網址與搜尋列' -or $n -eq 'Address and search bar') {
      try { return $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { return $null }
    }
  }
  return $null
}

$VK = @{ ctrl = 0x11; shift = 0x10; alt = 0x12; win = 0x5B; enter = 0x0D; tab = 0x09; esc = 0x1B; escape = 0x1B; backspace = 0x08; delete = 0x2E; del = 0x2E
  space = 0x20; up = 0x26; down = 0x28; left = 0x25; right = 0x27; home = 0x24; end = 0x23; pageup = 0x21; pagedown = 0x22; insert = 0x2D }
for ($i = 1; $i -le 12; $i++) { $VK["f$i"] = 0x6F + $i }
foreach ($ch in [char[]]'abcdefghijklmnopqrstuvwxyz0123456789') { $VK["$ch"] = [int][char]::ToUpper($ch) }

function Handle($req) {
  $h = [IntPtr]::Zero
  if ($req.windowId) { $h = [IntPtr][int64]$req.windowId; if (-not [DG]::Exists($h)) { throw '視窗已不存在' } }
  switch ($req.op) {
    'ping' { return @{ pong = $true } }
    'listWindows' { return @([DG]::TopWindows() | ForEach-Object { Win-Info $_ }) }
    'windowInfo' { return (Win-Info $h) }
    'capture' { $wi = Win-Info $h; return @{ png = [DG]::Capture($h); width = $wi.rect.width; height = $wi.rect.height } }
    'tree' { return (Read-Tree $h ([int]$req.maxDepth) ([int]$req.maxNodes)) }
    'chromeUrl' { return @{ url = (Chrome-Url $h) } }
    'focusedElement' {
      $f = $AE::FocusedElement; if (-not $f) { return $null }
      $wi = Win-Info $h; return (Elem-Info $f $wi.rect)
    }
    'pointInfo' {
      $wi = Win-Info $h
      $pt = New-Object System.Windows.Point(($wi.rect.left + [int]$req.x), ($wi.rect.top + [int]$req.y))
      $e = $AE::FromPoint($pt); if (-not $e) { return $null }
      return (Elem-Info $e $wi.rect)
    }
    'focus' { return @{ focused = [DG]::Focus($h) } }
    'click' {
      $wi = Win-Info $h
      if (-not [DG]::Focus($h)) { throw '無法把視窗切到前景' }
      [DG]::Click(($wi.rect.left + [int]$req.x), ($wi.rect.top + [int]$req.y)); return @{ clicked = $true }
    }
    'type' { if (-not [DG]::Focus($h)) { throw '無法把視窗切到前景' }; [DG]::Type($h, [string]$req.text); return @{ typed = ([string]$req.text).Length } }
    'keys' {
      if (-not [DG]::Focus($h)) { throw '無法把視窗切到前景' }
      $codes = @(); foreach ($k in ([string]$req.keys).ToLower().Split('+')) { $k = $k.Trim(); if (-not $VK.ContainsKey($k)) { throw "不認得的按鍵：$k" }; $codes += [uint16]$VK[$k] }
      [DG]::Key([uint16[]]$codes); return @{ pressed = $req.keys }
    }
    # ---- v0.3：螢幕座標與目前前景視窗（不限定程式） ----
    'screen' {
      $l = 0; $t = 0; $w = 0; $hh = 0
      $png = [DG]::CaptureScreen([ref]$l, [ref]$t, [ref]$w, [ref]$hh)
      $fg = [DG]::Foreground(); $fgi = $null; if ($fg -ne [IntPtr]::Zero) { $fgi = Win-Info $fg }
      return @{ png = $png; left = $l; top = $t; width = $w; height = $hh; foreground = $fgi }
    }
    'clickAt' { [DG]::ClickEx([int]$req.x, [int]$req.y, [string]$req.button, [int]$req.count); return @{ clicked = $true } }
    'scrollAt' { [DG]::Scroll([int]$req.x, [int]$req.y, [int]$req.clicks); return @{ scrolled = $true } }
    'dragAt' { [DG]::Drag([int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2); return @{ dragged = $true } }
    'windowState' { return (Win-State $h) }
    'restoreWindow' {
      $notes = @()
      if ([DG]::Minimized($h)) { [DG]::Restore($h); Start-Sleep -Milliseconds 250; $notes += '已從最小化還原' }
      if ($req.maximize -and -not [DG]::Maximized($h)) { [DG]::Maximize($h); Start-Sleep -Milliseconds 250; $notes += '已最大化' }
      $reason = $null
      if ($req.foreground) {
        if ([DG]::Focus($h)) { $notes += '已帶到最前面' }
        else { $reason = 'Windows 前景鎖不允許切換（SetForegroundWindow 失敗；可能使用者正在操作別的視窗）' }
      }
      $st = Win-State $h; $st.actions = $notes; $st.foregroundFailReason = $reason
      return $st
    }
    'typeFg' { $fg = [DG]::Foreground(); [DG]::Type($fg, [string]$req.text); return @{ typed = ([string]$req.text).Length; foreground = (Win-Info $fg) } }
    'keysFg' {
      $codes = @(); foreach ($k in ([string]$req.keys).ToLower().Split('+')) { $k = $k.Trim(); if (-not $VK.ContainsKey($k)) { throw "不認得的按鍵：$k" }; $codes += [uint16]$VK[$k] }
      [DG]::Key([uint16[]]$codes); return @{ pressed = $req.keys; foreground = (Win-Info ([DG]::Foreground())) }
    }
    default { throw "不認得的指令：$($req.op)" }
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json; $id = $req.id
    $res = Handle $req
    $json = (@{ id = $id; ok = $true; result = $res } | ConvertTo-Json -Depth 8 -Compress)
  } catch {
    $json = (@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
  }
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}
