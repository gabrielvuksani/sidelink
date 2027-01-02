# What this Mac does with programs whose signature is missing or broken.
csrutil status; sw_vers -productVersion; uname -m; echo "boot-args: $(nvram boot-args 2>&1)"; sysctl -a 2>/dev/null | grep -E 'security.mac.amfi|cs_enforcement|vm.cs' | head
mkdir parts && tar -xzf files/sidelink-npx-*.tar.gz -C parts ./SideLink 2>/dev/null || tar -xzf files/sidelink-npx-*.tar.gz -C parts SideLink
try() { "$1" --version > /dev/null 2>&1; echo "$2: $?"; }
cat > hurt.py <<'P'
import sys
p = sys.argv[1]; c = bytearray(open(p, 'rb').read())
for at in range(len(c) // 10, len(c) * 6 // 10, 4096): c[at] ^= 0xFF
open(p, 'wb').write(c)
P
try parts/SideLink 'ours'
cp parts/SideLink none; codesign --remove-signature none; try ./none 'no signature'
cp parts/SideLink hurt; python3 hurt.py hurt; try ./hurt 'changed after signing'
cp parts/SideLink kill; codesign --force -s - --options kill,hard --entitlements <(codesign -d --entitlements - --xml parts/SideLink 2>/dev/null) kill 2>&1 | tail -1; try ./kill 'signed with kill'; python3 hurt.py kill; try ./kill 'signed with kill, then changed'
cp parts/SideLink run; codesign --force -s - --options runtime run; try ./run 'hardened without rights'; python3 hurt.py run; try ./run 'hardened, then changed'
echo "=== with the checks of a normal Mac"
for name in vm.cs_process_enforcement vm.cs_force_kill vm.cs_force_hard; do sudo sysctl -w $name=1 || true; done
cp parts/SideLink fresh; try ./fresh 'ours'
cp parts/SideLink none2; codesign --remove-signature none2; try ./none2 'no signature'
cp parts/SideLink hurt2; python3 hurt.py hurt2; try ./hurt2 'changed after signing'
codesign --verify --strict --verbose=2 parts/SideLink 2>&1 | tail -2
exit 0
