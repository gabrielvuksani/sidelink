# Gets the public desktop app 0.8.6 and says where its program is, in the last line. Its Windows installer
# ends with an error on GitHub's computers, so there its files are taken out of it.
set -e
from=https://github.com/gabrielvuksani/sidelink/releases/download/v0.8.6; mkdir -p old
if [ "$RUNNER_OS" = Windows ]; then
  curl -sSfL -o old/setup.exe $from/SideLink.Setup.0.8.6.exe
  7z x -y -oold/setup old/setup.exe > /dev/null; 7z x -y -oold/app "$(find old/setup -name 'app-64.7z' | head -1)" > /dev/null
  cygpath -w "$PWD/$(find old/app -maxdepth 1 -iname SideLink.exe | head -1)"
elif [ "$RUNNER_OS" = macOS ]; then
  curl -sSfL -o old/app.dmg $from/SideLink-0.8.6-arm64.dmg
  hdiutil attach -quiet -nobrowse -mountpoint old/disk old/app.dmg; ditto old/disk/SideLink.app /Applications/SideLink.app; hdiutil detach -quiet old/disk
  echo /Applications/SideLink.app/Contents/MacOS/SideLink
else
  curl -sSfL -o old/sidelink.deb $from/sidelink_0.8.6_amd64.deb
  sudo apt-get install -y -qq ./old/sidelink.deb > /dev/null; sudo sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
  ls /opt/SideLink/sidelink /opt/SideLink/SideLink 2>/dev/null | head -1
fi
