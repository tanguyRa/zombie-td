# Production image (README.md, "Production image").
#   make image    build it for this machine, tagged zombie-td
#   make deploy   deploy origin/main on the VPS now, as a push to main does
#                 (deploy/deploy.sh, run there over SSH)
GIT := $(shell git rev-parse --short=12 HEAD)
VPS := bigGer
VPS_DIR := /home/dev/workspace/perso/zombies-td

.PHONY: image deploy

image:
	docker build -f Dockerfile.prod --build-arg ZT_GIT_HASH=$(GIT) -t zombie-td .

deploy:
	ssh -o RemoteCommand=none $(VPS) $(VPS_DIR)/deploy/deploy.sh
