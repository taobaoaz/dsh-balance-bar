# dsh-balance-bar

[DeepSeek Harness](https://github.com/deepseek-ai) web profile 插件：在模型选择旁显示 API 账户的**额度/余额**——coding plan 套餐显示额度条，按量账户显示余额。0 patch，纯官方 bundle 机制。

![kind](https://img.shields.io/badge/dsh-bundle-blue) ![patch](https://img.shields.io/badge/patch-0-brightgreen)

## 功能

- **药丸按钮**：注册进官方 `conversation.input.right` 插槽（发送按钮左侧、模型选择旁），平时显示所有额度窗口的最低剩余百分比（绿 >30% / 黄 ≤30% / 红 ≤10%）；
- **弹层面板**：点击药丸，在模型选择上方弹出（portal + fixed 定位，不被 composer 裁剪）：
  - **Kimi For Coding**（coding plan）：5小时/周/月窗口各一行「剩余 XX% + 进度条 + 已用/上限 + 重置时间」，带会员等级标签；
  - **DeepSeek / Kimi 开放平台**（按量）：币种余额（欠费/不可用红色警示）+ 充值/赠送构成；
- **自动适配**：按 `$DSH_HOME/.credentials.yaml` 里已配置的凭据自动启用对应提供方；
- 60s 服务端缓存 + 120s 前端轮询 + 手动刷新；TLS 拦截环境自动降级并标注。

## 支持的提供方

| 提供方 | 凭据 ref | 数据源 | 显示 |
|---|---|---|---|
| Kimi For Coding | `KIMI_CODING_API_KEY` | `GET https://api.kimi.com/coding/v1/usages` | 额度条（quota） |
| DeepSeek | `DEEPSEEK_API_KEY` | `GET {baseURL}/user/balance` | 余额（balance） |
| Kimi 开放平台 | `MOONSHOT_API_KEY` 或 `KIMI_API_KEY` | `GET /v1/users/me/balance` | 余额（balance） |
| GLM Coding Plan（z.ai） | `ZAI_API_KEY` | `GET /api/monitor/usage/quota/limit` | 额度条（quota，实验性解析） |
| OpenRouter | `OPENROUTER_API_KEY` | `GET /api/v1/auth/key` | 额度条（有上限）或累计用量（无上限） |
| SiliconFlow 硅基流动 | `SILICONFLOW_API_KEY` | `GET /v1/user/info` | 余额（balance） |

> OpenAI / Anthropic / 智谱 / 火山方舟等平台没有 key 制的余额查询 API，无法接入。

baseURL 覆盖：`KIMI_CODING_BASE_URL` / `DEEPSEEK_BASE_URL` / `MOONSHOT_BASE_URL` / `ZAI_BASE_URL` / `OPENROUTER_BASE_URL` / `SILICONFLOW_BASE_URL`。

## 安装

```bash
dsh plugin --profile web add github:taobaoaz/dsh-balance-bar#main
```

或本地路径：

```bash
dsh plugin --profile web add /path/to/dsh-balance-bar
```

bundle 插件：**Node half（`lib/index.mjs`）与 `cordis.patch.yml` 的改动需重启 dsh web**（bundle 层栈在启动时组合）；**client half（`lib/client.js`）的改动通常会被 dsh-client-hmr 的 stat-poll 检测到 hash 变化而自动热重载**，无需重启（个别情况刷新页面即可）。

## 官方机制对照

本插件只使用官方公开机制，未 patch 任何内部实现：

| 机制 | 用法 | 官方文档包 |
|---|---|---|
| profile bundle | `dsh.bundle.patch` 指向 `cordis.patch.yml`，内含一行 `insert`（`id` + `name`） | `@deepseek-ai/dsh-app-boot` |
| client 发现 | `dsh.client`（`platform: 'web'` + `inject` 图边）+ `exports["./client"]` | `@deepseek-ai/dsh-client-modules` |
| client 格式 | 手写 `window.__ModuleLoader__.load({id, factory})`，副作用全部在 factory 闭包内 | `@deepseek-ai/dsh-client-modules` |
| UI 插槽 | `ctx.slots.inject('conversation.input.right', …)` + `slots.register`（list 条目，`label` 支持 thunk） | `@deepseek-ai/dsh-client-ui-slots` / `dsh-client-runtime` |
| HTTP 路由 | `ctx.webServer.register({kind: 'prefix', …})`，返回 disposer 随 fiber 释放 | `@deepseek-ai/dsh-host-webserver` |
| 凭据 | ref 为 POSIX 环境变量形状（CredentialRef），按操作现解析、不缓存凭据本体 | `@deepseek-ai/dsh-credentials` |

凭据解析分层：环境变量 → `ctx.credentials` 服务（已声明 `inject`）→ `$DSH_HOME/.credentials.yaml`（兼容 version 1 的 `refs:` 嵌套布局与迁移前的扁平布局）。

## 结构

```
├── cordis.patch.yml   # bundle 挂载行（insert plugin: balance-bar）
├── lib/
│   ├── index.mjs      # Node half：GET /api/balance-bar/status（统一多提供方查询）
│   └── client.js      # client half：药丸 + 弹层（手写 ModuleLoader 格式，零构建）
└── package.json       # dsh.bundle + dsh.client 声明
```

## License

[MITNC-1.0](LICENSE) (MIT + NO CLAUDE License, SPDX: `LicenseRef-MITNC-1.0`) — source-available (non-OSI) license excluding Anthropic, PBC, its affiliates, crawlers, and training/evaluation pipelines; under Section 2(c), independent users may continue using their own chosen tools.
