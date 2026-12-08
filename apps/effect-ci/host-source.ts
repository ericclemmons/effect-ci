/** Worker source or the runtime-ready ESM bundle shipped with the npm package. */
export type HostSource =
  | { readonly kind: "prebuilt"; readonly template: string; readonly cliVersion: string }
  | { readonly kind: "source"; readonly app: string }
