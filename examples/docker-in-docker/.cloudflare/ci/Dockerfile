# The CI image this workflow asks for with CI.Image: Node.js 24 with Docker
# Engine, like ubuntu-latest. An Effect CI host builds it when it deploys and
# starts the Docker daemon for each run; a local run uses your own Docker.
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash ca-certificates curl git python3 docker.io docker-cli docker-buildx iptables \
  && rm -rf /var/lib/apt/lists/*
