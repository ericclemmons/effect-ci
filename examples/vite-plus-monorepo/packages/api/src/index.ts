import { title } from "@monorepo/core"

export const user = (name: string) => ({ name: title(name) })
