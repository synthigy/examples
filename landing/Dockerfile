# The examples landing page as an App: a tiny Node server, no dependencies.
# Built from the repo root (the page uses shared/ and music/brand/), with
# Dockerfile.dockerignore next to it keeping the context to those files.
FROM node:22-alpine
WORKDIR /app
COPY scripts/landing.mjs scripts/
COPY landing/index.html landing/
COPY shared/theme.css shared/chrome.js shared/
COPY music/brand/logo.svg music/brand/
USER 65532
EXPOSE 8080
CMD ["node", "scripts/landing.mjs"]
