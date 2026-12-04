FROM node:24-bookworm AS build
WORKDIR /workspace
ENV CI=true VP_GIT_HOOKS=0

COPY package.json ./
RUN npm install --global "pnpm@$(node --print 'require("./package.json").devEngines.packageManager.version')"

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec vp run @goto/api#build
RUN pnpm --filter @goto/api deploy --prod --frozen-lockfile /deploy

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
COPY --from=build /deploy/package.json ./
COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /workspace/apps/api/dist ./dist

USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
