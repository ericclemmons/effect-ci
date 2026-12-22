/** What a step's code sets though it didn't make it (`changed = …`, `Ref.set(shared, …)`, `list.push(…)`): the workflow's
 * code, or another step, may decide by it, and on a host only the step's own Container ever sees it. The name, if any. */
export const setsOutside = (source: string): string | undefined => {
  const code = codeOnly(source), own = new Set(["const", "let", "var", "return", "yield", "await", "of", "in", "new", "typeof", "case", "else"])
  const declare = (text: string) => { for (const [name] of text.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) own.add(name) }
  for (const { index } of code.matchAll(/(?<![\p{L}\p{N}_$.])(?:const|let|var)\s/gu)) declare(declared(code, index))
  for (const [, name] of code.matchAll(/(?<![\p{L}\p{N}_$.])(?:class|function)\s*\*?\s*([\p{L}_$][\p{L}\p{N}_$]*)/gu)) own.add(name!)
  for (const [, name] of code.matchAll(/([\p{L}_$][\p{L}\p{N}_$]*)\s*=>/gu)) own.add(name!)
  for (const { index } of code.matchAll(/\)\s*(?:=>|\{)/g)) declare(inParentheses(code, index))
  const name = String.raw`(?<![\p{L}\p{N}_$.])([\p{L}_$][\p{L}\p{N}_$]*)`, path = String.raw`(?:\s*\??\.\s*[\p{L}\p{N}_$]+|\s*\[[^\[\]]*\])*`
  const effects = String.raw`\b(?:\w*Ref|\w*Queue|\w*PubSub|Deferred|Latch|Mutable\w+)\s*\.\s*(?!get\b|make|await|poll|is|size|changes|subscribe)\w+\s*`
  const writes = [
    `${name}${path}\\s*(?:=(?![=>])|(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)=|\\+\\+|--)`,
    `(?:\\+\\+|--|\\bdelete\\s)\\s*${name}`,
    // Not a module's own function: `HashMap.set(map, …)` gives a new one.
    `(?![A-Z][a-z])${name}${path}\\s*\\??\\.\\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear|append)\\s*\\(`,
    `\\b(?:Object\\s*\\.\\s*(?:assign|define\\w+)|Reflect\\s*\\.\\s*(?:set|define\\w+|delete\\w+))\\s*\\(\\s*${name}`,
    // Effect's own: `Ref.set(shared, …)`, `shared.pipe(Ref.set(…))`, `Queue.offer(…)`, `Deferred.succeed(…)`.
    `${effects}\\(\\s*${name}`, `${name}${path}\\s*\\.\\s*pipe\\s*\\([^;\\n]*${effects}\\([^,()]*\\)`,
  ]
  for (const write of writes) for (const [, found] of code.matchAll(new RegExp(write, "gu"))) if (!own.has(found!)) return found
  // `[changed] = …`, `({ changed } = …)`.
  for (const [, names] of code.matchAll(/(?:^|[;{}(\n])\s*([[{][\p{L}\p{N}_$\s,:.]*[\]}])\s*=(?![=>])/gu))
    for (const [found] of names!.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) if (!own.has(found)) return found
  return undefined
}
/** The names a declaration gives: up to the end of its statement, without what is in the values. */
const declared = (code: string, from: number): string => {
  let names = "", depth = 0, value = false
  for (let at = from + 3; at < code.length; at++) {
    const char = code[at]!
    if ("([{".includes(char)) depth++
    else if (")]}".includes(char)) { if (--depth < 0) break }
    else if (depth === 0) {
      if (char === ";") break
      if (char === ",") value = false
      if (char === "=" && code[at + 1] !== "=" && !value) { value = true; continue }
      if (!value && /\s(?:of|in)\s/.test(code.slice(at, at + 4))) break
      if (char === "\n" && !/[,=([{]\s*$/.test(code.slice(from, at)) && !/^\s*[,=]/.test(code.slice(at))) { if (names.trim()) break }
    }
    if (!value) names += char
  }
  return names
}
const inParentheses = (code: string, end: number): string => {
  let depth = 0
  for (let at = end; at >= 0; at--) {
    if (code[at] === ")") depth++
    else if (code[at] === "(" && --depth === 0) return /\b(?:if|while|for|switch|with)\s*$/.test(code.slice(0, at)) ? "" : code.slice(at, end)
  }
  return ""
}
/** `source` without its comments and texts. What a template holds in `${…}` stays. */
const codeOnly = (source: string): string => {
  let code = ""
  const templates: Array<number> = []
  for (let at = 0; at < source.length; at++) {
    const char = source[at]!, two = source.slice(at, at + 2)
    const text = (end: string) => { while (++at < source.length && source[at] !== end) if (source[at] === "\\") at++ }
    const template = () => { while (++at < source.length) { if (source[at] === "\\") at++; else if (source[at] === "`") return; else if (source.startsWith("${", at)) { at++; templates.push(0); code += "("; return } } }
    if (two === "//") { while (at < source.length && source[at] !== "\n") at++; code += "\n" }
    else if (two === "/*") { at = source.indexOf("*/", at); if (at < 0) return code; at++; code += " " }
    else if (char === "'" || char === "\"") { text(char); code += "0" }
    else if (char === "`") { code += "0"; template() }
    else if (char === "/" && /(?:^|[=(,:;!&|?{}\n]|return)\s*$/.test(code)) { let set = false; while (++at < source.length) { const each = source[at]!; if (each === "\\") at++; else if (each === "[") set = true; else if (each === "]") set = false; else if (each === "\n" || (each === "/" && !set)) break } code += "0" }
    else if (templates.length && char === "{") { templates[templates.length - 1]!++; code += char }
    else if (templates.length && char === "}") { if (templates.at(-1) === 0) { templates.pop(); code += ")"; template() } else { templates[templates.length - 1]!--; code += char } }
    else code += char
  }
  return code
}
