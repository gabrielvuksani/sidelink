#!/bin/bash
# third.sh [scenes] : the scenes of the third review side by side, and then their words in a narrow window
here=$(dirname "$0"); PY=$(command -v python3 || command -v python); scenes=${1:-typed still copied silent oldapp missing password $([ "$RUNNER_OS" = Windows ] || echo room)}
mkdir -p out
for scene in $scenes; do for width in 80 $([ "$scene" = copied ] || [ "$scene" = room ] || echo 32); do
  while [ "$(jobs -rp | wc -l)" -ge ${AT_ONCE:-4} ]; do sleep 1; done
  (CHECK_PICTURES="$CHECK_PICTURES/$width" WIDTH=$width $PY "$here/third.py" $scene > "out/$scene-$width.txt" 2>&1 || touch "out/$scene-$width.failed") &
done; done; wait
cat out/*.txt; ls out/*.failed 2>/dev/null && exit 1; exit 0
