import * as Schema from "effect/Schema"
import { insideSpans, type TimedSpan } from "./setup-times.ts"

interface Output {
  readonly exitCode: number
  readonly stdout: ArrayBuffer
  readonly stderr: ArrayBuffer
  /** What the command says it did inside (`callsFile`), on this host's clock. */
  readonly calls?: ReadonlyArray<TimedSpan>
}
interface Capture {
  readonly exec: (argv: readonly string[]) => Promise<{ output(): Promise<Output> }>
  readonly running: () => boolean
  readonly argv: readonly string[]
  readonly directory: string
  readonly bootIdentity?: string
  /** Retain the boot-bound record until its host has durably saved the result. */
  readonly retain?: boolean
  /** Only names cross argv. The host supplies the values in the command environment. */
  readonly redactEnv?: readonly string[]
}

// Only a trusted host opts into this envelope. Never use project-owned result
// files as an attestation for an untrusted project. A fresh directory belongs to
// one command in one VM boot; nothing is restored or executed a second time.
// A replacement DO can recover files without access to the original credentials.
// Filter both pipes before writing any bytes, including values split across writes.
const scrub = `const fs = require("node:fs")
const values = JSON.parse(process.argv[1]).map(name => process.env[name]).filter(Boolean).sort((a,b) => b.length-a.length)
let text = fs.readFileSync(0, "utf8")
for (const value of values) text = text.replaceAll(value, "[REDACTED]")
fs.writeFileSync(1, text)`

const capture = `set -eu
d=$1; boot=$2; shift 2
filter() { cat; }
if [ "$1" = "--redact-env" ]; then
  names=$2; shift 2
  command -v node >/dev/null
  filter() { node -e '${scrub}' "$names"; }
fi
mkdir -m 700 -- "$d"
echo $$ >"$d/pid"
cat "$boot" >"$d/boot"
mkfifo "$d/out-pipe" "$d/err-pipe"
filter <"$d/out-pipe" >"$d/stdout" & out=$!
filter <"$d/err-pipe" >"$d/stderr" & err=$!
if "$@" >"$d/out-pipe" 2>"$d/err-pipe"; then status=0; else status=$?; fi
wait "$out"
wait "$err"
printf '{"version":1,"exitCode":%s}\\n' "$status" >"$d/result.tmp"
mv "$d/result.tmp" "$d/result"
exit "$status"`
const record = `set -eu
d=$1; boot=$2
test -f "$d/boot" || exit 2
test "$(cat "$boot")" = "$(cat "$d/boot")"
test -f "$d/result" || exit 2
cat "$d/result"
[ ! -s "$d/calls" ] || { date +%s%3N; head -c 65536 "$d/calls"; }`
/** Where a command that is told so writes the time of each call it makes (internal.ts `recordCall`). */
export const callsFile = (directory: string) => `${directory}/calls`
/** The most of each stream a readback brings into the Durable Object: its last bytes. A run keeps
 * only each stream's last 256 KiB (check-launch.ts), and a step can print far more than an Object's
 * 128 MB (the unsharded test suite's spec output): reading it whole blocked the Object and lost the
 * result (`[check-launch] no result`). */
export const readbackLimit = 1024 * 1024
const read = `set -eu
part() { s=$(wc -c <"$1"); if [ "$s" -gt ${readbackLimit} ]; then printf '… (%s bytes cut)\\n' $((s - ${readbackLimit})); tail -c ${readbackLimit} "$1"; else cat "$1"; fi; }
part "$1/stdout"
part "$1/stderr" >&2`
const Result = Schema.Struct({ version: Schema.Literal(1),
  exitCode: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 255 })) })

export async function capturedCommand(input: Capture): Promise<Output & { readonly recovered: boolean }> {
  const boot = input.bootIdentity ?? "/proc/sys/kernel/random/boot_id"
  let observed: Output | undefined
  let failure: unknown
  // No retry even if launching the command has an uncertain acknowledgement.
  try {
    const filter = input.redactEnv?.length ? ["--redact-env", JSON.stringify(input.redactEnv)] : []
    const process = await input.exec(["/bin/sh", "-c", capture, "sh", input.directory, boot, ...filter, ...input.argv])
    observed = await process.output()
  } catch (error) { failure = error }
  if (!input.running()) throw failure ?? Error("Command container stopped before result readback")
  try {
    const result = await readCapturedCommand(input)
    // No record while the process returned: the capture shell itself was killed (often the memory limit).
    if (!result) throw Error(`Command completion record is unavailable (process exit ${observed?.exitCode ?? "unknown"})`)
    if (observed && observed.exitCode !== result.exitCode) throw Error("Command result disagrees with its process exit")
    if (!input.retain) {
      const cleanup = await (await input.exec(["rm", "-r", "--", input.directory])).output()
      if (cleanup.exitCode !== 0) throw Error("Command result cleanup failed")
    }
    return { ...result, recovered: observed === undefined }
  } catch (error) { throw failure ?? error }
}

/** Waits for the result of the command `directory` ($1) captures. Without the shell that writes it, there will be none. */
export const awaitCapturedCommand = `while [ ! -f "$1/result" ]; do
  [ -d "$1" ] || exit 2
  shell=$(cat "$1/pid" 2>/dev/null)
  if [ -n "$shell" ]; then
    kill -0 "$shell" 2>/dev/null || exit 2
    ! grep -q "^State:[[:space:]]*Z" "/proc/$shell/status" 2>/dev/null || exit 2
  fi
  sleep 1
done`

/** Reattach only to this record in the surviving VM. Never start or restore it. */
export async function readCapturedCommand(input: Pick<Capture, "exec" | "running" | "directory" | "bootIdentity">): Promise<Output | undefined> {
  if (!input.running()) throw Error("Command container stopped before result readback")
  const boot = input.bootIdentity ?? "/proc/sys/kernel/random/boot_id"
  const metadata = await (await input.exec(["/bin/sh", "-c", record, "sh", input.directory, boot])).output()
  if (metadata.exitCode === 2) return undefined
  if (metadata.exitCode !== 0) throw Error("Command completion record is unavailable or belongs to another VM boot")
  const [line = "", ...calls] = new TextDecoder().decode(metadata.stdout).split("\n"), now = Date.now()
  const result = Schema.decodeSync(Schema.fromJsonString(Result))(line)
  const output = await (await input.exec(["/bin/sh", "-c", read, "sh", input.directory])).output()
  if (output.exitCode !== 0) throw Error("Command output readback failed")
  return { exitCode: result.exitCode, stdout: output.stdout, stderr: output.stderr, calls: insideSpans(calls, now) }
}
