# Cymbal 代码符号导航

基于本地 [`cymbal`](https://github.com/1broseidon/cymbal) CLI，为 Philo 提供跨 22 种语言的 AST 符号骨架、单跳深挖、调用链追踪与 `git diff` 变更影响面分析，并附带 `.gitignore` 排除兜底和低噪声的 `rg`/`bash` 轻提醒。

## 前置条件

1. 本机已安装 `cymbal` 并位于 `PATH` 中：

   ```sh
   brew install 1broseidon/tap/cymbal
   # 或
   go install github.com/1broseidon/cymbal@latest
   ```

2. Philo 宿主开启子进程执行权限（默认开启：`js-host.allowExec=true`）。该插件声明 `permissions.exec: ["cymbal", "git"]`，安装或加载时需要用户确认 `full_trust` 权限。

## 提供的能力

### 工具

- **`cymbal_outline`**：列出一个或多个源码文件的符号骨架与精确行号范围，适合读大文件前先定位。
- **`cymbal_investigate`**：单跳查看符号源码、成员/调用点及 2 跳影响面，支持 `file.go:Symbol` 或 `pkg.Symbol` 消歧。
- **`cymbal_impact`**：向上追踪传递调用方，默认排除测试文件（`--no-tests`），可传 `includeTests: true` 包含测试。
- **`cymbal_trace`**：向下追踪调用链，梳理执行流。
- **`cymbal_changed`**：将当前 `git diff`（`unstaged`、`staged` 或 `--base <ref>`）映射到受影响的 AST 符号及下游影响面。

在多仓库 Philo 工作区中，上述工具均支持通过 `repo` 参数指定目标仓库名称（工作区根目录名）或路径；`cymbal_outline` 也会根据绝对文件路径自动路由到对应仓库。

### 斜杠命令

- `/cymbal status [repo]`：检查 `cymbal` CLI 版本、插件设置和各工作区仓库索引状态。
- `/cymbal index [repo|all]`：结合 `.gitignore` 与配置的 `exclude` 规则增量建索引。
- `/cymbal reindex [repo|all]`：强制全量重建索引。

### 轻提醒（`toolHooks.afterResult`）

当代理在长会话中退回用 `rg` 或 `bash`（`rg`/`grep` 等）做单个代码符号查找时，插件会用纯 JS（复用 `cymbal` 的 `looksLikeCodeQuery` 噪声过滤规则）在结果末尾附加一行温和提示，并带会话冷却与去重：

- 自动跳过正则（`|`、`^`/`$`、高比例元字符）、引号字面量、多词短语、`<3` 字符、单文件查找、非代码文件过滤（`.md`/`.json`/`.yaml` 等）、分页 `cursor`、`literal: true`、管道/脚本命令以及 `TODO`/`Close` 等高频词。
- 最近刚调用过 `cymbal_*` 工具或本机未安装 `cymbal` CLI 时自动静默。

## 配置项

可通过 `philo plugin config set cymbal <key>=<value>` 调整：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `autoIndex` | `true` | 首次在未索引仓库查询时自动带排除规则建索引 |
| `respectGitignore` | `true` | 通过 `git ls-files --others --ignored --exclude-standard --directory` 推导 `--exclude`，避免把被 `.gitignore` 忽略的归档/外部目录刷进索引 |
| `exclude` | `[]` | 额外传递给 `cymbal index --exclude` 的仓库相对 glob（如 `docs/**`） |
| `includeTestsByDefault` | `false` | `cymbal_impact` 和 `cymbal_changed` 默认是否包含测试调用方 |
| `resolveScope` | `"family"` | 跨语言符号解析范围（`family` / `same` / `all`） |
| `nudge` | `true` | 是否在符号型 `rg`/`bash` 查询结果后附加轻提醒 |

## 能力边界

`cymbal` 是纯 AST 名称匹配而非类型检查器：

- 对领域语义明确的符号（如 `RegisterTools`、`compareRelease`）和多语言零配置导航效果很好。
- **无法识别 Go 隐式接口实现**，对 `Close`/`String` 等泛用方法名也可能跨类型混杂；遇到这类场景以及字面量、正则或配置文档搜索时，请继续使用内置 `rg`。

## 本地试用

```sh
philo plugin check ./plugins/cymbal
philo --plugin ./plugins/cymbal
```
