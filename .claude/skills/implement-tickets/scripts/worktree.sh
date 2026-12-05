#!/usr/bin/env bash
# Worktrees for implement-tickets.
#   worktree.sh add <id> [cache-dir...]   new worktree on branch ticket/<id>, cut from HEAD
#   worktree.sh remove <id>               remove the worktree, delete its (merged) branch
# Worktrees live in <repo>/.worktrees/<id>. Cache dirs (gitignored build output
# such as target/ or node_modules/) are cloned from the main checkout so the
# first build is warm; on APFS `cp -c` makes the clone nearly free.
set -euo pipefail

root=$(git rev-parse --path-format=absolute --git-common-dir)
root=${root%/.git}
cmd=${1:?usage: worktree.sh add|remove <id> [cache-dir...]}
id=${2:?ticket id required}
case $id in *[!A-Za-z0-9._-]*) echo "bad ticket id: $id" >&2; exit 2 ;; esac
wt="$root/.worktrees/$id"
branch="ticket/$id"

case $cmd in
  add)
    shift 2
    [ -e "$wt" ] && { echo "worktree exists: $wt" >&2; exit 1; }
    base=$(git -C "$root" rev-parse HEAD)
    git -C "$root" worktree add -q -b "$branch" "$wt" "$base"
    for d in "$@"; do
      [ -d "$root/$d" ] || continue
      [ -e "$wt/$d" ] && continue
      mkdir -p "$(dirname "$wt/$d")"
      cp -cR "$root/$d" "$wt/$d" 2>/dev/null || cp -R "$root/$d" "$wt/$d"
    done
    echo "worktree=$wt"
    echo "branch=$branch"
    echo "base=$base"
    ;;
  remove)
    if [ -e "$wt" ]; then git -C "$root" worktree remove --force "$wt"; fi
    git -C "$root" worktree prune
    if git -C "$root" show-ref --verify --quiet "refs/heads/$branch"; then
      git -C "$root" branch -d "$branch"
    fi
    ;;
  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
