/**
 * `ci ssh`: one check of a pushed commit again, in a run of its own whose machine opens when the check fails.
 * Nothing of such a run counts: it lands nothing, signs nothing, stores nothing, and no push is answered by it.
 * README: packages/cli/README.md#look-inside-a-failed-check
 */
import * as CIInternal from "@effect-ci/ci/internal";
import * as Schema from "effect/Schema";
import { deployTokenName, landedOnly } from "./secret-grants.ts";
import { hostRunId } from "./run-ids.ts";

/** A run's `ssh`, set only by the host (startSsh). */
export interface SshRequest {
  /** The check's name, as its push printed it. */
  readonly check: string;
  /** The person knows that the check's secrets are used again. */
  readonly yes?: true;
  /** Checked as a commit in this branch's merge queue. Never the run's `queue`, which lands commits. */
  readonly base?: string;
}
export const sshOf = (parameters: object): SshRequest | undefined => (parameters as { readonly ssh?: SshRequest }).ssh;

/** What the run tells `ci ssh`, each in a Workflow step of its own: `ssh:open`. */
export type SshSays =
  | { readonly is: "refused"; readonly message: string }
  /** The machine to connect to, and the command there that opens a shell or runs one command. */
  | { readonly is: "open"; readonly container: string; readonly account?: string; readonly shell: string; readonly unset: ReadonlyArray<string> }
  /** Nobody is in it any more, and it stops. */
  | { readonly is: "closed" };
export const sshStep = (says: SshSays) => `ssh:${says.is}`;

interface Asked { readonly stepId: string; readonly secrets: ReadonlyArray<string>; readonly approval?: true }
/** Whether a person may look inside this check at all: never one that ships, or that waits for a person's yes. */
const ships = ({ secrets }: Asked) => secrets.some(name => name === deployTokenName || landedOnly(name));
export const opensToSsh = (check: Asked): boolean => !ships(check) && !check.approval;
/** The command that looks inside a check. */
export const sshCommand = (check: string) => `ci ssh ${/^[\w@%+=:,./-]+$/.test(check) ? check : `'${check.replaceAll("'", "'\\''")}'`}`;

/** Why `ci ssh` doesn't run this check, said before anything of it runs. */
export const sshRefusal = (check: Asked, yes: boolean): string | undefined => {
  if (ships(check)) return `${check.stepId} ships: ci ssh doesn't open it`;
  if (check.approval) return `${check.stepId} waits for an approval: ci ssh doesn't open it`;
  if (check.secrets.length && !yes) return `${check.stepId} uses ${check.secrets.join(", ")}, and runs again: what it does with ${check.secrets.length > 1 ? "them" : "it"} happens again too. To go on: ${sshCommand(check.stepId)} --yes`;
  return undefined;
};

/** The shell a person or an agent gets, as `cf containers ssh <id> -- <this>`. */
export const sshShell = "/tmp/ci-shell";
const inside = `${sshShell}.in`, environment = `${sshShell}.env`;
/**
 * Waits for the first connection, for the next one after the last left, and in all, in seconds. A step's wait ends at an hour.
 * `idle`: a shell where nobody typed this long counts as left. One that is closed ends at once, but a connection that is only
 * lost, as a laptop's that sleeps, leaves its shell there (seen live, 2026-12-23). A command without a terminal counts until it ends.
 */
export const sshWaits = { first: 30, next: 120, idle: 600, most: 3540 };
/** A command of the host's own in an opened Container: it never runs again in another one, where nothing is as the person left it. */
const once = `# ${CIInternal.alwaysCheckMarker}`;
/** When process $1 started: with its id, that is this process and no later one. */
const started = `started() { s="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1; echo "\${s##*) }" | cut -d' ' -f20; }`;

/**
 * Writes the shell, with the variables and the user of the check's own command, which is what runs this: in its folder, with none of its secrets.
 * npm warns about `npm_config_store_dir`, which is for pnpm alone (a step's own output leaves the warning out, step-render.ts).
 */
export const writeSshShell = [once, "set -eu", `rm -rf ${inside}; mkdir -p ${inside}`,
  `(unset VP_REMOTE_CACHE VP_REMOTE_CACHE_URL; [ -e pnpm-lock.yaml ] || unset npm_config_store_dir; HOME="$(getent passwd "$(id -u)" | cut -d: -f6)"; PATH="$PWD/node_modules/.bin:$PATH"; export HOME PATH; export -p) > ${environment}`,
  // The connection is root's, and so is its terminal: the wait, which is this user's, says there why it stops.
  `{ echo '#!/bin/sh'; echo "[ \\"\\$(id -u)\\" != 0 ] || [ $(id -u) = 0 ] || { chmod o+w \\"\\$(tty)\\" 2>/dev/null; exec setpriv --reuid=$(id -u) --regid=$(id -g) --init-groups \\"\\$0\\" \\"\\$@\\"; }"; echo "cd '$PWD'"; cat <<'EFFECT_CI_EOF'`,
  "terminal=\"${TERM:-xterm-256color}\"", `. ${environment}`, "TERM=\"$terminal\"; export TERM", started, "terminal=\"$(tty)\" || terminal=", `echo "$(started $$) $terminal" > ${inside}/$$`,
  // One argument is a line for a shell, as with ssh; more are a command and its arguments.
  "[ $# != 1 ] || exec sh -c \"$1\"", "[ $# = 0 ] || exec \"$@\"", "[ ! -x /bin/bash ] || exec /bin/bash --norc", "exec sh",
  "EFFECT_CI_EOF", `} > ${sshShell}`, `chmod 755 ${sshShell}`].join("\n");

/** Runs while the machine is open, and ends when nobody is in it any more. A shell that is still there reads why. */
export const waitForSsh = ({ first, next, idle, most } = sshWaits) => [once, started, `from=$(date +%s); last=$from; wait=${first}; why="nobody typed for ${idle / 60} minutes"`,
  "while sleep 1; do", "  now=$(date +%s); someone=",
  `  for file in ${inside}/*; do`, "    [ -s \"$file\" ] || continue", `    wait=${next}; read -r began terminal < "$file"`,
  "    if [ \"$(started \"${file##*/}\")\" != \"$began\" ]; then rm -f \"$file\"; last=$now; continue; fi",
  // A terminal was last read when somebody last typed.
  `    typed=$now; [ -z "$terminal" ] || typed="$(stat -c %X "$terminal" 2>/dev/null)" || typed=$now`,
  `    [ $((now - typed)) -ge ${idle} ] || { someone=1; last=$now; }`, "  done",
  `  [ $((now - from)) -lt ${most} ] || { why="it was open for an hour"; break; }`, "  [ -n \"$someone\" ] || [ $((now - last)) -lt $wait ] || break", "done",
  `for file in ${inside}/*; do`, "  [ -s \"$file\" ] || continue", "  read -r began terminal < \"$file\"; [ -n \"$terminal\" ] || continue",
  // In the background: a terminal that nobody reads any more takes nothing.
  "  printf '\\r\\n%s\\r\\n' \"This machine stops: $why\" 2>/dev/null > \"$terminal\" < /dev/null &", "done", "sleep 1"].join("\n");

/** What `ci ssh` asks its host (`POST /ssh`). */
export const SshAsk = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)),
  /** The branch the caller pushes to. */
  branch: Schema.String.check(Schema.isBetweenLength(1, 200)),
  /** The caller's commit and those before it, newest first: the first one the host has is the last push. */
  commits: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))).check(Schema.isBetweenLength(1, 50)),
  check: Schema.String.check(Schema.isBetweenLength(1, 128)),
  yes: Schema.optionalKey(Schema.Literal(true)),
  /** The Cloudflare accounts the caller's `cf` is signed in to: only this host's own gets into its machines. */
  accounts: Schema.Array(Schema.String).check(Schema.isMaxLength(100)),
});
/** Its answer. `joined`: the run was there, maybe with its machine open. */
export interface SshStarted { readonly run: string; readonly commit: string; readonly joined?: true }

/** The run that looks inside this check of this commit, while it goes. */
export const sshKey = (revision: string, check: string) => `ssh/${revision}/${check}`;
export const sshRunId = (repo: string, revision: string, check: string) => hostRunId("ssh", repo, revision, check, crypto.randomUUID());
