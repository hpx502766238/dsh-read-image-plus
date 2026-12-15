# 增强读图

替换内置的 `read_image`：一次读取多张图片，除本地路径外还接受 http(s) URL，并且可以在不把图片放进上下文的前提下，就图片内容作答。

## 用法

`read_image` 有一个必填参数和一个可选参数：

| 参数 | 类型 | 行为 |
|---|---|---|
| `sources` | `string[]` | PNG/JPEG/WebP/GIF 图片的本地路径或 `http(s)` URL，按给出顺序读取。相对路径以会话工作目录为基准；本地文件可以不写扩展名——格式一律按文件字节签名判定，扩展名写错也不会把 JPEG 当 PNG 存。 |
| `prompt` | `string?` | 针对这些图片的问题。 |

- **不传 `prompt`**：图片存入附件库，返回一段文本信封加一个图片块，调用方模型因此能看到图片。前提是调用方模型声明图片输入；纯文本会话不会收到图片块，见下一条。
- **传 `prompt`**：图片先入库，然后由一次独立的单次模型调用同时接收问题和全部图片，只返回文字答案；这次调用不会向会话里放入任何图片块。

```
read_image({ sources: ["https://example.com/chart.png", "D:/shots/ui.png"], prompt: "这两张图有哪些差异？" })
```

### PTC / `run_code` 模式

DSH 0.3.0-rc.2 的 `dsh-tool-registry-ptc/src/ptc.ts` 对 `name === 'read_image'` 走专门的单图分支：恰好一个图片块才返回程序 `Image`，否则抛出 `Image-producing tools must return exactly one image`。因此增强版的多图（>1）和 prompt（0 张图）都不能直接沿用这个名字；`ts-types.ts` 同样把它的 TypeScript 返回类型固定为 `Image`。上游这里已留有「让图片工具自行声明程序结果适配」的 FIXME。

插件在每个 Agent 作用域里同时注册 `read_image_plus`，不改宿主文件。这个名称走宿主通用的 `substituteProgramImages()`：别名返回值的 `images` 每项额外携带 `{ type: 'image', attachment }`，并且与最终渲染出的每个图片块一一对应，宿主据此把它们替换成程序里的 `Image`。prompt 结果没有图片块，走普通 `PtcInspectableValue`，`inspect()` 直接显示文字答案。

```ts
const result = await tools.read_image_plus({
  sources: ["D:/shots/a.png", "D:/shots/b.png"],
  // 需要 VQA 时再加：prompt: "这两张图有什么差异？",
})
inspect(result)
```

原 `read_image` 在 PTC 中仍接受单图、无 prompt 的调用；多图或带 prompt 时，插件通过 `ToolExecution.parent` 识别 PTC 子调用，在任何能力探测、文件读取、附件写入或 VQA 调用之前返回改调 `read_image_plus` 的指引。纯文本会话的「带 prompt 重试」提示在 PTC 中也会点名这个别名。非 PTC 的 `read_image` 参数、返回值与渲染保持原样。

## 配置

在设置里改该行的配置（插件 → 已安装 → 增强读图 → 该行的配置入口），或改本 bundle 的 `cordis.patch.yml`。两条路径都需要插件重新加载后生效；在设置里保存会自行重启该行，不必重启应用。

表单由 `client.js` 提供，它把 `plugins.row.config` 注册在键 `dsh-read-image-plus#read-image-plus` 上。DSH 没有通用的 schema 驱动表单渲染器，所以没有客户端注册的行根本不会出现配置入口。表单通过 `/api/read-image-plus/config` 读写配置，落盘走 `configEditor` 服务。

该路由注册在宿主的 Connection 服务上（`connection.fetch.register`），因此和 `/api` 下的其他路由一样先经过宿主的浏览器会话准入：只有持有本部署会话的页面能读写这一行的配置和 provider 目录。插件不再自己判断 `Origin`，也不用自己解析请求体——未通过准入的请求在到达处理器之前就被宿主拒绝。写出的数值还会按 schema 的上限校验（如 `maxImages` 1–64、`vqaMaxTokens` ≤ 131072），避免表单存下 `apply()` 会拒绝的值。

`vqaProvider` 与 `vqaModel` 是选择器而非文本框：表单向宿主的 `llm` 服务要 `listProviders()` 与 `listModels(provider)`，直接把这份实时目录作为选项。两个列表都只保留声明了图片输入的路由，因为 VQA 调用必须发送图片。没有任何图片模型的路由仍会以灰显项出现，把「缺失」讲清楚而不是隐藏；已注册但没列出模型、或已不在本机注册的 provider，其 model 退化为手填输入框，保证这对值还能编辑。目录读取失败时退化为两个文本框。

provider 与 model 都留空表示沿用调用方 Agent 自己的路由。这两个字段按「成对」校验（宿主的 `Config` schema 拒绝只有 provider 没有 model），所以表单的保存要么一起清空，要么拦下写入并给出提示。表单里的第二组选择器（`vqaFallbackProvider` / `vqaFallbackModel`）与第一组同源、同样只列声明图片输入的路由，默认留空即不启用备选，校验规则相同。

目录在宿主侧缓存一分钟，刚添加的 provider 可能需要点一次「重新读取」才会出现。

`Config` schema 通过 `vendor/schemastery.mjs` 解析——一个解析垫片：先按裸包名 `@deepseek-ai/schemastery` 导入（正常安装到 profile 的 `node_modules` 时靠 Node 逐级向上查找即可命中）；失败则按路径去找宿主在活动 profile 或 Desktop 应用档案里安装的那份并转导出（`link:` 链接安装时走这条）。宿主用 `Symbol.for('schemastery')` 作为 schema 元数据的键，所以第二个模块实例照样被识别为 schema。垫片放在 `vendor/` 而不是 `node_modules/` 里，因为 npm 从不发布 `node_modules`。若两处都找不到，插件照常加载，只是不渲染表单、继续用文件里的配置。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxImages` | `8` | 单次调用接受的来源数量上限。 |
| `maxUrlBytes` | `20971520` | 远程响应字节上限（20 MiB）；响应体按流读取，超额即中止。本地读取走附件库自身的限制。 |
| `fetchTimeoutMs` | `30000` | 单个 URL 的抓取超时。 |
| `vqaProvider` / `vqaModel` | 未设置 | prompt 调用使用的路由。要么都填，要么都不填；不填即沿用调用方 Agent 的当前路由。 |
| `vqaFallbackProvider` / `vqaFallbackModel` | 未设置 | 可选的备选路由。只在主路由（未配 VQA 时即会话模型）声明不能收图、或会话路由解析不出来时接管 prompt 读图；要么都填，要么都不填，都留空即关闭。 |
| `vqaMaxTokens` | `4096` | prompt 回答的输出预算，**包含模型思考消耗的 token**。推理型模型会先输出 reasoning 再写正文，预算太小会在正文开始前就被截断；此时插件自动把预算翻倍重试一次（上限 8192），仍无正文才报错。 |
| `vqaSystem` | 内置一句话 | prompt 调用的 system 提示词。 |

路由检查分两种：

- **传了 `prompt`**：使用的是 VQA 路由（配置优先，否则沿用调用方路由）。没配 VQA 时，调用方路由必须声明图片输入；配了 VQA 时以配置为准——模型目录可能滞后于提供商实际能力（手填的 id、自定义网关），插件不再用它否掉用户明确选定的路由，只在调用真的失败时把「该路由未声明图片输入」写进错误里。
- **没传 `prompt`**：调用方路由声明了图片输入就走附图模式。**没有**时，如果配了 VQA 路由或备选路由，调用以一条可执行的拒绝结束，让模型带上 `prompt` 重来（见下节）；两者都没配才报「换模型或配 VQA」的错误。

配置了 `vqaFallbackProvider` / `vqaFallbackModel` 时，prompt 读图的候选顺序是：**配好的主路由 → 否则调用方会话路由 → 再否则备选路由**。接管只发生在一种情况：候选是「隐式」的会话路由（用户没配主 VQA 路由），而模型目录说它不接受图片输入；会话路由根本解析不出来时也交给备选。用户显式配好的主路由始终被信任，备选不会顶掉它——目录可能滞后，把用户的明确选择换掉比让调用自己报错更糟。调用阶段的失败（限流、网络、内容拒绝）**不会**触发换路，错误照原样抛出，不被第二次尝试掩盖。

### 备选路由：日常用会话模型，不能收图时自动接管

「设置里把 VQA 路由写死成视觉模型」有个日常代价：会话本身也能看图时，图被送到另一条路由去答，凭据、限流、费用都不在原路由上。反过来完全不配，纯文本会话就永远读不了图。

`vqaFallbackProvider` / `vqaFallbackModel` 就是这两者之间的第三种选择：主 VQA provider/model 留空（沿用会话路由），备选填视觉模型。于是

- 会话模型声明了图片输入：照常附图，一次模型调用都不多发；
- 会话模型是纯文本：带 `prompt` 的读图自动交给备选路由，答案里带上 `<answeredBy>provider/model (fallback route)</answeredBy>`，让会话模型知道图不是它自己看的；
- 不带 `prompt`：仍然是「带上 prompt 重试」的拒绝（见下节），只是这条提示现在会点名备选路由。

备选这对字段和主路由一样按「成对」校验：`Config` schema、`resolveConfig()` 与设置路由的写入三处都会拦下只有一半的组合；表单里留空即关闭，不需要额外开关。

### 纯文本会话：提示重试，而不是悄悄回退

旧版本只在「传 `prompt`」时才考虑 VQA 路由，不传 `prompt` 的调用一律要求调用方模型自己声明图片输入。于是「会话是纯文本模型 + 手动配好视觉模型」这种配置下，模型一调 `read_image` 就报 `model "…" does not declare image input`，配置明明在却用不上。

现在这条路径不再静默换路：插件把同一句话变成可执行的指令——点名会话模型、点名将要作答的 VQA 路由，并要求模型带上 `prompt` 重新调用。

```
cannot read images without a prompt: model "GLM-5.3" does not declare image input, so image
blocks would never reach you. Call read_image again with the same sources plus a "prompt"
describing what you need from the image(s); litellm/Qwen3.8-27B answers it in a separate call
and only that text answer enters the conversation
```

这样问什么由模型自己决定，插件不替它猜；也不会出现「没人要的一段泛泛描述」被塞进上下文。重试后走的就是 prompt 路径，图片由 VQA 路由接收，会话里只有文字答案。拒绝发生在读文件之前，不占附件库、不花模型调用。

### 为什么之前会报「模型没有返回文本」

客户端只累积 `text-delta` 与 `text` 块，而推理型路由会先产出 `reasoning-delta`。当 `finish` 是 `max-tokens` 且思考已吃满预算时，正文一个字都没有，旧版本于是报 `the model returned no text`——真实原因是**预算截断**，不是模型拒答。现在这种情况会明确报告截断与已消耗的思考量，并先自动提额重试。另一个已知细节：部分路由（如自定义的 `deepseek-account`）根本不采纳请求里的 `maxTokens`，在那类路由上该字段无论设多少都不起作用。

## 替换是如何做到的

插件在每个 Agent 作用域内注册 `read_image` 与 PTC 兼容的 `read_image_plus`，从而只对该 Agent 遮蔽内置定义；内置那一行仍然启用，其他定义不受影响。它在启用时挂到所有存活的 Agent 上，也挂到之后创建的每一个 Agent（含子 Agent）。两个注册都随插件一起释放，所以禁用插件后，正在运行的会话也会恢复内置工具。它不修改任何 preset。

## 已验证的行为

对着实际运行的 Desktop 宿主验证过：

- 带 `prompt` 的 URL 来源：只回文字答案，无图片块。
- 不带 `prompt` 的两个来源：每个来源一段信封加一个图片块，在会话里正常渲染。
- 纯文本会话 + 已配 VQA 路由：不带 `prompt` 的调用返回「带 `prompt` 重试」的拒绝；带 `prompt` 重试后由 VQA 路由作答，会话里没有图片块。
- 无扩展名的本地附件路径：按文件签名识别并作答。
- 两个混合来源加 `prompt`：一次调用，作答模型看到两张图。
- `HTTP 404`：按状态码拒绝。
- HTML 响应体：以「不是受支持的图片」拒绝，并指出 content type。

备选路由（`vqaFallbackProvider` / `vqaFallbackModel`）的行为目前由 `test/execute.test.mjs` 的端到端用例在假宿主上覆盖：不能收图的会话路由被换成备选、显式配好的主路由不被换掉、不带 `prompt` 时仍提示重试、会话路由解析不出来时交给备选，以及成对校验在两处入口都被拦下。

PTC 兼容由同一测试文件覆盖：多图/prompt 的原名重定向发生在任何读取之前、别名的每个值引用都与最终图片块一致、prompt 只渲染文本、原名返回值保持不变。另将 Desktop 0.3.0-rc.2 自带的 `program-images.ts` 原样复制到工作区后实际执行，确认两个图片引用都被替换成两个程序 `Image`；完整 PTC 会话的端到端表现仍需在新版本中复核。

## 限制

- 远程 URL 以匿名身份抓取：不会转发会话的 cookie、`Authorization` 头或代理凭据。
- 任何 `http(s)` 主机都会去抓，包括环回与内网地址；工具不对目标做分类判断，只把它指向你有权访问的主机。
- 「作答」还是「附图」是每次调用各自决定的；纯文本会话里不带 `prompt` 的调用会被拒绝并要求带 `prompt` 重试，插件不会替你选一个问题。
- 任一来源失败会让整次调用失败，之前已入库的图片会留在附件库里但无人引用。
- PTC 多图/prompt 必须使用 `read_image_plus`；这是为了绕开宿主对 `read_image` 名称的单图硬编码，不是另一套路由或另一套配置。通用适配会把 `result.images` 的每项整体替换成程序 `Image`，因此应直接 `inspect`，不要再从该项读取原始记录的 `source` / `mediaType` / `bytes` / `attachment`。程序图片仍要求宿主能把附件映射到程序文件系统的可读路径，`fs-ssh` 等没有该映射的组合会按宿主规则拒绝。
- 在代码已加载的情况下禁用插件，会让存活 Agent 恢复内置 `read_image`；宿主重启后就只剩内置工具被注册。
