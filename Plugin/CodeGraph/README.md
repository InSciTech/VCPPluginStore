# CodeGraph Plugin

`CodeGraph` 将多机上的 `codebase-memory-mcp` 代码知识图谱收拢为一个统一 VCP 常驻单通道插件（`hybridservice` + `direct` 协议，本地通过常驻 stdio 子进程、远端通过按需懒加载 `ssh2` 长连接通信，亦兼容独立 CLI `<<<[TOOL_REQUEST]>>>` 与原生 `vcptools` 调用）：

- `target="backend"`（默认）：后端服务端仓库（默认按作者自用环境指向本机 `pi5plus4`），复用既有 `~/.cache/codebase-memory-mcp/*.db`，默认项目 `home-spike-workspace-Agents-Driven-Projects-vcp`。
- `target="frontend"`（可选）：前端客户端仓库（通过 SSH 复用 `Plugin/LinuxShellExecutor/hosts.json` 中 `laptop` 配置，或由 `targets.json` / `config.env` 覆盖），默认项目 `home-spike-workspace-Agents-Driven-Projects-vcp-chat`。

---

## 平台支持与底层二进制来源

> **平台说明**：本插件当前**仅支持且仅在 Linux（`amd64/x86_64` 与 `arm64/aarch64`）完整测试验证**，未对 Windows（尤其 Linux ↔ Windows 跨机 SSH）做适配。

- **底层引擎来源**：本插件是围绕开源项目 **[DeusData/codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp)** 编写的 VCP 调度与协议封装，当前已针对上游 **`v0.12.1`**（及更早 `0.8.1` JSON 格式）完成实测适配。
- **自定义个人商店源与自包含便携包机制**：`codebase-memory-mcp` `v0.12.1` 未压缩二进制单文件约 **316 MB**（超 GitHub 100 MB 限制），而官方 `-portable.tar.gz` 仅约 **46 MB/架构**。因此个人插件源仓库 `Plugin/CodeGraph/bin/` 可同时打包 `codebase-memory-mcp-linux-amd64-portable.tar.gz` 与 `codebase-memory-mcp-linux-arm64-portable.tar.gz`；当本机未预先安装 `CODEGRAPH_CBM_BIN` 时，`CodeGraph.js` 会在首次本地调用时自动识别当前 Linux 架构并原地解压运行（若未随包附带 `bin/*.tar.gz`，则使用已安装的外部路径）。
- **Linux 一键安装官方最新二进制（推荐，自动匹配 `amd64` / `arm64` 到 `~/.local/bin/codebase-memory-mcp`）**：
  ```bash
  curl -fsSL https://raw.githubusercontent.com/DeusData/codebase-memory-mcp/main/install.sh | bash -s -- --skip-config
  ```
  或从 [GitHub Releases](https://github.com/DeusData/codebase-memory-mcp/releases) 手动下载：
  - `linux-amd64-portable.tar.gz`（x86_64 服务器/PC）
  - `linux-arm64-portable.tar.gz`（ARM64 开发板，如 Orange Pi / 树莓派等）
- **macOS 用户参考改造说明**：上游 Release 同样提供 `darwin-arm64` / `darwin-amd64` 二进制，且 macOS 与 Linux 同属 POSIX shell + OpenSSH 环境；macOS 用户用上面同一条 `install.sh` 安装（或从 Releases 下载解压）并修改 `CODEGRAPH_CBM_BIN` 路径即可复用。

---

## 参数配置（其他用户如何接入自己的环境）

仓库中 `config.env.example` 与 `targets.example.json` 保留了作者本机默认示例路径、项目名及基准分支 `custom-main`。其他用户接入自己的仓库时，无需改动 `CodeGraph.js`：

1. 直接在 **VCP 后端管理面板 → 插件配置 → `CodeGraph`** 修改配置项，或复制 `config.env.example` 为 `config.env`：
   - `CODEGRAPH_CBM_BIN`：目标机 `codebase-memory-mcp` 二进制路径
   - `CODEGRAPH_BACKEND_PROJECT` / `CODEGRAPH_BACKEND_REPO` / `CODEGRAPH_BACKEND_BASE_BRANCH`：你的默认后端项目名、仓库绝对路径、`DetectChanges` 默认分支（如 `main` 或留空）
   - 如仅在单机使用，只用默认 `target="backend"` 即可，无需配置 `frontend` SSH；如需跨第二台 Linux 机器，补全 `CODEGRAPH_FRONTEND_*` 或配置 `targets.json` / `Plugin/LinuxShellExecutor/hosts.json`（需预先配好 SSH 公钥免密登录，且私钥请使用绝对路径）。
2. 若未填写默认 `project`，AI 先调用一次 `ListProjects` 即可查到当前机器已建图的项目名。

---

## 索引策略与安全边界

- `IndexRepository` 默认使用 `mode: "moderate"`（包含完整跨文件调用解析与语义向量，跳过测试/文档/构建产物与 C `#define` 宏）；`direct` 常驻模式下普通建图内部自动转后台 `async: true` 并等待最多 45 秒后按需优雅脱钩（可通过 `status: true` 查看状态），绝不阻塞日常并发查图。
- `DetectChanges` 支持 `scope: 'files' | 'impact' | 'tests'`（向后兼容 `'symbols'`），在查询默认仓库且未传 `base_branch` 时自动使用 `defaultBaseBranch`（当前为 `custom-main`；若同时传 `since`，会按 `since` 作为对比起点）。
- **工具内轻量新鲜度提示**：只读查图命令通过 30 秒缓存内联调用 `index_status(verbose: true, format: 'json')`，仅在检测到 `indexed_checkout_mismatch`（真实 Git 提交或分支切换）时附带滞后提示，零噪音屏蔽未提交的日常手改编辑。
- `delete_project`、`manage_adr`、`ingest_traces` 已在插件侧双重白名单屏蔽。
