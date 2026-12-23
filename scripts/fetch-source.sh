#!/bin/sh
# Fetch one Git ref (branch, tag or commit) of a repository, shallow.
# Used only inside the image build. A GitHub token, if the build was given
# one as the `github_token` secret, is sent as a header and never written
# to the image or to .git/config.
set -eu
repo="$1"; ref="$2"; dest="$3"
token=""
[ -s /run/secrets/github_token ] && token="$(cat /run/secrets/github_token)"

mkdir -p "$dest"
cd "$dest"
git init -q
git remote add origin "$repo"
if [ -n "$token" ]; then
  basic="$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')"
  git -c "http.extraHeader=Authorization: Basic $basic" fetch -q --depth 1 origin "$ref"
else
  git fetch -q --depth 1 origin "$ref"
fi
git checkout -q FETCH_HEAD
git rev-parse HEAD > .commit
rm -rf .git
echo "fetched $repo @ $ref ($(cat .commit))"
