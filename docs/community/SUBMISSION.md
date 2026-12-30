# 社区收录交付与待办

依据：[awesome-dsh-plugin 贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)。收录是维护者审阅结果，不等于 CI 通过或已经提交。

## 已准备

- 独立包 `dsh-git-statusline-plus`、DSH 0.4.0-rc.2 适配、运行时代码和测试。
- 原 MIT 作者署名及 GitHub fork 关系保留，主说明列出真实功能增量。
- 中英文插件元数据、原创 SVG 图标及社区可用 PNG 位图。
- 仓库自带 `screenshots.json`，引用真实组件的示例数据预览；不冒充完整应用验收。
- `star-dust00__dsh-git-statusline.yml` 为当前真实仓库地址的投稿草稿；`PR_BODY.md` 为评审说明草稿。

## 顺序与闸门

1. 在隔离的目标 DSH profile 验收最终安装包，按 `../VALIDATION.md` 记录结果。不得对当前 0.3 宿主申请版本豁免来冒充验证。
2. 使用已登录、有仓库管理权限的 GitHub 会话，将仓库改名为 `dsh-git-statusline-plus`（推荐），设置 `dsh-plugin` topic，并启用 Issues。若保留现名，安装仍然有效，投稿必须继续使用真实仓库名。
3. 改名成功后，更新包的 repository/homepage/bugs 与 README 安装地址，执行 `node scripts/create-catalog-entry.mjs star-dust00/dsh-git-statusline-plus`；删除被取代的旧名称投稿草稿，并同步 `PR_BODY.md` 中路径。不能在仓库改名前把实际链接改成 404。
4. 将已验收功能分支合并 main，打 `v0.5.0` 标签，发布 GitHub Release，上传最终 tgz 与 SHA-256 校验和；回读标签、Release 和下载内容确认一致。软件本地版本号不是 Release 已存在的凭据。
5. Fork 目录仓库，在新分支只新增 `data/plugins/<实际所有者>__<实际仓库名>.yml`。不要修改其生成 README，不要修改 `pinzza` 上游条目，也不要新增中央 screenshots 配置。
6. 如填写 `tarball`，使用已验证可下载的固定标签 URL；不要把带版本文件名挂到 `latest/download/`。本插件能从源码安装，未发 npm 不影响收录，未上传资产时可不填 tarball。
7. 创建 PR，说明 fork 来源及真实增量。等待 CI 和人工评审；收到修改要求就在同一分支修改并留一条说明，不用重开 PR。

## 权限边界

本会话只核实了当前工作区对 GitHub 的本地 HTTPS Git 授权；它不是自动拥有 REST 写入、仓库改名、Fork、Release 或 PR 创建权限的证明。已检查的自动化浏览器 GitHub 会话处于未登录状态。未读取或导出 token，也不要求把 token 粘贴进聊天。

可用入口：

- [当前仓库设置](https://github.com/star-dust00/dsh-git-statusline/settings)
- [GitHub Release 创建页](https://github.com/star-dust00/dsh-git-statusline/releases/new)
- [目录仓库 Fork 页面](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/fork)
- [目录新 PR 页面](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/compare)

在仓库管理会话和目标应用验收就绪前，代码、安装包与投稿材料只能称为已准备，不能称为已发布或已申请收录。
