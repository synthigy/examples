# The "Try Synthigy" page as an App: one Node file, no dependencies. Built
# from the repo root (the page serves shared/theme.css), with
# Dockerfile.dockerignore next to it keeping the context to those files.
FROM node:22-alpine
WORKDIR /app
COPY sandbox-request/server.mjs sandbox-request/
COPY shared/theme.css shared/
USER 65532
EXPOSE 8080
CMD ["node", "sandbox-request/server.mjs"]
