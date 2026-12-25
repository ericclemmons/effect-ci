// Plays ../../domain/access's `goesTo`: real Git projects in a temporary folder, linked and asked by the CLI's own code.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseHost, projectHost } from "../../../../packages/cli/src/project-host.ts";
import { linkProject, unlinkProject } from "../../../../packages/cli/src/push.ts";
import { resolveRemote } from "../../../../packages/cli/src/remote-config.ts";

const host = (name: string) => `https://${name}.ada.workers.dev`, own = host("effect-ci-shop"), others = host("effect-ci-blog"), named = "https://ci.example.invalid";
const projects: Readonly<Record<string, (root: string) => unknown>> = {
  "a project that was set up on its host": root => linkProject(root, own),
  "a project that was cloned from its host": root => execFileSync("git", ["remote", "set-url", "origin", `${own}/git/shop.git`], { cwd: root }),
  "a project without a host": () => {},
  "a project whose host is gone": root => { linkProject(root, own); unlinkProject(root, own); },
  "a project on its host, after the other project's host is gone": root => { linkProject(root, own); unlinkProject(root, others); },
  "a project on its host, set up on the other one too": root => { linkProject(root, own); linkProject(root, others); },
  "a project on its host, with another one named": root => linkProject(root, own),
};
export const commandsGoTo = (project: string) => {
  const root = join(mkdtempSync(join(tmpdir(), "effect-ci-access-")), "shop");
  try {
    mkdirSync(root);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/ada/shop.git"], { cwd: root });
    projects[project]!(root);
    const environment = project.endsWith("named") ? { EFFECT_CI_REMOTE_URL: named } : {};
    const { url } = resolveRemote(environment, undefined, {}, projectHost(root));
    // The sign-in of the other project's host never goes along, and `ci setup` means the host the commands go to.
    if (url && resolveRemote(environment, { url: others, token: "blog's" }, {}, projectHost(root)).token) throw Error(`${url} got the other host's sign-in`);
    if (url === own && chooseHost(root, undefined).origin !== own) throw Error("ci setup means another host");
    return url === undefined ? "no host" : url === own ? "its own host" : url === named ? "the host that was named" : url;
  } finally { rmSync(join(root, ".."), { recursive: true, force: true }); }
};
