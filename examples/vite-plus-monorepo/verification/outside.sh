#!/bin/bash
# What a check of this example reads and writes outside the project, and of Git, as the host's trace sees it.
tracer=$1; out=$(mktemp -d); export PATH="$PWD/node_modules/.bin:$PATH" EFFECT_CI_TRACE_GIT=1 CI=true DO_NOT_TRACK=1
for s in lint test build; do node_modules/.bin/vp cache clean; rm -rf packages/*/dist
"$tracer" $out/t.json npm run $s >/dev/null 2>&1; echo "== $s exit $?"
node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1]));const root=process.argv[2]
const top=process.argv[3]
const out=l=>[...new Set((l??[]).filter(p=>p.startsWith("/")&&!p.startsWith(root+"/")&&p!==root))]
const group=l=>{const m={};for(const p of l){const k=p.startsWith(top)?"REPO/"+p.slice(top.length+1).split("/").slice(0,2).join("/"):p.split("/").slice(0,4).join("/");(m[k]??=[]).push(p)}return Object.entries(m).map(([k,v])=>`${k} (${v.length}) ${v.length<4?v.join(" "):v[0]}`)}
console.log("incomplete",t.incomplete,"git",JSON.stringify(t.git??[]).slice(0,300));console.log(" reads\n  ",group(out(t.reads)).join("\n   "));console.log(" writes\n  ",group(out(t.writes)).join("\n   "));console.log(" .git reads:",(t.reads??[]).filter(p=>/\/\.git(\/|$)/.test(p)).join(" "))' $out/t.json "$PWD" "$(git rev-parse --show-toplevel)"; done
