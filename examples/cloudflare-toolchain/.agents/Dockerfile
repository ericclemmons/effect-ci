# The image this workflow runs in: the host's Node.js base, plus Python, pip and
# pinned Python build tools. The Effect CI host builds it for CI.image, Wrangler
# builds it for the Worker runner (wrangler.jsonc), and `effect-ci run` builds it
# for its local container.
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600
RUN apt-get update \
  && apt-get install --yes --no-install-recommends bash ca-certificates curl git python3 python3-pip \
  && rm -rf /var/lib/apt/lists/*
RUN python3 -m pip install --break-system-packages --root-user-action=ignore --no-cache-dir build==1.3.0 hatchling==1.27.0
