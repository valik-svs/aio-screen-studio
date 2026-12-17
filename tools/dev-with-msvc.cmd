@echo off
rem Runs a Tauri command with the MSVC build environment applied.
rem
rem Why this exists: on this machine rustc does not discover the Visual Studio
rem toolchain by itself, and a GNU `link.exe` from a bundled git sits earlier on
rem PATH, so plain `npm run tauri dev` links with the wrong tool and fails with
rem "link: missing operand after '@...linker-arguments'".
rem vcvars64.bat puts the real MSVC linker first and sets INCLUDE/LIB.
rem
rem Usage: tools\dev-with-msvc.cmd dev   |   tools\dev-with-msvc.cmd build
rem
rem Two cmd.exe traps this file must respect:
rem  * %ProgramFiles(x86)% may never appear inside a parenthesised block - its
rem    closing bracket ends the block and cmd fails with "Unexpected: \Microsoft".
rem  * the file must keep CRLF line endings, or cmd splits the lines wrongly.

setlocal
set "PF=%ProgramFiles%"
set "PF86=%ProgramFiles(x86)%"
set "VCVARS="

rem node and npm can live in a directory that vcvars64 drops: it rebuilds PATH,
rem and everything past the 2047-character limit is truncated. Remember that
rem directory now, restore it afterwards, and prefer absolute paths for npm.
set "NODEDIR="
if defined npm_node_execpath for %%i in ("%npm_node_execpath%") do set "NODEDIR=%%~dpi"

call :probe "%PF86%\Microsoft Visual Studio\2022\BuildTools"
call :probe "%PF%\Microsoft Visual Studio\2022\BuildTools"
call :probe "%PF86%\Microsoft Visual Studio\2022\Community"
call :probe "%PF%\Microsoft Visual Studio\2022\Community"
call :probe "%PF86%\Microsoft Visual Studio\2022\Professional"
call :probe "%PF%\Microsoft Visual Studio\2022\Professional"
call :probe "%PF86%\Microsoft Visual Studio\2022\Enterprise"
call :probe "%PF%\Microsoft Visual Studio\2022\Enterprise"
call :probe "%PF86%\Microsoft Visual Studio\2019\BuildTools"
call :probe "%PF86%\Microsoft Visual Studio\2019\Community"
call :probe "%PF86%\Microsoft Visual Studio\2019\Professional"
call :probe "%PF86%\Microsoft Visual Studio\2019\Enterprise"

if not defined VCVARS goto :missing

rem vcvars64 probes vswhere and complains harmlessly when the VS Installer is
rem not on PATH, so both streams are swallowed; its result is checked below.
call "%VCVARS%" > nul 2>&1
if errorlevel 1 goto :vcvars_failed

if defined NODEDIR set "PATH=%NODEDIR%;%PATH%"

echo [dev-with-msvc] MSVC environment: "%VCVARS%"

if not defined npm_node_execpath goto :via_path
if not defined npm_execpath goto :via_path
"%npm_node_execpath%" "%npm_execpath%" run tauri -- %*
exit /b %errorlevel%

:via_path
call npm run tauri -- %*
exit /b %errorlevel%

:probe
if defined VCVARS goto :eof
if exist "%~1\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=%~1\VC\Auxiliary\Build\vcvars64.bat"
goto :eof

:missing
echo [dev-with-msvc] No Visual Studio x64 C++ build environment was found.
echo [dev-with-msvc] Install Visual Studio Build Tools with the "Desktop development with C++" workload.
exit /b 1

:vcvars_failed
echo [dev-with-msvc] vcvars64.bat failed: "%VCVARS%"
exit /b 1
