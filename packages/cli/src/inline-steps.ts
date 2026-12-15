import { readFileSync } from "node:fs"
import { parse } from "@babel/parser"
import traverse, { type NodePath } from "@babel/traverse"

const imported = (callee: NodePath, name: string) =>
  callee.referencesImport("effect-ci", name) || callee.referencesImport("@effect-ci/ci", name)

/** Advisory only. A workflow Node already loaded may use syntax the parser doesn't know. */
export const inlineSteps = (path: string): string[] => {
  const locations = new Set<string>()
  try {
    const ast = parse(readFileSync(path, "utf8"), { sourceType: "unambiguous", plugins: ["typescript"] })
    traverse(ast, {
      CallExpression(call) {
        if (imported(call.get("callee"), "workflow")) {
          const [, body] = call.get("arguments")
          if (body?.isFunction()) {
            body.traverse({
              CallExpression(step) {
                const start = step.node.loc?.start
                if (start && imported(step.get("callee"), "step")) {
                  locations.add(`${path}:${start.line}:${start.column + 1}`)
                }
              },
            })
          }
        }
      },
    })
  } catch {
    return []
  }
  return [...locations]
}
