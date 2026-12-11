#!/usr/bin/env bash
# Runs one job of Effect's check.yml, read from stdin, the way a GitHub `run:`
# step does (bash -eo pipefail), as the `runner` user. Output goes to a log:
# Workflow steps keep small outputs. Prints one REPLAY_RESULT line with the
# Container's own timings (epoch ms) and, on failure, the log's tail. Exits 0
# so every job finishes and reports; the result line carries the exit code.
set -u
dir=$(mktemp -d)
chmod 755 "$dir"
{
  echo 'export HOME=/home/runner USER=runner CI=true'
  echo 'export PATH=/opt/node-default/bin:/home/runner/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  echo 'export PLAYWRIGHT_BROWSERS_PATH=/ms-playwright'
  echo "__replay_step() { echo \"\$1 \$(date +%s%3N)\" >> $dir/steps; }"
  cat
} > "$dir/script"
touch "$dir/steps" && chmod 666 "$dir/steps" && chmod 644 "$dir/script"
start=$(date +%s%3N)
# When this Container's init (PID 1) started and its start command ran (container clock; the VM's
# uptime isn't the Container's), and, in a test job, when dockerd answered and the test images
# finished loading (/tmp/replay-images, written by the start command).
boot=$(awk -v now="$start" -v hz="$(getconf CLK_TCK)" 'NR == FNR { up = $1; next } { n = split($0, f, ") "); split(f[n], g, " "); printf "%d", now - (up - g[20] / hz) * 1000 }' /proc/uptime /proc/1/stat)
started=$(awk '$1 == "started" { print $2 }' /tmp/replay-images 2>/dev/null)
if [ "$(id -u)" = 0 ]; then
  runuser -u runner -- bash --noprofile --norc -eo pipefail "$dir/script" > "$dir/log" 2>&1
else
  bash --noprofile --norc -eo pipefail "$dir/script" > "$dir/log" 2>&1
fi
code=$?
end=$(date +%s%3N)
steps=$(awk 'BEGIN { printf "[" } { printf "%s[\"%s\",%s]", (NR > 1 ? "," : ""), $1, $2 } END { printf "]" }' "$dir/steps")
# The result line first: long step outputs are truncated at the end.
# What the job saw: CPUs, memory, its cgroup's limit and Node's default heap limit.
memory=$(awk '/MemTotal/ { print $2 * 1024 }' /proc/meminfo)
limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unknown)
heap=$(/opt/node-default/bin/node -p 'require("v8").getHeapStatistics().heap_size_limit' 2>/dev/null || echo 0)
dockerd=$(awk '$1 == "dockerd" { print $2 }' /tmp/replay-images 2>/dev/null); loaded=$(awk '$1 == "loaded" { print $3 }' /tmp/replay-images 2>/dev/null)
echo "REPLAY_RESULT {\"exitCode\":$code,\"boot\":$boot,\"started\":${started:-null},\"dockerd\":${dockerd:-null},\"imagesLoaded\":${loaded:-null},\"start\":$start,\"end\":$end,\"steps\":$steps,\"logBytes\":$(wc -c < "$dir/log"),\"machine\":{\"cpus\":$(nproc),\"memoryBytes\":$memory,\"cgroupMemoryMax\":\"$limit\",\"nodeHeapLimitBytes\":$heap}}"
# A failed job's tail, or a diagnostic job's whole (short) log.
if [ "$code" != 0 ] || grep -q '^export REPLAY_SHOW_LOG=' "$dir/script"; then tail -c 12000 "$dir/log"; fi
exit 0
