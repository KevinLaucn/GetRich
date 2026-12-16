; GetRich Windows NSIS Installer & Upgrade Hooks
; ---------------------------------------------------------------------------
; 1. 安装路径跟随式数据存储：
;    data/、config/、logs/、updates/、temp/ 始终跟随 $INSTDIR。
; 2. 升级 / 覆盖安装保护：
;    绝不清空或删除 $INSTDIR\data、$INSTDIR\config、$INSTDIR\logs。
; 3. 卸载保护：
;    默认保留用户业务数据库与本地缓存；仅用户明确确认清理时才删除。

!macro NSIS_HOOK_PREINSTALL
  ; 验证目标安装目录可写（不要求管理员权限）
  CreateDirectory "$INSTDIR"
  FileOpen $0 "$INSTDIR\.getrich-install-probe" w
  IfErrors 0 +3
    MessageBox MB_OK|MB_ICONSTOP "所选安装目录不可写，请选择当前用户拥有写入权限的目录（例如 D:\GetRich）。"
    Abort
  FileWrite $0 "ok"
  FileClose $0
  Delete "$INSTDIR\.getrich-install-probe"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 首次安装或覆盖升级后确保目录骨架存在，且绝不触碰已有 SQLite 与配置
  CreateDirectory "$INSTDIR\data"
  CreateDirectory "$INSTDIR\data\accounts"
  CreateDirectory "$INSTDIR\data\metadata"
  CreateDirectory "$INSTDIR\config"
  CreateDirectory "$INSTDIR\logs"
  CreateDirectory "$INSTDIR\updates"
  CreateDirectory "$INSTDIR\temp"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 卸载时默认保留用户数据；仅当非静默卸载且用户显式确认时才清理持久化目录
  IfSilent +4
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除本地缓存数据库与附件？$\r$\n（建议选择“否”以保留您的本地数据与配置）" IDNO +3
    RMDir /r "$INSTDIR\data"
    RMDir /r "$INSTDIR\config"
  RMDir /r "$INSTDIR\updates"
  RMDir /r "$INSTDIR\temp"
!macroend
