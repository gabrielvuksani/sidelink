# side-by-side.sh <scene ...> : each in its own home, at the same time. The disk of the Intel Mac is too slow for that.
codes=0; pids=()
for scene in "$@"; do python temporary-checks/scenes.py $scene > "scene-$scene.txt" 2>&1 & pids+=($!); if [ "$RUNNER_OS$RUNNER_ARCH" = macOSX64 ]; then wait $! || true; else while [ "$(jobs -rp | wc -l)" -ge 3 ]; do sleep 1; done; fi; done
for pid in "${pids[@]}"; do wait "$pid" || codes=1; done
for scene in "$@"; do echo "=================== $scene"; cat "scene-$scene.txt"; done
exit $codes
