codes=0
if [ "$RUNNER_OS" = macOS ]; then bash temporary-checks/side-by-side.sh refused mixed windows gap people || codes=1
else bash temporary-checks/round.sh || codes=1; fi
if [ "$RUNNER_OS" = Linux ]; then
  for width in 32 50 80; do CHECK_PICTURES="$CHECK_PICTURES/$width" WIDTH=$width bash -c 'mkdir -p "$CHECK_PICTURES"; python temporary-checks/texts.py' > "texts-$width.txt" 2>&1 & done; wait
  for width in 32 50 80; do echo "=================== texts $width"; cat texts-$width.txt; done
fi
exit $codes
