FROM node:22.18.0-bookworm-slim
WORKDIR /agent
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY agent.mjs ./
CMD ["node", "agent.mjs"]
