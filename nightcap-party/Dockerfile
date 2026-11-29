# The home relay (see PROTOCOL.md). Build from nightcap-party/:  docker build -t nightcap-party-relay .
FROM node:22.20-alpine@sha256:dbcedd8aeab47fbc0f4dd4bffa55b7c3c729a707875968d467aaaea42d6225af
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY relay/core.ts relay/node.ts relay/settings.ts relay/web.ts relay/codes.ts relay/tickets.ts relay/limits.ts relay/
USER node
# The home network's port (compose.yaml and k3s.yaml set it). The tunnel's, 8788, listens on 127.0.0.1
# only and is never exposed.
EXPOSE 8787
CMD ["node", "--experimental-strip-types", "--no-warnings", "relay/node.ts"]
