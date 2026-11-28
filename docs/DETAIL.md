# 增强读图

替换内置的 `read_image`：一次读取多张图片，除本地路径外还接受 http(s) URL，并且可以在不把图片放进上下文的前提下，就图片内容作答。

## 用法

`read_image` 有一个必填参数和一个可选参数：

| 参数 | 类型 | 行为 |
|---|---|---|
| `sources` | `string[]` | PNG/JPEG/WebP/GIF 图片的本地路径或 `http(s)` URL，按给出顺序读取。相对路径以会话工作目录为基准；本地文件可以不写扩展名，按字节内容识别格式。 |
| `prompt` | `string?` | 针对这些图片的问题。 |

- **不传 `prompt`**：对每个来源，行为与内置工具一致——图片存入附件库，返回一段文本信封加一个图片块，调用方模型因此能看到图片。
- **传 `prompt`**：图片先入库，然后由一次独立的单次模型调用同时接收问题和全部图片，只返回文字答案；这次调用不会向会话里放入任何图片块。

```
read_image({ sources: ["https://example.com/chart.png", "D:/shots/ui.png"], prompt: "这两张图有哪些差异？" })
```

## 配置

在设置里改该行的配置（插件 → 已安装 → 增强读图 → 该行的配置入口），或改本 bundle 的 `cordis.patch.yml`。两条路径都需要插件重新加载后生效；在设置里保存会自行重启该行，不必重启应用。

表单由 `client.js` 提供，它把 `plugins.row.config` 注册在键 `dsh-read-image-plus#read-image-plus` 上。DSH 没有通用的 schema 驱动表单渲染器，所以没有客户端注册的行根本不会出现配置入口。表单通过宿主路由 `api/read-image-plus/config` 读写配置，落盘走 `configEditor` 服务；该路由对页面同源会话之外的客户端返回 401，因此只有页面会访问它。

`vqaProvider` 与 `vqaModel` 是选择器而非文本框：表单向宿主的 `llm` 服务要 `listProviders()` 与 `listModels(provider)`，直接把这份实时目录作为选项。两个列表都只保留声明了图片输入的路由，因为 VQA 调用必须发送图片。没有任何图片模型的路由仍会以灰显项出现，把「缺失」讲清楚而不是隐藏；已注册但没列出模型、或已不在本机注册的 provider，其 model 退化为手填输入框，保证这对值还能编辑。目录读取失败时退化为两个文本框。

provider 与 model 都留空表示沿用调用方 Agent 自己的路由。这两个字段按「成对」校验（宿主的 `Config` schema 拒绝只有 provider 没有 model），所以表单的保存要么一起清空，要么拦下写入并给出提示。

目录在宿主侧缓存一分钟，刚添加的 provider 可能需要点一次「重新读取」才会出现。

`Config` schema 通过 `vendor/schemastery.mjs` 解析——一个解析垫片：先按裸包名 `@deepseek-ai/schemastery` 导入（正常安装到 profile 的 `node_modules` 时靠 Node 逐级向上查找即可命中）；失败则按路径去找宿主在活动 profile 或 Desktop 应用档案里安装的那份并转导出（`link:` 链接安装时走这条）。宿主用 `Symbol.for('schemastery')` 作为 schema 元数据的键，所以第二个模块实例照样被识别为 schema。垫片放在 `vendor/` 而不是 `node_modules/` 里，因为 npm 从不发布 `node_modules`。若两处都找不到，插件照常加载，只是不渲染表单、继续用文件里的配置。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxImages` | `8` | 单次调用接受的来源数量上限。 |
| `maxUrlBytes` | `20971520` | 远程响应字节上限（20 MiB）；响应体按流读取，超额即中止。本地读取走附件库自身的限制。 |
| `fetchTimeoutMs` | `30000` | 单个 URL 的抓取超时。 |
| `vqaProvider` / `vqaModel` | 未设置 | prompt 调用使用的路由。要么都填，要么都不填；不填即沿用调用方 Agent 的当前路由。 |
| `vqaMaxTokens` | `4096` | prompt 回答的输出预算，**包含模型思考消耗的 token**。推理型模型会先输出 reasoning 再写正文，预算太小会在正文开始前就被截断；此时插件自动把预算翻倍重试一次（上限 8192），仍无正文才报错。 |
| `vqaSystem` | 内置一句话 | prompt 调用的 system 提示词。 |

`prompt` 使用的路由必须声明图片输入；不传 `prompt` 时，要求的是调用方 Agent 自己的路由。不满足条件会直接报错，而不是让运行时把图片换成一串文本占位符。

### 为什么之前会报「模型没有返回文本」

客户端只累积 `text-delta` 与 `text` 块，而推理型路由会先产出 `reasoning-delta`。当 `finish` 是 `max-tokens` 且思考已吃满预算时，正文一个字都没有，旧版本于是报 `the model returned no text`——真实原因是**预算截断**，不是模型拒答。现在这种情况会明确报告截断与已消耗的思考量，并先自动提额重试。另一个已知细节：部分路由（如自定义的 `deepseek-account`）根本不采纳请求里的 `maxTokens`，在那类路由上该字段无论设多少都不起作用。

## 替换是如何做到的

插件在每个 Agent 作用域内注册 `read_image`，从而只对该 Agent 遮蔽内置定义；内置那一行仍然启用，其他定义不受影响。它在启用时挂到所有存活的 Agent 上，也挂到之后创建的每一个 Agent（含子 Agent）。每个遮蔽随插件一起释放，所以禁用插件后，正在运行的会话也会恢复内置工具。它不修改任何 preset。

## 已验证的行为

对着实际运行的 Desktop 宿主验证过：

- 带 `prompt` 的 URL 来源：只回文字答案，无图片块。
- 不带 `prompt` 的两个来源：每个来源一段信封加一个图片块，在会话里正常渲染。
- 无扩展名的本地附件路径：按文件签名识别并作答。
- 两个混合来源加 `prompt`：一次调用，作答模型看到两张图。
- `HTTP 404`：按状态码拒绝。
- HTML 响应体：以「不是受支持的图片」拒绝，并指出 content type。

## 限制

- 远程 URL 以匿名身份抓取：不会转发会话的 cookie、`Authorization` 头或代理凭据。
- 任何 `http(s)` 主机都会去抓，包括环回与内网地址；工具不对目标做分类判断，只把它指向你有权访问的主机。
- 「作答」还是「附图」是每次调用各自决定的；从不传 `prompt` 的会话会一直收到图片块。
- 任一来源失败会让整次调用失败，之前已入库的图片会留在附件库里但无人引用。
- 在代码已加载的情况下禁用插件，会让存活 Agent 恢复内置 `read_image`；宿主重启后就只剩内置工具被注册。
