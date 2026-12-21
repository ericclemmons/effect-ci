// `node:fs` as the project has it: the SDK's own (plan-files.ts), without what depends on the
// Container's Node.js version.
import files, { globSync as matches, refuse } from "./plan-files.ts";
export * from "./plan-files.ts";
/** One match has no order. The SDK sorts what it lists, so it keeps `globSync`. */
export const globSync = ((pattern: string, options?: object) => {
  const found = matches(pattern, options as never);
  return found.length < 2 ? found : refuse("lists files with globSync, in an order its Container's Node.js decides");
}) as typeof matches;
export default { ...files, globSync };
