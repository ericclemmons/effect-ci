// The plan sandbox's `node:url` (plan-path.ts).
import { urls } from "./plan-path.ts";
export default urls.default;
export const { URL, URLSearchParams, domainToASCII, domainToUnicode, fileURLToPath, format, parse, pathToFileURL, resolve, urlToHttpOptions } = urls as unknown as Record<string, unknown>;
