# Starter für Windows: eine einzelne .exe, die ohne Installation und ohne Administratorrechte läuft.
#
# Beim ersten Start wird das Programm in einen Ordner des Benutzers entpackt, jeder weitere Start geht direkt dorthin.
# Das Ziel "portable" von electron-builder passt hier nicht: Es löscht und entpackt bei jedem Start denselben
# Ordner neu – auch wenn ChatLook von dort gerade im Infobereich läuft.
!include "common.nsh"
!include "StrContains.nsh"
!include "FileFunc.nsh"

RequestExecutionLevel user
CRCCheck on
AutoCloseWindow true
ShowInstDetails nevershow
Caption "ChatLook wird vorbereitet"
Icon "${MUI_ICON}"
SubCaption 3 " "
SubCaption 4 " "
MiscButtonText "Zurück" "Weiter" "Abbrechen" "Schließen"
InstallButtonText "Starten"
XPStyle on
ManifestSupportedOS all
ManifestDPIAware true
LoadLanguageFile "${NSISDIR}\Contrib\Language files\German.nlf"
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
Var root
Var wait

!macro launch
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_DIR", t "$EXEDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "PORTABLE_EXECUTABLE_FILE", t "$EXEPATH")'
  ${If} $wait == ""
    Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $params'
  ${Else}
    # Selbsttest: Ergebnis des Programms als eigenen Rückgabewert weitergeben
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" $params' $0
    SetErrorLevel $0
  ${EndIf}
!macroend

Function .onInit
  !if ${ARCH} == "arm64"
    ${IfNot} ${IsNativeARM64}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Diese Datei ist für Windows auf ARM-Prozessoren. Bitte lade die Datei mit der Endung „-x64.exe“ herunter." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  !else
    ${IfNot} ${RunningX64}
      MessageBox MB_OK|MB_ICONEXCLAMATION "ChatLook benötigt ein 64-Bit-Windows." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  !endif
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONEXCLAMATION "ChatLook benötigt Windows 10 oder neuer." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ${StdUtils.GetAllParameters} $params 0
  ${StrContains} $wait "--smoke-test=" "$params"
  # Ein wartender Starter hält seine eigene Datei fest. Beim Prüfen eines Updates muss er sich deshalb wie im Alltag sofort beenden.
  ${StrContains} $0 "--smoke-update=" "$params"
  ${If} $0 != ""
    StrCpy $wait ""
  ${EndIf}

  # Portabler Modus: Liegt "ChatLook-Daten" neben der Datei, bleibt alles in diesem Ordner.
  StrCpy $root "$LOCALAPPDATA\ChatLook\Programm"
  ${If} ${FileExists} "$EXEDIR\ChatLook-Daten\*.*"
    StrCpy $root "$EXEDIR\ChatLook-Daten\Programm"
  ${EndIf}
  StrCpy $0 "${ARCHIVE_HASH}" 12
  StrCpy $INSTDIR "$root\${VERSION}-${ARCH}-$0"

  # Der Ordner bekommt seinen endgültigen Namen erst nach vollständigem Entpacken.
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !insertmacro launch
    Quit
  ${EndIf}

  System::Call 'kernel32::CreateMutex(p 0, i 0, t "ChatLook-Entpacken") p .r1 ?e'
  Pop $0
  ${If} $0 = 183
    Quit # Doppelt geklickt: Das andere Fenster entpackt bereits.
  ${EndIf}
FunctionEnd

Function .onGUIInit
  # Während des Entpackens gibt es nichts zu bedienen.
  GetDlgItem $0 $HWNDPARENT 1
  ShowWindow $0 0
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 0
FunctionEnd

Section
  SetDetailsPrint none

  # Reste abgebrochener Versuche; der Mutex stellt sicher, dass niemand sonst daran arbeitet.
  RMDir /r "$INSTDIR.neu"
  ClearErrors
  CreateDirectory "$INSTDIR.neu"
  InitPluginsDir
  SetCompress off
  File "/oname=$PLUGINSDIR\app.7z" "${ARCHIVE}"
  SetCompress auto
  SetOutPath "$INSTDIR.neu"
  SetDetailsPrint textonly
  DetailPrint "Einmalige Vorbereitung, das dauert nur einen Moment …"
  SetDetailsPrint none
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  Delete "$PLUGINSDIR\app.7z"
  SetOutPath "$PLUGINSDIR"

  ClearErrors
  ${If} ${FileExists} "$INSTDIR.neu\${APP_EXECUTABLE_FILENAME}"
    # Virenscanner halten frisch entpackte Dateien manchmal noch kurz fest.
    StrCpy $1 0
    ${Do}
      ClearErrors
      Rename "$INSTDIR.neu" "$INSTDIR"
      ${IfNot} ${Errors}
        ${ExitDo}
      ${EndIf}
      Sleep 500
      IntOp $1 $1 + 1
    ${LoopUntil} $1 >= 20
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    RMDir /r "$INSTDIR.neu"
    MessageBox MB_OK|MB_ICONSTOP "ChatLook konnte nicht vorbereitet werden.$\n$\nBitte prüfe, ob auf dem Laufwerk mindestens 500 MB frei sind und ob ein Virenscanner den Start blockiert hat.$\n$\nZielordner: $INSTDIR" /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}

  # Name und Symbol für Windows-Benachrichtigungen, nur für diesen Benutzer (im portablen Modus ohne Spuren in der Registry).
  ${If} $root == "$LOCALAPPDATA\ChatLook\Programm"
    WriteRegStr HKCU "Software\Classes\AppUserModelId\${APP_ID}" "DisplayName" "ChatLook"
    WriteRegStr HKCU "Software\Classes\AppUserModelId\${APP_ID}" "IconUri" "$INSTDIR\resources\icon.png"
  ${EndIf}

  # Ältere Versionen entfernen. Umbenennen scheitert, solange eine davon noch läuft; dann bleibt sie bis zum nächsten Mal.
  FindFirst $2 $3 "$root\*.*"
  ${DoUntil} $3 == ""
    ${If} $3 != "."
    ${AndIf} $3 != ".."
    ${AndIf} "$root\$3" != $INSTDIR
      ClearErrors
      Rename "$root\$3" "$root\$3.alt"
      ${IfNot} ${Errors}
        RMDir /r "$root\$3.alt"
      ${EndIf}
    ${EndIf}
    FindNext $2 $3
  ${Loop}
  FindClose $2

  HideWindow
  SetOutPath "$PROFILE"
  !insertmacro launch
SectionEnd
