# Production image (README.md, "Production image").
#   make image    build it for this machine, tagged zombie-td
#   make deploy   build it for the VPS (linux/amd64), push it to the registry,
#                 and print the commands to run on the VPS (nothing is run there)
IMAGE := registry.sizu.fr/sizu/zombie-td
GIT := $(shell git rev-parse --short=12 HEAD)

.PHONY: image deploy

image:
	docker build -f Dockerfile.prod --build-arg ZT_GIT_HASH=$(GIT) -t zombie-td .

deploy:
	docker buildx build -f Dockerfile.prod --platform linux/amd64 --build-arg ZT_GIT_HASH=$(GIT) \
		-t $(IMAGE):latest -t $(IMAGE):$(GIT) --push .
	@echo
	@echo "Pushed $(IMAGE):latest ($(GIT)). On the VPS, in the project's folder (with deploy/compose.yml as compose.yml):"
	@echo "  docker compose pull && docker compose up -d"
