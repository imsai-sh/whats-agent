# 国内拉不动 Docker Hub 或 npm 时，用 --build-arg 换成镜像源
ARG NODE_IMAGE=node:24-slim
FROM ${NODE_IMAGE} AS build
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} CI=1
WORKDIR /src
COPY . .
RUN corepack enable \
  && pnpm install --frozen-lockfile --registry=${NPM_REGISTRY} --filter @agent-im/server... --filter @agent-im/web... \
  && pnpm build

# 服务端已经打成一个文件，运行时不需要 node_modules
FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/apps/server/dist dist
COPY --from=build /src/apps/server/migrations migrations
USER node
EXPOSE 8787
HEALTHCHECK --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.mjs"]
