#!/bin/sh
# Deploys origin/main on the BigGer VPS. Run there, from the repo's checkout
# (README.md, "Deploy"): .github/workflows/deploy.yml calls it over SSH on
# every push to main, and `make deploy` does the same by hand.
#
# Brings the checkout up to origin/main, builds the production image there
# (tagged zombie-td:<commit> and zombie-td:live), restarts the stack on it
# and checks the server answers; if it doesn't, puts the previous image back
# and fails. Keeps the last 5 commits' images for a manual rollback:
#   docker tag zombie-td:<commit> zombie-td:live && docker compose -f deploy/compose.yml up -d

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

  previous=$(docker image inspect --format '{{.Id}}' zombie-td:live 2>/dev/null || true)
  docker build -f Dockerfile.prod --build-arg ZT_GIT_HASH="$commit" -t "zombie-td:$commit" .
  docker tag "zombie-td:$commit" zombie-td:live
  docker compose -f deploy/compose.yml up -d

  if ! healthy; then
    echo "Server not answering on $commit."
    if [ -n "$previous" ]; then
      echo "Rolling back."
      docker tag "$previous" zombie-td:live
      docker compose -f deploy/compose.yml up -d
    fi
    exit 1
  fi

  docker images zombie-td --format '{{.Tag}}' | grep -vx -e live -e '<none>' | tail -n +6 |
    xargs -r -I{} docker rmi --force zombie-td:{} >/dev/null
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
