; GetRich Branded Modern Dual-Root NSIS Template (Tauri 2)
Target {{installer_target}}
Unicode {{unicode}}
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  SetCompressor /SOLID "{{compression}}"
!endif

{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}

{{#if tauri_dir}}
!define TAURIDIR "{{tauri_dir}}"
{{/if}}

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define WINDOWSUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINSTKEY "${WINDOWSUNINSTKEY}\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

!addplugindir "${ADDITIONALPLUGINSPATH}"

; ---------------------------------------------------------------------------
; Variables
; ---------------------------------------------------------------------------
Var InstallerArgs
Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var AppStartMenuFolder
Var WixUninstallKey
Var PreviousInstallDir
Var OldMainBinaryName
Var CmdLineInstallDir
Var ExistingVersion
Var VersionCompareResult
Var LaunchArgs

; 双目录变量与自定义界面控件句柄
Var DataDir
Var BrandDialog
Var BrandLogoCtl
Var BrandLogoBmpHandle
Var InstallInputCtl
Var DataInputCtl
Var InstallBrowseCtl
Var DataBrowseCtl
Var InstallErrCtl
Var DataErrCtl
Var FinishLaunchBtn
Var ValidationErrorMsg

!include "console.nsh"
!include "context.nsh"
!include "dpi.nsh"
!include "process.nsh"
!include "shell.nsh"
!include "shortcuts.nsh"

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

Name "搞钱办"
BrandingText "${COPYRIGHT}"
OutFile "${OUTFILE}"

!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "搞钱办 · 全域运营平台安装程序"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif
!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLERICON}" != ""
  !ifndef MUI_ICON
    !define MUI_ICON "${INSTALLERICON}"
  !endif
!endif
!if "${UNINSTALLERICON}" != ""
  !ifndef MUI_UNICON
    !define MUI_UNICON "${UNINSTALLERICON}"
  !endif
!endif

!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; ---------------------------------------------------------------------------
; Branded Minimal Single-Window Pages (No Welcome Sidebar / No Multi-Step Wizard)
; ---------------------------------------------------------------------------
Page custom BrandedSetupCreate BrandedSetupLeave
!define MUI_PAGE_CUSTOMFUNCTION_SHOW BrandedInstFilesShow
!insertmacro MUI_PAGE_INSTFILES
Page custom BrandedFinishCreate BrandedFinishLeave

; Uninstaller pages
!include "pages\uninstall-confirm.nsh"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

; ---------------------------------------------------------------------------
; .onInit
; ---------------------------------------------------------------------------
Function .onInit
  InitPluginsDir
  !ifdef TAURIDIR
    File "/oname=$PLUGINSDIR\brand-logo.bmp" "${TAURIDIR}\..\installer\brand-logo.bmp"
  !endif

  ${GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  !insertmacro SetContext

  ${If} $INSTDIR != "${PLACEHOLDER_INSTALL_DIR}"
    StrCpy $CmdLineInstallDir $INSTDIR
  ${Else}
    StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    Call RestorePreviousInstallLocation
  ${EndIf}

  ; 读取已有数据目录持久化配置，否则默认 %LOCALAPPDATA%\GetRichData
  ReadRegStr $DataDir HKCU "Software\GetRich" "DataLocation"
  ${If} $DataDir == ""
    StrCpy $DataDir "$LOCALAPPDATA\GetRichData"
  ${EndIf}

  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $ExistingVersion != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
      Pop $VersionCompareResult
      ${If} $VersionCompareResult = -1
        ${If} ${Silent}
          !insertmacro WriteErrorToConsole "$(silentDowngrades)"
        ${Else}
          MessageBox MB_ICONSTOP "$(silentDowngrades)"
        ${EndIf}
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

; ---------------------------------------------------------------------------
; Branded Setup Page (Logo + Title + Dual Directories + Install Now)
; ---------------------------------------------------------------------------
Function BrandedSetupCreate
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
  ${OrIf} ${Silent}
    Abort
  ${EndIf}

  ; 隐藏“上一步”按钮，将“下一步”按钮改为“立即安装”
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:立即安装"

  !insertmacro MUI_HEADER_TEXT "搞钱办" "全域运营平台"

  nsDialogs::Create 1018
  Pop $BrandDialog
  ${If} $BrandDialog == error
    Abort
  ${EndIf}
  SetCtlColors $BrandDialog 0x18181B 0xFFFFFF

  ; Brand Logo (Centered 64x64)
  ${NSD_CreateBitmap} 118u 4u 36u 36u ""
  Pop $BrandLogoCtl
  ${If} ${FileExists} "$PLUGINSDIR\brand-logo.bmp"
    ${NSD_SetImage} $BrandLogoCtl "$PLUGINSDIR\brand-logo.bmp" $BrandLogoBmpHandle
  ${EndIf}

  ; Title & Subtitle
  ${NSD_CreateLabel} 0u 44u 100% 14u "搞钱办"
  Pop $0
  SetCtlColors $0 0x18181B 0xFFFFFF
  CreateFont $1 "Microsoft YaHei UI" 13 700
  SendMessage $0 ${WM_SETFONT} $1 0
  ${NSD_AddStyle} $0 ${SS_CENTER}

  ${NSD_CreateLabel} 0u 59u 100% 11u "全域运营平台 · v${VERSION}"
  Pop $0
  SetCtlColors $0 0x6B7280 0xFFFFFF
  CreateFont $1 "Microsoft YaHei UI" 9 400
  SendMessage $0 ${WM_SETFONT} $1 0
  ${NSD_AddStyle} $0 ${SS_CENTER}

  ; 1. 安装目录
  ${NSD_CreateLabel} 16u 78u 240u 11u "安装目录"
  Pop $0
  SetCtlColors $0 0x374151 0xFFFFFF

  ${NSD_CreateText} 16u 90u 208u 16u "$INSTDIR"
  Pop $InstallInputCtl

  ${NSD_CreateButton} 228u 90u 44u 16u "浏览"
  Pop $InstallBrowseCtl
  ${NSD_OnClick} $InstallBrowseCtl OnBrowseInstallDir

  ${NSD_CreateLabel} 16u 108u 256u 10u ""
  Pop $InstallErrCtl
  SetCtlColors $InstallErrCtl 0xDC2626 0xFFFFFF

  ; 2. 数据存储目录
  ${NSD_CreateLabel} 16u 122u 240u 11u "数据存储目录"
  Pop $0
  SetCtlColors $0 0x374151 0xFFFFFF

  ${NSD_CreateText} 16u 134u 208u 16u "$DataDir"
  Pop $DataInputCtl

  ${NSD_CreateButton} 228u 134u 44u 16u "浏览"
  Pop $DataBrowseCtl
  ${NSD_OnClick} $DataBrowseCtl OnBrowseDataDir

  ${NSD_CreateLabel} 16u 152u 256u 10u ""
  Pop $DataErrCtl
  SetCtlColors $DataErrCtl 0xDC2626 0xFFFFFF

  nsDialogs::Show
  ${If} $BrandLogoBmpHandle != ""
    ${NSD_FreeImage} $BrandLogoBmpHandle
  ${EndIf}
FunctionEnd

Function OnBrowseInstallDir
  ${NSD_GetText} $InstallInputCtl $0
  nsDialogs::SelectFolderDialog "选择搞钱办安装目录" "$0"
  Pop $1
  ${If} $1 != error
    ${NSD_SetText} $InstallInputCtl "$1"
    ${NSD_SetText} $InstallErrCtl ""
  ${EndIf}
FunctionEnd

Function OnBrowseDataDir
  ${NSD_GetText} $DataInputCtl $0
  nsDialogs::SelectFolderDialog "选择搞钱办数据存储目录" "$0"
  Pop $1
  ${If} $1 != error
    ${NSD_SetText} $DataInputCtl "$1"
    ${NSD_SetText} $DataErrCtl ""
  ${EndIf}
FunctionEnd

; 校验单个目录路径合法性与真实读写/重命名/删除权限
; 输入：$R0 = 目标目录；输出：$ValidationErrorMsg = 空字符串表示通过，否则为报错文案
Function ValidateDirectoryPath
  ${NSD_SetText} $InstallErrCtl ""
  ${NSD_SetText} $DataErrCtl ""
  StrCpy $ValidationErrorMsg ""

  ${If} $R0 == ""
    StrCpy $ValidationErrorMsg "目录路径不能为空，请选择有效目录。"
    Return
  ${EndIf}

  ; 规范化并拒绝盘符根目录（如 C:\）或相对路径
  GetFullPathName $R1 "$R0"
  StrLen $R2 $R1
  ${If} $R2 <= 3
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}

  ; 禁止系统受保护目录（Program Files / Windows / ProgramData）
  ${StrLoc} $R3 $R1 "\Program Files" ">"
  ${If} $R3 != ""
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  ${StrLoc} $R3 $R1 "\Windows" ">"
  ${If} $R3 != ""
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  ${StrLoc} $R3 $R1 "\ProgramData" ">"
  ${If} $R3 != ""
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}

  ; 真实创建 + 写入 + 读取 + 重命名 + 删除探针
  ClearErrors
  CreateDirectory "$R1"
  ${If} ${Errors}
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}

  ClearErrors
  FileOpen $R4 "$R1\.getrich-install-probe.tmp" w
  ${If} ${Errors}
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  FileWrite $R4 "getrich-probe"
  FileClose $R4

  ClearErrors
  Rename "$R1\.getrich-install-probe.tmp" "$R1\.getrich-install-probe.renamed"
  ${If} ${Errors}
    Delete "$R1\.getrich-install-probe.tmp"
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  Delete "$R1\.getrich-install-probe.renamed"
FunctionEnd

Function BrandedSetupLeave
  ${NSD_GetText} $InstallInputCtl $R8
  ${NSD_GetText} $DataInputCtl $R9

  ; 校验安装目录
  StrCpy $R0 "$R8"
  Call ValidateDirectoryPath
  ${If} $ValidationErrorMsg != ""
    ${NSD_SetText} $InstallErrCtl "$ValidationErrorMsg"
    Abort
  ${EndIf}
  StrCpy $R8 "$R1"

  ; 校验数据存储目录
  StrCpy $R0 "$R9"
  Call ValidateDirectoryPath
  ${If} $ValidationErrorMsg != ""
    ${NSD_SetText} $DataErrCtl "$ValidationErrorMsg"
    Abort
  ${EndIf}
  StrCpy $R9 "$R1"

  ; 检查两目录是否相同或互相嵌套
  ${If} $R8 == $R9
    ${NSD_SetText} $DataErrCtl "安装目录与数据存储目录不能相同，请分别选择。"
    Abort
  ${EndIf}
  ${StrLoc} $R3 "$R9\" "$R8\" ">"
  ${If} $R3 == "0"
    ${NSD_SetText} $DataErrCtl "数据目录不能位于安装目录内部，请选择独立位置。"
    Abort
  ${EndIf}
  ${StrLoc} $R3 "$R8\" "$R9\" ">"
  ${If} $R3 == "0"
    ${NSD_SetText} $InstallErrCtl "安装目录不能位于数据目录内部，请选择独立位置。"
    Abort
  ${EndIf}

  StrCpy $INSTDIR "$R8"
  StrCpy $DataDir "$R9"
FunctionEnd

Function BrandedInstFilesShow
  ; 隐藏繁琐的原始日志框与“显示详情”按钮，保持极简进度条体验
  FindWindow $0 "#32770" "" $HWNDPARENT
  GetDlgItem $1 $0 1027
  ShowWindow $1 ${SW_HIDE}
  GetDlgItem $1 $0 1016
  ShowWindow $1 ${SW_HIDE}
FunctionEnd

; ---------------------------------------------------------------------------
; Branded Finish Page (安装完成 + 打开搞钱办)
; ---------------------------------------------------------------------------
Function BrandedFinishCreate
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
  ${OrIf} ${Silent}
    Abort
  ${EndIf}

  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_HIDE}
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:完成"

  nsDialogs::Create 1018
  Pop $BrandDialog
  ${If} $BrandDialog == error
    Abort
  ${EndIf}
  SetCtlColors $BrandDialog 0x18181B 0xFFFFFF

  ${NSD_CreateBitmap} 118u 16u 36u 36u ""
  Pop $BrandLogoCtl
  ${If} ${FileExists} "$PLUGINSDIR\brand-logo.bmp"
    ${NSD_SetImage} $BrandLogoCtl "$PLUGINSDIR\brand-logo.bmp" $BrandLogoBmpHandle
  ${EndIf}

  ${NSD_CreateLabel} 0u 60u 100% 16u "安装完成"
  Pop $0
  SetCtlColors $0 0x18181B 0xFFFFFF
  CreateFont $1 "Microsoft YaHei UI" 14 700
  SendMessage $0 ${WM_SETFONT} $1 0
  ${NSD_AddStyle} $0 ${SS_CENTER}

  ${NSD_CreateLabel} 0u 80u 100% 12u "搞钱办 v${VERSION} 已准备就绪"
  Pop $0
  SetCtlColors $0 0x6B7280 0xFFFFFF
  ${NSD_AddStyle} $0 ${SS_CENTER}

  ${NSD_CreateButton} 86u 108u 100u 22u "打开搞钱办"
  Pop $FinishLaunchBtn
  ${NSD_OnClick} $FinishLaunchBtn OnLaunchGetRich

  nsDialogs::Show
  ${If} $BrandLogoBmpHandle != ""
    ${NSD_FreeImage} $BrandLogoBmpHandle
  ${EndIf}
FunctionEnd

Function OnLaunchGetRich
  Call CreateOrUpdateDesktopShortcut
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${BM_CLICK} 0 0
FunctionEnd

Function BrandedFinishLeave
  Call CreateOrUpdateDesktopShortcut
FunctionEnd

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; ---------------------------------------------------------------------------
; WebView2 Runtime + Main Install Section
; ---------------------------------------------------------------------------
!include "webview2.nsh"

Var InstalledSize
Var InstalledFileCount
Var InstalledDirCount

Section Install
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  DetailPrint "正在检查必要运行环境..."
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  DetailPrint "正在解压程序文件..."
  File "${MAINBINARYSRCPATH}"

  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      {{#with (association-description association.description ext) as |description| ~}}
         !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{description}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      {{/with}}
    {{/each}}
  {{/each}}

  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "搞钱办 (${PRODUCTNAME})"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntOp $InstalledSize $InstalledSize + ${ESTIMATEDSIZE}
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  DetailPrint "正在创建快捷方式..."
  !if "${STARTMENUFOLDER}" != ""
    StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"
  !else
    StrCpy $AppStartMenuFolder "${PRODUCTNAME}"
  !endif
  Call CreateOrUpdateStartMenuShortcut
  Call CreateOrUpdateDesktopShortcut

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  DetailPrint "完成安装"
  SetAutoClose true
SectionEnd

Function .onInstSuccess
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetParameters} $InstallerArgs
    ${GetOptions} $InstallerArgs "/R" $LaunchArgs
    ${IfNot} ${Errors}
      ${GetOptions} $InstallerArgs "/ARGS" $LaunchArgs
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"
    ${EndIf}
  ${EndIf}
FunctionEnd

; ---------------------------------------------------------------------------
; Uninstaller
; ---------------------------------------------------------------------------
Function un.onInit
  !insertmacro SetContext
  !insertmacro MUI_UNGETLANGUAGE
  ${un.GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}
  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
  ${GetOptions} $InstallerArgs "/DELETEAPPDATA" $DeleteAppDataCheckboxState
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

{{#if deep_link_protocols}}
Var DeepLinkCommand
{{/if}}

Section Uninstall
  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $DeepLinkCommand SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $DeepLinkCommand == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}

  Delete "$INSTDIR\uninstall.exe"
  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\${PRODUCTNAME}"
    ${EndIf}
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  DeleteRegKey HKCU "${UNINSTKEY}"

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

Function RestorePreviousInstallLocation
  ${If} $CmdLineInstallDir != ""
    StrCpy $INSTDIR $CmdLineInstallDir
    Return
  ${EndIf}
  ReadRegStr $PreviousInstallDir HKCU "Software\GetRich" "InstallLocation"
  ${If} $PreviousInstallDir != ""
    StrCpy $INSTDIR $PreviousInstallDir
    Return
  ${EndIf}
  ReadRegStr $PreviousInstallDir SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $PreviousInstallDir != ""
    StrCpy $PreviousInstallDir $PreviousInstallDir -1 1
    ${GetParent} $PreviousInstallDir $PreviousInstallDir
    ${If} $PreviousInstallDir != ""
      StrCpy $INSTDIR $PreviousInstallDir
    ${EndIf}
  ${EndIf}
FunctionEnd

Function SkipIfPassive
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
FunctionEnd

Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
FunctionEnd
