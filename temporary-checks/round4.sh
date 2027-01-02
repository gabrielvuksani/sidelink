codes=0
if [ "$RUNNER_OS" = macOS ]; then bash temporary-checks/refusal.sh; rm -rf parts hurt* none* fresh kill run; bash temporary-checks/side-by-side.sh refused people gap || codes=1
else bash temporary-checks/widths.sh || codes=1; bash temporary-checks/pages-now.sh || codes=1; fi
exit $codes
