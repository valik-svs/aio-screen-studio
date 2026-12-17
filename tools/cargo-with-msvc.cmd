@echo off
rem Runs cargo with the MSVC build environment applied, for the same reason as
rem tools\dev-with-msvc.cmd: rustc does not find the Visual Studio toolchain by
rem itself here, and a GNU `link.exe` from a bundled git sits earlier on PATH.
rem
rem Usage: tools\cargo-with-msvc.cmd test --manifest-path src-tauri\Cargo.toml --locked --lib
rem
rem Keep CRLF line endings: cmd.exe mis-parses LF-only .cmd files. Never put
rem %ProgramFiles(x86)% inside a parenthesised block.

setlocal
set "PF=%ProgramFiles%"
set "PF86=%ProgramFiles(x86)%"
set "VCVARS="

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

if not defined VCVARS goto :missing

call "%VCVARS%" > nul 2>&1
if errorlevel 1 goto :vcvars_failed

cargo %*
exit /b %errorlevel%

:probe
if defined VCVARS goto :eof
if exist "%~1\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=%~1\VC\Auxiliary\Build\vcvars64.bat"
goto :eof

:missing
echo [cargo-with-msvc] No Visual Studio x64 C++ build environment was found.
exit /b 1

:vcvars_failed
echo [cargo-with-msvc] vcvars64.bat failed: "%VCVARS%"
exit /b 1
