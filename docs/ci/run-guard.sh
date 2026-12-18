#!/bin/sh
# CI without installing a Git hook, or a manual check before pushing.
#   ./run-guard.sh                 judge what is staged
#   ./run-guard.sh origin/main     judge the working tree against the merge base with origin/main
# Exit codes: 0 allowed, 1 blocked by the policy, 2 the check could not run.
set -eu
export GUARDIAN_LLM=off
if [ "$#" -ge 1 ]; then
  exec guardian guard --base "$1"
fi
exec guardian guard --staged
