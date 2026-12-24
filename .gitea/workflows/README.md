# Gitea Actions 发布工作流说明

本目录包含包 `dsh-loop-escape` 的 Gitea Actions 发布工作流，当前工作流文件为 `publish.yml`。该工作流在推送版本标签时执行语法检查、测试与打包，将包发布到 npm registry，并在 Gitea 创建同名 Release、上传打包产物；手动触发时按触发位置决定是否发布。

## 1. 工作流 publish.yml

### 1.1 触发方式

- `push` 标签 `v*`：执行完整发布流程，依次完成校验、测试、打包、发布 npm、创建 Gitea Release 并上传 tarball。
- `workflow_dispatch` 手动触发：在分支上触发时仅执行校验、测试与打包，不发布 npm、不创建 Release；在标签上触发时执行完整发布流程。

### 1.2 执行环境与依赖

- 运行环境：`runs-on: ubuntu-latest`，`timeout-minutes: 20`。
- 检出：`actions/checkout@v4`，`persist-credentials: false`，不保留检出令牌。
- Node.js：`actions/setup-node@v4`，`node-version: '24'`，`registry-url: https://registry.npmjs.org`（同时启用发布认证所需的 `.npmrc` 配置）。
- 权限：作业声明 `contents: write`，用于创建 Release 与上传附件。
- 依赖：`package.json` 的 `devDependencies` 含公开包 `@deepseek-ai/schemastery`（`^3.18.5`，MIT 许可），测试导入 `lib/schema.js` 时需要它；`peerDependencies` 声明 `>=3.18.5 <4.0.0`。仓库无 lockfile，因此执行 `npm install --no-audit --no-fund --no-package-lock`，不生成 `package-lock.json`。
- 表达式上下文：工作流中的表达式变量全部使用 `gitea.*`（如 `gitea.ref_name`、`gitea.ref`、`gitea.server_url`、`gitea.repository`、`gitea.token`），不使用 `github.*`。

### 1.3 执行步骤

1. 检出代码。
2. 安装 Node.js。
3. 安装依赖：`npm install --no-audit --no-fund --no-package-lock`。
4. `npm run check`：用 `node --check` 逐个检查 `lib/` 下 10 个模块的语法。
5. `npm test`：执行 `node --test --experimental-test-isolation=none "test/*.test.js"`，使用 Node 内置测试运行器。
6. 标签与 `package.json` 版本一致校验（仅标签触发执行）：标签名必须严格为 `v` 加版本号，例如 `v0.1.3`；不一致时校验失败并拒绝发布。
7. 打包：`rm -rf dist && mkdir -p dist && npm pack --pack-destination dist`，生成 `dist/dsh-loop-escape-<version>.tgz`。
8. `npm publish --access public --tag <latest|next>`（仅标签触发执行）：版本号含 `-` 的预发布版本使用 `next` 标签，否则使用 `latest` 标签。
9. 创建 Gitea Release 并上传 tarball（仅标签触发执行）：预发布版本将 Release 标记为 `prerelease`。

### 1.4 幂等重跑

- npm：通过 `npm view <name>@<version> version` 检查同版本是否已存在，已存在则跳过 `npm publish`，不覆盖已发布版本。
- Gitea Release：先按标签查询，同名 Release 已存在（HTTP 200）则复用其 id，不重复创建。
- Release 附件：读取该 Release 的附件列表，同名附件已存在时跳过上传；附件按精确文件名 `dist/<name>-<version>.tgz` 选取。
- 标签可安全重跑：失败后修正并重新触发时，已完成的 npm 发布或 Release 创建不会重复执行。

### 1.5 Release 正文

本仓库无 `CHANGELOG.md`，Release 正文由 `package.json` 生成：包含标签标题、`description`、预发布标注（仅预发布版本）、npm 版本链接、DSH 兼容范围（`engines.dsh`）、`package.json` 的 `files` 清单，以及 `dsh plugin --profile <name> add dsh-loop-escape@<version>` 安装说明。正文末尾提示查看仓库提交记录。## 2. 启用前提

1. 在 Gitea 仓库 **设置 → 仓库** 中启用 Actions。
2. runner 具备 `ubuntu-latest` 标签；如使用自定义标签，需同步修改 `publish.yml` 中的 `runs-on`。
3. runner 所在网络可下载 `actions/checkout@v4` 与 `actions/setup-node@v4`，可访问 `https://registry.npmjs.org`（安装 `@deepseek-ai/schemastery` 及发布时查询版本），并可访问 Gitea API。
4. 仓库托管在 Gitea 远端（当前 `origin` 指向 GitHub 时 Actions 不会在 GitHub 上运行），并已推送 `.gitea/` 目录与版本标签。
5. npm 上需存在包 `dsh-loop-escape`（首次发布前得先在 npm 创建或确认可占用该名称）。

## 3. Secrets

在 Gitea 仓库 **设置 → Actions → 密钥** 中配置：

| 名称 | 是否必需 | 说明 |
| --- | --- | --- |
| `NPM_TOKEN` | 标签发布必需 | npm 访问令牌（Automation 或 Granular，需对 `dsh-loop-escape` 具有发布权限）。未配置时「发布到 npm」步骤以明确报错失败，不静默跳过。 |
| `GITEA_TOKEN` | 标签发布可选 | Gitea 访问令牌，需具备仓库写权限（创建 Release 与上传附件）。标签发布时优先使用该密钥；为空时回退到作业上下文 `gitea.token`；两者都为空时报错失败。 |

在分支上执行 `workflow_dispatch` 时不读取上述 Secrets，未配置密钥也可完成校验、测试与打包；在标签上执行 `workflow_dispatch` 时走完整发布，须按上表配置。`NPM_TOKEN` 与 `GITEA_TOKEN` 是两类独立凭据，不要混用。

## 4. 发布 SOP

1. 修改 `package.json` 中的 `version`（发布正式版如 `0.1.3`，或预发布版如 `0.2.0-rc.1`）。
2. 在本地执行 `npm run check` 与 `npm test`；可选执行 `npm pack --dry-run` 检查包内文件。
3. 提交并推送代码到 Gitea 仓库。
4. 新建并推送标签 `v<version>`，例如 `git tag v0.1.3 && git push origin v0.1.3`。
5. 在 Gitea Actions 中观察 `发布` 工作流的执行日志与结果。
6. 验证发布结果：执行 `npm view dsh-loop-escape version` 或 `npm view dsh-loop-escape dist-tags` 确认版本与标签；在 Gitea Release 页面确认正文与 tarball 附件 `dsh-loop-escape-<version>.tgz`。

## 5. 注意事项

- 标签名必须严格为 `v` 加 `package.json` 中的版本号，否则「校验标签与 package.json 版本一致」步骤失败，不会进入打包与发布。
- 预发布版本（版本号含 `-`）发布到 npm `next` 标签，不占用 `latest`，对应 Gitea Release 标记为 `prerelease`。`npm view dsh-loop-escape version` 默认只显示 `latest`；查询预发布版本需用 `npm view dsh-loop-escape dist-tags` 或 `npm view dsh-loop-escape@<version>`。
- 建议首次正式打标签前，先在分支上以 `workflow_dispatch` 跑一次完整校验与打包，确认 runner 能安装 `@deepseek-ai/schemastery` 且测试通过。
- npm 发布失败（如令牌无权限、网络异常）时，修正后可直接重跑同标签；已成功发布到 npm 的版本会被跳过，不会重复发布，Release 创建与附件上传也各自幂等。
- `dist/` 属于打包产物，未提交到仓库；工作流每次从头执行 `rm -rf dist && mkdir -p dist` 重建。
- npm 包内容以 `package.json` 的 `files` 白名单为准，仅包含 `lib/`、`locale/*.json`、`icon.svg`、`cordis.patch.yml`、`README.md`、`docs/` 与 `LICENSE`；测试目录与 `_sandbox` 不进入 npm 包。
- 已知未实测项：本工作流已通过 YAML 解析、全部 `run` 块的 `bash -n` 语法检查、内嵌 Node 脚本语法检查及本地模拟 Release 正文/幂等跳过逻辑；但尚未在真实 Gitea runner 上执行，`npm publish` 的实际鉴权调用、`gitea.*` 变量解析与 Gitea API 行为需在首次真实发布时观察运行日志确认。
