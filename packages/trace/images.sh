#!/bin/sh
# Runs the same step twice in an image with a packed CLI (/cli.tgz): the second run must reuse it.
# With `none`, the tracer can't start there: each run runs the step and says why.
set -eu
expected=$1
command -v git >/dev/null || apk add -q git
npm install --global --no-fund --no-audit --loglevel=error /cli.tgz
mkdir /project && cd /project
cat > package.json <<'JSON'
{ "name": "project", "private": true, "packageManager": "npm@11.0.0", "scripts": { "test": "cat in.txt && echo ran >> /tmp/ran" } }
JSON
echo input > in.txt
echo node_modules > .gitignore
npm install --package-lock-only --loglevel=error >/dev/null
git init -q
git add -A
git -c user.email=ci@example.invalid -c user.name=ci commit -qm "A project"
run() { effect-ci run test --format=text -v 2>&1 | tee /tmp/output; }
ran() { [ "$(wc -l < /tmp/ran)" -eq "$1" ] || { echo "the step ran $(wc -l < /tmp/ran) times, not $1" >&2; exit 1; }; }
run; run
if grep GLIBC /tmp/output; then echo "the tracer wants a newer glibc" >&2; exit 1; fi
if [ "$expected" = none ]; then
  ran 2
  grep "not reused: the tracer can't start in this image" /tmp/output
else
  ran 1
  # What a program leaves behind is gone before its trace is written.
  tracer=$(find "$(npm root --global)/effect-ci/trace/linux-x64" -name effect-ci-trace)
  for how in "/tmp/trace.json" "--end-leftovers"; do
    "$tracer" "$how" /bin/sh -c 'env -i setsid sleep 987 >/dev/null 2>&1 & exit 0'
    if grep -qs 'sleep.987' /proc/[0-9]*/cmdline; then echo "a process it left lives on ($how)" >&2; exit 1; fi
  done
  # A changed input runs it again.
  echo changed > in.txt
  run
  ran 2
fi
