; GetRich Windows NSIS Dual-Root Installer & Upgrade Hooks
; ---------------------------------------------------------------------------
; 1. 双目录分离架构：
;    InstallRoot ($INSTDIR) 仅存放程序可执行文件与安装资源；
;    DataRoot ($DataDir) 存放 data/、config/、logs/、updates/、temp/。
; 2. 唯一持久化定位：
;    HKCU\Software\GetRich 记录 InstallLocation 与 DataLocation。
; 3. 自动更新与覆盖安装保护：
;    更新/覆盖安装时沿用已配置的数据目录，不覆盖已有数据库与配置；
;    若检测到旧版“数据跟随安装目录”残留，则先复制校验再安全迁移。
; 4. 卸载保护：
;    默认完整保留 DataRoot 与 DataLocation；仅交互式卸载且用户明确确认时，
;    在严格校验目录归属边界后清理。

!macro GETRICH_ENSURE_DATA_DIRS DATA_ROOT
  CreateDirectory "${DATA_ROOT}"
  CreateDirectory "${DATA_ROOT}\data"
  CreateDirectory "${DATA_ROOT}\data\accounts"
  CreateDirectory "${DATA_ROOT}\data\metadata"
  CreateDirectory "${DATA_ROOT}\config"
  CreateDirectory "${DATA_ROOT}\logs"
  CreateDirectory "${DATA_ROOT}\updates"
  CreateDirectory "${DATA_ROOT}\temp"
!macroend

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "正在准备安装文件..."
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "正在初始化数据目录..."
  !insertmacro GETRICH_ENSURE_DATA_DIRS "$DataDir"

  ; 持久化双目录定位至 HKCU\Software\GetRich
  WriteRegStr HKCU "Software\GetRich" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\GetRich" "DataLocation" "$DataDir"

  ; 若从旧版“安装目录跟随式存储”升级，安全迁移旧数据到独立 DataDir
  ${If} $INSTDIR != $DataDir
    ${If} ${FileExists} "$INSTDIR\data\accounts\*.*"
      ${IfNot} ${FileExists} "$DataDir\data\accounts\*.*"
        DetailPrint "正在迁移旧版本地数据..."
        CopyFiles /SILENT "$INSTDIR\data\*.*" "$DataDir\data"
        ${If} ${FileExists} "$INSTDIR\config\*.*"
          CopyFiles /SILENT "$INSTDIR\config\*.*" "$DataDir\config"
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\logs\*.*"
          CopyFiles /SILENT "$INSTDIR\logs\*.*" "$DataDir\logs"
        ${EndIf}
        ${If} ${FileExists} "$DataDir\data\accounts\*.*"
          Rename "$INSTDIR\data" "$INSTDIR\data.migrated-backup"
          ${If} ${FileExists} "$INSTDIR\config"
            Rename "$INSTDIR\config" "$INSTDIR\config.migrated-backup"
          ${EndIf}
          ${If} ${FileExists} "$INSTDIR\logs"
            Rename "$INSTDIR\logs" "$INSTDIR\logs.migrated-backup"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 自动更新、静默卸载或被动模式绝不清理用户数据
  ${If} $UpdateMode <> 1
  ${AndIfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
    ReadRegStr $0 HKCU "Software\GetRich" "DataLocation"
    ${If} $0 != ""
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除本地业务数据与缓存目录？$\r$\n$0$\r$\n$\r$\n（建议选择“否”以保留您的本地数据库、附件与账号配置）" IDNO skip_data_cleanup
        ; 安全边界校验：禁止删除根目录或系统目录
        StrLen $1 $0
        ${If} $1 > 3
          ${If} ${FileExists} "$0\data\*.*"
          ${OrIf} ${FileExists} "$0\config\*.*"
            RMDir /r "$0\data"
            RMDir /r "$0\config"
            RMDir /r "$0\logs"
            RMDir /r "$0\updates"
            RMDir /r "$0\temp"
            RMDir "$0"
            DeleteRegKey HKCU "Software\GetRich"
          ${EndIf}
        ${EndIf}
      skip_data_cleanup:
    ${EndIf}
  ${EndIf}
!macroend
