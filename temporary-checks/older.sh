# Runs older.py with the public 0.8.6.
app=$(bash temporary-checks/app-before.sh | tail -1); echo "0.8.6: $app"; [ -n "$app" ] || exit 1
if [ "$RUNNER_OS" = Windows ]; then python temporary-checks/older.py "$app"
else
  sudo apt-get install -y -qq xvfb > /dev/null
  xvfb-run --auto-servernum --server-args="-screen 0 1280x1024x24" dbus-run-session -- bash -c 'printf pw | gnome-keyring-daemon --unlock --components=secrets > /dev/null && sleep 1 && python temporary-checks/older.py "'"$app"'"'
fi
