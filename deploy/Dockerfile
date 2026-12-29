ARG BUN_IMAGE=oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0

FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS build-base
WORKDIR /build
COPY LICENSE package.json bun.lock tsconfig.json tsconfig.base.json ./

FROM build-base AS server-build
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY src src
COPY scripts scripts
RUN set -eu; \
    for pair in src/main:server src/collector-main:collector scripts/mint-token:token \
      scripts/verify-attachments:verify-attachments scripts/sweep-attachments:sweep-attachments \
      scripts/check-deployment:check scripts/project:project; do \
      NODE_ENV=production bun build "${pair%:*}.ts" --target=bun --outfile "/out/${pair#*:}.js"; \
    done; \
    cp -R src/database/migrations /out/migrations; \
    find node_modules -type f \( -iname 'licen[cs]e*' -o -iname 'copying*' -o -iname 'notice*' \) | sort \
      | while read -r file; do printf '\n==== %s ====\n\n' "${file#node_modules/}"; cat "$file"; done >/out/THIRD-PARTY-LICENSES.txt

FROM build-base AS web-build
RUN bun install --frozen-lockfile --ignore-scripts
COPY src src
COPY web web
RUN set -eu; \
    bun x vite build --config web/vite.config.ts; \
    mkdir -p /out/dist; \
    cp -R dist/web /out/dist/web; \
    bun build src/web-main.ts --target=bun --outfile /out/dist/web-main.js

FROM build-base AS version
ARG APP_VERSION=
COPY package.json .gi[t] /checkout/
RUN set -eu; \
    version="${APP_VERSION}"; \
    if [ -z "$version" ] && [ -f /checkout/HEAD ]; then \
      ref="$(sed -n 's/^ref: //p' /checkout/HEAD)"; \
      if [ -z "$ref" ]; then commit="$(cat /checkout/HEAD)"; \
      elif [ -f "/checkout/$ref" ]; then commit="$(cat "/checkout/$ref")"; \
      else commit="$(sed -n "s| $ref\$||p" /checkout/packed-refs 2>/dev/null || true)"; fi; \
      version="$(printf '%.12s' "$commit")"; \
    fi; \
    printf '%s' "${version:-local}" > /VERSION

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS entry
COPY deploy/Caddyfile /etc/caddy/Caddyfile

FROM ${BUN_IMAGE} AS runtime
RUN apk add --no-cache 'tini~0.19'
WORKDIR /app
ENV NODE_ENV=production
COPY --chmod=755 deploy/start.sh /usr/local/bin/start
COPY --from=server-build /build/LICENSE /out/THIRD-PARTY-LICENSES.txt /app/
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/start"]

FROM runtime AS server
RUN mkdir /state && chown bun:bun /state
COPY --from=server-build /out /app
COPY --from=version /VERSION /app/VERSION
ENV DESK_PORT=3600
EXPOSE 3600
USER bun
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s --start-interval=2s --retries=4 \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.DESK_PORT}/health`); process.exit(r.status === 200 || r.status === 503 ? 0 : 1)"]
CMD ["bun", "server.js"]

FROM runtime AS web
COPY --from=web-build /out /app
COPY --from=version /VERSION /app/VERSION
ENV DESK_WEB_PORT=3601
EXPOSE 3601
USER bun
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --start-interval=2s --retries=4 \
  CMD ["bun", "-e", "process.exit((await fetch('http://127.0.0.1:3601/health')).ok ? 0 : 1)"]
CMD ["bun", "dist/web-main.js"]

FROM server-build AS demo-build
RUN bun build scripts/demo.ts --target=bun --outfile /out/demo.js

FROM postgres:18.6-alpine@sha256:9ba53c7d41ea093baf5c1ba635ba5434c4f979880527d49bb7d9237d3193085b AS demo
RUN apk add --no-cache 'tini~0.19' libgcc libstdc++
WORKDIR /app
COPY --from=runtime /usr/local/bin/bun /usr/local/bin/bun
COPY --from=demo-build /out /app
COPY --from=web-build /out/dist /app/dist
COPY --from=version /VERSION /app/VERSION
COPY LICENSE /app/LICENSE
COPY --chmod=755 deploy/demo.sh /usr/local/bin/demo
ENV DESK_DEMO_PORT=5185
EXPOSE 5185
USER postgres
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s --start-interval=2s --retries=4 \
  CMD ["bun", "-e", "process.exit((await fetch(`http://127.0.0.1:${process.env.DESK_DEMO_PORT}/health`)).ok ? 0 : 1)"]
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/demo"]
CMD []
