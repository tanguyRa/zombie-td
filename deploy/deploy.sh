#!/bin/sh
# Deploys origin/main on the BigGer VPS. Run there, from the repo's checkout
# (README.md, "Deploy"): .github/workflows/deploy.yml calls it over SSH on
# every push to main, and `make deploy` does the same by hand.
#
# Brings the checkout up to origin/main, builds the production image there
# as zombie-td:live, restarts the stack on it, checks the server answers
# (failing if not) and removes the replaced image. To roll back, revert on
# main: that deploys the same way.

# All in a function: sh reads a script as it runs it, and the fetch below
# may rewrite this file.
main() {
  set -eu
  cd "$(dirname "$0")/.."
  exec 9>/tmp/zombie-td-deploy.lock
  flock 9 # one deploy at a time

  git fetch --quiet origin main
  git merge --quiet --ff-only origin/main
  commit=$(git rev-parse --short=12 HEAD)
  echo "Deploying $commit: $(git log -1 --format=%s | cut -c1-100)"

  docker build -f Dockerfile.prod --build-arg ZT_GIT_HASH="$commit" -t zombie-td:live .
  docker compose -f deploy/compose.yml up -d
  healthy || { echo "Server not answering on $commit."; exit 1; }
  docker image prune -f --filter label=app=zombie-td >/dev/null
  echo "Deployed $commit."
}

# The server answers its page within 60 s.
healthy() {
  for _ in $(seq 30); do
    docker compose -f deploy/compose.yml exec -T zombie-td \
      node -e "fetch('http://localhost:8080/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" \
      2>/dev/null && return 0
    sleep 2
  done
  return 1
}

main "$@"
