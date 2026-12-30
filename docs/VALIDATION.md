# 0.5.0 验证记录

验证日期：2026-12-30。目标 tag 为 `deepseek-ai/deepseek-harness@dsh-v0.4.0-rc.2`，commit `29eacede0b60be1d4943f53ab40854d55a207ffd`。

## 已验证

| 项目 | 结果与边界 |
| --- | --- |
| 全量功能与契约回归 | 140 项，139 PASS、0 FAIL、1 SKIP；包含真实临时 Git 仓库、本地 HTTP fetch、安全与生命周期测试 |
| 官方版本闸门模拟矩阵 | 拒绝 0.3、rc.1 和 0.5，接收 rc.2 及 0.4 stable；这是传入版本参数的模拟，不是目标启动 |
| 真实目标模块集成 | Cordis 4.3.0、Loader 1.3.0、Connection 0.4.0-rc.2 发布包，实际 Client.call → HTTP → Connection bridge → 生产 Host → 临时 Git 仓库 PASS |
| 目标模块安全行为 | 目录注入、额外字段、非 owner、远程执行主机拒绝 PASS |
| Gateway 共存 | 内置 `/api` interceptor 与插件独立通道同时存在，卸载仅移除本插件通道，重挂载 PASS |
| 插槽参数 | rc.2 的标准 props 和 owner props 是扁平交集，保持 `props.wide`、`props.close`、`props.useSessions`；未误改为 `props.owner` |
| 组件预览 | 真实生产 Client 配合目标发布版 React/ReactDOM，在浏览器中渲染菜单与设置，示例数据；不是整应用 E2E |

目标小包仅下载并解包到项目忽略的隔离目录，使用 registry SHA-512 integrity 校验。未安装新 DSH、未执行安装期脚本、未修改当前 profile。目标测试使用现有 Electron 的 Node 24.22.3；普通功能测试也可使用现有 Node 26.15.0。

## 必须如实保留的边界

- 当前正在使用的 DSH 为 `0.3.0-rc.5`。真实目标 CLI 版本与所有注入模块的检查明确 SKIP，不能将回归测试全绿误报成目标全量验收。
- 隔离集成中，sessions、workingDirectory 和 WebServer 注册表为最小 Service fixture；其余所述核心模块与生产 Host 代码为真实代码。未启动完整目标 DSH。
- Desktop 路由目前只有静态核对：目标 `apps/desktop/src/main.ts:879-895` 将非静态应用路径交给 `forwardWebRequest`，`web-document.ts` 保留路径、方法、请求体、signal 并带 Host 私有 cookie。未做运行中 Desktop E2E。
- 未验收用户内网凭据、代理、证书与 SSH 信任组合；未验收原版与增强版同时启用。
- 英中元数据与图标路径、图片解码、打包内容可静态核验；目标插件管理器中实际显示仍需目标环境目视确认。

## 可复跑命令

```bash
npm test

# 先准备经过完整性校验的目标发布包，目录下为 node_modules；不要求升级当前宿主。
DSH_TARGET_PACKAGES_DIR=/absolute/isolated-target node scripts/verify-target-connection.mjs

# 在真实目标 CLI 安装目录进行强制检查，缺环境或版本不符必须失败。
DSH_COMPAT_INSTALL_DIR=/absolute/target-cli DSH_REQUIRE_TARGET=1 node --test test/compat.test.js

# 可选：真实 Client 组件预览。只监听环回，资源白名单，不替换现有 DSH GUI。
DSH_TARGET_PACKAGES_DIR=/absolute/isolated-target node scripts/render-preview.mjs --serve
```

隔离目标模块最低需要：`@deepseek-ai/cordis@4.3.0`、`@deepseek-ai/cordis-plugin-loader@1.3.0`、`@deepseek-ai/dsh-client-connection@0.4.0-rc.2` 及它们对应的依赖。脚本只读取既有目录，不自行下载或安装。组件预览还需要 `@deepseek-ai/dsh-client-ui-react@0.4.0-rc.2` 的完整发布文件。

## 发布前目标环境清单

1. 在隔离、已备份的 DSH 0.4.0-rc.2 profile 安装最终 tgz，检查 Loader 没有版本闸门或缺少注入服务错误。
2. 分别打开 Web 与 Desktop、本地单仓库与多仓库；检查五种位置、菜单、轮换、目录切换与会话切换。
3. 检查深浅色、侧栏收起、长仓库/分支名、大计数，以及窄屏设置页。
4. 检查中英文插件标题、说明、图标，确认没有元数据诊断或意外回退。
5. 确认 HTTP 取消不授权，手动刷新去重，诊断错误脱敏，停用/启用不留重复插槽或路由。

## 官方证据

- [Connection RPC 与通道注册](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/client/connection/src/rpc-host.ts)
- [Desktop 应用协议代理](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/apps/desktop/src/main.ts)
- [Desktop 请求转发](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/apps/desktop/src/web-document.ts)
- [扁平插槽 props](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/client/ui-slots/src/client/index.ts)
