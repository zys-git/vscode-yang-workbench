# YANG Workbench

[![CI](https://github.com/zys-git/vscode-yang-workbench/actions/workflows/ci.yml/badge.svg)](https://github.com/zys-git/vscode-yang-workbench/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

在 VS Code 中基于 YANG 模型编辑、校验和下发 NETCONF 配置的扩展。**当前仅支持 NETCONF（RFC 6241）**，gNMI 尚未接入。

## 安装

- **扩展市场**：在 VS Code「扩展」视图搜索 `YANG Workbench — NETCONF` 并安装（发布者 `yang-workbench`）。
- **离线 VSIX**：从 [Releases](https://github.com/zys-git/vscode-yang-workbench/releases) 下载 `yang-workbench-<version>.vsix`，在「扩展」视图选择 `... → 从 VSIX 安装…`。

要求 VS Code `^1.101.0`。设备凭据仅保存在 VS Code `SecretStorage`，不会写入任何普通配置文件或日志。

## 功能概览

| 模块 | 能力 |
|---|---|
| 设备与连接 | 新建/编辑/删除设备、建链/断链/断链开关、password/privateKey 认证、主机密钥校验、SSH 保活、连接日志与断链诊断 |
| YANG 模型 | 全局 / 工作区 / 设备三级来源、本地导入与依赖校验、设备能力发现与 `<get-schema>` 下载缓存、模型浏览与源码查看 |
| 配置编辑器 | CodeMirror 6 XML 文本与可视化树双向联动、草稿实时留存与回退/前进、任意节点生成配置并补齐 key/list/mandatory 叶子、XPath 复制、键盘优先操作 |
| 状态树 | 配置状态（`· config`）与运行状态（`· state`）、按跟踪路径 subtree filter 刷新、自动更新（默认关闭、10 秒）、下发成功后关联刷新 |
| 变更与下发 | 逐节点变更对比、勾选下发、NETCONF 协议参数、完整 RPC 报文归一化、下发按钮永不禁用（改为提示） |
| 响应与记录 | 响应格式化与语法高亮、错误路径定位、载入配置编辑器/状态树、操作记录（运行中 + 已完成）与过滤 |

完整功能与快捷键说明见[扩展详情页文档](packages/extension/README.md)。

## 工程结构

pnpm monorepo，扩展运行时为单文件 CJS + Webview 静态资源，YANG 引擎运行在 Web Worker 中：

```
packages/
  yang-core/            YANG 编译、宽松 XML 解码、校验、变更与 XPath 工具
  transport-netconf/    NETCONF 传输封装（按需加载）
  editor-ui/            Webview 前端：编辑器、配置/状态/模型树、响应、操作记录、底部面板
  extension/            VS Code 扩展宿主：设备、模型、Webview、日志与打包元数据
test/netopeer2/         本地集成测试用 netopeer2 容器定义
```

## 开发

需要 Node.js ≥ 22.12 与 pnpm 12。

```bash
pnpm install
pnpm build        # 构建全部包与 Webview 资源
pnpm typecheck    # 类型检查
pnpm test         # Vitest 单元测试
pnpm package:vsix # 打包离线 VSIX 至 release/
```

调试扩展：在 `packages/extension` 按 `F5` 启动 Extension Development Host。

### 本地 NETCONF 集成测试（可选）

仓库附带 `docker-compose.yml` 与 `test/netopeer2/`，用于在本地启动 netopeer2 服务端（端口 830，默认账号 `admin/admin`，**仅供本地测试，勿用于生产**）：

```bash
docker compose up -d --build
```

## 发布

版本与变更记录在 [CHANGELOG.md](CHANGELOG.md)。打 tag `v<version>` 后，GitHub Actions 会校验版本号一致性、构建打包、创建 Release，并通过 **Marketplace Trusted Publishing（OIDC）** 发布到 VS Code 扩展市场，无需 Azure DevOps 组织或 PAT（全局 PAT 已于 2027-01-27 退役）。

首次发布前需在 [Marketplace 发布者管理页](https://marketplace.visualstudio.com/manage) 创建 publisher `yang-workbench`，并在该 publisher 的 **Trusted Publishing** 中创建 policy：`Repository owner = zys-git`、`Repository = vscode-yang-workbench`、`Workflow = release.yml`。也可在该页面直接手动上传 `release/yang-workbench-<version>.vsix` 完成首次发布。

## 许可

[MIT](LICENSE) © 2026 zys
