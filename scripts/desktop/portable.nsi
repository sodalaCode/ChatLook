# Launcher for Windows: a single .exe that runs without installation and without administrator rights.
#
# The first start unpacks the program into a folder of the user, every later start goes straight there.
# The "portable" target of electron-builder does not fit here: it deletes and unpacks the same folder on every
# start – even if ChatLook is running from there in the notification area.
!include "common.nsh"
!include "StrContains.nsh"
!include "FileFunc.nsh"

RequestExecutionLevel user
CRCCheck on
AutoCloseWindow true
ShowInstDetails nevershow
Caption "$(preparing)"
Icon "${MUI_ICON}"
SubCaption 3 " "
SubCaption 4 " "
XPStyle on
ManifestSupportedOS all
ManifestDPIAware true
# The language follows the Windows user interface; the first one is the default.
LoadLanguageFile "${NSISDIR}\Contrib\Language files\English.nlf"
LoadLanguageFile "${NSISDIR}\Contrib\Language files\German.nlf"
!macro text name english german
  LangString ${name} ${LANG_ENGLISH} "${english}"
  LangString ${name} ${LANG_GERMAN} "${german}"
!macroend
!insertmacro text preparing "Preparing ChatLook" "ChatLook wird vorbereitet"
!insertmacro text onlyOnce "One-time preparation, this only takes a moment…" "Einmalige Vorbereitung, das dauert nur einen Moment …"
!insertmacro text needsArm "This file is for Windows on ARM processors. Please download the file that ends in “-x64.exe”." "Diese Datei ist für Windows auf ARM-Prozessoren. Bitte lade die Datei mit der Endung „-x64.exe“ herunter."
!insertmacro text needs64Bit "ChatLook needs a 64-bit version of Windows." "ChatLook benötigt ein 64-Bit-Windows."
!insertmacro text needsWin10 "ChatLook needs Windows 10 or later." "ChatLook benötigt Windows 10 oder neuer."
!insertmacro text failed "ChatLook could not be prepared.$\n$\nPlease check that the drive has at least 500 MB of free space and that no virus scanner blocked the start.$\n$\nTarget folder: $INSTDIR" "ChatLook konnte nicht vorbereitet werden.$\n$\nBitte prüfe, ob auf dem Laufwerk mindestens 500 MB frei sind und ob ein Virenscanner den Start blockiert hat.$\n$\nZielordner: $INSTDIR"
Page instfiles

!ifdef APP_ARM64
  !define ARCHIVE "${APP_ARM64}"
  !define ARCHIVE_HASH "${APP_ARM64_HASH}"
  !define ARCH "arm64"
!else
  !define ARCHIVE "${APP_64}"
  !define ARCHIVE_HASH "${APP_64_HASH}"
  !define ARCH "x64"
!endif

Var params
Var base
Var root
Var wait

!macro launch
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_DIR", t "$EXEDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_FILE", t "$EXEPATH")'
  ${If} $wait == ""
    Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $params'
  ${Else}
    # Smoke test: pass the program's result on as our own exit code
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $params' $0
    SetErrorLevel $0
  ${EndIf}
!macroend

# Renaming fails as long as a version is still running; it then stays until next time.
!macro removeOldVersions folder
  FindFirst $2 $3 "${folder}\*.*"
  ${DoUntil} $3 == ""
    ${If} $3 != "."
    ${AndIf} $3 != ".."
    ${AndIf} "${folder}\$3" != $INSTDIR
      ClearErrors
      Rename "${folder}\$3" "${folder}\$3.old"
      ${IfNot} ${Errors}
        RMDir /r "${folder}\$3.old"
      ${EndIf}
    ${EndIf}
    FindNext $2 $3
  ${Loop}
  FindClose $2
!macroend

Function .onInit
  !if ${ARCH} == "arm64"
    ${IfNot} ${IsNativeARM64}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(needsArm)" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  !else
    ${IfNot} ${RunningX64}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(needs64Bit)" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  !endif
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(needsWin10)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ${StdUtils.GetAllParameters} $params 0
  ${StrContains} $wait "--smoke-test=" "$params"
  # A waiting launcher keeps its own file locked. When testing an update it must therefore quit at once, as in everyday use.
  ${StrContains} $0 "--smoke-update=" "$params"
  ${If} $0 != ""
    StrCpy $wait ""
  ${EndIf}

  # Portable mode: with a "ChatLook-Data" folder next to the file (up to 0.1.3: "ChatLook-Daten") everything stays in there.
  StrCpy $base "$LOCALAPPDATA\ChatLook"
  ${If} ${FileExists} "$EXEDIR\ChatLook-Data\*.*"
    StrCpy $base "$EXEDIR\ChatLook-Data"
  ${ElseIf} ${FileExists} "$EXEDIR\ChatLook-Daten\*.*"
    StrCpy $base "$EXEDIR\ChatLook-Daten"
  ${EndIf}
  StrCpy $root "$base\Program"
  StrCpy $0 "${ARCHIVE_HASH}" 12
  StrCpy $INSTDIR "$root\${VERSION}-${ARCH}-$0"

  # The folder gets its final name only after unpacking is complete.
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !insertmacro launch
    Quit
  ${EndIf}

  System::Call 'kernel32::CreateMutex(p 0, i 0, t "ChatLook-Unpack") p .r1 ?e'
  Pop $0
  ${If} $0 = 183
    Quit # Clicked twice: the other window is already unpacking.
  ${EndIf}
FunctionEnd

Function .onGUIInit
  # There is nothing to operate while unpacking.
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 0
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 0
FunctionEnd

Section
  SetDetailsPrint none

  # Leftovers of interrupted attempts; the mutex makes sure that nobody else is working on them.
  RMDir /r "$INSTDIR.new"
  ClearErrors
  CreateDirectory "$INSTDIR.new"
  InitPluginsDir
  SetCompress off
  File "/oname=$PLUGINSDIR\app.7z" "${ARCHIVE}"
  SetCompress auto
  SetOutPath "$INSTDIR.new"
  SetDetailsPrint textonly
  DetailPrint "$(onlyOnce)"
  SetDetailsPrint none
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  Delete "$PLUGINSDIR\app.7z"
  SetOutPath "$PLUGINSDIR"

  ClearErrors
  ${If} ${FileExists} "$INSTDIR.new\${APP_EXECUTABLE_FILENAME}"
    # Virus scanners sometimes hold on to freshly unpacked files for a moment.
    StrCpy $1 0
    ${Do}
      ClearErrors
      Rename "$INSTDIR.new" "$INSTDIR"
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
      Sleep 500
      IntOp $1 $1 + 1
    ${LoopUntil} $1 >= 20
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    RMDir /r "$INSTDIR.new"
    MessageBox MB_OK|MB_ICONSTOP "$(failed)" /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}

  # Name and icon for Windows notifications, only for this user (in portable mode no traces in the registry).
  ${If} $base == "$LOCALAPPDATA\ChatLook"
    WriteRegStr HKCU "Software\Classes\AppUserModelId\${APP_ID}" "DisplayName" "ChatLook"
    WriteRegStr HKCU "Software\Classes\AppUserModelId\${APP_ID}" "IconUri" "$INSTDIR\resources\icon.png"
  ${EndIf}

  !insertmacro removeOldVersions "$root"
  # Versions up to 0.1.3 were unpacked into "Programm".
  ${If} ${FileExists} "$base\Programm\*.*"
    !insertmacro removeOldVersions "$base\Programm"
    RMDir "$base\Programm" # only if empty
  ${EndIf}

  HideWindow
  SetOutPath "$PROFILE"
  !insertmacro launch
SectionEnd
