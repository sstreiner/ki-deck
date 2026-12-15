; The Windows installer dist/ki-deck-<version>-setup.exe, the counterpart of the macOS package
; (scripts/pkg/). scripts/win/build.mjs compiles it with makensis (`make win`), which runs on
; macOS, Linux and Windows. It wraps exactly the plugin in dist/net.streiner.ki-deck.streamDeckPlugin
; (build.mjs unpacks that file) and installs for the current user only, with no administrator rights:
;   %APPDATA%\Elgato\StreamDeck\Plugins\net.streiner.ki-deck.sdPlugin\   the plugin
;   %LOCALAPPDATA%\Programs\ki-deck\Uninstall ki-deck.exe               the uninstaller, listed in
;                                                                       Settings > Apps (HKCU)
; It quits Stream Deck, replaces the plugin, leaves the one-time consent, updates older Kiro
; profiles and starts Stream Deck again. The plugin then sets up the Kiro side without asking
; (src/bridge/setup.ts), as after the macOS package: Stream Deck brings its own Node.js, which
; this installer may not find on a fresh PC.
;
; Defines from build.mjs: VERSION, VI_VERSION (four numbers), STAGE (the unpacked plugin folder)
; and OUTFILE, as paths of the OS that builds.

!macro REQUIRE name
  !ifndef ${name}
    !error "${name} is not defined: build with scripts/win/build.mjs"
  !endif
!macroend
!insertmacro REQUIRE VERSION
!insertmacro REQUIRE VI_VERSION
!insertmacro REQUIRE STAGE
!insertmacro REQUIRE OUTFILE

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include MUI2.nsh
!include LogicLib.nsh
!include FileFunc.nsh

!define UUID "net.streiner.ki-deck"
; bin/ki-deck.mjs (uninstall) knows both names too.
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UUID}"
!define UNINSTALLER "Uninstall ki-deck.exe"
!define STREAM_DECK_DIR "$PROGRAMFILES64\Elgato\StreamDeck"

Name "ki-deck"
Caption "ki-deck ${VERSION} Setup"
UninstallCaption "Uninstall ki-deck"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\ki-deck"
BrandingText "ki-deck ${VERSION}"
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${VI_VERSION}"
VIAddVersionKey "ProductName" "ki-deck"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "ki-deck ${VERSION} Setup"
VIAddVersionKey "CompanyName" "sstreiner"
VIAddVersionKey "LegalCopyright" "MIT License"

Var PluginDir
Var WasRunning

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "ki-deck ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "See what every Kiro, Claude Code and GitHub Copilot session is doing on your Stream Deck, approve or deny its actions, and jump to the one that needs you.$\r$\n$\r$\nThis installer puts the ki-deck plugin into Stream Deck for your user only, so it needs no administrator rights. Stream Deck quits while the plugin is copied and starts again; the plugin then sets up the rest: kd-hook and the ki-deck command in %USERPROFILE%\.ki-deck, hooks for Kiro, Claude Code and Copilot (those on this PC), and the companion extension in Kiro and VS Code. Kiro profiles from an earlier version get this version's layouts (backups in .ki-deck\backups).$\r$\n$\r$\nNothing is gated, so every agent keeps asking as before. Remove it any time in Settings, Apps, or with ki-deck uninstall.$\r$\n$\r$\nYou need the Stream Deck app 7.6 or later, and Kiro, Claude Code or GitHub Copilot in VS Code."
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "Almost there"
!define MUI_FINISHPAGE_TEXT "Stream Deck is starting the plugin. A notification says when it has set up the hooks.$\r$\n$\r$\n1. Open a new chat in Kiro, and reload Kiro windows that were already open (Ctrl+Shift+P, Developer: Reload Window).$\r$\n$\r$\n2. Claude Code and Copilot: start a new session or chat. In a Claude Code session that was already open, run /reload-plugins.$\r$\n$\r$\n3. When Stream Deck asks whether to install the Kiro profile for a device, confirm. No question? Run ki-deck profiles in a new terminal.$\r$\n$\r$\n4. Check everything with ki-deck doctor. Something does not work? Run ki-deck debug-report and send the file it writes.$\r$\n$\r$\nStream Deck not installed yet? Install it from elgato.com/downloads and start it: the plugin sets everything up then."
!insertmacro MUI_PAGE_FINISH

!define MUI_UNCONFIRMPAGE_TEXT_TOP "This removes ki-deck's hooks for Kiro, Claude Code and Copilot, the companion extension in Kiro and VS Code, the ki-deck command and the ki-deck plugin in Stream Deck (Stream Deck quits for a moment). Your settings, the activity log and backups stay in %USERPROFILE%\.ki-deck. Kiro profiles stay in Stream Deck until you delete them."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; The same helpers for the installer and the uninstaller (NSIS wants "un." in front of the latter).
!macro HELPERS un
  ; $0 = 1 when $PluginDir is a link (a developer's `streamdeck link` to a checkout, a junction).
  Function ${un}PluginIsLink
    System::Call 'kernel32::GetFileAttributesW(w "$PluginDir") i .r0'
    ${If} $0 = -1
      StrCpy $0 0
    ${Else}
      IntOp $0 $0 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
      ${If} $0 <> 0
        StrCpy $0 1
      ${EndIf}
    ${EndIf}
  FunctionEnd

  ; $0 = 1 while Stream Deck runs. find exits 0 when tasklist names it.
  Function ${un}StreamDeckRunning
    nsExec::Exec '"$SYSDIR\cmd.exe" /d /c "$SYSDIR\tasklist.exe /FI "IMAGENAME eq StreamDeck.exe" /NH | $SYSDIR\find.exe /I "StreamDeck.exe""'
    Pop $0
    ${If} $0 == 0
      StrCpy $0 1
    ${Else}
      StrCpy $0 0
    ${EndIf}
  FunctionEnd

  ; Stream Deck lives in the tray: ask it to close, end it after 10 s (as the CLI does), wait up to
  ; 10 s more. $WasRunning says whether it ran; $0 = 1 when it still does.
  Function ${un}QuitStreamDeck
    StrCpy $WasRunning 0
    Call ${un}StreamDeckRunning
    ${If} $0 == 1
      StrCpy $WasRunning 1
      DetailPrint "Quitting Stream Deck"
      nsExec::Exec '"$SYSDIR\taskkill.exe" /IM StreamDeck.exe'
      Pop $1
      ${For} $2 1 20
        Sleep 1000
        Call ${un}StreamDeckRunning
        ${If} $0 == 0
          ${Break}
        ${EndIf}
        ${If} $2 == 10
          nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM StreamDeck.exe'
          Pop $1
        ${EndIf}
      ${Next}
    ${EndIf}
  FunctionEnd

  Function ${un}StartStreamDeck
    ${If} ${FileExists} "${STREAM_DECK_DIR}\StreamDeck.exe"
      DetailPrint "Starting Stream Deck"
      ; Its own folder as the working folder, so it holds no handle on the plugin's.
      SetOutPath "${STREAM_DECK_DIR}"
      Exec '"${STREAM_DECK_DIR}\StreamDeck.exe"'
    ${EndIf}
  FunctionEnd
!macroend
!insertmacro HELPERS ""
!insertmacro HELPERS "un."

Function .onInit
  StrCpy $PluginDir "$APPDATA\Elgato\StreamDeck\Plugins\${UUID}.sdPlugin"
  ; A developer's plugin is a link to a repository checkout: never write through it. Checked
  ; first, so a refused install changes nothing.
  Call PluginIsLink
  ${If} $0 == 1
    MessageBox MB_ICONSTOP|MB_OK "$PluginDir links to a repository checkout, so this installer changed nothing.$\r$\n$\r$\nTo update that install, run scripts\install.cmd in the checkout.$\r$\n$\r$\nTo use this installer instead, first run ki-deck uninstall in a terminal: it removes the link, not the checkout. Then run this installer again; it sets everything up again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

Section "ki-deck"
  ; Stream Deck must not run the plugin while its files change.
  Call QuitStreamDeck
  ${If} $0 == 1
    MessageBox MB_ICONSTOP|MB_OK "Stream Deck did not quit, so nothing changed. Quit it (its tray icon, Quit) and run the installer again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ; The whole folder is replaced, so nothing stale survives.
  DetailPrint "Installing the Stream Deck plugin into $PluginDir"
  RMDir /r "$PluginDir"
  ${If} ${FileExists} "$PluginDir\*.*"
    MessageBox MB_ICONSTOP|MB_OK "$PluginDir could not be removed (a program still uses it). Close it and run the installer again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  SetOutPath "$PluginDir"
  ; "\": makensis on macOS and Linux turns it into "/" in file paths, and on Windows a "/"
  ; before a wildcard finds nothing.
  File /r "${STAGE}\*"

  ; One-time consent for the Kiro side: the user just chose Install, so the plugin sets it up at
  ; its next start without asking again, then deletes this file. It names the version, so it
  ; only counts for the plugin it came with.
  CopyFiles /SILENT "$PluginDir\setup\PACKAGED" "$PluginDir\setup\.consented"

  ; The uninstaller, and the entry in Settings > Apps.
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\${UNINSTALLER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "ki-deck"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "sstreiner"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "URLInfoAbout" "https://github.com/sstreiner/ki-deck"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$PluginDir"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" '"$INSTDIR\${UNINSTALLER}",0'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  ${GetSize} "$PluginDir" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" $0

  ; Kiro profiles from an earlier version: Stream Deck never updates a profile it installed, so
  ; give them this version's layouts now, while it is quit, with backups in .ki-deck\backups.
  ; findstr exits 0 when a profile mentions the plugin at all; the command then picks the ones
  ; Stream Deck installed from it. Without any, the plugin offers its profiles after the setup.
  nsExec::Exec '"$SYSDIR\findstr.exe" /s /m /l /c:"${UUID}" "$APPDATA\Elgato\StreamDeck\ProfilesV3\manifest.json"'
  Pop $0
  ${If} $0 == 0
    DetailPrint "Updating Kiro profiles from an earlier version"
    System::Call 'kernel32::SetEnvironmentVariableW(w "KI_DECK_HOME", p 0)'
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /d /s /c ""$PluginDir\setup\bin\ki-deck.cmd" profiles --replace --offline --yes"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "Could not update the Kiro profiles. Later, in a terminal: ki-deck profiles --replace"
    ${EndIf}
  ${EndIf}

  ; Start Stream Deck, which loads the new plugin. When it is not installed yet, the plugin waits
  ; in its folder and sets up the Kiro side the first time Stream Deck starts.
  Call StartStreamDeck
SectionEnd

Function un.onInit
  StrCpy $PluginDir "$APPDATA\Elgato\StreamDeck\Plugins\${UUID}.sdPlugin"
FunctionEnd

Section "Uninstall"
  ; The same `ki-deck uninstall --yes` as in a terminal: the hooks, the command, the companion,
  ; the PATH entry, and (it finds this entry) the plugin, this entry and this uninstaller. It
  ; keeps config.json, the activity log and backups.
  StrCpy $1 "$PROFILE\.ki-deck\bin\ki-deck.cmd"
  ${IfNot} ${FileExists} "$1"
    StrCpy $1 "$PluginDir\setup\bin\ki-deck.cmd"
  ${EndIf}
  ${If} ${FileExists} "$1"
    System::Call 'kernel32::SetEnvironmentVariableW(w "KI_DECK_HOME", p 0)'
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /d /s /c ""$1" uninstall --yes"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "ki-deck uninstall did not finish; removing the installer's own files"
    ${EndIf}
  ${EndIf}

  ; Whatever the command left (no Node.js found, say): the files this installer put there. A
  ; link to a repository checkout is never followed.
  Call un.PluginIsLink
  ${If} $0 == 0
  ${AndIf} ${FileExists} "$PluginDir\*.*"
    Call un.QuitStreamDeck
    RMDir /r "$PluginDir"
    ${If} $WasRunning == 1
      Call un.StartStreamDeck
    ${EndIf}
  ${EndIf}
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"
SectionEnd
