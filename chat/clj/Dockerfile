# The final image is plain babashka — no java, which is the point. bb only
# shells out to java to RESOLVE bb.edn deps (deps.clj runs via a java
# subprocess), so resolve them in a build stage, ship the jars, and start with
# `bb -cp …`, which takes the classpath as given and never resolves. bb.edn
# stays out of the final image for the same reason.
FROM eclipse-temurin:21-jre-jammy AS deps
COPY --from=babashka/babashka:1.12.217 /usr/local/bin/bb /usr/local/bin/bb
WORKDIR /app
COPY bb.edn ./
RUN bb -e "(require (quote org.httpkit.server) (quote hiccup2.core) (quote hiccup.util) (quote babashka.json) (quote tyrell.lucide) (quote synthigy.client) (quote synthigy.client.core))" >/dev/null

FROM babashka/babashka:1.12.217
# Not /root/.m2: the app sandbox may run the container as a non-root user, so
# the jars must be world-readable.
COPY --from=deps /root/.m2 /opt/m2
WORKDIR /app
COPY . .
RUN rm bb.edn
# Staged into the context by the manifest's buildCommand (scripts/stage-app-assets.sh):
# main.clj resolves the shared tools rail, tour and xsql as ../.. of /app, which
# inside the container is the filesystem root.
COPY .appstage/shared /shared
COPY .appstage/tour.json /tour.json
COPY .appstage/xsql /xsql
# setup.clj reads ../../datasets/chat from its working directory /tmp/run
COPY .appstage/datasets /datasets
EXPOSE 8080
# Cold start: a bare engine gets the model and the cast first (setup.clj --if-missing),
# so the App never needs an operator.
CMD ["sh", "-c", "mkdir -p /tmp/run && cd /tmp/run && CP=\"/app:/app/gen:$(find /opt/m2/repository -name '*.jar' | paste -sd:)\" && bb -cp \"$CP\" /app/setup.clj --if-missing && exec bb -cp \"$CP\" /app/main.clj"]
