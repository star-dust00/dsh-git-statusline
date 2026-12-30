# dsh-git-statusline-plus

DSH Web / Desktop 的轻量 **Git 状态栏增强版**。0.5.0 以 **DSH `0.4.0-rc.2`** 为适配基线，声明范围为 `>=0.4.0-rc.2 <0.5.0-0`，使用宿主共享 React 19。源码为可直接运行的 JavaScript，无构建或安装期脚本。

本项目 fork 自 [pinzza/dsh-git-statusline](https://github.com/pinzza/dsh-git-statusline)，保留原 MIT 许可和作者署名；增强版独立维护，不代表上游发布。与上游的差异、升级步骤及验收边界见下文。**版本声明不代表整个范围都经过实机测试。**

## 与上游的区别

| 方向 | 增强版 |
| --- | --- |
| 多仓库 | 支持外层目录无 Git 时发现前后端子仓库，以及多仓库下拉与定时轮换 |
| 改动统计 | 会话打开、对话结束时刷新已跟踪文件改动，状态轮询不反复扫描未跟踪文件 |
| 上游刷新 | 低频定向 fetch，写独立专用 refs；不改普通 upstream 引用，不执行 pull/push |
| 安全与诊断 | owner 限制、Host 决定目录、HTTP 精确目标确认、凭据隔离与内存脱敏错误 |
| 新版通信 | 独立 Connection RPC 通道，避免与内置 Gateway 的 `/api` interceptor 冲突 |

这些差异描述增强版自身行为，不表示上游缺乏维护或通过了安全审计。

## 功能预览

![增强版多仓库菜单与设置组件预览，使用示例仓库数据，不是完整 DSH 验收截图](assets/component-preview.png)

预览来自生产 Client 与目标发布版 React/ReactDOM；示例数据仅用于展示，不代表真实远端状态。

显示**项目名、当前分支、已跟踪文件改动行数、领先/落后提交数**，不提供 diff 面板或仓库管理面板：

```text
frontend: main (+16,-2) ↑2 · backend: develop ✓
```

- `(+16,-2)`：已跟踪文件（含已暂存与未暂存）的新增/删除行数，不含未跟踪文件。
- `↑2` / `↓1`：相对上游待推送 / 待拉取的提交数。
- `✓`：有 upstream、领先落后都为 0，且改动数据已刷新、已跟踪文件无改动。无 upstream、比较失败或数据未刷新时不显示 `✓`，不会冒充"已推送/干净"。

改动行数较慢（需要遍历工作树），只在**会话首次打开**与**每次对话结束**时查询（通过 DSH 的 `api-session/added` 与 `api-session/status` 事件）；每 5 秒的轮询只读取缓存，不重复跑 `git diff` 或 `git status`，因此不扫描未跟踪文件。

查询去重与优先级：
- 进入工作区时：若同一仓库已有在途查询则直接复用，没有则发起一轮新查询；
- 多个会话/工作区共享同一仓库：按仓库路径去重，同时只有一次查询在跑；
- 对话结束的查询优先级更高：若在途期间到达，当前查询完成后补查一次，保证最终值反映对话结束时的状态；较早发起的查询后完成也不会覆盖较新的结果；
- 查询失败后 30 秒冷却，避免反复重试慢速 `git diff`。

## 单仓库与前后端子仓库

- 会话目录本身位于 Git 仓库内：显示所属仓库，支持从仓库的子目录启动会话。
- 会话目录本身不属于 Git 仓库：自动在内部发现前端、后端等独立仓库，分别显示。
- 支持 `.git` 目录，以及 Git worktree 使用的 `.git` 文件。
- 尚无提交的仓库仍显示初始分支；分离 HEAD 显示短提交号与 `(HEAD)`。
- 无 upstream 不显示 `↑` / `↓`，悬停说明原因；`✓` 仅在严格条件满足时显示，不冒充已推送或工作区干净。
- 本地已知 upstream 的比较失败时不显示虚假的计数，悬停提示暂不可用。

例如将会话工作目录选为 `project`：

```text
project/                 # 外层无需 git init
├─ frontend/.git/        # main
└─ backend/.git/         # develop
```

状态栏显示 `frontend: main · backend: develop`。不存在 Git 仓库时隐藏状态栏，不要求用户给外层创建仓库。

## 领先与落后

原有简洁的 `↑2` / `↓1` 保留，**每个仓库单独计算**：

- `↑2`：HEAD 相对上游领先 2 个提交；`↓1`：HEAD 相对上游落后 1 个提交。
- 初次先显示已有的本地比较结果；后台定向 fetch 完成后改用刷新后的上游计算。悬停注明计数来源和最近成功时间。
- 支持低频自动 fetch，不执行 pull、merge、rebase 或 push。fetch 只下载 Git 对象、写入 `refs/dsh-git-statusline-plus/*` 专用引用，不改普通 upstream 引用、HEAD、工作树、暂存区和 FETCH_HEAD。
- 远端强推按实际历史重新比较；远端分支删除或刷新失败时保留上次成功结果并加 `!`，悬停注明旧值。尚无完整历史、浅克隆或比较失败显示 `↕?`，不把未知计数当成 0。
- 改动行数用 `git diff --numstat`（已暂存 + 未暂存）统计，只在会话开始/结束时查询；不执行 `git status`，不扫描未跟踪文件。

## HTTP、HTTPS、SSH 与凭据

- HTTPS 优先，保留证书验证。匿名公共仓库不需要凭据插件；私有仓库使用已有的系统 Git credential helper。
- Git Forge 是可选增强。已启用时通过 DSH 的可信 shell 环境元数据绑定原始会话工作区，复用其 HTTPS helper；不直接读取 token 或 secret 文件。
- 内网 HTTP 是正式支持场景，但必须在设置页对显示的完整目标明确确认明文认证风险。许可绑定当前仓库、工作区、URL 与分支目标；目标变化后重新确认，不自动降级 HTTPS。
- HTTP/SSH 不伪装为 HTTPS 向 Forge 获取凭据。本次 Git 进程恢复系统助手；GCM 的 `allowUnsafeRemotes` 仅对已允许的精确 HTTP URL 生效，不修改全局配置。现有系统助手没有可用账号时仍会失败，不能自动复制 Forge 中的 token。
- Forge 生成配置通常包含原系统 Git 配置的 include：支持单个显式全局文件或系统默认 XDG/HOME 双文件恢复。无法安全恢复时明确提示配置错误，不静默换身份。
- SSH 支持常见 `git@host:path`、`ssh://user@host:port/path`，使用系统 OpenSSH 与既有密钥、代理和 SSH 配置。保留 OpenSSH 自定义密钥参数；禁止交互、自动信任未知主机。PuTTY/plink 或未知包装器目前明确提示不支持，不悄悄换成其他身份。
- 后台不会弹出登录界面；请先通过 IDE/系统工具配置凭据或解锁 ssh-agent。凭据缺失、权限不足、证书过期、代理或 SSH 信任问题会显示简短失败标记。
- 不设置 `sslVerify=false`，不跟随 HTTP 重定向，不允许 URL 内嵌用户名/密码、执行型 remote helper、file/ext/git 协议。Git URL 重写改变传输协议时明确拒绝；本版不自动修正用户的 `insteadOf` 配置。

## 设置页与最近错误

除原位置设置外，提供每项目的协议、凭据方式、最近成功时间、下次刷新时间，以及“立即刷新”“清空错误”和 HTTP 允许/撤销按钮。

**多仓库自动轮换**：当检测到 ≥2 个仓库时，底栏每行按设定间隔在各仓库间轮换，默认开启、间隔 5 秒。可在设置页关闭轮换或调整间隔（按秒，范围 **2–60 秒**，超出自动钳制；非法值回退到 5 秒）。下拉菜单展开或页面不可见时暂停轮换，单仓库时固定显示。轮换只改变当前显示哪一个仓库，不影响 Git 查询、缓存和排序。

最近 **5 条**错误仅保存在 Host 内存，按最新优先展示，重复错误合并次数；脱敏并截断，不展示完整原始 stderr。具体错误不写文件、localStorage、会话日志、控制台或遥测；使用有界管道，不使用落盘 spill。

HTTP 许可也只存在 Host 内存，重启/卸载后需重新确认。浏览器仅保存显示位置与轮换偏好（开/关、间隔秒数），不保存许可、凭据或错误。清空错误不启动 fetch；打开设置页查看诊断也不自动 fetch，但“立即刷新”会显式触发。

## 显示位置

设置 → **Git 状态栏增强版**：

| 位置 | DSH 插槽 |
| --- | --- |
| 侧边栏底部（默认） | `sidebar.footer.action` |
| 会话顶部 | `conversation.session.header.actions` |
| 输入框上方 | `conversation.input.dock` |
| 输入框下方 | `conversation.composer.dock` |
| 不显示 | 不注册状态组件、不轮询 |

设置保存到浏览器 `localStorage` 键 `dsh-git-statusline-plus:config`。新键不存在时，一次性读取并归一化复制旧键 `dsh-git-statusline:config`，不修改或删除旧键；新键已存在（即使损坏）时不回退旧偏好。侧边栏收起时显示一个分支符号，悬停可看全部项目。空间不足时省略文本，悬停仍提供全部仓库、路径与上游信息。支持中英文界面文案。

## 性能与扫描边界

- 本地查询只读，网络 fetch 会下载对象和写入插件专用引用；所有命令有 64 KiB 输出上限，Windows 不弹控制台窗口。
- 最多向下发现 **3 层、200 个目录、20 个仓库**；达到扫描边界时显示 `…` 并提示可能还有其他仓库。
- 不进入隐藏目录、`node_modules`、`dist`、`build`、`target`、`vendor`，不跟随目录符号链接或 Windows junction。
- 发现一个仓库后不继续扫描其内部，避免把子模块误当作独立前后端项目。
- 仓库发现缓存 2 秒，最多缓存 50 个会话目录。同目录的并发请求共享查询；分支和领先/落后每次请求重新读取。
- 页面可见时每 5 秒读取本地状态；自动网络刷新约每 5 分钟（少量错峰），手动刷新最短 30 秒。全插件最多一个网络任务，同工作区同目标去重。
- 普通失败按 5/10/20/30 分钟退避；认证、证书及 SSH 信任失败不早于 30 分钟自动重试。凭据配置解析最多 10 秒，网络 Git 最多 30 秒，卸载中止并等待进程结束。
- 切会话或关闭状态栏清理浏览器计时/请求，不再产生新的自动刷新请求；已有的后台任务受超时限制。卸载清理后台任务、许可与错误，旧结果不能覆盖新会话。
- 不获取 tags、不递归子模块、不 prune、不运行自动维护；禁止部分克隆隐式 lazy fetch，缺少完整历史时保持未知。

## DSH 0.4 适配与安全

- `engines.dsh` 明确声明兼容版本，由 DSH 官方兼容性闸门校验，不使用版本豁免。
- Client 只从模块表读取共享 React，使用 DSH Slot 标准 `useSessions` selector 和 `sessionId`，不访问 `uiSession.current` 等私有字段。
- Host 使用 `workingDirectory.get(session)` 获取已提交的会话目录，跟随 DSH 的工作目录变化。
- 使用宿主 Connection 已认证的独立 RPC 通道 `/git-statusline-plus`，五个端点均再次限制 owner；分享读者不访问仓库信息。Client 不直接依赖页面同源 HTTP 地址，不占用内置 `/api` interceptor。
- 请求只接受 `sessionId` 和特定操作需要的目标标识/允许状态，不接受客户端传入的任意 `cwd`、URL、凭据或 Git 参数；未活动会话不会回退到宿主进程目录。状态栏接口不暴露具体错误，仅设置页诊断接口提供脱敏错误。
- 本版仅查询**本地执行主机**的 Git。会话选择 SSH 等远程执行主机时明确提示不可用，不错误读取同名本地路径。

## 安装

源码是已经可运行的 JavaScript，不需要 `pnpm install` 或构建。

从本地检出安装到 Desktop profile（把 `<仓库本地路径>` 换成你克隆此仓库的实际目录）：

```powershell
dsh plugin --profile desktop add <仓库本地路径>
```

或从此仓库发布的 tag 安装：

```powershell
dsh plugin --profile desktop add github:star-dust00/dsh-git-statusline#v0.5.0
```

> 此命令针对已发布的 `v0.5.0` 标签；标签发布前使用本地检出安装，不要把开发分支视为已发布版本。GitHub 仓库地址与 npm 包名可以不同，安装后的包名是 `dsh-git-statusline-plus`。

> 推荐用 tag 安装已发布版本；本地检出安装适用于开发调试。Web profile 将 `desktop` 替换为 `web`。按 CLI 返回的提示重启宿主、刷新原有页面。

## 测试

```powershell
npm test
```

覆盖真实临时 Git 仓库的前后端发现、worktree、分支与领先/落后，Host RPC 认证和 Client 生命周期；覆盖凭据插件有无、系统配置恢复、HTTP 精确授权、SSH 参数、超时退避、跨工作区隔离、最近错误脱敏与不落盘，以及新旧配置迁移和独立命名空间。

`test/http-fetch.test.js` 在临时本地 HTTP 服务器上通过系统 Git 实际下载未知提交，验证准确计数且普通引用/HEAD/工作树不变；其他安全与认证失败通过虚构数据和 DI 验证，不访问用户内网仓库或真实凭据。SSH 参数测试不是对实际内网 SSH 服务器的连接验收。

`test/compat.test.js` 将静态检查、官方闸门的模拟版本矩阵和真实目标检查分开。`DSH_COMPAT_INSTALL_DIR` 可指定隔离的目标 CLI 目录（优先于 `DSH_INSTALL_DIR`）；`DSH_COMPAT_NODE_EXECUTABLE` 可指定运行时。只有实际 CLI 版本为 `0.4.0-rc.2` 才检查目标闸门与全部注入模块；旧宿主明确跳过，不冒充目标成功。设置 `DSH_REQUIRE_TARGET=1` 后，缺少目标环境或版本不符会失败，适合发布验收。

更多验收证据与尚未覆盖的部分见 [验证记录](docs/VALIDATION.md)。目标模块检查或隔离 Connection 测试都不能代替完整 Web/Desktop 目视验收。

## 升级说明

### 0.5.0：独立增强版与 DSH 0.4

- 包名从 `dsh-git-statusline` 改为 `dsh-git-statusline-plus`；模块、Loader、Slot、locale、动画和 RPC 均使用独立命名空间。
- 改用 DSH Connection RPC，版本下限为 `0.4.0-rc.2`，Cordis peer 为 `~4.3.0`。
- 保留既有布局与轮换配置，按上述规则只读迁移旧偏好；HTTP 许可仍不迁移，需重新明确确认。
- fetch 改写新专用 refs，不删除旧版引用、不改普通远程跟踪引用。
- **不要同时启用原版和增强版**：虽然标识已隔离，共存网络行为与交互尚未单独验收。
- 切换前先停用旧版，再安装增强版；卸载增强版使用 `dsh plugin --profile desktop remove dsh-git-statusline-plus`。卸载不会删除旧设置或 Git refs。
- 旧版 DSH 0.3 用户继续使用原发布 `v0.4.6`，不要请求宿主版本豁免来强装 0.5.0。

详见 [迁移说明](docs/MIGRATION.md)。

0.3.0 是面向 DSH 0.3 的重构：保留显示位置、分支和 `↑` / `↓`；增加外层无 Git 的多项目、低频定向 fetch、HTTP/SSH 兼容和内存最近错误；移除 diff 行数与工作区干净标记。旧版 `getGitStatus` 和解析函数不再导出，Git 模块提供 `getProjectBranches(cwd)`。

当前开发分支不等于已发布版本。真实 DSH 界面、用户内网凭据和完整 Desktop 外壳行为需按验证记录逐项验收，不把 mock 测试或静态源码核对当作实机成功。
