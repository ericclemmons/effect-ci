// Test support: what Artifacts' readTree and readCommit answer, read from a real repository.
import { execFileSync } from "node:child_process";
import type { ObjectReader } from "./rebase.ts";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** What Artifacts' readTree and readCommit answer, from a real repository. */
export const gitReader = (repo: string): ObjectReader => ({
  readTree: async hash => {
    try {
      return git(repo, ["ls-tree", hash]).split("\n").filter(Boolean).map(line => {
        const [meta, name] = line.split("\t") as [string, string];
        const [mode, , object] = meta.split(" ") as [string, string, string];
        return { name, mode: mode.replace(/^0+/, ""), hash: object };
      });
    } catch { return null; }
  },
  readCommit: async hash => {
    let body: string;
    try { body = git(repo, ["cat-file", "commit", hash]); } catch { return null; }
    const person = (role: string) => body.match(new RegExp(`^${role} (.*) <(.*)> (\\d+) `, "m"))!;
    const [, name, email, at] = person("author");
    return { treeHash: body.match(/^tree (\S+)/m)![1]!, parents: [...body.matchAll(/^parent (\S+)/gm)].map(match => match[1]!),
      message: body.slice(body.indexOf("\n\n") + 2), author: { name: name!, email: email! }, authoredAt: Number(at), committedAt: Number(person("committer")[3]) };
  },
});

