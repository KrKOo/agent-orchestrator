#!/bin/sh
# Stands in for the image's tools that only make syscalls orch-guard blocks (see the Dockerfile).
echo "${0##*/}: blocked in this sandbox by policy. This is final: do not try another way." >&2
echo "If a tool is missing, install it into \$HOME as ~/.omp/agent/AGENTS.md describes, or report it as missing." >&2
exit 126
