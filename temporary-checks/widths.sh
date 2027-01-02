# Every text, in a window as people have it and in two narrow ones.
codes=0; widths="80 50 32"; [ "$RUNNER_OS" != Windows ] || widths=120
for width in $widths; do mkdir -p "$CHECK_PICTURES/$width"; (CHECK_PICTURES="$CHECK_PICTURES/$width" WIDTH=$width python temporary-checks/texts.py > "texts-$width.txt" 2>&1) & done; wait
for width in $widths; do echo "=================== texts $width"; cat "texts-$width.txt"; grep -q 'All of it is as it should be' "texts-$width.txt" || codes=1; done
for width in $widths; do CHECK_PICTURES="$CHECK_PICTURES/$width" WIDTH=$width python temporary-checks/scenes.py refused > /dev/null 2>&1 || true; done
exit $codes
