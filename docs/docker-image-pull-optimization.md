# Yueya Docker 镜像构建与拉取提速优化方案

> 创建日期：2026-12-02  
> 适用范围：`yueya-web`、`yueya-server`、`yueya-worker` 三个应用镜像及其 CI/CD 流程（`.github/workflows/docker-images.yml`）与生产服务器（腾讯云服务器 1）拉取流程。  
> 文档状态：代码已实施（已完成 `yueya-worker/Dockerfile`、`yueya-server/Dockerfile`、`.github/workflows/docker-images.yml` 与 `deploy/production.env.example` 改造），待配置 GitHub Actions Secrets 与生产实测验收。

---

## 一、现状与痛点分析

### 1.1 网络与拉取现状
当前生产服务器（腾讯云国内节点）部署和升级阅芽三件套时，面临明显的镜像拉取瓶颈：

- **直连 GHCR 极慢**：镜像仅发布到 `ghcr.io/caiguanlin/yueya-*`，而 GHCR 的镜像层托管在海外 CDN（`pkg-containers.githubusercontent.com`）。生产服务器直连实测常低至 **~17 KB/s**，拉取 `yueya-worker`（2.06 GB）几乎不可用。
- **公益镜像源不稳定**：临时改走 `ghcr.nju.edu.cn` 等高校/公益反代，虽然热门层有一定提速，但对**刚刚推送的新 tag（cache miss）**仍需回源拉取，遇到高峰限流或大镜像层同样会长时间卡住甚至失败，且公益源无 SLA 保障。
- **本机中转流程重**：通过本地电脑代理下载后 `docker save` → `scp` → `docker load` 可以兜底，但每次传输都是全量压缩包，耗时且无法享受按层增量拉取。

### 1.2 现有三个镜像的真实分层与体积现状
基于生产服务器当前运行镜像的 `docker history` 实测数据与项目内三个 `Dockerfile` 检查结果：

| 服务 | 总镜像体积 | 关键分层现状（从底到顶） | 当前只改业务代码时的变动层体积 | 现状评估 |
| --- | --- | --- | --- | --- |
| `yueya-worker` | **2.06 GB** | Debian+Python（~150 MB）→ `apt-get`（219 MB）→ `pip install`（896 MB）→ `COPY worker/`（229 KB）→ `COPY tools/` & `entrypoint.sh`（~50 KB）→ **`COPY --from=models /models/`（193 MB）** | 理想 ~280 KB；若模型层或缓存未命中则飙升至 **193 MB ~ 1.46 GB** | 依赖层前置已做好，但 **193 MB 模型层排在业务代码之后**，有优化空间 |
| `yueya-server` | **383 MB** | Alpine + Temurin JRE 21（~217 MB）→ **`COPY /yueya-server.jar app.jar`（46.5 MB）** | **46.5 MB（整包重下）** | 使用单一 Fat JAR，哪怕只改 1 行 Java 代码，全部第三方依赖都要跟着重下 |
| `yueya-web` | **96.4 MB** | `nginx:alpine`（~94 MB）→ `nginx.conf`（4.1 KB）→ `COPY /app/dist`（2.45 MB） | **~2.45 MB** | 分层已经很合理，无需大改，瓶颈纯在下载通道 |

### 1.3 现有 CI 工作流（`.github/workflows/docker-images.yml`）现状
- **仅单推 GHCR**：`publish` 阶段只推送到 `ghcr.io`，国内服务器没有高速直连源。
- **GHA 10 GB 缓存配额挤爆风险**：`test-images` 和 `publish` 两个 job 都对 `web / server / worker` 全部开启了 `cache-from: type=gha` 与 `cache-to: type=gha,mode=max`。
  - GitHub Actions 全仓库缓存总上限只有 **10 GB**（且 7 天未命中自动过期）。
  - `yueya-worker` 单个运行镜像就达 2.06 GB，加上 `mode=max` 保存的 `models`、`test`（含 pytest）、以及 `server` 的 Maven 依赖缓存、`web` 的 `node_modules`，三者叠加很容易触发 LRU 驱逐。
  - 一旦 `yueya-worker` 的 `apt-get`（219 MB）或 `pip install`（896 MB）构建缓存被驱逐，全新 CI 虚拟机重新执行后生成的文件时间戳不同，**会导致这两层的 `sha256` 哈希变化**——届时服务器即使本地有旧镜像，也必须把这 **1.1 GB+** 全部重新下载。
- **重复写缓存**：同一轮流水线里 `test-images` 写完一遍 `mode=max` 缓存，`publish` 又写一遍 `mode=max` 缓存，增加构建耗时与缓存空间波动。

---

## 二、核心原理说明：为什么“分层 + 缓存 + 国内仓”组合效果最好？

Docker 镜像不是一个整体压缩包，而是由多层只读文件（每层有唯一 `sha256` 哈希）叠加而成：

1. **增量拉取机制**：执行 `docker pull` 时，Docker 先拉取几 KB 的 Manifest 清单，逐层比对 `sha256`。只要服务器本地旧镜像中已经存在相同哈希的层，就直接跳过（`Already exists`），**0 字节下载**；只下载新增或变动的层。
2. **多米诺缓存失效规则**：Dockerfile 从上往下构建。某一行内容一旦变动，**其后所有 `RUN` 指令都会缓存失效并重新执行**，产生新的层哈希。因此必须遵循：**越少变动、体积越大的层越靠前；最常改动的业务代码放最顶层**。
3. **增量拉取的两个前提**：
   - **构建端不无故变哈希**：CI 必须稳定命中构建缓存，否则底层每次重算新哈希，增量拉取就退化成全量重下。
   - **拉取端保留旧底层**：服务器必须**先拉新镜像、再删旧镜像**；且直接通过仓库 `docker pull`，而不用 `docker save/load`。

---

## 三、分阶段优化方案

按“投入产出比与治本程度”分为 **P0（最优先）→ P1（高收益）→ P2（运维与兜底）** 三个层次，可独立分步实施。

---

### 方案一（P0，最治本）：CI 双推腾讯云 TCR（或阿里云 ACR）

#### 做什么
在 `.github/workflows/docker-images.yml` 的 `publish` 阶段，保留现有 `ghcr.io` 推送不变，**新增推送到国内容器镜像仓库**——首选**腾讯云 TCR 个人版**（与生产服务器 1 同地域，如广州/上海/北京，需与服务器 1 所在地域一致），备选阿里云 ACR 个人版。

#### 为什么这样处理
- **直击根因**：拉取慢的根本原因是跨国链路带宽低、丢包重传严重。即使把单次变动压到 2 MB，直连 GHCR 在高峰期仍可能超时或卡在 manifest/token 阶段；而换到同地域腾讯云 TCR 后，服务器走**腾讯云内网拉取（免费、不计公网流量、百 MB/s 级别）**，哪怕全量冷启动拉取 2.06 GB 的 worker 也只需十几秒。
- **双源分步解耦、互不阻塞**：保留 `ghcr.io` 作为主源推送不变（带 `provenance: mode=min` 与 `sbom: true`），随后在独立步骤中推送腾讯云 TCR（复用同一份 GHCR Registry Cache，显式关闭 `provenance: false` 与 `sbom: false` 以兼容 TCR 个人版）。即使未配置 TCR Secrets（自动安全跳过）或 TCR 临时抖动，也不会阻塞 GHCR 主源发布；若已配置但推送失败，CI 会明确报错便于运维排查。

#### 已就绪的腾讯云 TCR 个人版信息（非敏感备注）
- **镜像仓库地址（`TCR_REGISTRY`）**：`ccr.ccs.tencentyun.com`
- **命名空间（`TCR_NAMESPACE`）**：`cgl_personal`
- **已有仓库**：`ccr.ccs.tencentyun.com/cgl_personal/myself`
  - > 说明：当前三个应用（`web` / `server` / `worker`）在 `cgl_personal` 命名空间下分别对应 3 个独立仓库 `yueya-web`、`yueya-server`、`yueya-worker`（腾讯云 TCR 个人版通常在首次 `docker push` 时也会自动创建同名仓库，与 GHCR 命名完全一致，最便于管理和按 `sha-...` 标记）；不把三个服务混推到同一个 `myself` 仓库。
- **登录凭据存放位置**：本文件位于 `docs/` 且受 Git 跟踪，为防止误提交泄露，**TCR 登录账号与密码已单独备注在项目根目录的本地忽略文件 `服务器信息.txt` 中（已加入 `.gitignore`）**。配置 CI 时请将该账号密码填入下方 GitHub Actions Secrets。

#### 具体落地步骤（CI 代码已实施，待配置 Secrets 与服务器切换）
1. 在腾讯云控制台确认命名空间 `cgl_personal` 可用（如未开启自动创建仓库，可手动创建 `yueya-web`、`yueya-server`、`yueya-worker` 三个仓库）。
2. 在 GitHub 仓库 `Settings → Secrets and variables → Actions` 新增 4 个 Secrets：
   - `TCR_REGISTRY`：`ccr.ccs.tencentyun.com`
   - `TCR_NAMESPACE`：`cgl_personal`
   - `TCR_USERNAME`：（见本地 `服务器信息.txt`）
   - `TCR_PASSWORD`：（见本地 `服务器信息.txt`）
3. `.github/workflows/docker-images.yml` 的 `publish` job 已落地分步双推逻辑：
   - 先完成原有 GHCR 推送（保留 `provenance: mode=min`、`sbom: true` 与 `sha-`/semver/`main` tags），并记录 GHCR `image@digest` 到 `GITHUB_STEP_SUMMARY`。
   - 随后由 `Check TCR mirror configuration` 步骤在 step 级 `env` 中校验 4 个 TCR Secrets 均非空后输出 `enabled=true/false`（规避 GitHub Actions 禁止在 `if:` 中直接引用 `secrets.*` 的限制，且不将凭据暴露到 job 级 `env`）；未完整配置时安全跳过。
   - 当 `steps.tcr.outputs.enabled == 'true'` 时，依次执行：
     - `docker/login-action` 登录 `${{ secrets.TCR_REGISTRY }}`；
     - `docker/metadata-action` 生成与 GHCR 完全一致的 tags（`${{ secrets.TCR_REGISTRY }}/${{ secrets.TCR_NAMESPACE }}/yueya-${{ matrix.service }}`，`flavor: latest=false`）；
     - `docker/build-push-action` 复用同一份 GHCR `:buildcache`（只读不写）推送至 TCR，并显式设置 `provenance: false`、`sbom: false`；
     - 将 TCR 推送结果的 `image@digest` 一并写入 `GITHUB_STEP_SUMMARY`。
4. 生产服务器切换（**无需修改 `compose.yaml`**）：
   - `compose.yaml` 已使用 `${IMAGE_NAMESPACE:-ghcr.io/caiguanlin}/yueya-<service>:${IMAGE_TAG}` 参数化镜像仓库前缀，`deploy/production.env.example` 也已补充对应注释。
   - 在服务器 1 执行一次 `docker login ccr.ccs.tencentyun.com --username=<见本地 服务器信息.txt>`，随后仅需将服务器 `.env` 中的 `IMAGE_NAMESPACE` 改为 `ccr.ccs.tencentyun.com/cgl_personal`（同地域可按需使用对应内网域名加速），再按常规流程 `docker compose pull && docker compose up -d` 即可。

#### 预期价值
- **全量冷拉提速 100 倍以上**：2 GB 镜像由几十分钟/失败降至 **10~30 秒**。
- **彻底摆脱公益镜像源不确定性**与繁琐的本地 `docker save/scp/load` 流程。

---

### 方案二（P1，核心瘦身）：Dockerfile 分层优化

即使切换到国内镜像源，做好分层优化依然能大幅缩短**构建耗时、推送耗时、服务器拉取耗时**，并大幅减少服务器磁盘空间占用（旧镜像与新镜像共享底层，几乎不额外占盘）。

#### 2.1 优化 `yueya-worker/Dockerfile`：将 193 MB 模型层前置到业务代码之前（已实施）

**调整前（`yueya-worker/Dockerfile`）**：
```dockerfile
COPY requirements-lock.txt ./
RUN pip install --no-cache-dir -r requirements-lock.txt \
 && pip install --no-cache-dir --no-deps "kittenml==0.9.7"
COPY worker/ ./worker/
COPY tools/__init__.py tools/fetch_models.py tools/check_models.py tools/container_smoke.py tools/models_manifest.json ./tools/
COPY docker/entrypoint.sh ./docker/entrypoint.sh
RUN sed -i 's/\r$//' ./docker/entrypoint.sh && chmod 0755 ./docker/entrypoint.sh
COPY --from=models /models/ /models/
```

**已落地顺序（`yueya-worker/Dockerfile` 第 40–48 行）**：
```dockerfile
COPY requirements-lock.txt ./
RUN pip install --no-cache-dir -r requirements-lock.txt \
 && pip install --no-cache-dir --no-deps "kittenml==0.9.7"
# 模型目录（~193MB）与入口脚本极少变动，紧跟依赖层之后、早于高频变动代码，确保改代码时底层缓存稳定命中
COPY --from=models /models/ /models/
COPY docker/entrypoint.sh ./docker/entrypoint.sh
RUN sed -i 's/\r$//' ./docker/entrypoint.sh && chmod 0755 ./docker/entrypoint.sh
COPY tools/__init__.py tools/fetch_models.py tools/check_models.py tools/container_smoke.py tools/models_manifest.json ./tools/
COPY worker/ ./worker/
```

**为什么这样处理**：
- `models_manifest.json` 固定了模型 revision，193 MB 的模型权重与 `docker/entrypoint.sh` 极少变化，且构建期均不依赖 `/app/tools` 或 `/app/worker`；而 `worker/` 目录是日常迭代最高频的业务代码。
- 原本把 `COPY --from=models` 和 `RUN sed/chmod` 放在 `COPY worker/` 之后，每次改 `worker/` 代码都会导致 `entrypoint.sh` 的 `RUN` 层失效重跑，且在缓存顺序上把 193 MB 模型层压在了变动层之上。
- 调整后，从底层到 `COPY --from=models` 及 `entrypoint.sh` 合计约 **1.46 GB** 的内容完全与业务代码解耦，日常修改 `worker/` 时，最顶层变动被严格锁定在 **~229 KB**；同时完整保留 `models`/`runtime`/`test`/`production` 四个阶段与非 root `USER 10001:10001`。

#### 2.2 优化 `yueya-server/Dockerfile`：启用 Spring Boot 3.4.5 分层解包（无 `--launcher` 模式，已实施）

**调整前**：
- `build` 阶段直接拷贝单个 `yueya-server-0.1.0-SNAPSHOT.jar`（**46.5 MB**）进入 `runtime` 镜像，使用 `java -jar app.jar` 启动。
- Spring Boot Fat JAR 里约 99% 是第三方依赖（Spring Boot 3.4.5、MyBatis-Plus、MySQL 驱动、Aliyun OSS SDK、JJWT 等），业务代码薄壳 JAR 实际仅 **~0.18 MB**。

**已落地方案（Spring Boot 3.4.5 原生 `jarmode=tools` 无 `--launcher` 拆层）**：
1. 在 `build` 阶段完成原有的 `application-local` 删除与 `jar tf` 泄漏硬校验后，使用 Spring Boot 3.4 官方推荐的无 `--launcher` 模式拆层，并归一化提取目录的 mtime（实测 `extract` 已保留 jar 文件原始时间戳，但新建的 `lib/` 目录 mtime 为构建时间，归一化目录 mtime 可防止仅改业务代码时破坏依赖层哈希）：
   ```dockerfile
   RUN cp target/yueya-server-0.1.0-SNAPSHOT.jar /yueya-server.jar \
     && java -Djarmode=tools -jar /yueya-server.jar extract --layers --destination /extracted \
     && find /extracted -type d -exec touch -t 202001010000 {} +
   ```
   - **本地 JDK 21 实测提取目录树**：
     - `dependencies/`：96 个 `lib/*.jar`，约 **43.91 MB**；
     - `snapshot-dependencies/`：当前空目录（保留 `COPY` 预留未来 SNAPSHOT 依赖）；
     - `application/`：薄壳 `yueya-server.jar`，约 **0.18 MB**（`Main-Class: com.yueya.YueyaApplication`，`Class-Path: lib/...`）；
     - `spring-boot-loader/`：未启用 `--launcher` 时为空目录，Dockerfile 中省略该 `COPY` 避免无意义空层。
2. 在 `runtime` 阶段按“变动频率从低到高”分 3 条 `COPY` 指令拷贝，并保持直接 `java -jar` 启动（完整保留非 root `pepa`、`SPRING_PROFILES_ACTIVE=prod`、`EXPOSE 8080` 与 `/api/health` 健康检查）：
   ```dockerfile
   WORKDIR /app
   COPY --from=build --chown=pepa:pepa /extracted/dependencies/ ./
   COPY --from=build --chown=pepa:pepa /extracted/snapshot-dependencies/ ./
   COPY --from=build --chown=pepa:pepa /extracted/application/ ./
   USER pepa
   ...
   ENTRYPOINT ["java", "-jar", "yueya-server.jar"]
   ```
3. **CI 离线启动冒烟同步增强**（`.github/workflows/docker-images.yml`）：
   - `test-images` 中 `server` 的检查步骤已由单纯 `java -version` 升级为：
     ```bash
     docker run --rm --network none --hostname localhost -e JAVA_TOOL_OPTIONS=-Dspring.context.exit=onRefresh yueya-server:ci
     ```
   - 真实走镜像默认 `ENTRYPOINT`，加载薄壳 `yueya-server.jar` 与 `lib/*.jar` 并以 `SPRING_PROFILES_ACTIVE=prod` 完成上下文初始化后在 `onRefresh` 钩子干净退出（退出码 0，约 2 秒，无外部依赖；加 `--hostname localhost` 供 `--network none` 下 MyBatis-Plus `InetAddress.getLocalHost()` 解析），避免路径或 `ENTRYPOINT` 异常被静默放过。

**为什么这样处理**：
- 将“极少变化的 ~44 MB 第三方依赖”与“经常变化的 ~0.2 MB 业务代码”彻底拆成不同镜像层，且比 `JarLauncher` 方案启动链路更短、更贴合 Spring Boot 3.4 官方推荐。
- 平时只改 Java 业务逻辑、未改 `pom.xml` 依赖时，`dependencies` 层（含固定目录 mtime）哈希保持不变，服务器直接复用本地缓存。

**预期价值**：
- `yueya-server` 单次升级需要推送和拉取的增量体积从 **46.5 MB → ~0.2 MB（减少 99%+）**。
- 生产服务器即使保留 3~5 个历史回滚版本镜像，也几乎不再额外占用 46 MB × N 的磁盘空间。

#### 2.3 `yueya-web/Dockerfile` 评估结论
- 当前运行时增量层 `/app/dist` 仅 **2.45 MB**，结构清晰，**保持现状即可，无需改动**。

---

### 方案三（P1，保障增量长期有效）：迁移至 GHCR Registry Cache 并去重写入（已实施）

#### 已落地改造（`.github/workflows/docker-images.yml`）
1. **全部三服务统一使用 GHCR Registry Cache（彻底避开 GHA 10 GB 配额与 7 天过期限制）**：
   - 本仓库为 **Public** 仓库，GHCR 免费且与 GitHub Actions Runner 高速互联，直接以 `ghcr.io/<owner-lowercase>/yueya-<service>:buildcache` 存储全部三个服务（`web` / `server` / `worker`）的 BuildKit 缓存：
     ```yaml
     cache-from: type=registry,ref=${{ steps.cache.outputs.ref }}
     cache-to: ${{ github.event_name != 'pull_request' && format('type=registry,ref={0},mode=max', steps.cache.outputs.ref) || '' }}
     ```
   - 首次构建 `:buildcache` 尚不存在时，BuildKit 会自动忽略 cache miss 并在构建结束写入，不会失败。
2. **PR 权限安全隔离与消除 `test-images`/`publish` 重复写缓存**：
   - `test-images`：增加 `permissions: { contents: read, packages: write }`；所有事件均读取 `cache-from`，但**仅在 `github.event_name != 'pull_request'` 时登录 GHCR 并写入 `cache-to`（`mode=max`）**，PR（含 fork PR）时只读不写，避免权限报错或污染主干缓存。
   - `publish`：仅保留 `cache-from`（供 GHCR 与 TCR 两次推送步骤共同复用），**彻底移除 `cache-to`**，消除与 `test-images` 重复写缓存。
3. **关于 `yueya-server/Dockerfile` Maven 缓存的评估结论（不启用 `--mount=type=cache`）**：
   - BuildKit Registry Cache（`type=registry,mode=max`）不会导出 `RUN --mount=type=cache,target=/root/.m2` 中的缓存挂载目录；若启用 cache mount，新 CI runner 上执行 `mvn package` 时会面对空 `.m2` 重新下载依赖且影响离线复现。
   - 因此保留原有 `COPY pom.xml` + `RUN mvn -B --no-transfer-progress dependency:go-offline` 写入构建层的做法，配合 `mode=max` Registry Cache 即可跨 runner 稳定复用。

#### 为什么这样处理 & 有什么价值
- **防止“分层写对了但增量失效”**：解决 GHA 缓存 7 天过期或 10 GB 挤爆后，CI 重跑 `apt-get`/`pip install` 产生新层哈希、逼迫服务器重下 1.1 GB 的隐蔽问题。
- **加快 CI 自身执行速度**：减少 `publish` 阶段重复上传数百 MB 到 GB 级缓存的时间，缩短从 `git push` 到可部署的等待时间。

---

### 方案四（P2，通用补充）：服务器侧 `dockerd` 代理与运维规范

如果希望服务器上**第三方 GHCR 镜像**（如 `sub2api`、`magpie`）也一并拉取顺畅，可按需二选一：

1. **升级时临时借用本机代理（零常驻维护）**：
   - 升级前通过 SSH 反向隧道把本机代理端口映射到服务器 `127.0.0.1:7890`，并给 `dockerd` 配置 systemd 代理文件 `/etc/systemd/system/docker.service.d/http-proxy.conf`（对国内源设置 `NO_PROXY`）。
2. **或常驻本机仅监听 `127.0.0.1` 的轻量分流客户端**：
   - 仅放行 `ghcr.io`、`*.githubusercontent.com`、`registry-1.docker.io` 走代理，不影响宿主机其他业务网络。

**配套运维习惯（必须保持）**：
- **先拉后清**：每次升级先 `docker pull` 新镜像、启动并验收通过后，再按需清理更早的旧镜像，确保拉取时本地始终有可复用的底层缓存。
- **保持不可变 `:sha-...` 标签**：生产 `compose.yaml` 继续固定 `:sha-<commit>`，既可精确回滚，又不会因 `:main` 浮动造成版本歧义。

---

## 四、整体优化价值汇总

| 指标 / 场景 | 优化前（现状） | 优化后（完成方案一 + 二 + 三） |
| --- | --- | --- |
| 拉取通道带宽 | GHCR 直连 ~17 KB/s；公益镜新 tag 回源慢且不稳定 | 腾讯云 TCR 同地域内网，**几十~百 MB/s 满速** |
| `yueya-worker` 改代码单次增量拉取 | 280 KB ~ 1.46 GB（受模型层位置及 GHA 缓存驱逐影响波动大） | 稳定 **~230 KB**（底层 1.46 GB 稳定复用） |
| `yueya-server` 改代码单次增量拉取 | **46.5 MB**（整包 Fat JAR 重下） | **~0.2 MB**（实测薄壳 jar ~0.18 MB，降幅 **99%+**） |
| `yueya-web` 改代码单次增量拉取 | ~2.45 MB（受跨境网络拖慢） | ~2.45 MB（内网 **1 秒内**完成） |
| 整套三应用常规发版拉取耗时 | 几分钟 ~ 几十分钟（甚至超时中断） | **数秒内完成** |
| CI 缓存稳定性 | 三服务共用 10 GB GHA 缓存且 7 天过期，易失效 | 三服务统一切至 GHCR Registry Cache（`:buildcache`）且 `publish` 只读不写，底层哈希长期稳定 |
| 服务器磁盘复用 | `server` 每次留回滚镜像多占 46.5 MB；缓存失效时 `worker` 多占 1 GB+ | 历史回滚版本共享绝大部分底层，额外占盘极小 |

---

## 五、实施进度与验收清单（Checklist）

1. **[x] 第一步（代码与 CI 改造已完成）**
   - `yueya-worker/Dockerfile`：将 `COPY --from=models /models/ /models/` 与 `docker/entrypoint.sh` 前置至 `COPY tools/...` 和 `COPY worker/` 之前。
   - `yueya-server/Dockerfile`：切换为 Spring Boot 3.4.5 `jarmode=tools` 无 `--launcher` 分层解包 + 目录 mtime 归一化 + `java -jar yueya-server.jar` 启动（完整保留 `application-local` 防泄漏校验、`pepa` 非 root 用户与 `/api/health` 健康检查）。
   - `.github/workflows/docker-images.yml`：三服务统一切换至 GHCR Registry Cache（`test-images` 非 PR 写入、`publish` 只读不写）、增强 `server` 离线启动冒烟校验、在 `publish` 中实现 GHCR 与腾讯云 TCR 分步双推（TCR 显式关闭 `provenance`/`sbom` 且未配 Secrets 时安全跳过）。
   - `deploy/production.env.example`：在 `IMAGE_NAMESPACE` 上方补充腾讯云 TCR 切换示例注释（无需修改 `compose.yaml`）。
2. **[ ] 第二步（待配置 Secrets 与生产实测验收）**
   - 在腾讯云 TCR 控制台确认命名空间 `cgl_personal` 及仓库 `yueya-web` / `yueya-server` / `yueya-worker` 可用。
   - 在 GitHub 仓库 `Settings → Secrets and variables → Actions` 配置 `TCR_REGISTRY`、`TCR_NAMESPACE`、`TCR_USERNAME`、`TCR_PASSWORD`（凭据见本地 `服务器信息.txt`）。
   - 推送代码触发 CI，检查 `test-images` 三个服务的离线冒烟、`:buildcache` 写入以及 `publish` 的 GHCR + TCR 双推 digest 摘要。
   - 在服务器 1 执行 `docker login ccr.ccs.tencentyun.com`，将 `.env` 中 `IMAGE_NAMESPACE` 修改为 `ccr.ccs.tencentyun.com/cgl_personal`，拉取新镜像验证速度与服务健康。
   - 连续做两次仅改动业务代码的提交，在服务器 1 实测第二次 `docker pull` 是否绝大多数层显示 `Already exists`、`server` 仅下载 ~0.2 MB、`worker` 仅下载 ~230 KB。
3. **[ ] 第三步（可选）：服务器第三方镜像加速**
   - 若后续 `sub2api` / `magpie` 升级频繁，再按方案四为 `dockerd` 配置按需代理或本机分流代理。
