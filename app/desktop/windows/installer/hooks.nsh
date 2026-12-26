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
;    卸载完整保留 DataRoot 与 DataLocation，不通过注册表路径递归删除用户文件。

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

  ; 首次启动由 Rust 唯一迁移入口逐文件校验和续跑。
  ; 安装器只创建目录并记录位置，不复制或重命名旧业务数据。
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 永远保留 DataRoot 和 DataLocation。注册表可被修改，简单路径检查
  ; 无法证明目录及其子项均属于 GetRich；卸载器不得递归删除用户数据。
  ${If} $UpdateMode <> 1
  ${AndIfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
    ReadRegStr $0 HKCU "Software\GetRich" "DataLocation"
    ${If} $0 != ""
      DetailPrint "已保留本地数据：$0"
    ${EndIf}
  ${EndIf}
!macroend
