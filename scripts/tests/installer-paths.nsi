Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "..\..\target\installer-paths-test.exe"
!include LogicLib.nsh
!include FileFunc.nsh
!include StrFunc.nsh
${StrLoc}
Var ValidationErrorMsg
!include "..\..\app\desktop\windows\installer\directory-paths.nsh"

!macro CheckFolder SOURCE LEAF EXPECTED CODE
  StrCpy $1 "${SOURCE}"
  !insertmacro AppendSelectedFolder $1 "${LEAF}"
  ${If} $1 != "${EXPECTED}"
    SetErrorLevel ${CODE}
    Quit
  ${EndIf}
!macroend

Section
  !insertmacro CheckFolder "D:\" "GetRich" "D:\GetRich" 11
  !insertmacro CheckFolder "D:\Apps" "GetRich" "D:\Apps\GetRich" 12
  !insertmacro CheckFolder "D:\Apps\getrich\" "GetRich" "D:\Apps\getrich" 13
  !insertmacro CheckFolder "D:\My Files\" "GetRichData" "D:\My Files\GetRichData" 14
  !insertmacro CheckFolder "D:\My Files\GetRichData" "GetRichData" "D:\My Files\GetRichData" 15
  !insertmacro CheckFolder "D:\NotGetRich" "GetRich" "D:\NotGetRich\GetRich" 16
  StrCpy $0 "$LOCALAPPDATA\GetRichData"
  !insertmacro DisplayLocalRoot $0
  ${If} $0 != "%LOCALAPPDATA%\GetRichData"
    SetErrorLevel 17
    Quit
  ${EndIf}
  !insertmacro ExpandLocalRoot $0
  ${If} $0 != "$LOCALAPPDATA\GetRichData"
    SetErrorLevel 18
    Quit
  ${EndIf}
  ; Use only an isolated test key on the disposable Windows runner.
  System::Call 'kernel32::GetCurrentProcessId() i.r4'
  StrCpy $5 "Software\GetRich-Installer-Test-$4"
  WriteRegStr HKCU "$5" "InstallLocation" "E:\Existing App"
  WriteRegStr HKCU "$5" "DataLocation" "F:\My Data"
  !insertmacro ReadSavedRoots "$5" $6 $7
  DeleteRegKey HKCU "$5"
  ${If} $6 != "E:\Existing App"
  ${OrIf} $7 != "F:\My Data"
    SetErrorLevel 19
    Quit
  ${EndIf}
  ${If} "${GETRICH_PREFERRED_ROOT}" != "D:\Program Files (x86)\GetRich"
    SetErrorLevel 20
    Quit
  ${EndIf}
  InitPluginsDir
  StrCpy $1 "$PLUGINSDIR"
  !insertmacro PrepareSelectedFolder "GetRich"
  ${If} $ValidationErrorMsg != ""
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\GetRich\*.*"
    SetErrorLevel 21
    Quit
  ${EndIf}
  StrCpy $1 "$PLUGINSDIR"
  !insertmacro PrepareSelectedFolder "GetRichData"
  ${If} $ValidationErrorMsg != ""
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\GetRichData\*.*"
    SetErrorLevel 22
    Quit
  ${EndIf}
  FileOpen $0 "$PLUGINSDIR\GetRichData\existing.txt" w
  FileClose $0
  StrCpy $1 "$PLUGINSDIR\GetRichData"
  !insertmacro PrepareSelectedFolder "GetRichData"
  ${If} $ValidationErrorMsg != ""
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\GetRichData\existing.txt"
  ${OrIf} ${FileExists} "$PLUGINSDIR\GetRichData\GetRichData\*.*"
    SetErrorLevel 23
    Quit
  ${EndIf}
  StrCpy $R0 "$PLUGINSDIR\New Parent\New Child"
  Call ValidateDirectoryPath
  ${If} $ValidationErrorMsg != ""
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\New Parent\New Child\*.*"
    SetErrorLevel 24
    Quit
  ${EndIf}
  StrCpy $R0 "$PLUGINSDIR\GetRichData\existing.txt"
  Call ValidateDirectoryPath
  ${If} $ValidationErrorMsg == ""
  ${OrIfNot} ${FileExists} "$PLUGINSDIR\GetRichData\existing.txt"
    SetErrorLevel 25
    Quit
  ${EndIf}
  SetErrorLevel 0
SectionEnd
