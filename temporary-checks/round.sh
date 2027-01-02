codes=0
bash temporary-checks/side-by-side.sh mixed windows gap || codes=1
if [ "$RUNNER_OS" != macOS ]; then echo "=================== older"; env -u SIDELINK_DISABLE_KEYCHAIN bash temporary-checks/older.sh || codes=1; fi
exit $codes
