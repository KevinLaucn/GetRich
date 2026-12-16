# Install into disposable directories on the hosted Windows runner only.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class InstallerWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr h, IntPtr after, string cls, string name);
    public static IntPtr Child(IntPtr parent, IntPtr after, string cls) { return FindWindowEx(parent,after,cls,null); }
    [DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder text, int n);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, string text);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
    public static string Title(IntPtr h) {
        var b = new System.Text.StringBuilder(512);
        GetWindowTextW(h,b,b.Capacity);
        return b.ToString();
    }
    [DllImport("user32.dll")] public static extern bool SystemParametersInfoW(uint action, uint param, out Rect rect, uint flags);
}
'@
$exe = Get-ChildItem 'target/release/bundle/nsis/*-setup.exe' | Select-Object -First 1
if (!$exe) { throw 'No NSIS installer' }
$out = New-Item -ItemType Directory -Force -Path target/installer-captures
if ($env:GITHUB_ACTIONS -ne 'true' -or !$env:RUNNER_TEMP) { throw 'Requires a disposable GitHub hosted runner' }
$root = Join-Path $env:RUNNER_TEMP "GetRich smoke $([guid]::NewGuid())"
$appDir = Join-Path $root 'GetRich'
$dataDir = Join-Path $root 'GetRichData'
$process = Start-Process -FilePath $exe.FullName -PassThru
try {
    $toggle = [IntPtr]::Zero
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 250
        $process.Refresh()
        if ($process.HasExited) { throw "Installer exited with $($process.ExitCode)" }
        $frame = $process.MainWindowHandle
        if (!$frame.ToInt64()) { continue }
        $page = [InstallerWindow]::Child($frame, [IntPtr]::Zero, '#32770')
        $toggle = [InstallerWindow]::GetDlgItem($page, 7403)
        if ([InstallerWindow]::IsWindowVisible($toggle)) { break }
    }
    if (![InstallerWindow]::IsWindowVisible($toggle)) { throw 'Installer disclosure button missing' }
    $rect = New-Object InstallerWindow+Rect
    $work = New-Object InstallerWindow+Rect
    [void][InstallerWindow]::GetWindowRect($frame, [ref]$rect)
    [void][InstallerWindow]::SystemParametersInfoW(48, 0, [ref]$work, 0)
    $width = $rect.right - $rect.left
    $height = $rect.bottom - $rect.top
    $scale = [InstallerWindow]::GetDpiForWindow($frame) / 96.0
    Write-Host "Installer client $width x $height at $scale"
    if (([InstallerWindow]::GetWindowLongW($frame,-16) -band 0xC00000) -ne 0) { throw 'Native caption remains' }
    if ([Math]::Abs($width - 500*$scale) -gt 2 -or [Math]::Abs($height - 480*$scale) -gt 2) { throw 'Unexpected installer size' }
    if ([Math]::Abs($rect.left+$rect.right-$work.left-$work.right) -gt 4 -or [Math]::Abs($rect.top+$rect.bottom-$work.top-$work.bottom) -gt 4) { throw 'Installer is off center' }
    foreach ($state in @('setup','directories')) {
        if ($state -eq 'directories') {
            [void][InstallerWindow]::SendMessageW($toggle,0xF5,[IntPtr]::Zero,[IntPtr]::Zero)
        }
        Start-Sleep -Milliseconds 450
        $bitmap = [Drawing.Bitmap]::new($width,$height)
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        $dc = $graphics.GetHdc()
        try { $ok = [InstallerWindow]::PrintWindow($frame,$dc,2) }
        finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
        if (!$ok) { throw 'PrintWindow failed' }
        $bitmap.Save((Join-Path $out.FullName "$state.png"),[Drawing.Imaging.ImageFormat]::Png)
        $button = $bitmap.GetPixel([int](170*$scale),[int](398*$scale))
        $bitmap.Dispose()
        if ($button.GetBrightness() -gt 0.55) { throw "Primary button obscured in $state" }
        $count = 0
        $edit = [IntPtr]::Zero
        do {
            $edit = [InstallerWindow]::Child($page,$edit,'Edit')
            if ([InstallerWindow]::IsWindowVisible($edit)) {
                $count++
                $path = if ($count -eq 1) { $appDir } else { $dataDir }
                [void][InstallerWindow]::SendMessageW($edit,12,[IntPtr]::Zero,[string]$path)
                $bounds = New-Object InstallerWindow+Rect
                [void][InstallerWindow]::GetWindowRect($edit,[ref]$bounds)
                if ([Math]::Abs(($bounds.right - $bounds.left) - 222*$scale) -gt 2) { throw 'Unexpected compact directory width' }
                if (([InstallerWindow]::GetWindowLongW($edit,-20) -band 0x200) -or
                    ([InstallerWindow]::GetWindowLongW($edit,-16) -band 0x800000)) {
                    throw 'Native square edit border present'
                }
            }
        } while ($edit.ToInt64())
        if ($count -ne $(if ($state -eq 'setup') { 0 } else { 2 })) { throw "Unexpected visible directory count $count" }
        Write-Host "$state captured. Visible directory fields = $count"
    }
    $primary = [InstallerWindow]::GetDlgItem($page,7404)
    [void][InstallerWindow]::PostMessageW($primary,0xF5,[IntPtr]::Zero,[IntPtr]::Zero)
    $deadline = [datetime]::UtcNow.AddSeconds(120)
    $last = ''
    $finished = $false
    $capturedProgress = $false
    while ([datetime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 100
        if ($process.HasExited) { throw "Premature exit $($process.ExitCode) after $last" }
        $page = [InstallerWindow]::Child($frame,[IntPtr]::Zero,'#32770')
        if (!$page.ToInt64()) { continue }
        $title = [InstallerWindow]::Title($page)
        if ($title -and $title -ne $last) { $last = $title; Write-Host "Stage $last" }
        $primary = [InstallerWindow]::GetDlgItem($page,7404)
        if ([InstallerWindow]::Title($primary) -eq '打开搞钱办') { $finished = $true; break }
        $bar = [InstallerWindow]::GetDlgItem($page,1004)
        if (!$capturedProgress -and [InstallerWindow]::IsWindowVisible($bar) -and $title) {
            if (![InstallerWindow]::IsWindowVisible([InstallerWindow]::GetDlgItem($page,7402))) { throw 'Progress close button missing' }
            $bitmap = [Drawing.Bitmap]::new($width,$height)
            $graphics = [Drawing.Graphics]::FromImage($bitmap)
            $dc = $graphics.GetHdc()
            try { $ok = [InstallerWindow]::PrintWindow($frame,$dc,2) }
            finally { $graphics.ReleaseHdc($dc); $graphics.Dispose() }
            if (!$ok) { throw 'Progress capture failed' }
            $bitmap.Save((Join-Path $out.FullName 'progress.png'),[Drawing.Imaging.ImageFormat]::Png)
            $bitmap.Dispose()
            $capturedProgress = $true
        }
    }
    if (!$finished) {
        Get-ChildItem $root -Recurse -ErrorAction SilentlyContinue | Select-Object FullName,Length | Out-Host
        throw "Finish page timeout. Last stage '$last', frame '$([InstallerWindow]::Title($frame))'"
    }
    $saved = Get-ItemProperty 'HKCU:\Software\GetRich'
    if ($saved.InstallLocation -ne $appDir -or $saved.DataLocation -ne $dataDir) { throw 'Unexpected saved directories' }
    if (!(Test-Path "$appDir\uninstall.exe") -or !(Test-Path "$dataDir\data\accounts")) { throw 'Missing installed files' }
    Write-Host 'Installed files, registry and data checked on Finish page'
    $close = [InstallerWindow]::GetDlgItem($page,7402)
    [void][InstallerWindow]::PostMessageW($close,0xF5,[IntPtr]::Zero,[IntPtr]::Zero)
    if (!$process.WaitForExit(10000)) { throw 'Finish close did not exit' }
    Write-Host 'Interactive install reached Finish with correct directories and closed successfully'
} finally {
    if (!$process.HasExited) { $process.Kill() }
}

# Exercise the exact NSIS macros used by both native folder pickers.
$compiler = Get-ChildItem -Path "$env:LOCALAPPDATA\tauri" -Filter makensis.exe -Recurse -File |
    Sort-Object { $_.FullName.Length } | Select-Object -First 1
if (!$compiler) { throw 'Missing Tauri NSIS compiler' }
& $compiler.FullName /V2 scripts/tests/installer-paths.nsi
if ($LASTEXITCODE -ne 0) { throw 'Directory test compilation failed' }
$probe = Start-Process -FilePath (Resolve-Path target/installer-paths-test.exe).Path -Wait -PassThru
if ($probe.ExitCode -ne 0) { throw "Directory macro assertion failed: $($probe.ExitCode)" }
Write-Host 'All 15 native directory path assertions passed'
