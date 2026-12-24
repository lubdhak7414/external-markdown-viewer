@echo off
setlocal disabledelayedexpansion
REM External Markdown Viewer — Windows companion script
REM Called when a .md file is double-clicked outside the vault.
REM Encodes the file path and opens it via the obsidian://external-open protocol.

if "%~1"=="" (
  echo Usage: %~nx0 ^<path-to-markdown-file^>
  exit /b 1
)

set "FILE_PATH=%~f1"

if not exist "%FILE_PATH%" (
  echo Error: File not found: "%FILE_PATH%" 1>&2
  exit /b 1
)

REM Validate extension
set "EXT=%~x1"
if /I not "%EXT%"==".md" if /I not "%EXT%"==".markdown" (
  echo Error: Not a Markdown file: "%FILE_PATH%" 1>&2
  pause
  exit /b 1
)

REM Use PowerShell to URL-encode the path and open the protocol
REM Read the path from the environment. Arguments after -Command are joined into
REM the script text, so a file name there would be run as PowerShell code.
powershell -NoProfile -Command "try { Start-Process ('obsidian://external-open?file=' + [System.Uri]::EscapeDataString($env:FILE_PATH)) } catch { exit 1 }"
if %errorlevel% neq 0 (
  echo Error: Failed to open Obsidian. Is Obsidian running and the plugin enabled? 1>&2
  pause
  exit /b 1
)

endlocal
