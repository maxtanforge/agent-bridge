# 部署指南

Bridge 支持从已发布镜像部署和从源码构建。两种方式都只需挂载一个 `/data` 卷，固定使用其中的 `workspace` 目录，通过 `WORKSPACE_PROJECT` 选择项目。两个 Compose 文件都按名称映射变量、不带默认值，取值来自同目录的 `.env`、shell 环境变量或 Portainer Stack 变量，`.env` 可以不存在；`.env` 的 `WORKSPACE_ROOT` 只用于本地 Node，不会传入容器。当前仅支持单实例，不要横向扩容共享数据库或项目；容器无需开放入站端口。部署后的使用、命令和排障见[使用与运维指南](usage.md)。

## 部署拓扑

```mermaid
flowchart LR
  subgraph HOST["Docker 主机"]
    subgraph SVC["agentbridge 容器"]
      APP["/app<br/>Bridge 产物与外部 ACP 依赖"]
      subgraph VOL["agent-data 命名卷，挂载到 /data"]
        W["/data/workspace<br/>业务项目"]
        B["/data/bridge<br/>SQLite 与飞书绑定"]
        C["/data/claude<br/>Claude 配置与历史"]
      end
      APP --> W
      APP --> B
      APP --> C
    end
  end
  U["飞书用户"] -->|发送消息| F["飞书平台"]
  SVC -->|建立 WebSocket 长连接| F
  SVC -->|Anthropic 兼容 API| GW["模型网关"]
```

## 按版本拉取镜像

下载仓库中的 `compose.image.yaml` 和 `.env.example`，将后者复制为 `.env`。在 `.env` 中取消 `AGENTBRIDGE_IMAGE` 的注释，选择已经成功发布的版本，例如：

```dotenv
AGENTBRIDGE_IMAGE=ghcr.io/maxtanforge/agent-bridge:0.6.1
```

示例使用已发布的 `0.6.1`。部署其他版本时，以仓库 Releases 和 Packages 中发布成功的版本为准。镜像自带数据目录默认值，`compose.image.yaml` 依赖它，因此要求 0.6.0 及以后的版本；更早的镜像启动时会报配置无效。镜像使用完整版本号，Compose 要求显式设置 `AGENTBRIDGE_IMAGE`。当前构建平台为 `linux/amd64`。发布镜像经过 Cosign 无密钥签名和验签。部署前可按[镜像签名与验证](releases.md#镜像签名与验证)核对身份、版本和 digest。

从旧版本升级到 `0.4.0` 时，同时检查已有 `.env`：若希望启用新的默认交互，将 `TASK_REPLY_MODE=auto` 改为 `TASK_REPLY_MODE=stream`；保留显式 auto 或 background 就会继续使用对应模式。`TASK_BACKGROUND_NOTICE_MS=5000` 在 stream 下用于无可见回复时的反馈兜底，也决定长任务终态提醒阈值，不会取消或切断 ACP 执行。修改镜像版本和配置后执行下方的 pull/up 命令重建容器，仅 restart 不会应用新的镜像或环境配置。

```sh
docker compose -f compose.image.yaml pull
docker compose -f compose.image.yaml run --rm --no-deps agentbridge node dist/index.cjs --check
docker compose -f compose.image.yaml up -d
docker compose -f compose.image.yaml logs -f
```

升级或回滚时修改 `AGENTBRIDGE_IMAGE` 为目标版本，按上述顺序拉取镜像，检查通过后再执行 `up -d`。从源码部署切换时保持相同目录/Compose 项目名，复用原 agent-data 卷；更换目录时使用 `-p <原项目名>`。首次发布后检查 GHCR 包的访问权限：公开包可匿名拉取，私有包需先登录 GHCR，Portainer 则需配置相应 Registry 凭据，参见 [GHCR 认证说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/using-the-container-registry)。

## 从源码构建

在完整仓库目录中运行 Compose，使用当前检出的源码和 Dockerfile 构建镜像。通过 shell 环境变量或 Compose 自动读取的 `.env` 配置部署参数；不要求存在 `.env` 文件。业务项目代码由容器内的 Agent 管理。`/data` 使用单个 Docker 命名卷 agent-data，代码位于 `/data/workspace`，不需要在宿主机额外准备业务项目目录或设置 `WORKSPACE_HOST_PATH`。默认 `WORKSPACE_PROJECT=.` 使用 `/data/workspace`，可直接启动后让 Agent 创建项目。

先将 `.env.example` 复制为 `.env`，按需填写网关地址、主模型和认证变量。**Docker 部署直接使用镜像内的 `/data/workspace`，无需填写 `WORKSPACE_ROOT`。** 宿主机目录可通过单独的挂载覆盖。 使用默认工作区时，在仓库根目录运行：

```sh
docker compose up -d --build
docker compose logs -f
```

如果 Agent 需要操作已有 Git 仓库，可先将该业务仓库克隆到卷中。下例使用 `/data/workspace/my-repo`，部署环境需设置：

```dotenv
WORKSPACE_PROJECT=my-repo
```

`WORKSPACE_PROJECT` 指定的子目录必须在服务启动前存在。首次初始化执行（替换仓库 URL；新项目使用默认 `.` 时跳过 clone）：

```sh
docker compose build
docker compose run --rm --no-deps agentbridge git clone https://your-git-server/team/my-repo.git /data/workspace/my-repo
docker compose run --rm agentbridge node dist/index.cjs --check
docker compose up -d
docker compose logs -f
```

上述 `docker compose build` 构建 Bridge 服务；随后示例中的 clone 用于初始化 Agent 将要操作的业务项目，两者是不同的代码目录。更新 Bridge 源码后执行 `docker compose up -d --build`，重新构建并启动。业务项目 clone 只在首次初始化时执行。私有仓库需先配置容器可用的认证。日常通过 Agent 或 `docker compose exec -w /data/workspace/my-repo agentbridge bash` 操作代码；使用默认 `.` 时工作目录改为 `/data/workspace`。本地直接运行 Node 时，`WORKSPACE_ROOT` 仍填写本机已存在的绝对路径。Docker 部署默认使用数据卷内的 `/data/workspace`。

普通重建容器或 `docker compose down` 会保留命名卷；`docker compose down -v` 会删除包括代码在内的持久数据。卷默认跟随 Compose 项目名，部署时保持项目名稳定，避免切换到另一组空卷。备份、迁移和跨主机恢复见[目录、卷与备份](#目录卷与备份)。

直接创建容器时，把命名卷以读写模式挂载到 `/data`，按需提供模型配置，并启用 Docker 的 init 选项。镜像自带 `AGENTBRIDGE_DATA_DIR=/data`，工作区、数据库和 Claude 配置目录都由 Bridge 从它推导并在缺失时创建，不需要再设置路径变量。默认项目就是工作区根目录，只有要选择已有子项目时才填写 `WORKSPACE_PROJECT`。0.6.0 之前的镜像没有这个默认值，启动时会因缺少 `WORKSPACE_ROOT` 报配置无效，不会把数据写到别处。

## 使用宿主机已有项目目录

如果业务代码已经位于 Docker 主机的 `/srv/projects/my-repo`，在 `compose.yaml` 同目录新建 `compose.override.yaml`，将该项目挂载到容器工作区：

```yaml
services:
  agentbridge:
    volumes:
      - type: bind
        source: /srv/projects/my-repo
        target: /data/workspace
        bind:
          create_host_path: false
```

将 `source` 替换为 Docker 主机上已存在的绝对目录，并确保容器用户 UID 1000 有读写权限；这里填写的是 Docker 主机路径。`.env` 保持 `WORKSPACE_PROJECT=.`，无需设置 `WORKSPACE_ROOT`。如果挂载的是包含多个项目的父目录，再用 `WORKSPACE_PROJECT` 选择其下的项目。

在仓库目录执行以下命令，Compose 会自动合并 `compose.override.yaml`：

```sh
docker compose build
docker compose run --rm --no-deps agentbridge node dist/index.cjs --check
docker compose up -d --force-recreate
docker compose exec agentbridge printenv AGENTBRIDGE_DATA_DIR
```

最后一条命令应输出 `/data`。工作区、数据库和 Claude 配置目录都由它推导，未设置 `WORKSPACE_PROJECT` 时项目就是数据目录下的 `workspace`。`--check` 验证路径存在及启动配置，不检查写权限。

使用已发布镜像时，将上述每条 Compose 命令改为 `docker compose -f compose.image.yaml -f compose.override.yaml ...`，并将第一条命令的 `build` 改为 `pull`；显式使用 `-f` 时需要同时列出挂载覆盖文件。

启用该挂载后，项目文件直接读写宿主机目录，SQLite 和 Claude 配置仍保存在原 agent-data 卷。已有卷中的 `/data/workspace` 内容会被挂载遮住，不会自动迁移或删除；如需保留其中的项目，请先复制到宿主机目录。备份时同时保存宿主机项目和 agent-data 卷。下文目录表描述默认命名卷部署。

## Portainer

使用已发布镜像时，可以将 `compose.image.yaml` 粘贴到 Portainer Stack 的 Web editor，在 Stack 环境变量中填写 `AGENTBRIDGE_IMAGE`（完整版本镜像地址）及模型配置，再部署；无需源码构建上下文。Compose 文件按名称映射变量，Stack 环境变量的值因此进入容器；Web editor 部署没有 `.env` 文件，变量都写在 Stack 环境变量里。复用现有数据时保持原 Stack/Compose 项目名。此配置已做静态检查，Portainer 实际部署仍需在目标环境验证。

`compose.yaml` 则用于源码构建，不能仅粘贴到 Web editor；需要完整仓库上下文和 Compose build 支持。未验证 Portainer 源码构建路径或 Swarm。

首次使用可保留 `WORKSPACE_PROJECT=.`，启动后让 Agent 创建或克隆项目。若改为子目录，需提前在卷中创建该目录。部署后从日志扫码绑定飞书。修改运行环境变量后，在 Portainer 更新 Stack 并重新创建容器；CLI 镜像部署使用 `docker compose -f compose.image.yaml up -d --force-recreate`，并保留原有 override 文件参数。单纯重启不会更新配置。

## 目录、卷与备份

Docker 镜像的数据目录默认以下列方式分工。Compose 使用同一组容器路径。

| 路径 | 用途 |
|---|---|
| `/app` | Bridge 程序启动目录 |
| `/data` | 唯一的 agent-data 持久卷挂载点 |
| `/data/workspace` | agent-data 卷内的代码目录，保存 Git 元数据及项目依赖 |
| `/data/workspace/<WORKSPACE_PROJECT>` | Claude ACP 进程 cwd 和 ACP 新建/恢复会话的 cwd；项目代码、CLAUDE.md 及项目 `.claude` 配置位于这里 |
| `/home/node` | 容器内 HOME，用户为 node（UID 1000） |
| `/data/claude` | CLAUDE_CONFIG_DIR，agent-data 卷内保存 Claude 配置和历史；不当作项目 cwd |
| `/data/bridge` | agent-data 卷内保存 SQLite 和飞书扫码绑定文件 |

项目、SQLite 和 Claude 会话目录共享一个 agent-data 持久卷，分别位于 `/data/workspace`、`/data/bridge` 和 `/data/claude`，三者都由 Bridge 从 `AGENTBRIDGE_DATA_DIR` 推导，缺失时在启动阶段创建（`--check` 除外）；HOME 下其他文件（如 `.ssh`、`.gitconfig` 和包管理器缓存）目前不持久化。容器不加载宿主机 Claude 配置。重用已有卷时，Docker 继续使用卷内文件的属主和权限。启动时若无法创建或访问这些目录、绑定文件或 SQLite，日志会提供失败阶段、容器内路径和运行用户 UID。

备份时保存整个 agent-data 卷；Git 推送不包含未提交文件。迁移部署位置时，先确认旧卷名称；若原卷为 `<旧项目名>_agent-data`，所有 Compose 命令均使用 `docker compose -p <旧项目名> ...`，复用原卷。仓库复制不会迁移 Docker 卷，换宿主机时需另行备份、恢复。

## 镜像内容与构建参数

Dockerfile 分为基础工具、依赖安装、ncc 构建、生产依赖裁剪和最终运行五阶段。最终镜像包含 dist、生产 node_modules、Node/npm、pnpm 12.14.0、Bash、Git、SSH 客户端、curl、ripgrep、CA 和时区数据；不包含 Bridge 源码、TypeScript 或 ncc。pnpm 留在运行镜像供 Agent 安装和测试项目依赖。没有预装 Python/Go/编译器、浏览器或 AWS CLI，项目需要时扩展镜像。Claude 由 ACP 的 SDK 依赖启动，不额外全局安装另一个 Claude CLI。SSH 客户端已安装，但不内置 SSH 密钥或私有仓库凭证。

参考其他项目的镜像源约定，默认 npm/pnpm 使用 npmmirror、apt 使用阿里云、时区为 Asia/Shanghai。Compose 将 `NPM_REGISTRY` 同时传入 Docker 构建参数和容器运行环境，控制构建阶段及 Agent 内的 npm/pnpm；`BASE_IMAGE`、`DEBIAN_MIRROR` 只作为构建参数传入，可在 shell 或 `.env` 中覆盖。修改构建参数后执行 `docker compose up -d --build`。也可使用 `docker build --build-arg NPM_REGISTRY=https://registry.npmjs.org -t agent-bridge:local .` 单独构建。`BASE_IMAGE` 必须使用符合 `package.json` 中 `engines.node` 要求的 Debian bookworm 基底；现有自研 Node Alpine 镜像不适用于这里的 apt/glibc 配置。

## 环境注入与网关

模型、飞书凭证和其他运行参数在运行时注入；完整变量、默认值与校验规则以[配置契约](design.md#配置契约)为准。两份 Compose 文件按名称映射变量、不带默认值，取值来自 `.env`、shell 环境变量或 Portainer Stack 变量。默认值只存在于程序里：需要调整哪个变量，就在 `.env`（或 Stack 变量）里写哪一行。曾直接修改 Compose 文件里默认值的部署，请把该变量写进 `.env`。

`ANTHROPIC_BASE_URL` 选填，使用自定义网关时填写 HTTP(S) 基址，路径应止于 API 根目录。地址缺失或为空白时，Claude 使用自身配置和默认路由，可能请求 Anthropic 官方 API。网关地址、主模型、各档位模型映射及子 Agent 模型都在 `.env` 中设置；认证变量同理，Agent 所需变量再由 runtime 白名单传递。

认证按网关要求选 `ANTHROPIC_API_KEY`（x-api-key）或 `ANTHROPIC_AUTH_TOKEN`（Bearer），未用的变量留空或删除。`ANTHROPIC_MODEL` 配置主模型；需要时设置 `ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL` 和 `CLAUDE_CODE_SUBAGENT_MODEL` 为网关支持的模型 ID，避免子任务或别名回落到不可用模型。模型别名没有 Bridge 内置映射，不能假定填写主模型会同时覆盖其他模型用途。详见 [Claude 网关配置](https://code.claude.com/docs/en/llm-gateway-connect) 和 [模型配置](https://code.claude.com/docs/en/model-config)。

网关使用自签或私有 CA 证书时，在 `.env` 中设置 `NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR`：先把 CA 文件放入 agent-data 卷（或通过 override 挂载），再设置为容器内路径，空白值等同未设置。

修改运行时变量后，源码部署执行 `docker compose up -d --force-recreate`，镜像部署执行 `docker compose -f compose.image.yaml up -d --force-recreate`；使用 override 时保留相同的 `-f` 参数，Portainer 则更新 Stack。`docker compose restart` 不会重新注入环境变量。

模型配置在运行时注入。Claude 的用户、项目和本地设置也可能覆盖网关地址及模型变量。部署前核对持久卷和项目中的 Claude 设置，并在网关侧确认实际请求路由。当前仅支持 Anthropic 兼容端点；未透传 Bedrock/Vertex/Foundry 开关与云凭证。容器内 `localhost` 指容器自身，宿主机网关需使用容器可达地址。模型网关必须兼容 Anthropic Messages、流式输出和工具调用。

`--check` 校验 Bridge 配置、已有绑定文件和项目路径，通过 Adapter 调用原生 Claude CLI 的 `--version`，确认随镜像安装的 CLI 可执行。手动配置和已有绑定中的飞书 App ID 都必须是 `cli_` 后接 16 位十六进制字符。检查过程不访问网络、不注册应用或写入绑定文件。目录写权限、模型鉴权和实际模型请求需在上线验收中确认。详见[启动状态表](design.md#首次启动与绑定)。

## 上线验收

`AgentBridge started` 在飞书长连接就绪后记录；首次连接超过 30 秒或遇到不可恢复错误会启动失败。运行期间的不可恢复连接错误会记录脱敏日志并以非零退出码停机，由 Compose 重启；可恢复断线由 SDK 重连。连接就绪不代表权限和事件订阅已经生效，部署时需在默认 `TASK_REPLY_MODE=stream` 下实际验证短任务结果、工具活动、5 秒无输出状态、等待回答和长任务完成提醒，以及卡片出现后 Typing 移除。已有 `.env` 若显式指定 auto，需修改为 stream 并重建容器。

配置真实凭证后逐项验证：文本任务修改测试文件、连续对话、免审批读写执行、Typing 清理、CardKit 原生流式与关闭、缺权限时的富文本降级、长文续发和代码块渲染、取消、重复事件、容器重启后恢复。连续发两条消息后，第二条的 `adapter-open` 日志应为 `resident=true`；紧跟的第二条消息 `adapter-open` 日志应为 `live=true`。发布流水线已验证 Docker 构建、推送及签名；Linux 真实进程组清理（完整终止与会话关闭后的限时等待）和容器实际运行仍需在目标环境验收；未经此验收不能视为生产上线完成。本地测试使用模拟 ACP 子进程，并包含已安装真实 Adapter 的协议协商检查，不调用模型、不发送飞书消息。
