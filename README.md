# @lolkda/dsh-mcp-proxy

DSH 原生模式的 MCP 代理插件：把 `mcp__*` 工具从模型的 tool list 中隐藏，改用四个轻量工具完成 server 发现、工具搜索、schema 查看和调用，同时保留标准工具的原生直接调用。

## 它解决什么

设计记录见 [docs/specs/dsh-mcp-proxy.md](docs/specs/dsh-mcp-proxy.md)。

MCP server 的工具通常以 `mcp__<server>__<tool>` 直接出现在模型 tool list。工具多时，这部分 schema 会持续占用上下文，而且模型不总能从名字判断该用哪个。

本插件不实现 Code Mode，也不改 MCP server。它只做三件事：

1. 在 Agent 作用域用 `tools.restrict()` 隐藏继承的 `mcp__*` 工具，并移除 `mcp:<server>` 提示段；
2. 加入 `mcp_list`、`mcp_search`、`mcp_describe`、`mcp_call` 四个代理工具；
3. 用 agent-scoped guard 阻止模型直接调用被隐藏的 `mcp__*`，只允许 `mcp_call` 的嵌套调用通过。

标准工具（`read`、`bash`、`todo_write` 等）仍然是原生工具，不受影响。

## 适用范围

- 对所有 **native** Agent 生效，包括 preset 里的 native 会话。
- 跳过可见 `run_code` 的 PTC Agent。
- 跳过可见 `code_run` 的 codemode preset。
- 跳过可见 `tool_load` 的 tool-discovery preset。
- MCP resources 不在代理范围内：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 和 `mcp-resource-servers` 提示段保持可见。
- 没有任何 MCP 工具时，四个代理工具也会从请求中隐藏，直到 MCP 重新出现。

选择“跳过”而不是叠加，是为了避免同一个会话被两套发现协议同时约束。

## DSH 兼容性

当前版本不声明 `engines.dsh` 版本要求，DSH 不会按版本拒载本插件；代码按 **DSH 0.4.0-rc.1** 的根工具注册表模型实现并验证：工具声明由 provider 拥有，通过 `tools.getAll()` 读取可见工具定义，通过 `tools.restrict()` 隐藏某个 Agent 的继承工具，并通过 `tools.execute()` 的 batch 契约（`ToolCallBlock`）执行嵌套调用。`@deepseek-ai/dsh-tool-registry-native` 是 base profile 的默认根注册表；本插件不替换它，只在 Agent 作用域叠加限制和代理工具。

如果使用较旧的 DSH 0.2.2 系列，请安装 `@lolkda/dsh-mcp-proxy@0.3.2`。

## 模型看到的接口

| 工具 | 参数 | 作用 |
|---|---|---|
| `mcp_list` | 无 | 只返回当前 Agent 可见的 MCP server 名称，不返回具体工具 |
| `mcp_search` | `query`, `server?`, `limit?` | 按名称/描述排序；返回完整描述，默认 10 条，最多 50 条 |
| `mcp_describe` | `name` | 返回一个 MCP 工具的完整 parameters JSON Schema |
| `mcp_call` | `name`, `arguments` | 通过 registry 执行隐藏的 MCP 工具 |

`mcp_list` 只列出 server 名称，不枚举每个 server 下的工具；返回结构为 `{ total, servers: string[] }`。具体工具通过 `mcp_search` 发现，搜索结果不再截断描述。

`mcp_call` 的返回是结构化的：

```json
{ "ok": true, "name": "mcp__fake__echo", "result": { "echo": "hi" } }
```

失败时：

```json
{ "ok": false, "name": "mcp__fake__echo", "error": { "message": "..." } }
```

## 安装

包内自带 `dsh.bundle.patch`，`cordis.patch.yml` 会在 profile 顶层插入一行：

```yaml
- insert:
    - id: mcp-proxy
      name: '@lolkda/dsh-mcp-proxy'
      config:
        prefix: 'mcp__'
        searchLimit: 10
```

安装到指定 profile：

```bash
dsh plugin --profile <name> add /app/project/dsh-run-code
```

验证 profile 组合：

```bash
dsh --profile <name> --dump-config | grep -A6 'mcp-proxy'
```

本包通过 GitHub Actions 与 npm OIDC trusted publishing 发布；首次发布、npm 端 trusted publisher 配置和发版流程见 [docs/releasing.md](docs/releasing.md)。

## 配置

插件是否启用由 DSH 插件管理器控制；本插件不额外提供 `enabled` 开关。旧配置里的 `enabled` 会被忽略。

| 字段 | 默认 | 说明 |
|---|---|---|
| `prefix` | `mcp__` | MCP 工具名前缀，同时用于识别和隐藏 |
| `searchLimit` | `10` | `mcp_search` 默认条数，最大 50 |

## Web 可视化配置

安装后打开：

```text
设置 → MCP 代理
```

首次安装或更新 client bundle 后，需要重启一次 DSH Web；仅刷新页面不会重新扫描 `dsh.client` 声明。

页面出现在左侧设置导航中，使用 DSH 原生的 `SettingsForm` 和 `SettingsValueField`，提供：

- `prefix` 文本；
- `searchLimit` 数字输入，1–50。

首次加载后，后续保存配置不需要重启 DSH；两个字段都是 volatile，Loader 会原地更新运行中的配置。

## 关键实现

- `agent/created` 时在 `agent.ctx` 上初始化 MCP 运行时、一个 guard 和一个 `system-prompt/assemble` 监听；四个代理工具与 `preset:mcp-proxy` 提示段只在当前 Agent 有 MCP 工具时动态注册，全部断开时一并注销以触发 DSH 0.3.0 的章节退役通知。
- `agent.ctx.inject(['tools', 'systemPrompt'], ...)` 取得 agent 作用域的服务；注册落在该 Agent 的层，不会变成全局工具。
- 隐藏通过 `tools.restrict({ deny: [...mcpNames] })` 完成。MCP 工具增删或 `prefix` 变更时，`tools/change` 监听会在短暂解除本插件掩码后调用 `tools.getAll(agent)` 重建定义快照，再恢复掩码。`tools/change` 没有来源字段，因此插件在 profile 级只注册一个监听器，并让同一插件的所有 Agent 运行时共享一个同步重入闸门：本插件自己撤销/重建掩码以及注册代理工具产生的变更事件会被整体忽略，避免多个 Agent 互相触发 `refresh()` 造成事件风暴和主线程 100% 占用。
- 发现接口读取定义快照（`mcp_list`/`mcp_search`/`mcp_describe`），因此不会因为 registry 对模型隐藏了工具而失去查询能力。
- `mcp_call` 按 DSH 0.3.0 的 batch 契约调用 `tools.execute({ calls: [{ type: 'tool-call', ... }] })`；嵌套调用用 `AsyncLocalStorage` 标记本次执行属于代理，guard 只放行这个嵌套上下文，模型直接调用 `mcp__*` 仍会被拒绝。
- 装配监听使用 `prepend: true` 并在 `await next()` 之后过滤，保留 `mcp-resource-servers` 等非 MCP 段；工具可见性由 registry 的 restrict 负责，避免依赖 0.2.2 已不再接收的 `assembly.tools` 改写。
- 配置字段是 volatile；插件监听 `loader/volatile-update`，原地更新 `prefix` 和 `searchLimit`，并刷新所有活动 Agent 的 MCP 快照。
- 没有持久化、加载集合、journal 或 compaction hook。压缩后模型重新 `mcp_list` 查看 server、再用 `mcp_search` 发现工具即可。

## 安全边界

隐藏 `mcp__*` 不是 host 权限控制。`tools.restrict()` 只改变 Agent 视角下的工具可见性；`mcp_call` 会在执行嵌套调用前短暂解除本插件的掩码，因此任何拥有代码执行能力或直接访问 registry 的插件仍可绕过这一层。真正的权限隔离应使用 host 层策略或专门的 `tools.restrict` 组合。

## 开发与验证

```bash
npm test
npm run test:composition
npm run test:all
npm run check
```

- `test/unit`：假 context，覆盖激活/跳过、装配过滤、无 MCP、guard、发现接口、代理调用、MCP 运行时快照和销毁。
- `test/composition/real-loader.test.mjs`：真实 `cordis` + `dsh-system-prompt` + `dsh-tools` 组合，验证真实 registry 和 scope。
- `test/composition/mcp-stdio.test.mjs`：真实 `dsh-mcp-client` + `fixtures/fake-mcp-server.mjs` stdio server，验证端到端隐藏与调用。

组合测试默认从安装目录解析 DSH 包，可用 `DSH_INSTALL_ROOT` 指向另一份 DSH 构建：

```bash
DSH_INSTALL_ROOT=/path/to/dsh npm run test:composition
```

## 发布

发布由 [.github/workflows/ci.yml](.github/workflows/ci.yml) 的 `publish` job 完成，使用 GitHub Actions OIDC，不需要 `NPM_TOKEN`。

发版前需要先在 npm 包设置中配置 trusted publisher：

- GitHub 用户/组织：`lolkda`
- 仓库：`dsh-mcp-proxy`
- 工作流文件名：`ci.yml`
- Allowed actions：`npm publish`

首次发布、bootstrap 步骤和 tag 流程见 [docs/releasing.md](docs/releasing.md)。

## 已知限制

- 只处理 MCP tools；resources 仍直接暴露。
- 图片结果 v1 不做专门投影。
- `mcp_list` 只返回 server 名称，不提供工具数量；需要发现具体工具时使用 `mcp_search`。
- `mcp_search` 返回完整工具描述，不再做字符截断。
- 跳过判断在 Agent 创建时做一次；如果之后才动态加入 codemode/tool-discovery，可能同时存在两层。
- 不修改 `tools:sdk`；PTC 会话完全跳过。
- 若对某个 MCP server 开启了 `dsh-mcp-client` 自带的 `toolLoading: 'on-demand'`，其 `mcp__<server>__load_tools` 与 `mcp:<server>:tools` 也会命中默认 `mcp__` / `mcp:` 前缀；建议不要与该模式同时混用。
