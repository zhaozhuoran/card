# Card

[English](README.md) · [AGPL-3.0-only](LICENSE)

Card 是可自行部署的单用户学习档案库。你可以保存完整题目和原始附件，分开记录人工标注与 AI 标注，再按关键词、学科或图片检索。REST API 和私有 MCP 适配器共用数据与访问规则。

## 功能与架构

- Cloudflare Worker 负责鉴权。D1 保存卡片、修订、阅读事件、证据关联和事务发件箱。删除可恢复，数据库首次初始化时绑定唯一所有者。
- 上传先存入 R2，队列消费者校验文件并归档至 OneDrive。定时任务处理积压、备份和恢复校验。
- 混合检索结合 SQLite FTS 全文搜索与 Vectorize 文本、视觉双索引。深度模式可对五条候选结果重排序，快速模式跳过重排序。完整遍历请使用列表分页。
- Insights 展示统计、资源用量与成本估算。嵌入和重排序可能把文字及图片发送给服务商，导入资料前请核对数据政策。

## 本地验证

使用 Node.js 26 和 npm。测试需要允许本地 workerd 监听回环地址，无需云端凭据。

```sh
npm ci
npm run validate
npx wrangler d1 migrations apply DB --local --config wrangler.example.toml
```

验证包括格式、两组 TypeScript 检查、MCP 合约、测试、Site 构建和 Worker 模拟发布。修改工具结构或[指令](scripts/instructions.txt)后，运行 `node scripts/contract.ts` 重新生成合约。

## 自部署

1. 将 [wrangler.example.toml](wrangler.example.toml) 复制为已忽略的 `wrangler.toml`。选择自己的 Cloudflare 账户，配置 Worker 名称、自定义域名和独立限流命名空间。每位用户使用独立资源，切勿通过更换所有者复用数据库。
2. 创建 D1 和 R2，填入名称及数据库 ID。创建两个 **1536 维、余弦距离** 的 Vectorize 索引，写入数据前分别创建字符串类型的 `subject` 元数据索引。创建模板中五个生产者对应的队列，包括两个死信队列。核对消费者、死信目标和 `TELEMETRY_QUEUE` 的名称，保持绑定名不变。
3. 注册支持个人账户的 Microsoft 应用。Web 回调地址设为 `https://<Worker 域名>/oauth/onedrive/callback`，与 `MICROSOFT_REDIRECT_URI` 完全一致。授予 User.Read、Files.ReadWrite 委托权限及离线访问权限。为 `ONEDRIVE_ROOT_PATH` 指定专用目录。
4. 将 `EMBEDDING_BASE_URL` 设为兼容 OpenRouter 嵌入与对话接口的 HTTPS 地址。保留模板指定的 Gemini 嵌入模型与维度，核对多模态输入、路由、服务等级和 `RERANK` 回执字段。只在明确需要可信下载域名时填写 `FILE_HOSTS`。
5. 按下文配置私有 Site，取得所有者 ID。参照[变量模板](.dev.vars.example)，对 `secrets.required` 中每个名称运行 `npx wrangler secret put NAME --config wrangler.toml`。回调地址使用普通配置变量。分别运行三次 `openssl rand -hex 32`，为 API、Site 和 OneDrive 加密生成独立密钥。妥善备份加密密钥，填入 Microsoft 凭据和 AI 服务密钥。本地密钥仅存入已忽略的 `.dev.vars`，不要启用测试鉴权。
6. 核对账户和绑定后再运行 `npm run deploy`。此命令**会修改远端资源**，依次锁定发布、执行 D1 迁移、校验结构、发布并检查 `/health`。定时探测会更新健康响应的 `embeddings` 字段。可携带 `Authorization: Bearer <API_TOKEN>` 请求 `GET /v1/subjects` 验证 REST 访问。

## 私有 MCP 接入

运行 `npm run build:site`，将 `chatgpt-site/dist` 导入私有 Site。若宿主要求项目 ID，构建时设置 `CARD_SITE_PROJECT_ID`。宿主必须清除外部传入的身份头，并注入已验证的 `oai-authenticated-user-id`。禁止将适配器直接暴露给不可信客户端。

登录后访问 Site 根路径，将显示的 ID 原样设为 Worker 的唯一 `OWNER_ALLOWLIST`。在 Site 运行环境设置 `CARD_API_ORIGIN` 为 Worker 的 HTTPS 源地址，末尾不加斜杠，并配置与 Worker 一致的 `SITES_TOKEN`。客户端连接 Site 的 `/mcp`，检查 `tools/list` 并调用 `get_subjects`。适配器将已认证调用转发至 Worker 内部接口 `POST /v1/mcp`。

调用 `onedrive_connect` 后完成 Microsoft 登录，用 `onedrive_status` 核对账户，明确同意后再调用 `onedrive_confirm`。只有重试相同操作时才复用请求 ID。

## 许可证

版权所有 © 2026 zhaozhuoran。本项目使用 [AGPL-3.0-only](LICENSE)，另见[第三方声明](THIRD_PARTY_NOTICES.md)。通过网络运行修改版时，请按第 13 条向用户显著提供获取相应源码的途径。
