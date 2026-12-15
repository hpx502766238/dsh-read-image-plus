# dsh-read-image-plus · 增强读图

[![npm](https://img.shields.io/npm/v/dsh-read-image-plus)](https://www.npmjs.com/package/dsh-read-image-plus)
[![downloads](https://img.shields.io/npm/dm/dsh-read-image-plus)](https://www.npmjs.com/package/dsh-read-image-plus)
[![license](https://img.shields.io/npm/l/dsh-read-image-plus)](LICENSE)
[![GitHub](https://img.shields.io/github/stars/hpx502766238/dsh-read-image-plus?logo=github)](https://github.com/hpx502766238/dsh-read-image-plus)

替换 DSH 内置的 `read_image`：一次读取**多张**图片，支持本地路径与 `http(s)` 在线图片；传入 `prompt` 时改用一次独立模型调用做 VQA，**只把文字答案带进上下文**，不附加图片块。

## 安装

```bash
# 在 DSH 里安装（发布后）
#   插件 → 安装 → dsh-read-image-plus
```

或从本地目录安装：

```bash
pnpm add link:C:/path/to/dsh-plugins/read-image-plus
```

安装后在 **插件 → 已安装** 里启用；它会在每个 Agent 作用域内遮蔽内置 `read_image`，内置那一行不必关闭。

## 用法

| 参数 | 类型 | 说明 |
|---|---|---|
| `sources` | `string[]` | PNG/JPEG/WebP/GIF 的本地路径或 `http(s)` URL。相对路径按会话工作目录解析；本地文件可无扩展名，按字节识别。 |
| `prompt` | `string?` | 关于这些图片的问题。 |

```js
// 附图模式：与内置行为一致，图片块进入上下文
read_image({ sources: ["D:/shots/ui.png", "https://example.com/chart.png"] })

// VQA 模式：独立模型调用作答，只回文字
read_image({ sources: ["D:/shots/a.png", "D:/shots/b.png"], prompt: "这两张图有哪些差异？" })
```

### PTC / `run_code` 模式

DSH 0.3.0-rc.2 把名为 `read_image` 的 PTC 绑定硬编码为**恰好返回一张图**，所以多图（>1）与 prompt（0 张图）都会被宿主拒绝。插件因此额外注册 `read_image_plus`，让 PTC 使用宿主已有的通用多图适配：

```ts
// 多图：result.images 在程序中是两个 Image
const result = await tools.read_image_plus({
  sources: ["D:/shots/a.png", "D:/shots/b.png"],
})
inspect(result)

// prompt：直接 inspect 会显示文字答案，不附图片
const answer = await tools.read_image_plus({
  sources: ["D:/shots/a.png"],
  prompt: "这张图里有什么？",
})
inspect(answer)
```

PTC 中原来的 `read_image` 仍可用于**单图、无 prompt**；对它传多图或 `prompt` 会在读文件前提示改调 `read_image_plus`。非 PTC 会话仍照常用 `read_image`，行为不变。

注意：PTC 的通用适配会把 `result.images` 的每一项整体替换成程序 `Image`（`attachmentId` / `path` / `width` / `height`），所以程序里应直接 `inspect`；不要再从该项读取原始记录里的 `source`、`mediaType`、`bytes` 或 `attachment` 字段。

### 纯文本会话里怎么读图

会话模型不接收图片（例如纯文本的 GLM 路由）而这里又配了 VQA 路由时，**不传 `prompt`** 的调用会返回一条可执行的拒绝，点名会话模型与将要作答的 VQA 路由，让模型**带上 `prompt` 重新调用**；重试后由 VQA 路由作答，只把文字答案带进上下文。插件不会替你自动回退——问什么由模型自己决定。

```text
cannot read images without a prompt: model "GLM-5.3" does not declare image input, so image
blocks would never reach you. Call read_image again with the same sources plus a "prompt" …
litellm/Qwen3.8-27B answers it in a separate call and only that text answer enters the conversation
```

## 配置

设置 → 插件 → 已安装 → 增强读图 → 该行的配置入口。表单会：

- 从宿主 `llm` 服务实时读取 **已配置的提供商与模型**，两个下拉**只列声明了图片输入的路由**（VQA 必须能收图）；没有图片模型的路由灰显说明，已存但当前不可用的组合保留为「已配置：…」并允许手填。
- 其余字段：单次图片数上限、在线字节上限、抓取超时、VQA 输出 token 上限、VQA system 提示词。

provider 与 model 都留空表示沿用调用方 Agent 自己的路由；两者必须成对设置。

**VQA 备选模型（可选）**是第二对 provider/model，用来省掉「会话模型和视觉模型来回切」：

- 平常把主 VQA provider/model 留空，会话就用你自己的模型；
- 会话模型声明了图片输入时照常附图，**完全不碰**备选；
- 会话模型不声明图片输入时，带 `prompt` 的读图自动改用备选路由作答（结果里会标注 `answeredBy` 是兜底路由），不带 `prompt` 仍然按上面那节提示模型重试；
- 备选只在「主路由 = 会话模型且不能收图」或「会话路由解析不出来」时接管。手动配了主 VQA 路由就信任你的选择，不会被目录里的 `no` 悄悄换掉；
- 备选这对也要么都填、要么都留空；留空即关闭。

完整说明（替换机制、已验证行为、限制）见 [docs/DETAIL.md](docs/DETAIL.md)，它同时是本插件的详情页。

## 与 `dsh-read-image-view` 的关系

`dsh-read-image-view` 的图片卡片只认内置 `read_image` 的入参 `file_path`（`lib/read-image-core.mjs:73`），而本插件的入参是 `sources`，因此同时启用时：**图片仍由基础渲染器正常显示**，但该插件的整图预览 / 多图切换 / 缩放不会作用于本插件的调用结果。上游 fix 见 [仓库里的 issue 记录](https://github.com/hpx502766238/dsh-read-image-plus/blob/main/PUBLISH.md)。

## 限制

- 在线图片匿名抓取：不转发会话的 cookie、`Authorization` 或代理凭据。
- 任何 `http(s)` 主机都会抓取，包括环回与内网地址；只指向你有权访问的主机。
- 任一来源失败即整次调用失败，之前已入库的图片会留在附件库但无人引用。

## 许可证

MIT
