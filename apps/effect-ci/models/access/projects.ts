// Plays ../../domain/access's `goesTo`: real Git projects in a temporary folder, linked and asked by the CLI's own code.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseHost, projectHost } from "../../../../packages/cli/src/project-host.ts";
import { linkProject, unlinkProject } from "../../../../packages/cli/src/push.ts";
import type { Project } from "../../domain/access/scenes.ts";
import { resolveRemote } from "../../../../packages/cli/src/remote-config.ts";

const host = (name: string) => `https://${name}.ada.workers.dev`, own = host("effect-ci-shop"), others = host("effect-ci-blog"), named = "https://ci.example.invalid";
const starts: Readonly<Record<Project["project"], (root: string) => unknown>> = {
  "was set up on its host": root => linkProject(root, own),
  "was cloned from its host": root => execFileSync("git", ["remote", "set-url", "origin", `${own}/git/shop.git`], { cwd: root }),
  "has no host": () => {},
};
const goesOn: Readonly<Record<NonNullable<Project["then"]>, (root: string) => unknown>> = {
  "its host is gone": root => unlinkProject(root, own),
  "the other project's host is gone": root => unlinkProject(root, others),
  "it is set up on the other host too": root => linkProject(root, others),
  "another host is named": () => {},
};
export const commandsGoTo = ({ project, then }: Project) => {
  const root = join(mkdtempSync(join(tmpdir(), "effect-ci-access-")), "shop");
  try {
    mkdirSync(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/ada/shop.git"], { cwd: root });
    starts[project](root);
    if (then) goesOn[then](root);
    const environment = then === "another host is named" ? { EFFECT_CI_REMOTE_URL: named } : {};
    const { url } = resolveRemote(environment, undefined, {}, projectHost(root));
    // The sign-in of the other project's host never goes along, and `ci setup` means the host the commands go to.
    if (url && resolveRemote(environment, { url: others, token: "blog's" }, {}, projectHost(root)).token) throw Error(`${url} got the other host's sign-in`);
    if (url === own && chooseHost(root, undefined).origin !== own) throw Error("ci setup means another host");
    return url === undefined ? "no host" : url === own ? "its own host" : url === named ? "the host that was named" : url;
  } finally { rmSync(join(root, ".."), { recursive: true, force: true }); }
};
