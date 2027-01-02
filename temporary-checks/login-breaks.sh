# The two fixes that only Windows has, broken on purpose.
try() { npx vitest run tests/npx-starter.test.ts -t 'goes by its name and its command together' > o.txt 2>&1 && echo "passes:  $1" || echo "fails:   $1"; git checkout -q npx/lib/login.js; }
change() { node -e "const fs=require('fs'),p='npx/lib/login.js',s=fs.readFileSync(p,'utf8');const [a,b]=process.argv.slice(1);if(s.split(a).length!==2)throw new Error('not there once: '+a);fs.writeFileSync(p,s.replace(a,()=>b));" "$1" "$2"; }
try 'as it is'
change 'return hasOurName(startupList('"'/f'"', this.line(script), '"'/d', '/e'"'));' 'return startupList('"'/f'"', this.line(script), '"'/d', '/e'"') !== "";'; try 'the command alone counts'
change 'throw cannotTell(error?.message ?? stderr);' 'return "";'; try 'a list that cannot be read is empty'
change "if (around.status === 0 && !/\\\\Run\\r?\$/m.test(around.stdout)) return '';" ''; try 'a new person without a list'
