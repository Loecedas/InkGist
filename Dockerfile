# 墨萃 InkGist 生产环境 Docker 镜像
FROM node:22-alpine AS builder

WORKDIR /app

# 安装依赖
COPY package*.json ./
RUN npm ci

# 复制源码并构建
COPY . .
RUN npm run build

# 运行镜像
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

# 从构建阶段复制必要产物
COPY --from=builder /app/.output ./.output
COPY --from=builder /app/package*.json ./

# 数据持久化目录
ENV DATA_DIR=/app/server/data
RUN mkdir -p /app/server/data
VOLUME ["/app/server/data"]

EXPOSE 3000

CMD ["node", ".output/server/index.mjs"]
