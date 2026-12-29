import { user } from "@monorepo/api"
import { heading } from "@monorepo/ui"

export const page = (name: string): string => heading(user(name).name)
