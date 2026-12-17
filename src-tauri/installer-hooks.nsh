; The daemon can outlive the app window, and Windows won't let the installer
; overwrite a running exe. Stop it first, but only the copy inside this install
; folder. ffmpeg is stopped too: versions before 0.2 ran one from here, and an
; update from them finds it still running. Another ffmpeg on the machine is
; left alone.
!macro AIO_STOP_DAEMON
  nsExec::Exec `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process aio-screen-daemon, ffmpeg -ErrorAction SilentlyContinue | Where-Object { $$_.Path -like '$INSTDIR\*' } | Stop-Process -Force; Start-Sleep -Milliseconds 500"`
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
