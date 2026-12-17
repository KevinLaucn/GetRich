!define GETRICH_PREFERRED_ROOT "D:\Program Files (x86)\GetRich"

!macro RejectProgramFiles ROOT
  StrLen $R2 "${ROOT}\"
  StrCpy $R3 "$R1\" $R2
  ${If} $R3 == "${ROOT}\"
    StrCpy $ValidationErrorMsg "请选择系统程序目录以外的位置。"
    Return
  ${EndIf}
!macroend

; Use a compact display alias only for the current user's LocalAppData prefix.
; Do not expand arbitrary environment variables in manually entered paths.
!macro DisplayLocalRoot PATHVAR
  Push $2
  Push $3
  StrLen $2 "$LOCALAPPDATA\"
  StrCpy $3 "${PATHVAR}" $2
  ${If} $3 == "$LOCALAPPDATA\"
    StrCpy $3 "${PATHVAR}" "" $2
    StrCpy ${PATHVAR} "%LOCALAPPDATA%\$3"
  ${EndIf}
  Pop $3
  Pop $2
!macroend

!macro ExpandLocalRoot PATHVAR
  Push $2
  Push $3
  StrLen $2 "%LOCALAPPDATA%\"
  StrCpy $3 "${PATHVAR}" $2
  ${If} $3 == "%LOCALAPPDATA%\"
    StrCpy $3 "${PATHVAR}" "" $2
    StrCpy ${PATHVAR} "$LOCALAPPDATA\$3"
  ${EndIf}
  Pop $3
  Pop $2
!macroend

; Only a folder picker selection is a parent. Manual edits are final paths.
!macro AppendSelectedFolder PATHVAR LEAF
  Push $2
  StrCpy $2 "${PATHVAR}" 1 -1
  ${If} $2 == "\"
    StrCpy ${PATHVAR} "${PATHVAR}" -1
  ${EndIf}
  ${GetFileName} "${PATHVAR}" $2
  ${If} $2 != "${LEAF}"
    StrCpy ${PATHVAR} "${PATHVAR}\${LEAF}"
  ${EndIf}
  Pop $2
!macroend

; Read both choices independently. Existing locations are complete paths.
!macro ReadSavedRoots KEY APPVAR DATAVAR
  ReadRegStr ${APPVAR} HKCU "${KEY}" "InstallLocation"
  ReadRegStr ${DATAVAR} HKCU "${KEY}" "DataLocation"
!macroend

; Only run on a confirmed selection. Keep the requested path visible on failure.
!macro PrepareSelectedFolder LEAF
  !insertmacro AppendSelectedFolder $1 "${LEAF}"
  StrCpy $R0 "$1"
  Call ValidateDirectoryPath
  StrCpy $1 "$R0"
!macroend

; 校验单个目录路径合法性与真实读写/重命名/删除权限
; 输入：$R0 = 目标目录；输出：$ValidationErrorMsg = 空字符串表示通过，否则为报错文案
Function ValidateDirectoryPath
  StrCpy $ValidationErrorMsg ""

  ${If} $R0 == ""
    StrCpy $ValidationErrorMsg "目录路径不能为空，请选择有效目录。"
    Return
  ${EndIf}

  ; 仅接受绝对本地盘符路径，避免在当前工作目录误创建文件夹。
  StrCpy $R2 $R0 2 1
  ${If} $R2 != ":\"
    StrCpy $ValidationErrorMsg "请选择本地磁盘中的完整目录路径。"
    Return
  ${EndIf}
  ; Resolve dot segments lexically, even when several components do not exist.
  System::Call 'kernel32::GetFullPathNameW(w R0, i ${NSIS_MAX_STRLEN}, w .R1, p 0) i.R2'
  ${If} $R2 == 0
  ${OrIf} $R2 >= ${NSIS_MAX_STRLEN}
    StrCpy $ValidationErrorMsg "目录路径无效或过长，请重新选择。"
    Return
  ${EndIf}
  StrLen $R2 $R1
  ${If} $R2 <= 3
    StrCpy $ValidationErrorMsg "请选择磁盘中的独立文件夹。"
    Return
  ${EndIf}
  StrCpy $R2 $R1 1 -1
  ${If} $R2 == "\"
    StrCpy $R1 $R1 -1
  ${EndIf}

  ; Only relax the legacy name-based rule for the secondary D: tree.
  StrLen $R2 "D:\Program Files (x86)\"
  StrCpy $R3 $R1 $R2
  ${If} $R3 != "D:\Program Files (x86)\"
    ${StrLoc} $R3 $R1 "\Program Files" ">"
    ${If} $R3 != ""
      StrCpy $ValidationErrorMsg "请选择系统程序目录以外的位置。"
      Return
    ${EndIf}
  ${EndIf}
  !insertmacro RejectProgramFiles "$PROGRAMFILES32"
  !insertmacro RejectProgramFiles "$PROGRAMFILES64"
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

  ; 创建目录，验证写入、重命名及删除权限
  ClearErrors
  CreateDirectory "$R1"
  ${If} ${Errors}
    StrCpy $ValidationErrorMsg "无法创建目录，请检查权限或同名文件。"
    Return
  ${EndIf}

  Call ProbeDirectory
FunctionEnd

Function ProbeDirectory
  ; GetTempFileName atomically reserves a unique file in the selected directory.
  ClearErrors
  GetTempFileName $R5 "$R1"
  ${If} ${Errors}
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  ClearErrors
  FileOpen $R4 "$R5" w
  ${If} ${Errors}
    Delete "$R5"
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}
  FileWrite $R4 "getrich-probe"
  FileClose $R4
  ${If} ${Errors}
    Delete "$R5"
    StrCpy $ValidationErrorMsg "目录写入权限不足，请选择其他位置。"
    Return
  ${EndIf}

  ClearErrors
  Rename "$R5" "$R5.renamed"
  ${If} ${Errors}
    Delete "$R5"
    StrCpy $ValidationErrorMsg "目录重命名权限不足，请选择其他位置。"
    Return
  ${EndIf}
  ClearErrors
  Delete "$R5.renamed"
  ${If} ${Errors}
    StrCpy $ValidationErrorMsg "目录删除权限不足，请选择其他位置。"
  ${EndIf}
FunctionEnd
