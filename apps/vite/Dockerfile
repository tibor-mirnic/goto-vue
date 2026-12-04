FROM node:24-bookworm AS build
WORKDIR /workspace
ENV CI=true VP_GIT_HOOKS=0

COPY package.json ./
RUN npm install --global "pnpm@$(node --print 'require("./package.json").devEngines.packageManager.version')"

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec vp run @goto/vite-app#build

FROM scratch
COPY --from=build /workspace/apps/vite/dist/ /dist/
