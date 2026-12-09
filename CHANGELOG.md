# Changelog

Release Please 根据 Conventional Commits 在发布 PR 中维护此文件，版本号与 `package.json` 同步。

首个版本为 `package.json` 中的 `0.1.0`，对应 Git 标签 `v0.1.0` 和镜像标签 `0.1.0`。以下为接入版本管理时的能力记录，正式发布条目由 Release Please 在发布 PR 中生成。

## [0.6.1](https://github.com/maxtanforge/agent-bridge/compare/v0.6.0...v0.6.1) (2026-12-09)


### Bug Fixes

* **docker:** make managed-settings readable for the node user ([2e2726f](https://github.com/maxtanforge/agent-bridge/commit/2e2726fdc23040279b0bec10c8f8360af287055f))
* **docker:** make managed-settings readable for the node user ([74fc2a7](https://github.com/maxtanforge/agent-bridge/commit/74fc2a7c066b1018372bdcb9f2d0c1578ab6bd5d))

## [0.6.0](https://github.com/maxtanforge/agent-bridge/compare/v0.5.5...v0.6.0) (2026-12-09)


### Features

* accept PDF attachments as embedded resources ([4d31b05](https://github.com/maxtanforge/agent-bridge/commit/4d31b05a9941f0fe48b6cde82b6a1e8c3ca31af4))
* approve Claude plans in chat during plan mode ([0d42d4b](https://github.com/maxtanforge/agent-bridge/commit/0d42d4b2a990ac3f7d8e0f206f6c5e3ff06f5fc5))
* bound the queue per session ([82a01e5](https://github.com/maxtanforge/agent-bridge/commit/82a01e5f25d4b39891ff711410903a482eca0c80))
* exit through onFatal when the Feishu connection stays down ([cf73ae9](https://github.com/maxtanforge/agent-bridge/commit/cf73ae9f1de72e3b587c289a45c901c1e9c70046))
* list and stop background tasks individually ([2f23ce4](https://github.com/maxtanforge/agent-bridge/commit/2f23ce486d897764d8412eace23e746746958e0a))
* number /sessions and resolve /resume by sequence or prefix ([9c67382](https://github.com/maxtanforge/agent-bridge/commit/9c673825e0da2c37046c09a96900a53a14c7fb0f))
* persist per-task usage with /usage fallback and admin /stats ([1a5e2da](https://github.com/maxtanforge/agent-bridge/commit/1a5e2da1945df6729e692af82bdd1d29f7451409))
* preheat the ACP adapter at startup ([0e425db](https://github.com/maxtanforge/agent-bridge/commit/0e425dbf6615905a351d82a3f9ab4d55834522af))
* quote the last progress snapshot in restart interruption notices ([88fadf8](https://github.com/maxtanforge/agent-bridge/commit/88fadf80126af26b954f19ab2354735ef4741e4b))
* richer status, notices, failure recovery hints and timeout notices ([352ceb8](https://github.com/maxtanforge/agent-bridge/commit/352ceb81417d670490a8318b6b8b51d2f5ce2084))
* send workspace files back to the chat with /file ([2813499](https://github.com/maxtanforge/agent-bridge/commit/28134997fd7e9f83c2ac2e3426f9e086f0b41b36))
* surface structured Claude failures, notices and transcript-aware restore ([6228ae5](https://github.com/maxtanforge/agent-bridge/commit/6228ae51a5fed4b513f00aebc8c0d0a58e89ddad))
* sweep retention on a schedule, not only at startup ([0466ede](https://github.com/maxtanforge/agent-bridge/commit/0466ede090181721796604bf84d185ea03f26b18))
* task history with short ids and retry ([a79aa63](https://github.com/maxtanforge/agent-bridge/commit/a79aa6355766094b7bbe017f40e028b0627f0ef3))
* validate model and effort preferences and surface the reason ([ea2a98c](https://github.com/maxtanforge/agent-bridge/commit/ea2a98c5ef1c3243e8c54e10179f47249dd56db4))


### Bug Fixes

* **deps:** pin lockfile tarball URLs to registry.npmjs.org ([6c34267](https://github.com/maxtanforge/agent-bridge/commit/6c342671f54b8b5a556f64b3affb8c7b38d4eb39))
* raise the native CLI version probe budget to 30 seconds ([1586209](https://github.com/maxtanforge/agent-bridge/commit/15862097ef21a172fe6ccca68bae9da505024555))
* review pass on timeout tombstones, resume scope and shutdown ([ada597f](https://github.com/maxtanforge/agent-bridge/commit/ada597fcb4868acd950b72e9699106e38974e72a))
* settle silent background tasks, stale card status and expired session bindings ([566117a](https://github.com/maxtanforge/agent-bridge/commit/566117ab6e7d33237fa9a03ea05a6cd5307cd498))

## [0.5.5](https://github.com/maxtanforge/agent-bridge/compare/v0.5.4...v0.5.5) (2026-12-03)


### Bug Fixes

* default container storage and workspace to the data volume ([e4c5128](https://github.com/maxtanforge/agent-bridge/commit/e4c51285e740a999a464b02858bdf1b162b56c21))

## [0.5.4](https://github.com/maxtanforge/agent-bridge/compare/v0.5.3...v0.5.4) (2026-12-03)


### Bug Fixes

* harden standalone Docker startup and Feishu onboarding ([3079fa8](https://github.com/maxtanforge/agent-bridge/commit/3079fa892b777c1fc16db56f9b4d2fe08e693795))
* harden standalone Docker startup and Feishu onboarding ([8495f2f](https://github.com/maxtanforge/agent-bridge/commit/8495f2f2319bcb89c5d8c91e518fff71d29c18a8))

## [0.5.3](https://github.com/maxtanforge/agent-bridge/compare/v0.5.2...v0.5.3) (2026-11-30)


### Bug Fixes

* disable Claude attribution in Docker images ([d882309](https://github.com/maxtanforge/agent-bridge/commit/d8823097b7413f76a0c4a09887451a97ca02550a))
* handle Feishu path answers and retry card cleanup ([cac78a3](https://github.com/maxtanforge/agent-bridge/commit/cac78a3f128c0f8eaa603fff1e8111ee50a29097))
* harden background tasks, recovery and releases ([168c0d1](https://github.com/maxtanforge/agent-bridge/commit/168c0d1193acdbbddbe93aa24b1b276037981a53))

## [0.5.2](https://github.com/maxtanforge/agent-bridge/compare/v0.5.1...v0.5.2) (2026-11-19)


### Bug Fixes

* wait for Claude background tasks before completing replies ([08b46ea](https://github.com/maxtanforge/agent-bridge/commit/08b46ea06b4f18076b33e71eb52dd722450bba97))
* wait for Claude background tasks before completing replies ([a652745](https://github.com/maxtanforge/agent-bridge/commit/a65274584af1fe1a782512522550d34fa636815c))

## [0.5.1](https://github.com/maxtanforge/agent-bridge/compare/v0.5.0...v0.5.1) (2026-11-18)


### Bug Fixes

* prevent Feishu streaming replies from repainting ([9903077](https://github.com/maxtanforge/agent-bridge/commit/9903077a87ee8241b0601fbcf088f6785fcc418b))

## [0.5.0](https://github.com/maxtanforge/agent-bridge/compare/v0.4.0...v0.5.0) (2026-11-17)


### Features

* support conversational ACP input and preserve session context ([b216af0](https://github.com/maxtanforge/agent-bridge/commit/b216af0983722701f918ff00f7e095af0e008b25))


### Bug Fixes

* retry task feedback and preserve active tool state ([25f2b08](https://github.com/maxtanforge/agent-bridge/commit/25f2b08ecefc310d36c71c4dafebc2356bdf9f3a))

## [0.4.0](https://github.com/maxtanforge/agent-bridge/compare/v0.3.0...v0.4.0) (2026-11-16)


### Features

* stream ACP task activity with adaptive feedback ([a4b37ea](https://github.com/maxtanforge/agent-bridge/commit/a4b37ea94348c05b0076898fc82a270fe8b34c85))

## [0.3.0](https://github.com/MaxTanForge/agent-bridge/compare/v0.2.0...v0.3.0) (2026-11-13)


### Features

* improve ACP task results and session history ([6b978a8](https://github.com/MaxTanForge/agent-bridge/commit/6b978a8a1b0ac3eef41d006f4ba080ec1c4cb486))


### Bug Fixes

* recover from bridge failures and preserve reply order ([3804926](https://github.com/MaxTanForge/agent-bridge/commit/38049268d7694fe828c763b8d9dea638acf24b6f))

## [0.2.0](https://github.com/MaxTan330/agent-bridge/compare/v0.1.0...v0.2.0) (2026-11-12)


### Features

* improve task scheduling, result recovery and deployment configuration ([e045f80](https://github.com/MaxTan330/agent-bridge/commit/e045f808220f48d9810d07a401c76a8cadfb67d8))

## 0.1.0 (2026-11-12)


### Features

* add queued Claude tasks and signed versioned releases ([f54aa17](https://github.com/MaxTan330/agent-bridge/commit/f54aa172382e18401c1308a80a21b0a738829db5))


### Bug Fixes

* **ci:** upgrade release-please to Node 24 action runtime ([8caa1af](https://github.com/MaxTan330/agent-bridge/commit/8caa1af6e34d40cf44bac5ba83d10145f0a98056))

## [初始开发记录]

### Features

- 飞书扫码绑定机器人，通过 Claude ACP 执行固定工作区中的开发任务。
- 支持流式回复、会话恢复、任务状态查询、取消和执行时限配置。
- 工作区繁忙时自动按序排队，支持查看队列、取消指定等待项或清空本人队列；停止或重启后中断等待项且不自动重放。
- 默认短任务直接回复，执行超过 5 秒后通知后台处理；支持配置为 10 秒、始终回执或流式回复。
- 会话默认闲置 4 小时后换新，全局空闲时回收 Adapter 进程；保留历史结果，支持旧数据库活动时间字段升级。
- 管理命令独立于任务队列处理，队列满时仍可查询和取消；修复取消最后一个等待项时可能遗漏空闲回收的问题。
- 拆分原生能力控制、事件投影、用户问题与附件处理模块；接入原生命令列表、工具/计划/用量、任务引导和带编号的交互回答。
- 增加本人历史恢复、计划模式、模型与思考强度偏好，以及可选 MCP/执行轮数/预算配置。
- 支持有界图片与 UTF-8 文本附件输入，仅在鉴权通过且任务执行时下载；首次注册申请消息资源读取所需权限。
- 默认设置 includeCoAuthoredBy=false，并关闭提交、PR 和会话链接 attribution，保留 Git 作者身份。
- 支持源码构建 Docker 镜像，持久化项目、SQLite、飞书绑定及 Claude 配置。
- 增加 Release Please 发布 PR、GitHub Release 和按 package 版本发布 GHCR 镜像的工作流。
- 发布镜像按 digest 使用 Cosign/OIDC 签名并验证，绑定 package 版本和源码提交；运行时版本、启动日志及 `--version` 统一读取 package。
- 增加 `compose.image.yaml`，使用明确的版本镜像进行部署、升级和回滚。

### Fixes

- 修正任务终态判断：执行或输出达到限制、模型拒绝及未知结束原因不再误报完成；保存部分输出和原因，完成进程清理后继续队列。

### Documentation

- 区分本地 Node 的 `WORKSPACE_ROOT` 与 Docker 容器内固定工作区，避免示例配置误导。
- 补充宿主机项目目录挂载、Portainer 镜像部署及版本发布流程。
