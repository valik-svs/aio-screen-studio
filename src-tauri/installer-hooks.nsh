; The daemon can outlive the app window, and Windows won't let the installer
; overwrite a running exe. Stop it first, but only the copy inside this install
; folder. ffmpeg is stopped too: versions before 0.2 ran one from here, and an
; update from them finds it still running. Another ffmpeg on the machine is
; left alone.
!macro AIO_STOP_DAEMON
  ; The app first. Tauri runs this hook before its own check for a running
  ; app, and a running app starts a fresh daemon the moment its old one is
  ; gone, so the daemon was back by the time its exe was overwritten and the
  ; install failed with "Error opening file for writing". This is Tauri's own
  ; check, with its own question to the user; the later one then finds nothing.
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ; Get-CimInstance, not Get-Process: NSIS is 32-bit and so is the PowerShell
  ; it starts, and there Get-Process leaves Path empty for a 64-bit process.
  ; The filter matched nothing, the daemon survived and the install failed.
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($$_.Name -eq 'aio-screen-daemon.exe' -or $$_.Name -eq 'ffmpeg.exe') -and $$_.ExecutablePath -like '$INSTDIR\*' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }; Start-Sleep -Milliseconds 500"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro AIO_STOP_DAEMON
  ; The daemon encodes H.264 itself now; drop the ffmpeg an older version
  ; installed (about 100 MB), which an update would otherwise leave behind.
  RMDir /r "$INSTDIR\resources\tools\ffmpeg"
  RMDir /r "$INSTDIR\tools\ffmpeg"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AIO_STOP_DAEMON
!macroend
