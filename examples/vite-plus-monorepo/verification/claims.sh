#!/bin/bash
# What our docs and comments say Vite+ can't do, asked of the installed Vite+. Usage: claims.sh <folder with node_modules/vite-plus>
modules=$(cd "$1" && pwd)/node_modules; lab=$(mktemp -d); lab=$(cd "$lab" && pwd -P); cd "$lab"; export DO_NOT_TRACK=1
mkdir src; echo '{"name":"lab","private":true,"type":"module"}' > package.json; printf 'packages: []\n' > pnpm-workspace.yaml
npm install --silent --no-package-lock --prefix ts typescript@7.0.2 >/dev/null 2>&1; mkdir node_modules; ln -s "$modules/vite-plus" node_modules/vite-plus; ln -s "$modules/.bin" node_modules/.bin
export PATH="$modules/.bin:$PATH"
cat > vite.config.ts <<'J'
const task = (command: string) => ({ command })
export default { run: { tasks: {
  tsc: task("ts/node_modules/.bin/tsc --noEmit -p ."),
  deletes: task("node deletes.mjs"), folder: task("node folder.mjs"), mode: task("node mode.mjs"),
  unset: { command: "node unset.mjs", cache: { env: ["LAB_UNSET"] } },
  writes: task("node writes.mjs"), after: { command: "node after.mjs", dependsOn: ["writes"] },
} } }
J
echo '{"compilerOptions":{"strict":true,"noEmit":true,"skipLibCheck":true,"types":[]},"include":["src"]}' > tsconfig.json
echo 'export const a: number = 1' > src/a.ts
echo 'import {rmSync,readFileSync} from "node:fs"; readFileSync("src/a.ts"); rmSync("old.txt",{force:true})' > deletes.mjs; echo x > old.txt
echo 'import {mkdirSync,readFileSync} from "node:fs"; readFileSync("src/a.ts"); mkdirSync("empty",{recursive:true})' > folder.mjs
echo 'import {chmodSync,readFileSync} from "node:fs"; readFileSync("src/a.ts"); chmodSync("tool.sh",0o755)' > mode.mjs; echo x > tool.sh
echo 'console.log(process.env.LAB_UNSET)' > unset.mjs
echo 'import {writeFileSync,readFileSync} from "node:fs"; writeFileSync("made.txt",readFileSync("src/a.ts"))' > writes.mjs
echo 'import {readFileSync} from "node:fs"; readFileSync("package.json")' > after.mjs
hit() { vp run "$1" 2>&1 | grep -c "cache hit, replaying"; }
vp run tsc >/dev/null 2>&1; echo 'export const a: number = "no"' > src/a.ts
echo "TypeScript 7.0 tsc after an edit that breaks the types: $([ "$(hit tsc)" = 1 ] && echo 'STALE pass replayed' || echo 'ran again')"; echo 'export const a: number = 1' > src/a.ts
vp run deletes >/dev/null 2>&1; echo x > old.txt; h=$(hit deletes); echo "a deleted file: hit=$h, a replay deletes it: $([ -e old.txt ] && echo no || echo yes)"
vp run folder >/dev/null 2>&1; rmdir empty; h=$(hit folder); echo "an empty folder: hit=$h, a replay makes it: $([ -e empty ] && echo yes || echo no)"
vp run mode >/dev/null 2>&1; chmod 644 tool.sh; h=$(hit mode); echo "a file's mode: hit=$h, a replay sets it: $([ -x tool.sh ] && echo yes || echo no)"
vp run unset >/dev/null 2>&1; echo "the plan names a variable that was unset: $(vp run --dry-run --json -vv unset | grep -c LAB_UNSET)"
vp run after >/dev/null 2>&1; echo "a dry run of the task after one that writes: $(vp run --dry-run --json -vv after | grep -oE '"status": ?"[a-zA-Z]+"' | tr '\n' ' ')"
cd /; rm -rf "$lab"
