; The daemon (and the ffmpeg it runs) can outlive the app window, and Windows
; won't let the installer overwrite a running exe. Stop both first, but only the
; copies inside this install folder: another ffmpeg on the machine is left alone.
!macro AIO_STOP_DAEMON
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process aio-screen-daemon, ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$INSTDIR\*' } | Stop-Process -Force; Start-Sleep -Milliseconds 500"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro AIO_STOP_DAEMON
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro AIO_STOP_DAEMON
!macroend
