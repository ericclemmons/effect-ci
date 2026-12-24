// The page's sections, in its order: one list for their headings (Chapter.astro; the price is a part of Keep GitHub) and for the row of features that is its
// navigation (LandingFeatures.astro), so the two can't drift apart (Eric, 2026-12-23). `short` is the row's, where a heading is
// too long for it; scripts/home.test.mjs checks the order against the page.
export const sections = [
  { id: "agents", title: "Made for Humans, Optimized for Agents", short: "Made for Agents", icon: "robot" },
  { id: "profiling", title: "Built-In Profiling", short: "Profiling", icon: "chart-bar-horizontal" },
  { id: "events", title: "Event-Driven", icon: "arrows-clockwise" },
  { id: "caching", title: "Intelligent Caching", icon: "lightning" },
  { id: "zero-config", title: "Zero Config", icon: "package" },
  { id: "typescript", title: "TypeScript, Not YAML", short: "TypeScript", icon: "file-ts" },
  { id: "branch-protection", title: "Built-In Branch Protection", short: "Branch Protection", icon: "shield-check" },
  { id: "merge-queue", title: "Built-In Merge Queue", short: "Merge Queue", icon: "git-merge" },
  { id: "approvals", title: "Human in the Loop", icon: "user-check" },
  { id: "secrets", title: "Secrets Stay Secret", short: "Secrets", icon: "lock-key" },
  { id: "scalable", title: "Scalable", icon: "arrows-split" },
  { id: "github", title: "Keep GitHub", icon: "github-logo" },
  { id: "price", title: "A Fraction of the Cost", short: "Fraction of the Cost", icon: "timer" },
] as const satisfies readonly { id: string; title: string; short?: string; icon: string }[]
export type SectionId = (typeof sections)[number]["id"]
export const titleOf = (id: SectionId) => sections.find(section => section.id === id)!.title
