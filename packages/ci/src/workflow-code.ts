/**
 * What a workflow's own code reads and runs with Node's `fs` and `child_process`. On a host each check's
 * whole process is traced, so these are inputs already. Locally one process runs every step and the CLI
 * itself, so the CLI gives ci.ts, and what it imports, `fs` and `child_process` that say what they are
 * asked (packages/cli/src/sdk-loader.ts), and the runtime makes it an input of the step that asked, or
 * of every step when no step did.
 */
export type CodeUse =
  /** It read, or looked for, a file; or listed a folder. */
  | { readonly kind: "file" | "folder"; readonly path: string }
  /** It changed a file. */
  | { readonly kind: "write"; readonly path: string }
  /** It made a temporary folder, named this and six more characters. */
  | { readonly kind: "temporary"; readonly path: string }
  /** It did something whose reads nobody sees: `ran 'git describe'`. */
  | { readonly kind: "unseen"; readonly what: string }

let listener: (use: CodeUse) => void = () => {}
export const onCodeUse = (listen: (use: CodeUse) => void): void => { listener = listen }
export const codeUsed = (use: CodeUse): void => listener(use)
