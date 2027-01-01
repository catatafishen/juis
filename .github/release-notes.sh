#!/usr/bin/env bash
# The notes of a release: the messages of what was committed since the one before it, as they were written.
#   bash .github/release-notes.sh v2.0.0-beta.0
set -euo pipefail

tag=$1
before=$(git describe --tags --abbrev=0 --match 'v*' "$tag^")
for commit in $(git rev-list --no-merges "$before..$tag"); do
    echo "## $(git log -1 --format=%s "$commit")"
    # As a block of text, since a message may have a <tag> or a star that Markdown would take for its own
    body=$(git log -1 --format=%b "$commit" | sed -E '/^(Co-Authored-By|Signed-off-by): /d')
    if [ -n "$body" ]; then
        printf '\n````text\n%s\n````\n' "$body"
    fi
    echo
done
repository=${GITHUB_REPOSITORY:-catatafishen/juis}
echo "**Everything that changed**: https://github.com/$repository/compare/$before...$tag"
