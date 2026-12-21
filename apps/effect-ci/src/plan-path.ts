// The plan sandbox's `node:path` and `node:url`: a relative path is from the checkout, as in the plan
// Container. workerd's own start at "/", whatever process.cwd() says.
import * as real from "node:path/posix";
import * as url from "node:url";

export const resolve = (...parts: ReadonlyArray<string>): string => real.resolve(process.cwd(), ...parts);
export const relative = (from: string, to: string): string => real.relative(resolve(from), resolve(to));
export const { basename, delimiter, dirname, extname, format, isAbsolute, join, matchesGlob, normalize, parse, sep, toNamespacedPath } = real;
export const posix = { ...real, resolve, relative } as Record<string, unknown>;
delete posix.default;
posix.posix = posix;
export const win32 = real.win32;
export default posix;

const pathToFileURL = (path: string, options?: object) => url.pathToFileURL(path.startsWith("/") ? path : resolve(path) + (path.endsWith("/") ? "/" : ""), options as never);
export const urls = { ...url, pathToFileURL, default: { ...(url as unknown as { default: object }).default, pathToFileURL } };
