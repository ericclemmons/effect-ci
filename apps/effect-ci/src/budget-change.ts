/** The command that changes a host's budget, with the next amount up, ready to paste. */
export const budgetCommand = (host: string, budget: number | "off" | undefined): string => {
  const next = typeof budget === "number" ? [25, 50, 100, 250, 500, 1000].find(amount => amount > budget) ?? Math.ceil(budget * 2) : 25;
  return `ci setup${host === "effect-ci" ? "" : ` --name ${host}`} --budget ${next}`;
};
/** The line setup and pushes print. */
export const budgetChange = (command: string, budget: number | "off" | undefined): string =>
  `Change: ${command}${budget === "off" ? "" : "    (or: --budget off)"}`;
