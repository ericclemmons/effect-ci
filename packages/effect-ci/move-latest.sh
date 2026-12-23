#!/bin/sh
# sh move-latest.sh <version>: makes a release npm already has under `next` its `latest`, once its download works
# (.github/workflows/publish.yml). Until then `latest` is the release before it, which installs.
# Never back: a newer `latest` stays. Any other end is an error that says what to do.
version=$1
registry=https://registry.npmjs.org
stop() {
  echo "::error title=effect-ci $version is not npm's latest::$1 It is on npm as next only: users still get the release before it. The next release makes itself latest, or an owner of the package runs: npm dist-tag add effect-ci@$version latest"
  exit 1
}
latest() { curl -fsS "$registry/-/package/effect-ci/dist-tags?t=$(date +%s)" | jq -er .latest; }
# Whether `latest` is this release or a newer one.
reached() { [ -n "$1" ] && [ "$(printf '%s\n%s\n' "$version" "$1" | sort -V | tail -1)" = "$1" ]; }
works() { [ "$(curl -sSL -o /dev/null -w '%{http_code}' "$1")" = 200 ]; }

# The query is fresh each time: npm's CDN keeps a 404 for five minutes. Then the address an install asks, where a 404 from
# before may still be kept; it is never asked before the first answers, or this script would cause that one.
download=$registry/effect-ci/-/effect-ci-$version.tgz
for attempt in $(seq 80); do
  if works "$download?t=$(date +%s)" && works "$download"; then ready=1; break; fi
  sleep 15
done
[ -n "${ready:-}" ] || stop "Its download doesn't work 20 minutes after npm publish."

for attempt in 1 2 3; do
  if now=$(latest); then break; fi
  sleep 15
done
[ -n "$now" ] || stop "npm doesn't say what its latest is."
if [ "$now" != "$version" ] && reached "$now"; then echo "npm's latest is $now already, newer than $version: it stays"; exit 0; fi

for attempt in 1 2 3; do
  if npm dist-tag add "effect-ci@$version" latest; then moved=1; break; fi
  sleep 15
done
[ -n "${moved:-}" ] || stop "npm refused to move latest from $now (its answer is above). The package's settings on npmjs.com need \"Allow npm dist-tag\" for its trusted publisher."

for attempt in $(seq 20); do
  now=$(latest) && reached "$now" && { echo "npm serves $now as latest"; exit 0; }
  sleep 15
done
stop "npm accepted the move, but 5 minutes later its latest is ${now:-unknown}."
