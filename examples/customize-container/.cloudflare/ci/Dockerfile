# The image this workflow runs in on an Effect CI host: the host's Node.js
# base, plus Bun. Edit it in a pull request and that pull request's run builds
# and uses the new image; an unchanged Dockerfile keeps its image.
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash ca-certificates curl git python3 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=oven/bun:1.3.5@sha256:e90cdbaf9ccdb3d4bd693aa335c3310a6004286a880f62f79b18f9b1312a8ec3 /usr/local/bin/bun /usr/local/bin/bun
