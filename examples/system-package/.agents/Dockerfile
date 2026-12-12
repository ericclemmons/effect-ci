# The image this workflow runs in: the host's Node.js base, plus ImageMagick.
# An Effect CI host builds it for CI.image; `effect-ci run` builds the same file
# for its local container. Edit it in a pull request and that run uses the new image.
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash ca-certificates curl git python3 imagemagick \
  && rm -rf /var/lib/apt/lists/*
