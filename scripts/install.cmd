@echo off
rem ki-deck installer on Windows: runs scripts\install.mjs (scripts\install\core.mjs) with the
rem Node.js on the PATH. From the repository: scripts\install.cmd --dry-run, then scripts\install.cmd
where node >nul 2>nul || goto nonode
node "%~dp0install.mjs" %*
exit /b %ERRORLEVEL%
:nonode
echo install: Node.js 24 is needed: https://nodejs.org 1>&2
exit /b 1
