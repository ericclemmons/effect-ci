// `node:fs` as the project has it: the SDK's own (plan-files.ts), without what depends on the
// Container's Node.js version.
import { planGuesses } from "@effect-ci/ci/internal";
import files, { globSync as matches, refuse } from "./plan-files.ts";
export * from "./plan-files.ts";
/** What is on the disk when a run asks, an earlier command may have made or changed. */
const guessed = <Call extends (...args: never) => unknown>(call: Call) =>
  ((...args: Parameters<Call>) => { planGuesses.count++; return call(...args as never); }) as unknown as Call;
export const accessSync = guessed(files.accessSync), existsSync = guessed(files.existsSync), lstatSync = guessed(files.lstatSync), readFileSync = guessed(files.readFileSync),
  readdirSync = guessed(files.readdirSync), realpathSync = guessed(files.realpathSync), statSync = guessed(files.statSync),
  promises = Object.fromEntries(Object.entries(files.promises).map(([name, call]) => [name, typeof call === "function" ? guessed(call) : call])) as unknown as typeof files.promises;
/** One match has no order. The SDK sorts what it lists, so it keeps `globSync`. */
export const globSync = guessed(((pattern: string, options?: object) => {
  const found = matches(pattern, options as never);
  return found.length < 2 ? found : refuse("lists files with globSync, in an order its Container's Node.js decides");
}) as typeof matches);
export default { ...files, accessSync, existsSync, globSync, lstatSync, promises, readFileSync, readdirSync, realpathSync, statSync };
