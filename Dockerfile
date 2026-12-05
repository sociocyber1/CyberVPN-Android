FROM node:22-bookworm-slim

WORKDIR /app
RUN npm install --global pnpm@9.12.0

# The publish context is the saved checkpoint. Its package-manager pin,
# lockfile, .npmrc, lifecycle allowlist and local Expo package travel together.
COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm run build \
    && pnpm prune --prod

# Provisioning credentials are injected at runtime, never baked into this image.
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["node", "dist/index.js"]
