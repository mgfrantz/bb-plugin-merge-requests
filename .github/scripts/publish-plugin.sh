#!/usr/bin/env bash
set -euo pipefail

# BB discovers GitHub plugins from stable tags. Ignore prerelease tags.
stable_version='(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
latest_tag=$(git tag --list 'v*' --sort=-version:refname | awk "/^v${stable_version}\$/ && !found { print; found = 1 }")

if [[ -n "$latest_tag" ]] && git merge-base --is-ancestor HEAD "$latest_tag"; then
  echo "This commit is already included in $latest_tag."
  exit 0
fi

version=$(node -p 'require("./package.json").version')
if [[ ! "$version" =~ ^$stable_version$ ]]; then
  echo "Expected a stable package.json version, got $version." >&2
  exit 1
fi

if [[ -n "$latest_tag" ]]; then
  latest_version=${latest_tag#v}
  highest_version=$(printf '%s\n' "$version" "$latest_version" | sort -V | tail -n 1)
  if [[ "$highest_version" == "$latest_version" ]]; then
    IFS=. read -r major minor patch <<< "$latest_version"
    version="$major.$minor.$((patch + 1))"

    # Keep the tag and npm manifests in sync on a release commit off main.
    npm version "$version" --no-git-tag-version --ignore-scripts
    git add -- package.json package-lock.json
    git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m "Release v$version"
  fi
fi

tag="v$version"
git tag "$tag"
git push origin "refs/tags/$tag"
