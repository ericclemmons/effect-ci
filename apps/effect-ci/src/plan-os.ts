// The plan sandbox's `node:os`: what every plan Container (Linux) answers the same. The rest is its machine's.
import * as real from "node:os";
import { refuse } from "./plan-files.ts";
const known = { EOL: "\n", constants: real.constants, devNull: "/dev/null", endianness: () => "LE", platform: () => "linux", tmpdir: () => "/tmp", type: () => "Linux" };
const machine = Object.fromEntries(["arch", "availableParallelism", "cpus", "freemem", "getPriority", "homedir", "hostname", "loadavg", "machine", "networkInterfaces", "release",
  "setPriority", "totalmem", "uptime", "userInfo", "version"].map(name => [name, () => refuse(`asks for its machine (node:os ${name})`)]));
const os = { ...known, ...machine } as Record<string, unknown>;
export default os;
export const { EOL, constants, devNull, endianness, platform, tmpdir, type, arch, availableParallelism, cpus, freemem, getPriority, homedir, hostname, loadavg, machine: machineName,
  networkInterfaces, release, setPriority, totalmem, uptime, userInfo, version } = os;
export { machineName as machine };
