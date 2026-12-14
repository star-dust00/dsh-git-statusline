# dsh-git-statusline

DSH Web / Desktop 的轻量 Git 状态栏。要求 **DSH `>=0.3.0-rc.1 <0.4.0`**，使用宿主 React 19，无构建步骤，无额外运行依赖安装。

只显示**项目名、当前分支、简单的领先/落后提交数**，不提供 diff 或仓库管理面板：

```text
frontend: main ↑2 · backend: develop ↓1
```

## 单仓库与前后端子仓库

- 会话目录本身位于 Git 仓库内：显示所属仓库，支持从仓库的子目录启动会话。
- 会话目录本身不属于 Git 仓库：自动在内部发现前端、后端等独立仓库，分别显示。
- 支持 `.git` 目录，以及 Git worktree 使用的 `.git` 文件。
- 尚无提交的仓库仍显示初始分支；分离 HEAD 显示短提交号与 `(HEAD)`。
- 无 upstream 不显示 `↑` / `↓`，悬停说明原因；不会用 `✓` 冒充已推送或工作区干净。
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

- `↑2`：HEAD 相对本地 upstream 引用领先 2 个提交。
- `↓1`：HEAD 相对本地 upstream 引用落后 1 个提交。
- 不自动 `fetch`，不推送，不拉取；远端有新提交但本地尚未 fetch 时，计数可能尚未反映远端实际状态。
- 不再执行 `git status` 或 `git diff`，不统计新增/删除行数或扫描未跟踪文件。

## 显示位置

设置 → **Git 状态栏**：

| 位置 | DSH 插槽 |
| --- | --- |
| 侧边栏底部（默认） | `sidebar.footer.action` |
| 会话顶部 | `conversation.session.header.actions` |
| 输入框上方 | `conversation.input.dock` |
| 输入框下方 | `conversation.composer.dock` |
| 不显示 | 不注册状态组件、不轮询 |

设置沿用浏览器 `localStorage` 键 `dsh-git-statusline:config`，旧版位置偏好保留；切换后立即生效。侧边栏收起时显示一个分支符号，悬停可看全部项目。空间不足时省略文本，悬停仍提供全部仓库、路径与上游信息。支持中英文界面文案。

## 性能与扫描边界

- 查询只读，Git 命令有超时和 64 KiB 输出上限，Windows 不弹控制台窗口。
- 最多向下发现 **3 层、200 个目录、20 个仓库**；达到扫描边界时显示 `…` 并提示可能还有其他仓库。
- 不进入隐藏目录、`node_modules`、`dist`、`build`、`target`、`vendor`，不跟随目录符号链接或 Windows junction。
- 发现一个仓库后不继续扫描其内部，避免把子模块误当作独立前后端项目。
- 仓库发现缓存 2 秒，最多缓存 50 个会话目录。同目录的并发请求共享查询；分支和领先/落后每次请求重新读取。
- 页面可见时每 5 秒刷新，重新聚焦或恢复可见立即刷新；切会话、关闭状态栏或卸载插件时中止请求、清理计时器，不允许旧请求覆盖新会话。

## DSH 0.3 适配与安全

- `engines.dsh` 明确声明兼容版本，由 DSH 官方兼容性闸门校验，不使用版本豁免。
- Client 只从模块表读取共享 React，使用 DSH Slot 标准 `useSessions` selector 和 `sessionId`，不访问 `uiSession.current` 等私有字段。
- Host 使用 `workingDirectory.get(session)` 获取已提交的会话目录，跟随 DSH 的工作目录变化。
- HTTP 路由声明 `auth: required`，仅向宿主认证的 owner 开放；分享读者不访问仓库信息。
- 请求只接受 `sessionId`，不接受客户端传入的任意 `cwd`；未活动会话不会回退到宿主进程目录。
- 本版仅查询**本地执行主机**的 Git。会话选择 SSH 等远程执行主机时明确提示不可用，不错误读取同名本地路径。

## 安装

源码是已经可运行的 JavaScript，不需要 `pnpm install` 或构建。

从本地检出安装到 Desktop profile：

```powershell
dsh plugin --profile desktop add E:\Work_Dev\dsh-git-statusline
```

或从此仓库发布的 tag 安装：

```powershell
dsh plugin --profile desktop add github:star-dust00/dsh-git-statusline#v0.3.0
```

> tag 命令需等待维护者实际发布 `v0.3.0`；本地开发分支本身不是已发布版本。Web profile 将 `desktop` 替换为 `web`。按 CLI 返回的提示重启宿主、刷新原有页面。

## 测试

```powershell
node --test
```

覆盖真实临时 Git 仓库的前后端发现、不同分支、worktree、尚无提交、分离 HEAD、领先/落后、上游缺失、扫描边界、缓存与并发；还覆盖 Host 认证/目录边界和 Client 卸载/切会话竞态。

`test/compat.test.js` 在提供 `DSH_INSTALL_DIR` 时调用已安装 DSH 的 `evaluatePluginCompatibility`，同时确认每个 `dsh.client.inject` 模块真实存在。Desktop ASAR 使用 `DSH_NODE_EXECUTABLE`（DSH 注入的 Electron 运行时），不解包宿主或安装新软件。未提供安装位置时只跳过该项，其他静态契约和功能测试仍执行，不把跳过当作兼容成功。

## 升级说明

0.3.0 是面向 DSH 0.3 的重构：保留显示位置、分支和 `↑` / `↓`；增加外层无 Git 的多项目支持；移除改动行数与工作区干净标记。旧版 `getGitStatus` 和解析函数不再导出，Git 模块提供 `getProjectBranches(cwd)`。
