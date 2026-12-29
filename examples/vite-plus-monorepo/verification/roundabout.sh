#!/bin/bash
# 1. Filled outside the host's trace, replayed inside it: does the host still see every input?
# 2. Declared inputs: does Vite+ store such a task inside a trace?
# 3. Inputs that closed https://github.com/ericclemmons/effect-ci/pull/1053: does Vite+ still miss them?
# Usage: roundabout.sh <effect-ci-trace>
tracer=$1; root=$PWD; export PATH="$PWD/node_modules/.bin:$PATH" DO_NOT_TRACK=1; out=$(mktemp -d); out=$(cd "$out" && pwd -P)
last() { sed -E $'s/\x1b\\[[0-9;]*m//g' | grep -E "vp run: |cache hit, replaying|rror" | tail -1; }
echo "### 1. the host's view: a real run against a replay"
for task in lint build test; do
  vp cache clean; rm -rf packages/*/dist; [ $task = test ] && vp run -r build >/dev/null 2>&1
  "$tracer" "$out/real.json" vp run -r $task 2>&1 | last
  rm -rf packages/*/dist; [ $task = test ] && vp run -r build >/dev/null 2>&1
  vp run -r $task >/dev/null 2>&1; [ $task = build ] && rm -rf packages/*/dist
  "$tracer" "$out/replay.json" vp run -r $task 2>&1 | last
  node -e '
    const fs=require("fs"),root=process.argv[1]+"/",load=f=>JSON.parse(fs.readFileSync(f))
    const own=p=>p.startsWith(root)&&!/node_modules/.test(p), rel=s=>[...new Set(s.filter(own).map(p=>p.slice(root.length)))]
    const [a,b]=[load(process.argv[2]),load(process.argv[3])]
    for(const k of ["reads","readDirs","writes"]){const x=rel(a[k]),y=new Set(rel(b[k]));console.log("  ",k,": real",x.length,"replay",y.size,"| only in the real run:",x.filter(p=>!y.has(p)).slice(0,12).join(" ")||"none")}
    const gone=a.reads.filter(p=>/node_modules/.test(p)&&!b.reads.includes(p));console.log("   node_modules files only the real run read:",gone.length)
    console.log("   incomplete:",a.incomplete,"/",b.incomplete)' "$root" "$out/real.json" "$out/replay.json"
done
lab=$out/lab; mkdir -p $lab/src; cd $lab
cat > package.json <<J
{"name":"lab","private":true,"type":"module","devDependencies":{"vite-plus":"1.12.0"}}
J
mkdir node_modules; ln -s "$root/node_modules/vite-plus" node_modules/vite-plus; ln -s "$root/node_modules/.bin" node_modules/.bin
cat > vite.config.ts <<'J'
export default { run: { tasks: {
  auto: "node read.mjs src/a.txt",
  declared: { command: "node write.mjs", cache: { input: ["src/**", "write.mjs"], output: ["dist/**"] } },
  "git-files": "node git.mjs ls-files",
  "git-message": "node git.mjs log -1 --format=%s",
  "tmp-copy": "node read.mjs LAB_TMP",
  "off": { command: "node read.mjs src/a.txt", cache: false },
} } }
J
sed -i.bak "s#LAB_TMP#$out/copied.txt#" vite.config.ts; rm vite.config.ts.bak
echo one > src/a.txt; echo one > $out/copied.txt
echo 'import {readFileSync} from "node:fs"; console.log(readFileSync(process.argv[2],"utf8"))' > read.mjs
echo 'import {readFileSync,writeFileSync,mkdirSync} from "node:fs"; mkdirSync("dist",{recursive:true}); writeFileSync("dist/a.txt",readFileSync("src/a.txt"))' > write.mjs
echo 'import {execFileSync} from "node:child_process"; console.log(execFileSync("git",process.argv.slice(2),{encoding:"utf8"}))' > git.mjs
printf 'node_modules\ndist\n' > .gitignore; printf 'packages: []\n' > pnpm-workspace.yaml
git init -q -b main; git config user.name t; git config user.email t@localhost; git add -A; git commit -qm good
echo "### 2. stored inside a trace?"
for task in auto declared; do
  "$tracer" "$out/t.json" vp run -v $task >/dev/null 2>&1; vp run --last-details | grep "→" | head -1
  echo "$task, then again: $("$tracer" "$out/t.json" vp run $task 2>&1 | grep -c 'cache hit, replaying') hits"
done
echo "### 3. still missed?"
vp cache clean
for task in git-files git-message tmp-copy; do vp run $task >/dev/null 2>&1; done
echo bad > src/new.txt; git add -A; git commit -qm "bad message"; echo two > $out/copied.txt
for task in git-files git-message tmp-copy; do
  vp run $task > $out/log 2>&1
  if grep -q "cache hit" $out/log; then echo "$task: STALE, replayed though its input changed"; else echo "$task: ran again: $(grep -o 'cache miss.*' $out/log | head -1)"; fi
  vp run --last-details | grep "→" | head -1
done
vp run --dry-run --json --cache -vv off | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("cache: false in the plan:",JSON.stringify(Object.values(JSON.parse(s).plan)[0].steps[0].cache)))'
rm -rf "$out"
