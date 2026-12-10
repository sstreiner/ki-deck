@echo off
rem ki-deck: the command line of ki-deck on Windows. Runs ki-deck.mjs (next to this file) on a
rem Node.js: the one on the PATH, else Stream Deck's own (the plugin writes its path to
rem ..\run\node-path when it starts), else Kiro's (Kiro.exe runs as Node, as its kiro.cmd does).
setlocal
set "KD_CLI=%~dp0ki-deck.mjs"
set "KD_NODE="
for %%N in (node.exe) do set "KD_NODE=%%~$PATH:N"
if not defined KD_NODE if exist "%~dp0..\run\node-path" set /p KD_NODE=<"%~dp0..\run\node-path"
rem The copy in a packaged plugin (setup\bin, run by the Windows installer) finds it in .ki-deck.
if not defined KD_NODE if exist "%USERPROFILE%\.ki-deck\run\node-path" set /p KD_NODE=<"%USERPROFILE%\.ki-deck\run\node-path"
if defined KD_NODE if not exist "%KD_NODE%" set "KD_NODE="
if not defined KD_NODE if exist "%LOCALAPPDATA%\Programs\Kiro\Kiro.exe" set "KD_NODE=%LOCALAPPDATA%\Programs\Kiro\Kiro.exe"
if not defined KD_NODE goto nonode
if /i "%KD_NODE:~-8%"=="Kiro.exe" set "ELECTRON_RUN_AS_NODE=1"
rem `ki-deck uninstall` deletes this file and its folder, and cmd reads a script line by line:
rem after `exit /b` it would look for the file again ("The system cannot find the path
rem specified."). So one line, where (goto) ends the script first and a second cmd only sets
rem the exit code, 0 or 1.
"%KD_NODE%" "%KD_CLI%" %* && ((goto) 2>nul & "%SystemRoot%\System32\cmd.exe" /d /c exit 0) || ((goto) 2>nul & "%SystemRoot%\System32\cmd.exe" /d /c exit 1)
:nonode
echo ki-deck: no Node.js found. Start Stream Deck once, or install Node.js 24. 1>&2
exit /b 1
