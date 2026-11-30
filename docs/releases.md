# 版本发布

`package.json` 的 `version` 是应用和镜像版本的来源。Release Please 负责在发布 PR 中同步更新它、`CHANGELOG.md` 和 `.release-please-manifest.json`，合并后创建 `v<version>` 标签和 GitHub Release，再发布 `ghcr.io/maxtanforge/agent-bridge:<version>`。例如 package 版本为 `0.1.0` 时，Git 标签为 `v0.1.0`，镜像标签为 `0.1.0`。

```mermaid
flowchart LR
  C["Conventional Commit"] --> RP["Release Please PR<br/>package / CHANGELOG / manifest"]
  RP -->|合并| T["Git 标签 + GitHub Release"]
  T --> W["Docker image workflow"]
  W --> TEST["类型检查 / 测试 / 构建"]
  TEST --> PUSH["推送 GHCR"]
  PUSH --> SIGN["Cosign 签名 + 验签"]
  SIGN --> DONE["发布完成"]
```

运行时 ACP 握手、启动日志和 `node dist/index.cjs --version` 使用同一 package 版本；构建时打包版本数据，不从业务项目的 package 读取。镜像 OCI version 标签和 Cosign 签名中的 version 注解同样使用发布校验的 package 版本。

首次发布使用 `0.1.0`，由配置中的 `initial-version: 0.1.0` 固定；manifest 从该版本开始记录，当前版本以 `package.json` 和 manifest 为准。后续版本按提交类型递增。镜像发布仅支持稳定三段版本号，不发布 `latest`、主版本浮动标签或预发布版本，不发布 npm 包。首次真实发布需合并发布 PR 并等待镜像任务成功。

## 一次性设置

Release Please Action 固定为官方 `v5.0.0` 的提交 SHA，使用 Node 24 的 Action 运行时；这是 GitHub runner 执行 Action 的版本，应用的运行要求由 `package.json` 定义。升级依据见 [官方 v5 发布说明](https://github.com/googleapis/release-please-action/releases/tag/v5.0.0)。Action 升级不替代后续的仓库权限设置。

1. 将工作流及配置合并到 `main`，启用 GitHub Actions。
2. 在 Settings → Actions → General 中允许 GitHub Actions 创建 Pull Request。工作流为 Release Please 声明 `contents: write`、`issues: write`、`pull-requests: write`，为 GHCR 发布声明 `packages: write`；签名 job 及调用方还声明 `id-token: write`，用于获取 OIDC 身份。组织策略也需允许这些操作。
3. 默认使用内置 `GITHUB_TOKEN`，不需要配置 Docker Hub 密钥。首次发布后在 GitHub Packages 检查镜像可见性；私有镜像需要拉取凭据。

默认 `GITHUB_TOKEN` 创建或更新发布 PR 时，`opened`、`synchronize` 和 `reopened` 事件产生的 `pull_request` 检查需要批准。拥有仓库写权限的维护者可在 PR 合并区点击 **Approve workflows to run**，然后等待所需检查通过。若希望检查自动运行，可将有权创建 PR 和发布 Release 的 PAT 或 GitHub App 安装访问令牌配置为仓库 secret `RELEASE_PLEASE_TOKEN`。见 [GitHub 的 GITHUB_TOKEN 事件触发规则](https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs)。

发布流程直接调用可复用的 Docker workflow，因此默认 token 创建标签后也能继续校验发布版本、运行测试和构建镜像。

## 日常发布

日常开发在 `dev`，使用 Conventional Commits 提交。准备发版时，通过开发 PR 将 `dev` 合入 `main`。Release Please 根据进入 `main` 的提交创建或更新发布 PR。暂缓发布时，保留发布 PR 供后续更新。发布完成后，将 `main` 合回 `dev`，同步版本记录和 changelog。

提交消息示例：

```text
fix: 修复工作区配置说明
feat: 支持版本化 Docker 镜像部署
feat!: 调整不兼容的配置格式
```

采用默认版本策略：`fix` 对应补丁，`feat` 对应次版本，破坏性变更对应主版本。Release Please 汇总提交，创建或更新发布 PR；检查 PR 中的 package 版本和 changelog 后合并，即完成发布决策。只包含普通 `docs`/`chore` 等提交时，不一定会提出新版本。可在 Actions 手动运行 Release workflow 重新处理 `main`。

常规发布无需手动指定版本。需要明确指定下一版本时，可在合并提交消息中加入 `Release-As` footer，保持空行，例如升级至 `0.3.0`：

```text
chore: prepare stable release

Release-As: 0.3.0
```

Release Please 会据此更新发布 PR。使用 squash merge 时，应确保最终 squash 提交保留该 footer。不要只修改 Docker 标签；版本调整应经过发布 PR，并同步 package、manifest 和 changelog。版本规则参见 [Release Please 配置](https://github.com/googleapis/release-please/blob/main/docs/customizing.md)。

## 自动检查与镜像发布

当前 workflow 的触发范围如下：

| 操作 | 自动检查与 Docker 行为 | 推送及签名镜像 |
| --- | --- | --- |
| 直接推送 `dev`，或 PR 目标为 `dev` | 当前未配置自动 CI，不构建镜像 | 否 |
| PR 目标为 `main`（包括 `dev → main`） | 类型检查、测试和 Docker 构建，作为合入前验证 | 否 |
| 普通提交进入 `main` | 类型检查、测试和 Docker 构建；Release Please 创建或更新发布 PR | 否 |
| 合并发布 PR，由 Release workflow 调用发布任务 | 从版本标签获取提交，校验版本、运行测试并用同一提交构建镜像 | 是，包含 Cosign 签名和验签 |
| 手动运行 Docker image，`release-tag` 留空 | 检查所选分支并构建镜像，包括手动选择 `dev` 的情况 | 否 |
| 在 `main` 手动运行 Docker image，填写已有 `release-tag` | 检出指定标签，重新校验、构建并发布 | 是 |

日常开发可在本地运行 `pnpm typecheck`、`pnpm test`、`pnpm build` 和 `pnpm test:bundle`。Dockerfile 构建阶段会执行打包和 bundle smoke check；最终镜像还会在生产依赖裁剪后，以 `node` 用户在禁用网络的环境中执行 `--check`，确认原生 Claude CLI 可运行。没有发布标签的构建不登录 GHCR、不推送或签名镜像。发布仅允许从 `main` 的 workflow 发起；手动选择其他分支时必须保持 `release-tag` 为空。

Release Please 创建 Release 后，调用 Docker image 工作流并传入确切的标签。测试 job 检出此标签并记录提交 SHA，镜像 job 使用同一个 SHA 构建。自动发布与手动重试按标签串行，同一标签的后续运行不会取消正在进行的发布。发布前检查以下条件。

- `package.json` 是稳定的 `major.minor.patch` 版本。
- Git 标签严格等于 `v` 加 package 版本。
- manifest 记录与 package 一致。
- `CHANGELOG.md` 存在该版本的二级标题。

检查、测试和镜像构建通过后，使用 package 版本推送到 GHCR。默认构建 `linux/amd64`，镜像带有版本和实际检出提交的 OCI 标签。Fork 会按自己的 GitHub 仓库名生成镜像路径；使用镜像部署文件时应填写对应的完整地址。

GitHub Release 创建成功不代表镜像发布完成，需等待 Release workflow 的 `publish` 调用完成，包括 `image` 和 `sign` 两个 job。文档中的版本号仅为示例，以实际发布成功的版本为准。

## 镜像签名与验证

发布镜像后，独立 `sign` job 使用固定提交版本的 Cosign installer 安装 Cosign 3，通过 GitHub Actions OIDC 无密钥签名。签名对象为 Buildx 返回的 `image@sha256:...`，并绑定 `version` 和实际检出的 `revision` 注解；不根据可变标签重新解析签名目标。签名随后验证本仓库 `docker-publish.yml@refs/heads/main` 的精确身份、GitHub OIDC issuer 和注解，任何一步失败均使发布失败。构建和测试 job 不授予 `id-token: write`。

无需配置 Cosign 私钥。签名和验证材料随镜像存放于 GHCR；签名证书身份及记录会写入公共 Sigstore 透明日志。原理见 [Sigstore 容器签名](https://docs.sigstore.dev/cosign/signing/signing_with_containers/)，复用 workflow 的身份取自 [Fulcio 的 job_workflow_ref](https://github.com/sigstore/fulcio/blob/main/docs/oidc.md#github)。

安装 Cosign 3 后，从对应发布的 `sign` job 摘要取出版本、完整 digest 和签名身份，填入下列变量。私有镜像需先执行 `docker login ghcr.io`。

```sh
IMAGE='ghcr.io/maxtanforge/agent-bridge@sha256:<摘要中的完整digest>'
SIGNER='<摘要中的完整签名身份>'
VERSION='<摘要中的版本>'
cosign verify "$IMAGE" \
  --certificate-identity "$SIGNER" \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  -a "version=$VERSION"
```

版本应替换为目标发布版本；还可添加 `-a revision=<摘要中的源码提交号>`。Fork 需将镜像地址和证书身份替换为自己的仓库，身份中的仓库大小写须与 GitHub 一致。验证成功后可将 `AGENTBRIDGE_IMAGE` 设置为同一完整 digest 部署，避免验证与拉取间标签变化。Compose/Portainer 不自动执行验签，需要在部署前执行；签名证明来源与内容完整性，不代表实际功能已经验收。

镜像地址使用当前 GHCR 命名空间。镜像迁移后，验签仍使用发布摘要记录的原始身份。改名前签名的镜像可能记录的是 `https://github.com/MaxTan330/agent-bridge/.github/workflows/docker-publish.yml@refs/heads/main`。

升级或回滚前，先确认目标标签在当前 GHCR 命名空间可拉取。GitHub Release 中存在版本标签时，仍需单独确认对应镜像可用。

## 重试、升级与回滚

如果 GitHub Release 已创建，但测试、网络或 GHCR 推送失败，在 Actions → Docker image → Run workflow 中选择 `main`，将 `release-tag` 填为需要重试的已有标签，例如 `v0.4.0`。工作流会检出该标签、重新验证并发布；留空会检查并构建当前所选分支，但不推送镜像。不要移动已有版本标签来发布不同代码。

若镜像已推送而签名失败，该镜像可能已可拉取，但发布尚未完成。优先在原运行中 Re-run failed jobs，对同一 digest 补签并验证；手动重新运行完整发布会重建镜像，digest 可能改变，应重新验证最终摘要里的 digest。

部署、升级和回滚镜像的步骤见[部署指南](deployment.md#按版本拉取镜像)。
