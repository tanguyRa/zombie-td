# Recipe: push to main → deployed on the VPS

Goal: every push to `main` deploys the project on a VPS running Docker
Compose (behind Traefik). All the logic lives in one shell script in the repo
(`deploy/deploy.sh`), which runs on the VPS. GitHub Actions does nothing but
SSH in, using a key that can only run that script. `make deploy` runs the
same script over your own SSH, for when Actions is down.

Reference implementation: the zombie-td repo, files `deploy/deploy.sh`,
`.github/workflows/deploy.yml`, `deploy/compose.yml`, `Makefile`,
`Dockerfile.prod`.

Placeholders used below:
- `<NAME>`: project/image name (e.g. `zombie-td`)
- `<VPS_USER>@<VPS_IP>`: SSH login on the VPS (user in the `docker` group)
- `<VPS_ALIAS>`: your own `~/.ssh/config` alias for the VPS
- `<CHECKOUT>`: absolute path of the repo's git checkout on the VPS
- `<DOCKERFILE>`: the production Dockerfile (e.g. `Dockerfile.prod`)
- `<SERVICE>` / `<PORT>`: the compose service name and the port it listens on inside the container

## 0. Check before starting

1. The VPS can build the image itself: enough CPU, memory and disk
   (`nproc; free -h; df -h /`), plus `git`, `docker`, `docker compose` and
   `flock`.
2. There's a git checkout of the repo on the VPS at `<CHECKOUT>`, on `main`,
   with no local changes. A public repo needs no credentials to fetch. A
   private one needs a read-only GitHub deploy key on the VPS.
3. Find where the running stack's compose file lives:
   `docker inspect <container> --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'`.
   The compose file should be the one in the checkout (`deploy/compose.yml`),
   so a deploy updates it too.
4. If your `~/.ssh/config` sets `RemoteCommand` (tmux and the like) for the
   alias, pass `-o RemoteCommand=none -o RequestTTY=no` to every scripted ssh.

## 1. `deploy/deploy.sh` (in the repo, `chmod +x`)

```sh
#!/bin/sh
# Deploys origin/main on the VPS. Run there, from the repo's checkout:
# .github/workflows/deploy.yml calls it over SSH on every push to main,
# and `make deploy` does the same by hand. To roll back, revert on main.

# All in a function: sh reads a script as it runs it, and the fetch below
# may rewrite this file.
main() {
  set -eu
  cd "$(dirname "$0")/.."
  exec 9>/tmp/<NAME>-deploy.lock
  flock 9 # one deploy at a time

  git fetch --quiet origin main
  git merge --quiet --ff-only origin/main
  commit=$(git rev-parse --short=12 HEAD)
  echo "Deploying $commit: $(git log -1 --format=%s | cut -c1-100)"

  docker build -f <DOCKERFILE> -t <NAME>:live .
  docker compose -f deploy/compose.yml up -d
  healthy || { echo "Server not answering on $commit."; exit 1; }
  docker image prune -f --filter label=app=<NAME> >/dev/null
  echo "Deployed $commit."
}

# The server answers within 60 s (checked from inside the container, so no
# port needs publishing on the host).
healthy() {
  for _ in $(seq 30); do
    docker compose -f deploy/compose.yml exec -T <SERVICE> \
      node -e "fetch('http://localhost:<PORT>/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" \
      2>/dev/null && return 0
    sleep 2
  done
  return 1
}

main "$@"
```

Adapt `healthy()` to the image. The example uses Node's `fetch`. For other
images use `wget -q -O /dev/null`, `curl -fsS`, or whatever the image has.

## 2. Image and compose changes

- In the Dockerfile's final stage, add `LABEL app=<NAME>`. That lets the
  prune remove only this project's replaced images, not other projects'
  dangling images on a shared VPS.
- In `deploy/compose.yml`, use the image built locally instead of a
  registry image:
  ```yaml
  services:
    <SERVICE>:
      image: <NAME>:live
      pull_policy: never
  ```
  Give the compose file a fixed top-level `name:`, so volume names don't
  depend on the folder it's in. Secrets go in `deploy/.env` on the VPS:
  add `/deploy/.env` to `.gitignore`.

## 3. `.github/workflows/deploy.yml`

```yaml
# Every push to main goes live: SSH to the VPS, whose key there can only run
# deploy/deploy.sh. That script does all the work.
name: Deploy
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - env:
          KEY: ${{ secrets.DEPLOY_SSH_KEY }}
          KNOWN_HOSTS: ${{ secrets.DEPLOY_KNOWN_HOSTS }}
          HOST: ${{ secrets.DEPLOY_HOST }}
        run: |
          mkdir -p ~/.ssh
          printf '%s\n' "$KEY" > ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519
          printf '%s\n' "$KNOWN_HOSTS" > ~/.ssh/known_hosts
          ssh "$HOST"
```

The bare `ssh "$HOST"` with no command is deliberate: the forced command in
`authorized_keys` (step 5) decides what runs. Triggering on `push` only, and
never on `pull_request`, keeps the secrets out of reach of fork PRs.

## 4. `Makefile` fallback

```make
VPS := <VPS_ALIAS>
VPS_DIR := <CHECKOUT>

deploy:
	ssh -o RemoteCommand=none $(VPS) $(VPS_DIR)/deploy/deploy.sh
```

## 5. One-time setup (keys and secrets)

Work in a scratch directory and delete it at the end.

1. Generate the deploy key:
   `ssh-keygen -q -t ed25519 -N '' -f deploy_key -C <NAME>-deploy`
2. Get the VPS host keys:
   `ssh-keyscan -t ed25519,rsa,ecdsa <VPS_IP> > known_hosts`.
   **Check them** against the ones you already trust, to rule out a
   man-in-the-middle. These two lists of fingerprints must be identical:
   `ssh-keygen -lf known_hosts` and `ssh-keygen -F <VPS_IP> -l`.
3. Authorize the key on the VPS, limited to the script (back up first):
   ```sh
   printf '%s\n' "command=\"<CHECKOUT>/deploy/deploy.sh\",restrict $(cat deploy_key.pub)" |
     ssh -o RemoteCommand=none -o RequestTTY=no <VPS_ALIAS> \
       'cp ~/.ssh/authorized_keys ~/.ssh/authorized_keys.bak-<NAME>-deploy && cat >> ~/.ssh/authorized_keys'
   ```
4. Set the GitHub secrets (values through stdin, never on the command line):
   ```sh
   gh secret set DEPLOY_SSH_KEY < deploy_key
   gh secret set DEPLOY_KNOWN_HOSTS < known_hosts
   printf '<VPS_USER>@<VPS_IP>' | gh secret set DEPLOY_HOST
   ```
5. Test the key exactly as Actions will use it, ignoring your ssh config and agent:
   ```sh
   ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -i deploy_key \
     -o UserKnownHostsFile=known_hosts -o StrictHostKeyChecking=yes <VPS_USER>@<VPS_IP> id
   ```
   The `id` must **not** run. Before merging, expect
   `deploy.sh: No such file or directory`: the key works and is limited to
   the script. After merging, the same command runs a deploy.
6. Delete the scratch directory. The private key now exists only as the
   GitHub secret.

## 6. Go live

Merge the branch into `main`. The first run fails with exit code 127
(`deploy.sh: No such file or directory`), because the VPS checkout doesn't
have the script yet and only the script updates the checkout. Bootstrap it
once: `ssh <VPS_ALIAS> 'cd <CHECKOUT> && git pull --ff-only origin main'`
(or do this right after merging, before the run starts). Then rerun the
workflow (`gh run rerun <id>`) or push again; from then on the VPS fetches
and builds by itself. The first build is cold and can take several minutes; later ones
reuse Docker's build cache. Watch it with `gh run watch`, and confirm the
site answers.

## Known trade-offs (tell the user)

- No automatic rollback. A failed health check turns the run red but leaves
  the broken version up. To roll back, revert on `main`.
- Nothing tests a commit before it ships unless you add a test job and
  branch protection on `main`.
- Anyone who can push to `main` can run code on the VPS as the deploy user,
  because the build runs repo code. That's normally just the owner.
