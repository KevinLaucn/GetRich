<#
.SYNOPSIS
修复迁移 GetRich 安装目录或数据存储目录后的桌面快捷方式、开始菜单快捷方式与 Windows 注册表定位记录。
请在完全退出 GetRich 客户端后再运行本脚本。
#>
param(
  [string]$InstallDir = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
  [string]$DataDir = ""
)

$ErrorActionPreference = "Stop"
$exePath = Join-Path $InstallDir "GetRich.exe"
if (-not (Test-Path $exePath)) {
  throw "未在目录找到 GetRich.exe: $InstallDir"
}

$wsh = New-Object -ComObject WScript.Shell
$desktopLink = Join-Path ([Environment]::GetFolderPath("Desktop")) "GetRich.lnk"
$shortcut = $wsh.CreateShortcut($desktopLink)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $InstallDir
$shortcut.IconLocation = $exePath
$shortcut.Save()

$startMenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "GetRich"
New-Item -ItemType Directory -Force -Path $startMenuDir | Out-Null
$startLink = Join-Path $startMenuDir "GetRich.lnk"
$startShortcut = $wsh.CreateShortcut($startLink)
$startShortcut.TargetPath = $exePath
$startShortcut.WorkingDirectory = $InstallDir
$startShortcut.IconLocation = $exePath
$startShortcut.Save()

$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\GetRich"
if (Test-Path $uninstallKey) {
  Set-ItemProperty -Path $uninstallKey -Name "InstallLocation" -Value $InstallDir
  $uninstaller = Join-Path $InstallDir "uninstall.exe"
  if (Test-Path $uninstaller) {
    Set-ItemProperty -Path $uninstallKey -Name "UninstallString" -Value "`"$uninstaller`""
  }
}

$appRegKey = "HKCU:\Software\GetRich"
if (-not (Test-Path $appRegKey)) {
  New-Item -Path $appRegKey -Force | Out-Null
}
Set-ItemProperty -Path $appRegKey -Name "InstallLocation" -Value $InstallDir
if ($DataDir -and $DataDir.Trim().Length -gt 0) {
  Set-ItemProperty -Path $appRegKey -Name "DataLocation" -Value $DataDir.Trim()
}

Write-Host "已修复 GetRich 安装目录注册信息与快捷方式: Install=$InstallDir"
if ($DataDir -and $DataDir.Trim().Length -gt 0) {
  Write-Host "已更新数据存储目录注册记录: Data=$($DataDir.Trim())"
}
