# EpoWork 专案介绍报告

**EpoCanvas AI Workspace · 版本 0.1.0（Alpha） · 2026 年 12 月 5 日**

## 一、产品定位与使用场景

EpoWork 是仓库名称，应用界面使用 **EpoCanvas AI Workspace** 品牌。它面向希望在同一个窗口里使用多家 AI 模型、维护本机代码并跟踪代理任务的开发者。当前交付以 Windows 桌面端为主，仓库同时提供可选的 Cloudflare 网页端。

典型流程是先在 **Settings** 配置所选模型服务商的 API Key，再到 **Chat** 讨论问题，或在 **Projects** 选择本机项目后进入 **Work**，让代理在该目录里读取代码、执行任务并展示结果。项目文件和桌面会话保存在本机。使用在线模型时，提示词和模型执行所需的上下文会发给所选服务商，按照服务商规则计费。

| 模块           | 当前提供的能力                                                               |
| -------------- | ---------------------------------------------------------------------------- |
| **Chat**       | 选择 OpenAI、Anthropic 或 Google Gemini 的模型；查看流式回复和本地会话历史。 |
| **Work**       | 在选定的项目中启动、查看或取消代理任务；在事件记录中查看工具结果和审批请求。 |
| **Projects**   | 创建或打开本机项目，浏览并编辑文件，查看 Git 差异，执行构建命令。            |
| **Settings**   | 保存和删除模型密钥、查看遮罩后的密钥提示，并管理模型偏好。                   |
| **可选网页端** | 注册、登录、对话和设置，并提供附件与存储接口。                               |
| **网页路线图** | 云端 Work、Projects IDE、Studio、Plugins 与 Automations 目前展示规划说明。   |

项目以 Alpha 版本维护。桌面端和网页端分别存储数据，当前没有跨端会话同步。真实模型可用性取决于服务商、账号权限及模型配置。

[GitHub 仓库](https://github.com/shijianus/EpoWork) · [快速入门](../README.md)

## 二、系统架构与安全边界

### 桌面端

Electron 主进程管理本地 SQLite、凭证和任务状态。React/Vite 渲染界面通过受限的预加载接口与主进程通信，页面禁用 Node 集成并启用上下文隔离。本地工具在独立子进程执行，代理事件回传至主进程，供界面更新和任务记录持久化。

### 网页端

React/Vite 前端通过 Hono Worker API 访问认证、聊天、文件、设置和存储。D1 保存结构化数据，R2 保存上传对象。聊天通过服务器发送事件（SSE）流式返回。可使用 Wrangler 的本地绑定开发和验证网页功能。

### 执行与数据

- **文件边界。** 文件工具在选定的项目根目录内解析目标路径，检查目录穿越和链接越界。这类边界针对文件工具。交给系统命令的脚本仍以应用账号的权限运行。
- **工具审批。** Work 通过执行策略判断是否允许操作或请求审批。审批适用于删除、提交或命令执行等动作，具体取决于动作类别和运行设置。桌面 Work 当前支持取消任务，运行中断后尚不能恢复执行。
- **凭证与数据。** 桌面密钥优先使用 Electron safeStorage，Windows 上通过系统保护机制保存。网页端在 Worker 侧加密用户 API Key，以用户身份约束数据访问。
- **服务依赖。** 本地项目编辑不依赖 Cloudflare。模型请求需要网络、有效密钥与服务商访问权限。

[架构说明](../ARCHITECTURE.md) · [架构决策](../DECISIONS.md) · [安全说明](../SECURITY.md)

## 三、仓库结构与运行方式

| 目录或包                                          | 职责                                                    |
| ------------------------------------------------- | ------------------------------------------------------- |
| `apps/desktop`、`apps/web`                        | Electron 桌面应用；React 网页应用和 Cloudflare Worker。 |
| `providers`、`model-registry`、`chat-core`        | 服务商适配、模型能力目录、聊天记录与生成流程。          |
| `agent-core`、`local-executor`、`desktop-storage` | 代理循环与审批、本机文件和命令工具、桌面数据库与凭证。  |
| `contracts`、`shared`、`ui`                       | 共用类型和验证规则、基础工具和 UI 组件。                |
| `auth`、`database`                                | 网页端认证与会话、数据库访问和对象存储。                |
| `infra/migrations`、`tests`、`.github`            | 数据库迁移、集成及端到端测试、CI 和贡献模板。           |

### 从源码启动桌面端

需要 Git、Node.js 22.18+ 和仓库固定的 pnpm 10.34.5。

```sh
git clone https://github.com/shijianus/EpoWork.git
cd EpoWork
pnpm install --frozen-lockfile
pnpm build:desktop
pnpm --filter @ai-workspace/desktop exec electron .
```

网页端在安装依赖后，将根目录的 `.env.example` 复制成 `apps/web/.dev.vars`，执行 `pnpm db:migrate:local` 和 `pnpm dev`。打开 Vite 输出的网址，注册本地账号。Windows 安装包可通过 `pnpm package:win` 构建，也可从成功的 GitHub Actions 运行下载产物。

[开发与部署](../DEPLOYMENT.md) · [贡献指南](../CONTRIBUTING.md)

## 四、交付验证与后续范围

### GitHub 仓库

默认分支为 `main`。仓库首页提供 README，并可访问贡献指南、问题与拉取请求模板、安全报告方式和项目文档。线上 About 已设置项目简介以及 7 个主题标签。网站字段留待有公开站点后填写。仓库目前没有声明开源许可证，授权范围须由维护者确定。

### 工程验证

GitHub Actions 的 Ubuntu 与 Windows 任务均已通过。Ubuntu 完成类型检查、ESLint、Prettier、测试和构建。Windows 通过测试与 Electron 端到端检查，并上传了 NSIS 安装包。本地 D1 迁移成功。默认测试通过 34 项，按配置跳过 3 项真实模型检查。 [通过的运行记录](https://github.com/shijianus/EpoWork/actions/runs/47531851515) · [Windows 安装包产物](https://github.com/shijianus/EpoWork/actions/runs/47531851515/artifacts/15938146638)

### 当前交付边界

- **在线模型。** 三家服务商适配器已实现。真实账号的模型对话和代理执行需在有效凭证下单独验收。
- **安装与发布。** CI 检查安装包生成和源码构建后的桌面应用流程。安装向导、安装后的首次启动和正式签名发布需分别验收。
- **云端能力。** 网页基础功能可本地运行。云端生产环境、代理任务编排、容器预览、Studio 和插件等由后续阶段推进。

[验证记录](../TEST_REPORT.md) · [GitHub Actions](https://github.com/shijianus/EpoWork/actions/workflows/ci.yml) · [开发清单](../CHECKLIST.log)
