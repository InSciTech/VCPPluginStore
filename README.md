# InSciTech VCP Plugin Store

个人自用 VCP 插件商店源（`github` 源类型）。

## 在 VCP 管理面板中添加本商店源

进入 VCP 后端管理面板 → **插件商店 → 源管理 → 添加源**：
- 名称：`InSciTech 自用插件源`
- 类型：`github`
- URL：`https://github.com/InSciTech/VCPPluginStore`

## 收录插件

| 插件 | 目录 | 说明 |
|---|---|---|
| `CodeGraph` | `Plugin/CodeGraph/` | 统一多端代码知识图谱同步插件（封装 `DeusData/codebase-memory-mcp` `v0.12.1`，内置 Linux `amd64` / `arm64` 双架构 `-portable.tar.gz`，本机未预装时首次调用自动按架构原地解压运行）。详情见 `Plugin/CodeGraph/README.md`。 |
