# 阅芽｜绘本智能制作与阅读平台

| 目录 | 技术栈 | 端口 |
|---|---|---|
| `yueya-server` | Spring Boot 3.4 + JDK 21 + MyBatis-Plus + MySQL + Redis + 阿里 OSS | 8080 |
| `yueya-web` | React 19 + Vite + TypeScript + Tailwind 4 + React Router 7 | 5173 |
| `yueya-worker` | Python 3.10，消费 Redis Stream 执行制作管线 | - |

## 生产部署

生产环境用 Docker Compose 部署（镜像从 GHCR 拉取，不在服务器构建），见仓库根目录的 [docs/docker-deployment.md](../../docs/docker-deployment.md)。

## 启动步骤（本地开发）

1. 初始化数据库：在 MySQL 中执行 `yueya-server/sql/schema.sql`。
2. 复制 `yueya-server/src/main/resources/application-local.yml.example` 为 `application-local.yml`，填 MySQL 密码、Redis 密码、OSS 配置。
3. 启动后端：`cd yueya-server` 后执行 `mvn spring-boot:run`。
4. 启动前端：`cd yueya-web` 后执行 `npm run dev`，访问 http://localhost:5173 。本地测试账号：邮箱 `admin@qq.com`，密码 `admin@qq.com`（仅开发环境）。
5. 启动 worker：`cd yueya-worker`，执行 `pip install -r requirements.txt`，复制 `.env.example` 为 `.env`，再执行 `python -m worker.main`。

## 启用模型设置

1. 全新数据库执行 `sql/schema.sql`。已有数据库选中 `yueya` 后执行 `sql/upgrade-ai-models.sql`，脚本可重复执行。
2. 在 `sys_user` 中查询已注册管理员的 `id`，将其填入后端环境变量 `AI_ADMIN_USER_IDS`。可用逗号分隔多个 ID，留空时无人拥有管理权限。
3. 为 `AI_ENCRYPTION_KEY` 生成并妥善保存独立的 32 字节 Base64 密钥，例如执行 `openssl rand -base64 32`。同一数据库的所有后端实例及后续重启使用同一个值，数据库恢复时也需要此密钥。Docker 部署在 `deploy/production.env` 填写以上两项。
4. 启动后端后，管理员在侧栏「模型设置」添加供应商，填写 API 基础地址与密钥，再添加该供应商的模型。硅基流动 Kolors 的基础地址为 `https://api.siliconflow.cn/v1`，能力选「生图」，协议选「硅基流动」，厂商模型 ID 填 `Kwai-Kolors/Kolors`。
5. 在「自制教辅 → 新建项目」分别选文本和生图模型。模型设置的修改保存后生效；配音与识别继续由 Worker 处理。

## 阿里 OSS 设置

- Bucket 读写权限设为 **私有**，下载一律走后端签发的签名 URL。
- 用 RAM 子账号的 AccessKey，只授予该 Bucket 的读写权限，不要用主账号 AccessKey。
- Bucket → 数据安全 → 跨域设置，新增规则：来源 `http://localhost:5173`，方法 `GET, POST, PUT, HEAD`，允许 Headers `*`，暴露 Headers `ETag`。

## 创建项目流程

```
POST /api/book-projects                      创建记录（status=uploading）
POST /api/book-projects/{id}/upload-policy   为每个文件签发 PostPolicy
浏览器直传 OSS
POST /api/book-projects/{id}/submit          校验文件已上传 → status=processing → 写 process_task → XADD Redis Stream
worker 消费 → POST /internal/tasks/{taskId}/progress 回写阶段进度和结果
前端有制作中项目时每 3 秒刷新列表
```

OSS key 规则：`users/{userId}/book-projects/{projectId}/book.pdf`、`book-audio.<ext>`、`audio/<uuid>.<ext>`。

## 当前骨架完成度

- 已实现：注册/登录/退出（JWT + Redis 会话；密码经 RSA-OAEP + AES-GCM 数字信封加密传输、一次性 nonce 防重放，见 `docs/team-contract.md` 第 6 节；curl 类脚本用 `docs/auth-token.mjs` 取 token）、文件夹增删改移、绘本项目列表/搜索/排序/多选删除/移动/重试、三种模式创建表单和 OSS 直传、任务投递和 worker 回调接口、动画源和工具箱占位页。
- 未实现：图片合成 PDF、真实处理管线（worker 目前会让任务以「尚未实现」失败，不伪造成功）、OCR 校对、辅码编辑器、阅读器、课件导入导出。
