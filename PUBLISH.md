# 发布记录与流程

## 与 GitHub 仓库的关联

npm 包页面上的仓库链接来自 `package.json` 的 `repository` / `bugs` / `homepage`，这三项已指向 `github.com/hpx502766238/dsh-read-image-plus`；README 顶部还有 npm 版本、下载量、许可证与 GitHub 星标徽章。

更强的一层关联是 **npm trusted publishing（OIDC）**：在 npmjs.com 把包绑定到本仓库的 Actions 工作流后，CI 用一次性 OIDC 令牌发布，不再需要长期 token，也不再需要 WebAuthn 交互；每次发布都会自动附带 provenance 证明，npm 页面显示 “Built and signed on GitHub Actions”，版本来源可核验。

一次性配置（需要你的 npm 账号 2FA，只能你在网页上点）：

1. 打开 `https://www.npmjs.com/package/dsh-read-image-plus/settings` → **Trusted Publisher** → **GitHub Actions**。
2. 填：Organization/user `hpx502766238`，Repository `dsh-read-image-plus`，Workflow filename `publish.yml`，Environment 留空。
3. **Allowed actions 里必须勾上 `npm publish`**（还要发 dist-tag 就一并勾 dist-tag 管理）。2026-09-03 之后新建的 trusted publisher 默认**只允许 `npm stage publish`**，此时 `npm publish` 会被 registry 以 `403 … OIDC permission denied for this action` 拒绝——OIDC 交换本身是成功的（日志里 `POST /-/npm/v1/oidc/token/exchange/package/dsh-read-image-plus 201`），只是换来的令牌没有直接发布的权限。这一条 0.1.5 首次走 CI 时实际踩到了。
4. 保存。此后工作流文件只认 `.github/workflows/publish.yml`，改名就要回到这里同步。

> 若 Allowed actions 里没有 `npm publish` 选项（账号仍处 staged publishing 流程），就把工作流的发布命令改成 `npm stage publish`，再到 npm 网页上人工批准该 staged 版本。CI 仍可全自动跑到「待批准」为止。

之后发布：

```powershell
# 1. 改 package.json 的 version 并提交
git commit -am "chore: 0.1.5"
# 2. 打与 version 完全一致的 tag 并推送，工作流自动测试 + 发布
git tag v0.1.5
git push origin main --tags
```

工作流先跑 `npm test`，再校验 tag 与 `package.json` 的 `version` 一致，最后 `npm publish`。版本号或 tag 对不上会直接失败，不会发出错版本。

注意：**已经存在于 registry 的版本号不能再发一次**。`v0.1.4` 那次工作流失败就是这个原因——0.1.4 先由终端手动发布（registry 时间 08:31Z，与本地产物字节一致），两分钟后的 tag 构建再发同版本号，`npm publish` 两秒内以 403 拒绝。看到 `Publish` 步骤秒失败先查 `npm view dsh-read-image-plus versions`，别急着怀疑 trusted publisher 配置。

`v0.1.5` 那次失败是另一回事：测试与 tag 校验都通过，`Publish` 步骤先成功用 OIDC 换到令牌、签好 provenance，PUT 时才被拒（`OIDC permission denied for this action`）——原因是 trusted publisher 的 allowed actions 只放了 stage publish，见上文第 3 条。勾上 `npm publish` 之后把 tag 重新指到同一提交再推一次，run 46623628829 全绿，registry 里 `0.1.5` 的 `_npmUser` 是 `GitHub Actions`（`npm-oidc-no-reply@github.com`）、带 slsa provenance，`dist.shasum` 与 CI 日志里的 `6c8cbfcf…` 一致，`latest` 已指向 0.1.5。

## 诊断 CI 失败（无法读取 Actions 日志时）

本机没有 `gh`，GitHub 的 job logs REST 接口对匿名请求返回 403，所以工作流失败时可以用一个临时手段把日志取出来：在 `Publish` 步骤里 `tee` 一份输出，失败时把它提交到 `ci-publish-log` 分支，然后用 `https://raw.githubusercontent.com/hpx502766238/dsh-read-image-plus/ci-publish-log/ci-publish.log` 直接读。读完删分支：

```powershell
git push origin --delete ci-publish-log
```

0.1.5 的根因就是这样定位的（那次还顺带把 `--loglevel verbose` 打开，才看到 OIDC 交换 201 与 PUT 403 的分界）。

### 判断「成功但其实没发出去」

`Publish` 步骤几秒内就绿了、`npm view <pkg>@<version>` 却 404，这不是延迟，而是版本进了 **staged publishing 的待审队列**：staged 版本不出现在公开 packument 里，CI 仍然拿到退出码 0。0.1.6 就是这样——run 46792212405 的 job 全部通过、registry 里 `latest` 还停在 0.1.5，批准后才出现。所以发布后必须核对两条事实，而不是只看 job 结论：

```powershell
npm view dsh-read-image-plus@0.1.6 version gitHead dist.attestations.provenance.predicateType --json
npm view dsh-read-image-plus dist-tags --json
```

`gitHead` 应当等于这次打的 tag 指向的 commit。

0.1.7 就是直接发布出去的一例：CI 结束（run 47777628186，耗时 24 秒）后 `npm view …@0.1.7` 立刻可见，`latest` 已指向 0.1.7，`gitHead` 与 tag 提交 `34138a5` 一致，`dist.attestations.provenance` 为 slsa v1。可见要不要人工批准并不固定，**每次都以 registry 的事实为准**，不要凭「上次是 staged」推断。

## 已发布

| 版本 | 状态 | 说明 |
|---|---|---|
| `0.0.0-stage` | npm 占位 | npm staged publishing 在首次发布审核期自动创建的占位版本 |
| `0.1.0` | **已废弃** | `package.json` / `cordis.patch.yml` 含 UTF-8 BOM，DSH 安装校验报 `Unexpected token '﻿'` |
| `0.1.1` | 已提交（staged 审核） | 修掉 BOM，但 `client.js` 仍用旧包名 `@local/…` 注册表单槽位，配置表单不会出现 |
| `0.1.2` | 已发布 | 包名、客户端模块 id、`plugins.row.config` 槽位键统一为 `dsh-read-image-plus` |
| `0.1.3` | 已发布 | 预算截断明确报错并自动提额重试；`vqaMaxTokens` 默认值提到 4096 |
| `0.1.4` | 已发布（终端手动，无 provenance） | 纯文本会话 + 已配 VQA 路由时，不带 `prompt` 的调用改为提示模型带 `prompt` 重试，不再被自身模型能力直接否掉 |
| `0.1.5` | 已发布（GitHub Actions + provenance，run 46623628829） | 代码审计修正：图片格式改按字节签名判定、超大文件前置拒绝、`finish` 缺字段不再抛 `TypeError`、`requestHeader` 异常降级、配置写入加同源校验。首个全自动发布，`dist.attestations.provenance` 为 slsa v1 |
| `0.1.6` | 已发布（GitHub Actions + provenance，run 46792212405） | 第二轮审计：设置路由改挂 `connection.fetch.register`，由宿主 `/api` 会话准入鉴权（原 exact 路由会绕过 `connection.admit`，同网段客户端也能改配置）；`Config` 加上下限、表单按同一上限校验；能力探测带上 `exec.signal`；已取消的调用不再发起下载；Agent 销毁时释放 per-agent effect；保存成功的提示不再被重新读取覆盖；到达提额上限时不再谎报「已提额」；`docs/DETAIL.md` 的 401 说法改为真实的会话准入 |
| `0.1.7` | 已发布（GitHub Actions + provenance，run 47777628186） | 新增可选的备选 VQA 路由 `vqaFallbackProvider` / `vqaFallbackModel`：主 VQA 路由留空时日常仍走会话模型，会话模型不声明图片输入才自动交给备选；显式配置的主路由不被目录否掉，运行期失败也不换路；不带 `prompt` 仍提示重试并点名实际作答路由；结果带 `fallbackUsed` 并在渲染里标注 `(fallback route)`；成对校验覆盖 schema、`resolveConfig()` 与设置路由，表单加第二组只列图片模型的选择器 |
| `0.1.8` | 已发布（GitHub Actions + provenance，run 49451750148；staged 人工批准后可见） | PTC 兼容：新增 `read_image_plus`，通过宿主通用 `{ type: 'image', attachment }` 值适配支持多图与 prompt；原 `read_image` 的原生行为与返回值不变，PTC 中对原名传多图/prompt 会在读取前提示改调别名；42 条测试通过，宿主真实通用适配器副本验证两图均转换为程序 `Image`。批准后 registry 已核验：`latest` 指向 0.1.8，`gitHead` 为 tag 提交 `f3b95ce`，provenance 为 slsa v1 |

## 发布命令

本机 npm 账号开启了 **security key（WebAuthn）2FA**，且 npm 对「绕过 2FA 的 token」限制直接发布，
所以**每次发布都必须在真实终端里交互完成**（非 TTY 环境拿不到授权链接，npm 会把它脱敏成 `***`）。
配好上面的 trusted publishing 之后，本地手动发布只是备用手段：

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
