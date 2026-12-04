FROM node:24-bookworm AS build
WORKDIR /workspace
ENV CI=true VP_GIT_HOOKS=0

COPY package.json ./
RUN npm install --global "pnpm@$(node --print 'require("./package.json").devEngines.packageManager.version')"

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec vp run @goto/nuxt-app#build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NITRO_HOST=0.0.0.0 NITRO_PORT=3000
COPY --from=build /workspace/apps/nuxt/.output ./.output

USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]
