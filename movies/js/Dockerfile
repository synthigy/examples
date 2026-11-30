FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
# Staged into the context by the manifest's buildCommand (scripts/stage-app-assets.sh):
# serve.ts resolves the shared tools rail, tour and xsql as ../.. of /app, which
# inside the container is the filesystem root.
COPY .appstage/shared /shared
COPY .appstage/tour.json /tour.json
COPY .appstage/xsql /xsql
# lib/seed.ts reads the seed dataset as ../../.. of /app/lib, i.e. /datasets
COPY .appstage/datasets /datasets
EXPOSE 8080
CMD ["node", "serve.ts"]
