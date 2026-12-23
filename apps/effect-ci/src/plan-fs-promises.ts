// The plan sandbox's `node:fs/promises` (plan-project-fs.ts).
import { promises } from "./plan-project-fs.ts";
export default promises;
export const { access, appendFile, chmod, chown, constants, copyFile, cp, glob, lchown, link, lstat, lutimes, mkdir, mkdtemp, open, opendir, readFile, readdir,
  readlink, realpath, rename, rm, rmdir, stat, statfs, symlink, truncate, unlink, utimes, watch, writeFile } = promises as unknown as Record<string, unknown>;
