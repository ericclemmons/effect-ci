# The image `deploy host` (.agents/ci.ts) runs in: Node.js 24 with Docker Engine, so the host's
# own deploy can build a changed CI.image. The host starts the Docker daemon in it; a host that
# lacks this image builds it in the landed run first (apps/effect-ci/src/host-images.ts).
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash ca-certificates curl git python3 docker.io docker-cli docker-buildx iptables \
  && rm -rf /var/lib/apt/lists/*
