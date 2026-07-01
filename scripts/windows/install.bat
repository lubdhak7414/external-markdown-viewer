@echo off
setlocal enabledelayedexpansion
REM Install the External Markdown Viewer companion script on Windows.
REM Registers the batch script as the default handler for .md files.

set "SCRIPT_DIR=%~dp0"
set "SCRIPT_PATH=%SCRIPT_DIR%obsidian-open-external.bat"
set "ICON_SOURCE=%SCRIPT_DIR%external-markdown-viewer.svg"
set "UNINSTALL=false"
set "BACKUP_FILE=%TEMP%\external-markdown-viewer-backup-assoc.txt"
set "BACKUP_FILE_MD=%TEMP%\external-markdown-viewer-backup-markdown-assoc.txt"

if /I "%1"=="--uninstall" set UNINSTALL=true

REM Check for Administrator privileges
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo ERROR: Administrator privileges required. 1>&2
  echo Right-click this script and select "Run as administrator". 1>&2
  pause
  exit /b 1
)

if "%UNINSTALL%"=="true" (
  echo Uninstalling External Markdown Viewer...
  ftype ObsidianMDExternal= >nul 2>&1

  REM Only touch the current association if it's still ours -- if the
  REM user manually switched to a different app after install, leave it.
  for /f "tokens=2* delims==" %%a in ('assoc .md 2^>nul') do set "CURRENT_ASSOC=%%a"
  if "!CURRENT_ASSOC!"=="ObsidianMDExternal" assoc .md= >nul 2>&1

  for /f "tokens=2* delims==" %%a in ('assoc .markdown 2^>nul') do set "CURRENT_MD_ASSOC=%%a"
  if "!CURRENT_MD_ASSOC!"=="ObsidianMDExternal" assoc .markdown= >nul 2>&1

  if exist "%BACKUP_FILE%" (
    set /p PREVIOUS_ASSOC=<"%BACKUP_FILE%"
    if not "!PREVIOUS_ASSOC!"=="" (
      assoc .md=!PREVIOUS_ASSOC! >nul 2>&1
      if !errorlevel! equ 0 (
        echo Restored previous .md association: !PREVIOUS_ASSOC!
        del "%BACKUP_FILE%" >nul 2>&1
      ) else (
        echo Warning: failed to restore previous .md association !PREVIOUS_ASSOC!; backup kept at %BACKUP_FILE% 1>&2
      )
    ) else (
      del "%BACKUP_FILE%" >nul 2>&1
    )
  ) else (
    echo You may need to re-associate .md files with your preferred editor.
  )

  if exist "%BACKUP_FILE_MD%" (
    set /p PREVIOUS_MD_ASSOC=<"%BACKUP_FILE_MD%"
    if not "!PREVIOUS_MD_ASSOC!"=="" (
      assoc .markdown=!PREVIOUS_MD_ASSOC! >nul 2>&1
      if !errorlevel! equ 0 (
        echo Restored previous .markdown association: !PREVIOUS_MD_ASSOC!
        del "%BACKUP_FILE_MD%" >nul 2>&1
      ) else (
        echo Warning: failed to restore previous .markdown association !PREVIOUS_MD_ASSOC!; backup kept at %BACKUP_FILE_MD% 1>&2
      )
    ) else (
      del "%BACKUP_FILE_MD%" >nul 2>&1
    )
  )

  echo Uninstall complete.
  exit /b 0
)

if not exist "%SCRIPT_PATH%" (
  echo Error: Companion script not found at %SCRIPT_PATH%
  pause
  exit /b 1
)

echo Installing External Markdown Viewer...

REM Note: the SVG icon is not registered as a file-type icon here (Windows
REM file associations need a .ico, which this script does not generate).
if not exist "%ICON_SOURCE%" (
  echo Warning: icon not found at %ICON_SOURCE% 1>&2
)

REM Backup current .md association (skip if already ours, to avoid
REM clobbering the real backup on a re-run of install)
for /f "tokens=2* delims==" %%a in ('assoc .md 2^>nul') do set "CURRENT_ASSOC=%%a"
if defined CURRENT_ASSOC if not "%CURRENT_ASSOC%"=="ObsidianMDExternal" (
  <nul set /p "=%CURRENT_ASSOC%" > "%BACKUP_FILE%"
  echo Backed up current .md association: %CURRENT_ASSOC%
)

REM Backup current .markdown association (same guard as above)
for /f "tokens=2* delims==" %%a in ('assoc .markdown 2^>nul') do set "CURRENT_MD_ASSOC=%%a"
if defined CURRENT_MD_ASSOC if not "%CURRENT_MD_ASSOC%"=="ObsidianMDExternal" (
  <nul set /p "=%CURRENT_MD_ASSOC%" > "%BACKUP_FILE_MD%"
  echo Backed up current .markdown association: %CURRENT_MD_ASSOC%
)

REM Register file type and associate with our script
assoc .md=ObsidianMDExternal
if %errorlevel% neq 0 (
  echo ERROR: Failed to associate .md files. 1>&2
  pause
  exit /b 1
)
assoc .markdown=ObsidianMDExternal
if %errorlevel% neq 0 (
  echo ERROR: Failed to associate .markdown files. 1>&2
  pause
  exit /b 1
)
ftype ObsidianMDExternal=%comspec% /D /C call "%SCRIPT_PATH%" "%%1"
if %errorlevel% neq 0 (
  echo ERROR: Failed to register file type command. 1>&2
  pause
  exit /b 1
)

echo.
echo === Installation Complete ===
echo.
echo .md files are now associated with External Markdown Viewer.
echo Double-click any .md file to open it in Obsidian.
echo.
echo Make sure Obsidian is running and the plugin is enabled.
echo.
echo To revert, run: %~nx0 --uninstall

endlocal
