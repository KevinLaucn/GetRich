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
