# How often the public Windows installer of 0.8.6 ends without installing. Only counts, fails nothing.
mkdir -p old; [ -f old/setup.exe ] || curl -sSfL -o old/setup.exe https://github.com/gabrielvuksani/sidelink/releases/download/v0.8.6/SideLink.Setup.0.8.6.exe
for words in "'/S'" "'/S','/currentuser'"; do for turn in 1 2 3 4 5 6; do
  powershell -NoProfile -Command "\$one = Start-Process -Wait -PassThru old/setup.exe -ArgumentList $words; \"$words turn $turn: ends with \" + \$one.ExitCode"
  sleep 8; app=$(find "$LOCALAPPDATA/Programs" "/c/Program Files" -maxdepth 3 -iname SideLink.exe 2>/dev/null | head -1); echo "  there: ${app:-nothing}"
  if [ -n "$app" ]; then rm -rf "$(dirname "$app")"; fi
done; done
powershell -NoProfile -Command "Get-WinEvent -FilterHashtable @{LogName='Application'; Id=1000} -MaxEvents 3 | ForEach-Object { \$_.Message }" || true
