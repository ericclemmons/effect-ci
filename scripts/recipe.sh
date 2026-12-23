#!/usr/bin/env bash
# Run an effect-ci command for a recipe check, and fail if the recipe has no steps for its event:
# a run with nothing to do passes, so the check would prove nothing.
# A recipe that is meant to skip says so with RECIPE_MAY_SKIP=1.
# Usage: scripts/recipe.sh --workflow <path> plan|run [actions...]
set -euo pipefail
# Recipes run as a push to main, wherever this runs: some deploy, or do anything at all, only there.
# (A workflow's `env` can't set GITHUB_REF.)
export GITHUB_REF=refs/heads/main
log=$(mktemp)
trap 'rm -f "$log"' EXIT
pnpm effect-ci "$@" --format=text | tee "$log"
# A plan lists one step per line after its title. A run says how it ended, and "nothing to run" when it had no step.
if ! sed -n '/^CI plan:/,$p' "$log" | grep -qE '^(○|◇|⏸|✓|↻|⚡|!) ' && ! grep -qE '^✓ (passed in|nothing they read changed)' "$log"; then
  if [ "${RECIPE_MAY_SKIP:-}" = 1 ]; then echo "No steps for this event, as this recipe intends."; exit 0; fi
  echo "::error::This recipe ran no steps for the event ${EFFECT_CI_EVENT:-push}, so it proves nothing. Handle the event, or set RECIPE_MAY_SKIP=1."
  exit 1
fi
