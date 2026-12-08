#!/usr/bin/env bash
#
# reap-agent-worktrees.sh — reclaim git worktrees left behind by agent runs.
#
# WHY THIS EXISTS
# ---------------
# The Agent tool auto-removes an isolated worktree ONLY if it is unchanged.
# Agents exist to change files, so in practice every productive agent — and
# every agent killed mid-run (API error, usage cap, timeout) — leaks its
# worktree and its `worktree-agent-*` branch. Nothing reaps them.
#
# That accumulation is not cosmetic. Each worktree is a full checkout (~2k
# files, plus node_modules if the agent installed). Past ~50 the repo gets slow
# enough that `git worktree add` exceeds the launcher's timeout and NO agent can
# start at all — a self-inflicted denial of service. This happened: a session
# reached 100+ worktrees and every launch failed until they were reaped.
#
# SAFETY CONTRACT
# ---------------
# Work is never destroyed. A worktree is reaped only when ALL hold:
#   1. it has no uncommitted changes, AND
#   2. every commit on its branch is reachable from origin (already pushed or
#      merged) — i.e. nothing exists only on this disk, AND
#   3. it is not in use: no live process has its cwd inside it, and nothing in
#      it changed for REAP_MIN_IDLE_MINUTES (default 360).
#
# Rule 3 exists because this script runs from the SessionStart hook, and every
# agent launch is a session start. Without it, a newly launched agent reaped
# its RUNNING siblings the moment they had pushed — clean and pushed is the
# normal state of a live agent between commits — and they lost their shell
# mid-task (four agents in one fan-out session, 2026-12-08).
# Anything dirty or carrying unpushed commits is REPORTED and SKIPPED, so a
# stalled agent's work can still be salvaged. `--force` is deliberately absent:
# reaping unpushed work is exactly the failure this guards against.
#
# USAGE
#   scripts/reap-agent-worktrees.sh            # reap what is safe
#   scripts/reap-agent-worktrees.sh --dry-run  # report only, change nothing
#
set -uo pipefail

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "reap-agent-worktrees: not inside a git repository" >&2
  exit 1
}
cd "$REPO_ROOT" || exit 1

# Only ever consider agent-created worktrees. A human's own worktree must never
# be touched, so match the harness's naming, not "everything under .claude".
is_agent_worktree() {
  [[ "$1" =~ /(\.claude/worktrees/)?(agent-|worktree-agent-)[a-z0-9]+/?$ ]]
}

REAP_MIN_IDLE_MINUTES="${REAP_MIN_IDLE_MINUTES:-360}"

# In use = a live process is working inside it (Linux /proc), or anything in
# the checkout or its git admin dir changed within the idle window. A fresh
# worktree counts as in use until the window passes, so a just-launched agent
# is never reaped from under itself.
in_use() {
  local wt="$1" p t gd
  if [[ -d /proc/self ]]; then
    for p in /proc/[0-9]*/cwd; do
      t="$(readlink "$p" 2>/dev/null)" || continue
      [[ "$t" == "$wt" || "$t" == "$wt"/* ]] && return 0
    done
  fi
  gd="$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)"
  [[ -n "$(find "$wt" ${gd:+"$gd"} -path '*/node_modules' -prune -o \
      -mmin "-$REAP_MIN_IDLE_MINUTES" -print -quit 2>/dev/null)" ]]
}

reaped=0 skipped=0 kept_work=() in_use_list=()

# Refresh remote refs once so "is it pushed?" is answered against reality and we
# don't skip worktrees whose commits landed on origin since the last fetch.
git fetch --quiet --all --prune 2>/dev/null || true

while IFS= read -r wt; do
  [[ -z "$wt" ]] && continue
  [[ "$wt" == "$REPO_ROOT" ]] && continue
  is_agent_worktree "$wt" || continue

  # A partially-deleted worktree has a broken .git link; git commands run inside
  # it silently walk UP and report the PARENT repo's state. Guard explicitly, or
  # the parent's dirty files look like this worktree's and nothing gets reaped.
  if [[ ! -e "$wt/.git" ]]; then
    echo "reap: ${wt##*/} (broken//partially-removed worktree)"
    (( DRY_RUN )) || { git worktree remove "$wt" --force >/dev/null 2>&1; rm -rf "$wt" 2>/dev/null; }
    (( reaped++ ))
    continue
  fi

  # Before `git status`, which can rewrite the index and look like activity.
  if in_use "$wt"; then
    in_use_list+=("${wt##*/} (branch=$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null))")
    (( skipped++ ))
    continue
  fi

  dirty="$(git -C "$wt" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
  branch="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null)"

  # Commits that exist here but on no remote branch = unpushed work.
  unpushed="$(git -C "$wt" rev-list --count HEAD --not --remotes 2>/dev/null || echo 0)"

  if [[ "$dirty" != "0" || "$unpushed" != "0" ]]; then
    kept_work+=("${wt##*/} (branch=$branch, uncommitted=$dirty, unpushed=$unpushed)")
    (( skipped++ ))
    continue
  fi

  echo "reap: ${wt##*/} (branch=$branch — fully pushed, clean)"
  if (( ! DRY_RUN )); then
    git worktree remove "$wt" --force >/dev/null 2>&1 || rm -rf "$wt" 2>/dev/null
    # The throwaway worktree-agent-* branch has no value once its worktree is
    # gone; real claude/* feature branches are left alone for their PRs.
    [[ "$branch" == worktree-agent-* ]] && git branch -D "$branch" >/dev/null 2>&1
  fi
  (( reaped++ ))
done < <(git worktree list --porcelain 2>/dev/null | awk '/^worktree /{print $2}')

(( DRY_RUN )) || git worktree prune >/dev/null 2>&1

# Orphaned throwaway branches whose worktree is already gone.
while IFS= read -r b; do
  [[ -z "$b" ]] && continue
  if [[ "$(git rev-list --count "$b" --not --remotes 2>/dev/null || echo 1)" == "0" ]]; then
    (( DRY_RUN )) || git branch -D "$b" >/dev/null 2>&1
  fi
done < <(git branch --list 'worktree-agent-*' --format='%(refname:short)' 2>/dev/null)

echo
echo "reaped=$reaped skipped=$skipped remaining=$(git worktree list 2>/dev/null | wc -l | tr -d ' ')"
if (( ${#in_use_list[@]} )); then
  echo
  echo "IN USE (live process or activity within ${REAP_MIN_IDLE_MINUTES}m — not reaped):"
  printf '  - %s\n' "${in_use_list[@]}"
fi
if (( ${#kept_work[@]} )); then
  echo
  echo "KEPT (work would be lost — salvage or push these, they are not reaped):"
  printf '  - %s\n' "${kept_work[@]}"
fi
