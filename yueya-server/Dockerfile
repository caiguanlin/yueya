# syntax=docker/dockerfile:1
# Yueya 后端：Maven + JDK 21 构建并按 Spring Boot 3.4 分层解包，JRE 21 运行（目标平台 linux/amd64）
# 构建上下文 = yueya-server 目录：docker build -t yueya-server .
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /build

# 先拉依赖写入构建层，配合 CI Registry Cache (mode=max) 跨 runner 稳定复用
# （不使用 --mount=type=cache：Registry Cache 不导出 cache mount，会导致新 runner 上 mvn package 空仓重下）
COPY pom.xml ./
RUN mvn -B --no-transfer-progress dependency:go-offline

COPY src ./src

# 本地私密配置绝不能进入产物 jar：
# .dockerignore 已把 application-local.yml(.example) 挡在上下文外，这里再兜底删除一次
RUN rm -f src/main/resources/application-local.yml \
          src/main/resources/application-local.yml.example

# 打包（含单元测试），并硬校验 jar 里没有本地私密配置，泄漏则直接构建失败
RUN mvn -B --no-transfer-progress package \
  && if jar tf target/yueya-server-0.1.0-SNAPSHOT.jar | grep -q 'application-local'; then \
       echo "ERROR: application-local.yml leaked into jar"; exit 1; fi

# 单独取出 fat jar 并按 Spring Boot 3.4 jarmode=tools 拆层（无 launcher，直接 java -jar 运行薄壳 jar + 同级 lib/）
# 实测 /extracted 目录：dependencies/（~44MB lib/*.jar）、snapshot-dependencies/（预留快照依赖，当前空）、
# application/（~0.2MB 薄壳 yueya-server.jar）；未启用 --launcher 故跳过空的 spring-boot-loader/。
# 归一化提取目录本身的 mtime（jar 文件已由 extract 保留原始时间戳），避免只改业务代码时因目录时间戳变化导致依赖层缓存失效。
RUN cp target/yueya-server-0.1.0-SNAPSHOT.jar /yueya-server.jar \
  && java -Djarmode=tools -jar /yueya-server.jar extract --layers --destination /extracted \
  && find /extracted -type d -exec touch -t 202001010000 {} +


FROM eclipse-temurin:21-jre-alpine AS runtime

# 非 root 运行
RUN addgroup -S pepa && adduser -S -H -G pepa pepa

WORKDIR /app
# 按变动频率从低到高分层拷贝：仅改业务代码时只更新顶层 application（~0.2MB），~44MB 依赖层稳定复用
COPY --from=build --chown=pepa:pepa /extracted/dependencies/ ./
COPY --from=build --chown=pepa:pepa /extracted/snapshot-dependencies/ ./
COPY --from=build --chown=pepa:pepa /extracted/application/ ./
USER pepa

# 生产 profile；数据库/Redis/OSS/JWT 等敏感配置一律经环境变量注入
# （application.yml 中均为 ${ENV:默认值}，运行时不读任何本地私密文件）
ENV SPRING_PROFILES_ACTIVE=prod

EXPOSE 8080

# 复用现有公开健康端点 GET /api/health（不依赖 DB/Redis 可用性）
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/api/health || exit 1

ENTRYPOINT ["java", "-jar", "yueya-server.jar"]
