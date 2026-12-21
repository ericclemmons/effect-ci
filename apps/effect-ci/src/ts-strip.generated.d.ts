// Types for ts-strip.generated.js (scripts/plan-sdk.mjs bundles sucrase's transform and es-module-lexer's parse).
export declare const transform: (code: string, options: { transforms: ReadonlyArray<"typescript" | "imports">; preserveDynamicImport?: boolean; disableESTransforms?: boolean; keepUnusedImports?: boolean }) => { code: string };
export { parse } from "es-module-lexer/js";
