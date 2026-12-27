#!/usr/bin/env bash
# Puts the current commit on the public repository. That one has a history of its own: one
# commit for each time this runs, without the working notes listed in .gitattributes, and
# without the name and address that the commits here have.
# usage: publish_github.sh "what changed"        (then look at it, and: git push github github:main)
set -euo pipefail
cd "$(dirname "$0")/.."
WHAT="${1:?say what changed}"
git diff --quiet HEAD || { echo "error: there are uncommitted changes"; exit 1; }
export GIT_AUTHOR_NAME="Felix" GIT_AUTHOR_EMAIL="370244302+fxk3ng@users.noreply.github.com"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir "$T/tree"; git archive HEAD | tar -x -C "$T/tree"
export GIT_INDEX_FILE="$T/index"
git --work-tree="$T/tree" add -A -f .
TREE="$(git write-tree)"

# Nothing of this Mac may be in it.
PRIVATE="$(git config user.email)|/Users/$(id -un)|$(git remote get-url origin 2>/dev/null | sed -E 's#^[a-z]+://([^@/]*@)?([^:/]*).*#\2#' || true)"
if git grep -n -I -i -E "$(printf %s "$PRIVATE" | sed 's/[.+]/\\&/g; s/|$//')" "$TREE" -- | cut -c1-200 | grep .; then echo "error: this is private"; exit 1; fi

PARENT=(); if OLD="$(git rev-parse -q --verify refs/heads/github)"; then
  [ "$(git rev-parse "$OLD^{tree}")" != "$TREE" ] || { echo "nothing has changed"; exit 0; }
  PARENT=(-p "$OLD")
fi
NEW="$(git commit-tree "$TREE" ${PARENT[@]+"${PARENT[@]}"} -m "$WHAT")"
git update-ref refs/heads/github "$NEW"
git log --stat --format='%h %an <%ae>%n%B' -1 github | tail -4
