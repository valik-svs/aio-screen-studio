# Packs tools/ffmpeg/ into the zip that CI downloads from the `deps` release.
# Run once when the bundled FFmpeg changes, then upload the zip:
#   gh release create deps --title "Build dependencies" --notes "Not an app release." <zip>
#   (or, if `deps` exists:  gh release upload deps <zip> --clobber)
# Keep the file name in sync with FFMPEG_ASSET in .github/workflows/build.yml.
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$out = Join-Path $root "ffmpeg-N-113626-g106527d2e5-20240213-win64.zip"
Compress-Archive -Path (Join-Path $root "tools/ffmpeg/*") -DestinationPath $out -Force
Write-Host "Packed $out"
