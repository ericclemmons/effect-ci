#!/usr/bin/env bash
# Run an effect-ci command for a recipe check, and fail if the recipe has no steps for its event:
# a run with nothing to do passes, so the check would prove nothing.
# A recipe that is meant to skip says so with RECIPE_MAY_SKIP=1.
# Usage: scripts/recipe.sh --workflow <path> plan|run [actions...]
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
pnpm effect-ci "$@" --format=text | tee "$log"
# The plan, or the run's summary, lists one step per line after its title.
if ! sed -nE '/^CI (plan|execution summary):/,$p' "$log" | grep -qE '^(○|◇|⏸|✓|↻|⚡|!) '; then
  if [ "${RECIPE_MAY_SKIP:-}" = 1 ]; then echo "No steps for this event, as this recipe intends."; exit 0; fi
  echo "::error::This recipe ran no steps for the event ${EFFECT_CI_EVENT:-push}, so it proves nothing. Handle the event, or set RECIPE_MAY_SKIP=1."
  exit 1
fi
