# 发布记录与流程

## 已发布

| 版本 | 状态 | 说明 |
|---|---|---|
| `0.0.0-stage` | npm 占位 | npm staged publishing 在首次发布审核期自动创建的占位版本 |
| `0.1.0` | **已废弃** | `package.json` / `cordis.patch.yml` 含 UTF-8 BOM，DSH 安装校验报 `Unexpected token '﻿'` |
| `0.1.1` | 已提交（staged 审核） | 修掉 BOM，但 `client.js` 仍用旧包名 `@local/…` 注册表单槽位，配置表单不会出现 |
| `0.1.2` | 已发布 | 包名、客户端模块 id、`plugins.row.config` 槽位键统一为 `dsh-read-image-plus` |
| `0.1.3` | 已发布 | 预算截断明确报错并自动提额重试；`vqaMaxTokens` 默认值提到 4096 |
| `0.1.4` | 待发布 | 纯文本会话 + 已配 VQA 路由时，不带 `prompt` 的调用改为提示模型带 `prompt` 重试，不再被自身模型能力直接否掉 |

## 发布命令

本机 npm 账号开启了 **security key（WebAuthn）2FA**，且 npm 对「绕过 2FA 的 token」限制直接发布，
所以**每次发布都必须在真实终端里交互完成**（非 TTY 环境拿不到授权链接，npm 会把它脱敏成 `***`）：

```powershell
cd E:\dsh插件源码\dsh-read-image-plus
npm publish --userconfig="$env:TEMP\dsh-npmrc-publish" --registry=https://registry.npmjs.org/
```

需要自动化发布时，把账号 2FA 改为 **“Authorization only”**（登录仍要 security key），
token 发布即不再要求一次性验证。

新包/新版本的首次发布可能进入 **staged publishing 审核**：registry 先出现 `0.0.0-stage` 占位，
审核通过后目标版本才可见。审核期间 `plugin_manager install_bundle` 只能拿到占位版。

## 发布前检查

```powershell
node --check index.js
node --check client.js
node --check vendor/schemastery.mjs
npm test
npm pack --dry-run --registry=https://registry.npmjs.org/
```

`npm pack` 清单必须包含 `index.js`、`client.js`、`vendor/`、`cordis.patch.yml`、`locale/`、
`docs/`、`icon.svg`，且**不含 `node_modules`**——schemastery 垫片因此放在 `vendor/`。

用 PowerShell 改 `package.json` 时不要用 `Set-Content -Encoding utf8`（Windows PowerShell 会写 BOM，
导致 DSH 安装校验失败），改用文本编辑器或 `[System.IO.File]::WriteAllText($path, $text, [System.Text.UTF8Encoding]::new($false))`。

## 安装与自检

```text
plugin_manager install_bundle dsh-read-image-plus  registry=https://registry.npmjs.org/
```

安装后确认：`Config.listConfigs` 里该行 `status: "schema"`；工具列表的 `read_image` 是 `sources` + `prompt`；
设置页该行有配置入口（需要页面刷新，客户端模块按包名注册）。

## 上游兼容 issue（待提交）

仓库 `github.com/Yu-tao-Li/dsh-read-image-view`，版本 0.5.1。两条诉求：

1. **图片卡片的判定不要绑定 `file_path`**。当前 `lib/read-image-core.mjs:73` 与打包副本 `lib/client.js:84`：

   ```js
   const args = parsedImageCall(block);
   if (typeof args?.file_path !== "string" || args.file_path.trim() === "") return null;
   ```

   工具名已在 `parsedImageCall()` 里锁死为 `read_image`，图片 part 也已逐字段校验，这一行只是再确认
   「这是一次图片读取」。替换型插件把入参改成 `sources: string[]` 后就被挡在卡片之外
   （例：`dsh-read-image-plus`）。建议放宽为「工具名 + 结果含合规 image part」，不绑定参数名。

2. **一次调用返回多张图时按 `references` 全量出图**。`imageAttachments()` 已收集全部 image part，
   但 `imageCardModel()` 只取 `references[0]`，其余靠多次调用的分组合并。

附带信息：本插件的 `read_image` 在每个 Agent 作用域遮蔽内置同名工具；图片块仍由基础渲染器正常显示，
仅缺少该插件的整图预览 / 多图切换 / 缩放。
