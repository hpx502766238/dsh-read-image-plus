/**
 * Replacement README: `read_image` with multi-source reads (local path or
 * http(s) URL) and an optional prompt that answers through one independent
 * one-shot model call instead of attaching image blocks to the session.
 *
 * The Host plugin registers a scoped `read_image` plus a PTC-safe
 * `read_image_plus` in every Agent scope, shadowing the built-in tool-fs
 * definition for that Agent only. It imports no DSH package: every service
 * access goes through `ctx.get(...)`.
 */

import { basename, extname } from 'node:path'
import z from './vendor/schemastery.mjs'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'read-image-plus'

/** Services required to register anything at all. */
export const inject = ['tools']

/** Hard ceiling for one prompt answer's output budget (form and config alike). */
const VQA_TOKEN_CEILING = 131_072

/** Hard ceiling for the automatic budget escalation after a reasoning-only truncation. */
const VQA_RETRY_CEILING = 8192

/**
 * Settings form for the row config, resolved through the local shim that
 * re-exports the harness copy of schemastery. `undefined` (shim found no copy)
 * simply means the row keeps its file-based config and renders no form.
 * `apply` still validates whatever arrives, because a patch or config file can
 * bypass the form.
 */
export const Config = z === undefined ? undefined : z.object({
  // `natural()` keeps these integers at edit time: `apply` still re-validates,
  // because a patch file can bypass the form, but a typo must fail in Settings
  // instead of failing the whole plugin load later.
  maxImages: z.natural().min(1).max(64).default(8)
    .description('单次调用最多读取的图片数量'),
  maxUrlBytes: z.natural().min(1).max(1024 * 1024 * 1024).default(20 * 1024 * 1024)
    .description('在线图片的响应字节上限，超过即中止下载'),
  fetchTimeoutMs: z.natural().min(1).max(600_000).default(30_000)
    .description('单个在线图片请求的超时毫秒数'),
  vqaProvider: z.string()
    .description('prompt 模式使用的 provider；留空沿用当前模型路由'),
  vqaModel: z.string()
    .description('prompt 模式使用的 model；留空沿用当前模型路由'),
  vqaFallbackProvider: z.string()
    .description('主 VQA 路由不能收图时改用的备选 provider；留空表示不启用备选'),
  vqaFallbackModel: z.string()
    .description('备选 model，需与备选 provider 成对填写'),
  vqaMaxTokens: z.natural().min(1).max(VQA_TOKEN_CEILING).default(4096)
    .description('prompt 回答的输出预算（含模型思考消耗的 token）；推理型模型建议 4096 以上'),
  vqaSystem: z.string()
    .default('You answer questions about the provided image or images. '
      + 'Base the answer only on what is visible in them, and be concise.')
    .description('prompt 模式一次性调用的 system 提示词'),
})

/** Tool name that shadows the built-in definition. */
const TOOL_NAME = 'read_image'

/**
 * PTC-safe spelling of the same enhanced reader.
 *
 * DSH 0.3.0-rc.2 hard-codes `read_image` to exactly one program Image. A
 * different name uses the generic adapter in `program-images.ts`, which can
 * substitute every `{ type: 'image', attachment }` entry in the declared value.
 */
const PTC_TOOL_NAME = 'read_image_plus'

/** Extension-declared media types; the attachment store re-validates the bytes. */
const IMAGE_EXTENSIONS = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const SUPPORTED_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff]

/** Defaults; the Loader row config may override each field. */
const DEFAULT_CONFIG = {
  maxImages: 8,
  maxUrlBytes: 20 * 1024 * 1024,
  fetchTimeoutMs: 30_000,
  vqaProvider: undefined,
  vqaModel: undefined,
  vqaFallbackProvider: undefined,
  vqaFallbackModel: undefined,
  vqaMaxTokens: 4096,
  vqaSystem: 'You answer questions about the provided image or images. '
    + 'Base the answer only on what is visible in them, and be concise.',
}

/** Config keys naming one model route; each provider/model pair is set together. */
const ROUTE_CONFIG_KEYS = ['vqaProvider', 'vqaModel', 'vqaFallbackProvider', 'vqaFallbackModel']

/** Resolve the row config, rejecting values that would silently misbehave. */
export function resolveConfig(raw) {
  const config = { ...DEFAULT_CONFIG, ...(raw !== null && typeof raw === 'object' ? raw : {}) }
  // A Settings form can submit an empty string for an optional route field.
  for (const key of ROUTE_CONFIG_KEYS) {
    if (typeof config[key] === 'string' && config[key].trim().length === 0) config[key] = undefined
  }
  for (const key of ['maxImages', 'maxUrlBytes', 'fetchTimeoutMs', 'vqaMaxTokens']) {
    const value = config[key]
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`read-image-plus: config.${key} must be a positive integer`)
    }
  }
  for (const key of [...ROUTE_CONFIG_KEYS, 'vqaSystem']) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || config[key].trim().length === 0)) {
      throw new Error(`read-image-plus: config.${key} must be a non-empty string when present`)
    }
  }
  if ((config.vqaProvider === undefined) !== (config.vqaModel === undefined)) {
    throw new Error('read-image-plus: config.vqaProvider and config.vqaModel must be set together')
  }
  if ((config.vqaFallbackProvider === undefined) !== (config.vqaFallbackModel === undefined)) {
    throw new Error(
      'read-image-plus: config.vqaFallbackProvider and config.vqaFallbackModel must be set together',
    )
  }
  return config
}

/** Whether a source string is an absolute http(s) URL. */
function isRemoteSource(source) {
  return /^https?:\/\//iu.test(source)
}

/** Declared media type for a path-like source, by extension. */
function mediaTypeForPath(source) {
  return IMAGE_EXTENSIONS[extname(source).toLowerCase()]
}

function matchesBytes(data, offset, expected) {
  if (data.byteLength < offset + expected.length) return false
  return expected.every((byte, index) => data[offset + index] === byte)
}

function matchesAscii(data, offset, value) {
  if (data.byteLength < offset + value.length) return false
  for (let index = 0; index < value.length; index += 1) {
    if (data[offset + index] !== value.charCodeAt(index)) return false
  }
  return true
}

/** Identify a supported image from its file signature. */
function sniffImageMediaType(data) {
  if (matchesBytes(data, 0, PNG_SIGNATURE)) return 'image/png'
  if (matchesBytes(data, 0, JPEG_SIGNATURE)) return 'image/jpeg'
  if (matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')) return 'image/gif'
  if (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP')) return 'image/webp'
  return undefined
}

/** Refuse a media type the deployment does not accept, naming the source. */
function assertDeploymentAccepts(attachments, mediaType, displaySource) {
  if (!attachments.imageLimits.mediaTypes.includes(mediaType)) {
    throw new Error(`cannot read "${displaySource}": ${mediaType} images are not accepted by this deployment`)
  }
}

/** Structured image record declared by this tool's output schema. */
function imageRecord(source, ref) {
  return {
    source,
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    ...ref.name === undefined ? {} : { name: ref.name },
    ...ref.originalDimensions === undefined
      ? {}
      : { originalDimensions: { width: ref.originalDimensions.width, height: ref.originalDimensions.height } },
  }
}

/** Rebuild the attachment reference an image block carries from a record. */
function imageRefFromRecord(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...image.name === undefined ? {} : { name: image.name },
    ...image.originalDimensions === undefined
      ? {}
      : { originalDimensions: { ...image.originalDimensions } },
  }
}

/**
 * Add the value references consumed by PTC's generic image adapter.
 *
 * Keep these off the original `read_image` value: its public shape stays
 * unchanged, while the alias lets PTC replace every entry in `images` with a
 * program `Image`. `output.render` still projects the same native content.
 */
function withProgramImageRefs(value) {
  return {
    ...value,
    images: value.images.map(image => ({
      ...image,
      type: 'image',
      attachment: imageRefFromRecord(image),
    })),
  }
}

/** Model-facing envelope beside one image block (built-in shape, per source). */
function formatImageEnvelope(image) {
  let scaled = ''
  if (image.originalDimensions !== undefined) {
    const x = (image.originalDimensions.width / image.width).toFixed(2)
    const y = (image.originalDimensions.height / image.height).toFixed(2)
    const advice = x === y
      ? `multiply coordinates by ${x}`
      : `multiply x coordinates by ${x} and y coordinates by ${y}`
    scaled = ` (downscaled from ${image.originalDimensions.width}x${image.originalDimensions.height} px; `
      + `${advice} to locate features in the original source)`
  }
  return `<path>${image.source}</path>
<type>image</type>
<content>
${image.mediaType} image, ${image.width}x${image.height} px, ${image.bytes} bytes${scaled}
</content>`
}

/** Model-facing text for the prompt mode: sources only, no image block. */
function formatAnswer(value) {
  const list = value.images.map(image => `- ${image.source}`).join('\n')
  // The fallback route answered instead of the session model: say so, otherwise
  // the reply reads as if the calling model had looked at the image itself.
  const via = value.fallbackUsed === true && value.answeredBy !== undefined
    ? `\n<answeredBy>${value.answeredBy.provider}/${value.answeredBy.model} (fallback route)</answeredBy>`
    : ''
  return `<sources>
${list}
</sources>${via}
<answer>
${value.answer}
</answer>`
}

/** Current routed provider/model of the calling agent, when it can be resolved. */
function resolveCallingRoute(exec) {
  let routed
  try {
    routed = exec.agent?.session?.requestHeader?.()?.config
  } catch {
    // A session that cannot describe its current route is "unknown", not a
    // reason to fail a read that may still work.
    routed = undefined
  }
  const provider = routed?.provider ?? exec.agent?.options?.provider
  const model = routed?.model ?? exec.agent?.options?.model
  if (provider === undefined || model === undefined) return undefined
  return { provider, model }
}

/** Whether a route accepts images: `'yes'`, `'no'`, or `'unknown'` when it cannot be probed. */
async function probeImageCapability(ctx, route, signal) {
  if (route === undefined) return 'unknown'
  const llm = ctx.get('llm')
  if (llm === undefined) return 'unknown'
  let info
  try {
    // The probe is asynchronous provider metadata lookup, so it observes the
    // call's cancellation like every other await in this tool.
    info = await llm.resolveModelInfo(route.provider, route.model, signal)
  } catch {
    // A provider that cannot describe its models is not proof of refusal.
    return 'unknown'
  }
  if (info === null || typeof info !== 'object') return 'unknown'
  if (!Array.isArray(info.inputModalities)) return 'no'
  return info.inputModalities.includes('image') ? 'yes' : 'no'
}

/**
 * Decide how one call reads its images, without touching any service.
 *
 * - a `prompt` always means the one-shot VQA path;
 * - otherwise the images attach to the calling model, but only when that model
 *   accepts them: a text-only calling model must retry with a prompt so the
 *   configured VQA route answers, instead of attaching blocks it cannot receive;
 * - a calling route whose capability cannot be probed keeps the old behaviour
 *   (attach and let the runtime report the truth).
 * @param decision - observed inputs of the call.
 * @returns the chosen mode plus the reason, including the `retry` mode that the
 * tool reports back to the model as an actionable refusal.
 */
export function selectReadMode(decision) {
  const prompt = decision?.prompt
  const calling = decision?.callingCapability ?? 'unknown'
  const hasVqa = decision?.hasVqaRoute === true
  if (prompt !== undefined) return { mode: 'vqa', reason: 'prompt-given' }
  if (calling === 'yes') return { mode: 'attach', reason: 'calling-route-declares-image-input' }
  if (calling === 'no' && hasVqa) return { mode: 'retry', reason: 'prompt-required-for-vqa' }
  if (calling === 'unknown') return { mode: 'attach', reason: 'calling-route-capability-unknown' }
  return { mode: null, reason: 'calling-route-cannot-accept-images' }
}

/** Explain a call that no route can serve. */
function describeUnavailableRoute(callingRoute) {
  if (callingRoute === undefined) {
    return 'cannot read images: the current model route could not be resolved. '
      + 'Configure config.vqaProvider/config.vqaModel (or config.vqaFallbackProvider/'
      + 'config.vqaFallbackModel) so a vision model can read them'
  }
  return `cannot read images: model "${callingRoute.model}" does not declare image input, `
    + 'and no VQA route is configured. Switch the session to an image-capable model, or set '
    + 'config.vqaProvider/config.vqaModel (插件 → 已安装 → 增强读图 → 配置) '
    + 'so a vision model reads the images and only the text answer enters the conversation. '
    + 'config.vqaFallbackProvider/config.vqaFallbackModel is the one-time alternative: '
    + 'with a fallback set, a text-only session model hands prompt reads to it automatically'
}

/**
 * Whether the optional fallback route answers instead of the preferred one.
 *
 * Only one situation asks for a fallback: the preferred route is the calling
 * route (nothing configured) and the model directory says it cannot receive
 * images. A route the user configured on purpose stays trusted — the directory
 * may lag behind what a provider really serves — so a configured preferred
 * route is never replaced here, and a call that fails at runtime reports its
 * own error instead of hiding it behind a second attempt.
 * @param decision - preferred route facts.
 * @returns `true` when the fallback should answer this call.
 */
export function shouldUseFallback(decision) {
  if (decision?.hasFallback !== true) return false
  if (decision?.configuredPreferred === true) return false
  return decision?.preferredCapability === 'no'
}

/**
 * Tell the model to retry the same read with a `prompt`, naming the route that
 * will answer it. This refusal is the whole point: the calling model cannot see
 * image blocks, so it has to ask a question instead of silently getting text
 * nobody chose.
 */
function describePromptRetry(callingRoute, vqaRoute, toolName = TOOL_NAME) {
  const via = vqaRoute === undefined ? 'the configured VQA route' : `${vqaRoute.provider}/${vqaRoute.model}`
  return `cannot read images without a prompt: model "${callingRoute.model}" does not declare image input, `
    + `so image blocks would never reach you. Call ${toolName} again with the same sources plus a "prompt" `
    + `describing what you need from the image(s); ${via} answers it in a separate call and only that `
    + 'text answer enters the conversation'
}

/** Explain the PTC-only single-image restriction before doing any file I/O. */
function describePtcRedirect(args) {
  const prompt = typeof args?.prompt === 'string' && args.prompt.trim().length > 0
    ? ', prompt: yourPrompt'
    : ''
  return `PTC's "${TOOL_NAME}" binding accepts exactly one attached image and no prompt. `
    + `In run_code, call tools.${PTC_TOOL_NAME}({ sources: [...]${prompt} }) instead, `
    + 'then inspect(...) that result to show its text and images'
}

/** Resolve one local path in the session's current directory. */
async function resolveLocalTarget(ctx, exec, source) {
  const fs = ctx.get('fs')
  if (fs === undefined) throw new Error('cannot read images: no filesystem service is mounted')
  const options = { signal: exec.signal }
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory !== undefined && exec.agent !== undefined) {
    const cwd = await workingDirectory.ensure(exec.agent, exec.signal)
    if (cwd !== undefined) options.cwd = cwd
  }
  return fs.resolve(source, options)
}

/** Read a response body without ever buffering more than the remote cap. */
async function readBoundedBody(response, maxBytes, href) {
  if (response.body === null || typeof response.body.getReader !== 'function') {
    // No readable stream: the body can only be buffered whole, so an undeclared
    // size would defeat the cap. Every supported runtime streams fetch bodies;
    // this branch exists for hand-built `Response` objects only.
    const declared = Number(response.headers.get('content-length'))
    if (!Number.isFinite(declared)) {
      throw new Error(`cannot fetch "${href}": the runtime cannot stream this response body`)
    }
    if (declared > maxBytes) {
      throw new Error(`cannot fetch "${href}": the response is over the ${maxBytes}-byte remote limit`)
    }
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength > maxBytes) {
      throw new Error(`cannot fetch "${href}": the response is over the ${maxBytes}-byte remote limit`)
    }
    return data
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new Error(`cannot fetch "${href}": the response is over the ${maxBytes}-byte remote limit`)
      }
      chunks.push(value)
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // The stream is already settled or closed; nothing left to release.
    }
  }
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return data
}

/** Fetch one remote image under the byte cap, the timeout, and cancellation. */
async function fetchRemoteImage(ctx, exec, source, config) {
  let url
  try {
    url = new URL(source)
  } catch {
    throw new Error(`cannot read "${source}": not a valid URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`cannot read "${source}": only http and https image URLs are supported`)
  }
  // An already-cancelled call must not start a request: `abort` has fired before
  // the listener below exists, so nothing would ever stop the download.
  if (exec.signal?.aborted === true) {
    throw new Error(`cannot fetch "${url.href}": the call was cancelled`)
  }
  if (typeof globalThis.fetch !== 'function') {
    throw new Error('cannot read a remote image: this runtime has no fetch implementation')
  }
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(exec.signal.reason)
  exec.signal.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('timed out')), config.fetchTimeoutMs)
  try {
    const response = await globalThis.fetch(url.href, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.1' },
    })
    if (!response.ok) {
      throw new Error(`cannot fetch "${url.href}": HTTP ${response.status}`)
    }
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > config.maxUrlBytes) {
      throw new Error(
        `cannot fetch "${url.href}": the response declares ${declaredLength} bytes, `
        + `over the ${config.maxUrlBytes}-byte remote limit`,
      )
    }
    const data = await readBoundedBody(response, config.maxUrlBytes, url.href)
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const detected = sniffImageMediaType(data)
    if (detected === undefined) {
      throw new Error(
        `cannot read "${url.href}": the response body is not a supported PNG/JPEG/WebP/GIF image`
        + `${contentType === '' ? '' : ` (content-type ${contentType})`}`,
      )
    }
    if (contentType.startsWith('image/') && contentType !== detected) {
      throw new Error(
        `cannot read "${url.href}": content-type ${contentType} does not match the ${detected} file signature`,
      )
    }
    let pathName = url.pathname
    try {
      pathName = decodeURIComponent(pathName)
    } catch {
      // A malformed escape sequence keeps the raw path for the attachment name.
    }
    const name = basename(pathName) || `remote-image.${detected.slice('image/'.length)}`
    return { data, mediaType: detected, name }
  } catch (error) {
    if (exec.signal.aborted) {
      throw new Error(`cannot fetch "${url.href}": the call was cancelled`)
    }
    if (controller.signal.aborted) {
      throw new Error(`cannot fetch "${url.href}": the request timed out after ${config.fetchTimeoutMs} ms`)
    }
    throw error
  } finally {
    clearTimeout(timer)
    exec.signal.removeEventListener('abort', forwardAbort)
  }
}

/** Read, validate, and durably save one source; returns its structured record. */
async function readOneSource(ctx, exec, source, config) {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error('cannot read images: no attachment service is mounted')
  }
  const limits = attachments.imageLimits
  const byteCap = Math.min(limits.maxImageBytes, limits.maxMessageImageBytes)
  if (isRemoteSource(source)) {
    const remote = await fetchRemoteImage(ctx, exec, source, config)
    assertDeploymentAccepts(attachments, remote.mediaType, source)
    let ref
    try {
      ref = await attachments.saveImage({ data: remote.data, mediaType: remote.mediaType, name: remote.name })
    } catch (error) {
      throw new Error(`cannot read "${source}": ${error instanceof Error ? error.message : String(error)}`)
    }
    return imageRecord(source, ref)
  }

  const extension = extname(source).toLowerCase()
  const declared = mediaTypeForPath(source)
  if (declared === undefined && extension !== '') {
    throw new Error(
      `cannot read "${source}": the ${extension} extension does not declare a supported image format; `
      + 'read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats',
    )
  }
  const fs = ctx.get('fs')
  const target = await resolveLocalTarget(ctx, exec, source)
  const info = await fs.stat(target, exec.signal)
  if (info === undefined) throw new Error(`cannot read "${target.displayPath}": not found`)
  if (info.type !== 'file') throw new Error(`cannot read "${target.displayPath}": not a regular file`)
  // Refuse an oversized file before reading it: a reader that caps silently
  // would otherwise hand a truncated buffer to the attachment store.
  if (Number.isFinite(info.size) && info.size > byteCap) {
    throw new Error(
      `cannot read "${target.displayPath}": ${info.size} bytes is over the deployment's `
      + `${byteCap}-byte per-image limit`,
    )
  }
  const data = await fs.readBytes(target, exec.signal, byteCap)
  // The signature decides, not the extension: a .png that holds JPEG bytes must
  // be stored as JPEG, otherwise the renderer gets a mislabelled attachment.
  const mediaType = sniffImageMediaType(data)
  if (mediaType === undefined) {
    throw new Error(
      `cannot read "${target.displayPath}": the file content is not a supported image format`
      + `${declared === undefined ? '' : ` (the ${extension} extension claims ${declared})`}; `
      + 'read_image accepts PNG/JPEG/WebP/GIF',
    )
  }
  assertDeploymentAccepts(attachments, mediaType, target.displayPath)
  let ref
  try {
    ref = await attachments.saveImage({ data, mediaType, name: basename(target.displayPath) })
  } catch (error) {
    throw new Error(`cannot read "${target.displayPath}": ${error instanceof Error ? error.message : String(error)}`)
  }
  return imageRecord(target.displayPath, ref)
}

/** One streaming attempt: collect visible text plus the evidence needed to explain an empty answer. */
async function streamAnswer(llm, route, baseRequest, maxTokens) {
  const request = { ...baseRequest, maxTokens }
  const seen = new Map()
  const blocks = []
  let deltas = ''
  let reasoning = 0
  let finishKind = 'none'
  for await (const chunk of llm.stream(request)) {
    seen.set(chunk.type, (seen.get(chunk.type) ?? 0) + 1)
    if (chunk.type === 'text-delta') deltas += typeof chunk.text === 'string' ? chunk.text : ''
    else if (chunk.type === 'reasoning-delta') reasoning += typeof chunk.text === 'string' ? chunk.text.length : 0
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') blocks.push(chunk.block.text)
    else if (chunk.type === 'finish') {
      const reason = chunk.reason ?? {}
      finishKind = reason.kind ?? 'unknown'
      if (reason.kind === 'error') {
        // The failure payload is provider-supplied; a missing message must not
        // turn into "Cannot read properties of undefined".
        const detail = typeof reason.failure?.message === 'string'
          ? reason.failure.message
          : 'the model route reported an error without a message'
        throw new Error(`cannot answer the prompt: ${detail}`)
      }
      if (reason.kind === 'aborted') throw new Error('cannot answer the prompt: the call was cancelled')
    }
  }
  return {
    text: (deltas.trim().length > 0 ? deltas : blocks.join('')).trim(),
    finishKind,
    reasoning,
    blocks: blocks.length,
    chunkTypes: [...seen.keys()],
    maxTokens,
  }
}

/** Explain an attempt that produced no visible text, naming the real cause. */
function describeEmptyAnswer(attempt, configuredTokens) {
  const stats = `finish=${attempt.finishKind}, 推理字符=${attempt.reasoning}, `
    + `文本块=${attempt.blocks}, 分块类型=${attempt.chunkTypes.join('/') || 'none'}`
  if (attempt.finishKind === 'max-tokens') {
    // The retry only happens when it can actually raise the budget; at the
    // ceiling the message must not claim an escalation that never ran.
    const escalation = attempt.maxTokens > configuredTokens
      ? `已自动把预算从 ${configuredTokens} 提升到 ${attempt.maxTokens} 仍未写出正文。`
      : `已达自动升级上限 ${attempt.maxTokens}，未再提升预算。`
    return 'cannot answer the prompt: 模型在写出正文前用完了输出预算（max-tokens 截断，推理内容已消耗 '
      + `${attempt.reasoning} 字符）；${escalation}`
      + '请提高「VQA 最大输出 token」（建议 ≥ 4096），或把 VQA 路由换到非推理模型。'
      + `（${stats}）`
  }
  if (attempt.reasoning > 0) {
    return 'cannot answer the prompt: 模型只输出了思考内容、没有输出正文'
      + `（${stats}）；请重试一次，或把 VQA 路由换到非推理模型。`
  }
  return `cannot answer the prompt: 模型没有返回任何文本（${stats}）。`
}

/** Answer one prompt over the saved images through one independent one-shot call. */
async function answerPrompt(ctx, exec, route, images, prompt, config) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('cannot answer the prompt: no llm service is mounted')
  const content = [
    { type: 'text', text: prompt },
    ...images.map(image => ({
      type: 'image',
      attachment: {
        attachmentId: image.attachmentId,
        mediaType: image.mediaType,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
        ...image.name === undefined ? {} : { name: image.name },
        ...image.originalDimensions === undefined
          ? {}
          : { originalDimensions: { ...image.originalDimensions } },
      },
    })),
  ]
  const baseRequest = {
    provider: route.provider,
    model: route.model,
    system: config.vqaSystem,
    messages: [{ role: 'user', content }],
    signal: exec.signal,
  }
  const configuredTokens = config.vqaMaxTokens
  let attempt = await streamAnswer(llm, route, baseRequest, configuredTokens)
  if (attempt.text === '' && attempt.finishKind === 'max-tokens') {
    const escalated = Math.min(configuredTokens * 2, VQA_RETRY_CEILING)
    if (escalated > configuredTokens) attempt = await streamAnswer(llm, route, baseRequest, escalated)
  }
  if (attempt.text === '') throw new Error(describeEmptyAnswer(attempt, configuredTokens))
  return attempt.text
}

/** Build one model-facing tool definition bound to this plugin instance. */
function buildDefinition(ctx, config, toolName = TOOL_NAME) {
  const ptcAlias = toolName === PTC_TOOL_NAME
  return {
    name: toolName,
    description: 'Read one or more images and return them to the conversation, '
      + 'or answer a prompt about them without attaching the images. '
      + 'The calling model must accept image input to see attached images; when it does not, '
      + 'pass a prompt so a vision route answers in a separate call and only that text answer '
      + 'enters the conversation: your own route when it can take images, otherwise the '
      + 'configured fallback route. '
      + 'Each source is a local path or an http(s) URL. Large images are downscaled automatically; '
      + 'do not install image libraries or create thumbnails to inspect an image.'
      + (ptcAlias
        ? ' In PTC run_code programs, use this binding for multiple images or a prompt, '
          + 'then inspect(...) the result to show its text and images.'
        : ' In PTC run_code programs, this name accepts only one attached image without a prompt; '
          + `use ${PTC_TOOL_NAME} for multiple images or a prompt.`),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sources'],
      properties: {
        sources: {
          type: 'array',
          items: { type: 'string' },
          description: 'Local paths or http(s) URLs of PNG/JPEG/WebP/GIF images, in reading order. '
            + `At most ${config.maxImages} per call; relative paths use the session working directory.`,
        },
        prompt: {
          type: 'string',
          description: 'Optional question about the images. When present, the call answers it in a separate '
            + 'one-shot model call and only that text answer enters the conversation, with no image blocks. '
            + 'Omit it to attach the images themselves.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['images'],
        properties: {
          images: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: [
                'source', 'attachmentId', 'mediaType', 'bytes', 'width', 'height',
                ...ptcAlias ? ['type', 'attachment'] : [],
              ],
              properties: {
                source: { type: 'string' },
                ...ptcAlias ? {
                  type: { type: 'string', enum: ['image'] },
                  attachment: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
                    properties: {
                      attachmentId: { type: 'string' },
                      mediaType: { type: 'string', enum: SUPPORTED_MEDIA_TYPES },
                      bytes: { type: 'integer' },
                      width: { type: 'integer' },
                      height: { type: 'integer' },
                      name: { type: 'string' },
                      originalDimensions: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['width', 'height'],
                        properties: {
                          width: { type: 'integer' },
                          height: { type: 'integer' },
                        },
                      },
                    },
                  },
                } : {},
                attachmentId: { type: 'string' },
                mediaType: { type: 'string', enum: SUPPORTED_MEDIA_TYPES },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
                originalDimensions: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['width', 'height'],
                  properties: {
                    width: { type: 'integer' },
                    height: { type: 'integer' },
                  },
                },
              },
            },
          },
          answer: { type: 'string' },
          prompt: { type: 'string' },
          mode: { type: 'string', enum: ['attach', 'vqa'] },
          fallbackUsed: { type: 'boolean' },
          answeredBy: {
            type: 'object',
            additionalProperties: false,
            required: ['provider', 'model'],
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
          },
        },
      },
      render(_args, value) {
        if (typeof value.answer === 'string') {
          return [{ type: 'text', text: formatAnswer(value) }]
        }
        const content = []
        for (const image of value.images) {
          content.push({ type: 'text', text: formatImageEnvelope(image) })
          content.push({ type: 'image', attachment: imageRefFromRecord(image) })
        }
        return content
      },
      presentationMeta(_args, value) {
        return { sources: value.images.map(image => image.source) }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sources = args?.sources
      if (!Array.isArray(sources) || sources.length === 0) {
        throw new Error('invalid arguments: sources must be a non-empty array of paths or http(s) URLs')
      }
      if (sources.length > config.maxImages) {
        throw new Error(
          `invalid arguments: sources has ${sources.length} entries; at most ${config.maxImages} images per call`,
        )
      }
      const trimmed = sources.map((source, index) => {
        if (typeof source !== 'string' || source.trim().length === 0) {
          throw new Error(`invalid arguments: sources[${index}] must be a non-empty string`)
        }
        return source.trim()
      })
      const requestedPrompt = typeof args?.prompt === 'string' && args.prompt.trim().length > 0
        ? args.prompt.trim()
        : undefined

      // ToolExecution.parent is the Host's explicit marker for a PTC subcall.
      // Redirect before capability probes or reads: the Host would otherwise
      // reject the completed result with its generic exactly-one-image error.
      if (!ptcAlias && exec.parent !== undefined && (trimmed.length > 1 || requestedPrompt !== undefined)) {
        throw new Error(describePtcRedirect({ ...args, prompt: requestedPrompt }))
      }

      const callingRoute = resolveCallingRoute(exec)
      const configuredVqa = config.vqaProvider !== undefined && config.vqaModel !== undefined
      const configuredFallback = config.vqaFallbackProvider !== undefined
        && config.vqaFallbackModel !== undefined
      const preferredRoute = configuredVqa
        ? { provider: config.vqaProvider, model: config.vqaModel }
        : callingRoute
      const fallbackRoute = configuredFallback
        ? { provider: config.vqaFallbackProvider, model: config.vqaFallbackModel }
        : undefined
      const callingCapability = await probeImageCapability(ctx, callingRoute, exec.signal)
      // Would a prompt read hand the work to the fallback? Both the retry
      // advice and the actual call must agree on that answer.
      const preferFallback = shouldUseFallback({
        hasFallback: fallbackRoute !== undefined,
        configuredPreferred: configuredVqa,
        preferredCapability: callingCapability,
      })
      const decision = selectReadMode({
        prompt: requestedPrompt,
        callingCapability,
        // Either pair can answer a prompt, so a text-only calling model must
        // still ask for one rather than silently attaching image blocks.
        hasVqaRoute: configuredVqa || configuredFallback,
      })
      if (decision.mode === null) throw new Error(describeUnavailableRoute(callingRoute))
      if (decision.mode === 'retry') {
        if (!ptcAlias && exec.parent !== undefined) {
          throw new Error(`cannot read images without a prompt: model "${callingRoute.model}" does not declare `
            + `image input. In run_code, call tools.${PTC_TOOL_NAME} with the same sources plus a "prompt"; `
            + 'the configured vision route answers it and only that text answer enters the conversation')
        }
        throw new Error(describePromptRetry(
          callingRoute,
          preferFallback ? fallbackRoute : (preferredRoute ?? fallbackRoute),
          toolName,
        ))
      }

      const usesVqa = decision.mode === 'vqa'
      if (usesVqa && preferredRoute === undefined && fallbackRoute === undefined) {
        throw new Error(describeUnavailableRoute(callingRoute))
      }
      // A configured route is trusted: the model directory can lag behind what a
      // provider really serves (hand-typed ids, custom gateways), so a missing
      // declaration must not block a route the user chose explicitly. The
      // calling route used implicitly still has to prove it accepts images —
      // and that is the single case where the optional fallback takes over.
      const sameRoute = preferredRoute !== undefined && callingRoute !== undefined
        && preferredRoute.provider === callingRoute.provider
        && preferredRoute.model === callingRoute.model
      let vqaRoute = preferredRoute
      // Probing costs one provider lookup, so attaching never pays for it.
      let answerCapability
      if (usesVqa) {
        if (preferredRoute === undefined) {
          answerCapability = 'unknown'
        } else if (sameRoute) {
          answerCapability = callingCapability
        } else {
          answerCapability = await probeImageCapability(ctx, preferredRoute, exec.signal)
        }
      }
      let fallbackUsed = false
      const useFallback = usesVqa && preferFallback
      if (useFallback || (usesVqa && vqaRoute === undefined && fallbackRoute !== undefined)) {
        fallbackUsed = true
        vqaRoute = fallbackRoute
        answerCapability = await probeImageCapability(ctx, fallbackRoute, exec.signal)
      }
      if (usesVqa && vqaRoute === undefined) throw new Error(describeUnavailableRoute(callingRoute))
      if (decision.mode === 'vqa' && !configuredVqa && !fallbackUsed && answerCapability === 'no') {
        throw new Error(
          `cannot read "${trimmed.join(', ')}" as an image: model "${vqaRoute.model}" does not declare `
          + 'image input; switch to an image-capable model, or configure '
          + 'config.vqaProvider/config.vqaModel (or the optional '
          + 'config.vqaFallbackProvider/config.vqaFallbackModel)',
        )
      }

      const images = []
      for (const source of trimmed) {
        images.push(await readOneSource(ctx, exec, source, config))
      }
      const attachments = ctx.get('attachments')
      const totalBytes = images.reduce((sum, image) => sum + image.bytes, 0)
      if (attachments !== undefined && totalBytes > attachments.imageLimits.maxMessageImageBytes) {
        throw new Error(
          `cannot read ${images.length} images: ${totalBytes} bytes total is over the deployment's `
          + `${attachments.imageLimits.maxMessageImageBytes}-byte message limit; read fewer or smaller images`,
        )
      }
      if (!usesVqa) {
        const value = { images, mode: 'attach' }
        return ptcAlias ? withProgramImageRefs(value) : value
      }
      let answer
      try {
        answer = await answerPrompt(ctx, exec, vqaRoute, images, requestedPrompt, config)
      } catch (error) {
        if (answerCapability === 'no') {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}`
            + `（${vqaRoute.provider}/${vqaRoute.model} 未声明图片输入，但配置里指定了它；`
            + '请确认该路由确实能收图，或改选一个声明图片输入的模型）',
          )
        }
        throw error
      }
      const value = {
        images,
        answer,
        prompt: requestedPrompt,
        mode: 'vqa',
        answeredBy: { provider: vqaRoute.provider, model: vqaRoute.model },
        fallbackUsed,
      }
      return ptcAlias ? withProgramImageRefs(value) : value
    },
    presentCall(args) {
      const sources = args?.sources
      if (!Array.isArray(sources) || sources.length === 0) return undefined
      const readable = sources.filter(source => typeof source === 'string' && source.trim().length > 0)
      if (readable.length === 0) return undefined
      const label = readable.length === 1 ? readable[0] : `${readable.length} images`
      return {
        card: 'generic',
        title: `Read image ${label}`,
        kind: 'read',
        locations: readable.filter(source => !isRemoteSource(source)).map(source => ({ path: source })),
      }
    },
  }
}

/**
 * Register the replacement in one Agent scope so it shadows the built-in
 * definition for that Agent only.
 * @param ctx - plugin context used for diagnostics.
 * @param agentCtx - the Agent's scoped context.
 * @param definitions - the original shadow and its PTC-safe alias.
 * @returns the exact disposer that lifts the shadow, or undefined when the shadow failed.
 */
function shadowInAgentScope(ctx, agentCtx, definitions) {
  if (agentCtx?.tools === undefined) return undefined
  const disposers = []
  try {
    for (const definition of definitions) disposers.push(agentCtx.tools.register(definition))
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // The Agent scope may already have released this registration.
      }
    }
    ctx.logger?.warn?.(
      `read-image-plus: cannot shadow "${TOOL_NAME}" in this Agent scope: `
      + `${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/** Route the Settings page uses to read and write this row's config. */
const CONFIG_ROUTE = '/api/read-image-plus/config'

/** Form keys the Settings page may write, in the order the form shows them. */
const CONFIG_FORM_KEYS = [
  'maxImages',
  'maxUrlBytes',
  'fetchTimeoutMs',
  'vqaProvider',
  'vqaModel',
  'vqaFallbackProvider',
  'vqaFallbackModel',
  'vqaMaxTokens',
  'vqaSystem',
]

/** Form keys that must stay positive integers. */
const NUMERIC_FORM_KEYS = new Set(['maxImages', 'maxUrlBytes', 'fetchTimeoutMs', 'vqaMaxTokens'])

/** Upper bound per numeric form key: the form must not persist a value `apply` would reject. */
const NUMERIC_FORM_CEILINGS = {
  maxImages: 64,
  maxUrlBytes: 1024 * 1024 * 1024,
  fetchTimeoutMs: 600_000,
  vqaMaxTokens: VQA_TOKEN_CEILING,
}

/** Answer one Settings request with JSON on the shared Fetch channel. */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/** Provider/model routes offered to the Settings form, cached briefly. */
let routeCache = { at: 0, routes: [] }
const ROUTE_CACHE_MS = 60_000

/**
 * List the provider routes this installation has an adapter for, each with the
 * models it advertises, so the form can offer them instead of free text.
 * @param scope - a context that injected the `llm` service.
 * @returns `{ id, name, models: [{ id, name, image }] }` entries.
 */
async function describeRouteOptions(scope) {
  const llm = scope?.get?.('llm')
  if (llm === undefined) return []
  if (Date.now() - routeCache.at < ROUTE_CACHE_MS) return routeCache.routes
  let providers = []
  try {
    providers = llm.listProviders() ?? []
  } catch {
    providers = []
  }
  const routes = []
  for (const provider of providers) {
    const id = String(provider?.id ?? '')
    if (id === '') continue
    let models = []
    try {
      models = (await llm.listModels(id)) ?? []
    } catch {
      models = []
    }
    routes.push({
      id,
      name: String(provider?.name ?? id),
      models: models
        .map(model => ({
          id: String(model?.id ?? ''),
          name: String(model?.name ?? model?.id ?? ''),
          image: Array.isArray(model?.inputModalities) && model.inputModalities.includes('image'),
        }))
        .filter(model => model.id !== ''),
    })
  }
  routeCache = { at: Date.now(), routes }
  return routes
}

/** The config editor together with this bundle's row, when both exist. */
function locateConfigEditor(scope) {
  const editor = scope?.get?.('configEditor')
  if (editor === undefined) return undefined
  let entries
  try {
    entries = editor.entries()
  } catch {
    return undefined
  }
  const entry = entries.find((item) => {
    const id = String(item?.id ?? '')
    return id === 'read-image-plus'
      || id === 'include:read-image-plus'
      || id.endsWith(':read-image-plus')
      || item?.options?.id === 'read-image-plus'
  })
  if (entry === undefined) return undefined
  return { editor, entry }
}

/**
 * Serve GET (read) and POST (write) for the row config.
 *
 * This handler only ever runs on the Connection service's shared `/api`
 * channel, which admits the request with the deployment's browser-session
 * policy before dispatch: a second client on the same network reaches neither
 * this row's config nor its provider list. Writing therefore needs no
 * hand-rolled origin check, and the body arrives already buffered.
 * @param editorScope - a context that injected the `configEditor` service.
 * @param llmScope - a context that injected the `llm` service.
 * @param request - the admitted Fetch request.
 * @returns the JSON response the Settings form reads.
 */
async function serveConfigRequest(editorScope, llmScope, request) {
  try {
    const located = locateConfigEditor(editorScope)
    if (located === undefined) {
      return jsonResponse(503, { ok: false, error: '此 profile 没有可用的配置编辑器' })
    }
    const { editor, entry } = located
    if (request.method === 'GET' || request.method === 'HEAD') {
      const row = editor.configuration().find(item => item?.entry === entry
        || String(item?.entry?.id ?? '') === String(entry.id))
      let routes = []
      try {
        routes = await describeRouteOptions(llmScope)
      } catch {
        routes = []
      }
      return jsonResponse(200, {
        ok: true,
        value: { ...(row?.inherited ?? {}), ...(row?.override ?? {}) },
        routes,
      })
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, { ok: false, error: '只支持 GET 与 POST' })
    }
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse(400, { ok: false, error: '请求体不是合法的 JSON' })
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(400, { ok: false, error: '请求体必须是 JSON 对象' })
    }
    const invalid = []
    await editor.edit(entry, (current) => {
      const next = { ...current }
      for (const key of CONFIG_FORM_KEYS) {
        if (!(key in body)) continue
        const value = body[key]
        // An empty field clears the value, restoring the schema default.
        if (value === null || value === undefined || value === '') {
          delete next[key]
          continue
        }
        if (NUMERIC_FORM_KEYS.has(key)) {
          const parsed = typeof value === 'number' ? value : Number(value)
          const ceiling = NUMERIC_FORM_CEILINGS[key]
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > ceiling) {
            invalid.push(`${key} 需要 1 到 ${ceiling} 之间的整数`)
            continue
          }
          next[key] = parsed
          continue
        }
        const text = typeof value === 'string' ? value.trim() : ''
        if (text.length === 0) {
          invalid.push(`${key} 需要非空字符串`)
          continue
        }
        next[key] = text
      }
      if (invalid.length > 0) throw new Error(invalid.join('；'))
      // The route fields are validated as pairs: a provider without a model
      // would fail the plugin's own config validation on the next load.
      if (Boolean(next.vqaProvider) !== Boolean(next.vqaModel)) {
        throw new Error('VQA provider 与 VQA model 需要同时填写或同时留空')
      }
      if (Boolean(next.vqaFallbackProvider) !== Boolean(next.vqaFallbackModel)) {
        throw new Error('备选 provider 与备选 model 需要同时填写或同时留空')
      }
      return next
    })
    return jsonResponse(200, { ok: true })
  } catch (error) {
    return jsonResponse(400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Register both readers for every live Agent and every Agent created later.
 * Each registration belongs to the Agent scope, so an effect owned by this
 * plugin also releases it: disabling the plugin restores the built-in definition.
 * @param ctx - the plugin context.
 * @param rawConfig - the Loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const definitions = [
    buildDefinition(ctx, config),
    buildDefinition(ctx, config, PTC_TOOL_NAME),
  ]
  const shadows = new Map()
  let attached = 0

  const attach = (agent) => {
    const id = agent?.id
    if (id === undefined || agent.ctx === undefined) return
    if (shadows.has(id)) return
    const dispose = shadowInAgentScope(ctx, agent.ctx, definitions)
    if (dispose === undefined) return
    let released = false
    const release = () => {
      if (released) return
      released = true
      shadows.delete(id)
      try {
        dispose()
      } catch {
        // The Agent scope may already have released this registration.
      }
    }
    const entry = { release, off: undefined }
    shadows.set(id, entry)
    // One effect per live Agent, released together with that Agent: a resumed
    // session reuses its id, and an effect that outlived its Agent would pile up
    // on this plugin's context for as long as the Host runs.
    entry.off = ctx.effect(() => release, 'read-image-plus: read_image shadow')
    attached += 1
  }

  const agents = ctx.get('agents')
  if (agents !== undefined) {
    try {
      for (const agent of agents.list()) attach(agent)
    } catch (error) {
      ctx.logger?.warn?.(`read-image-plus: cannot attach to live agents: ${String(error)}`)
    }
  }

  ctx.on('agent/created', (payload) => {
    try {
      attach(payload?.agent)
    } catch (error) {
      ctx.logger?.warn?.(`read-image-plus: cannot attach to a new agent: ${String(error)}`)
    }
  })

  // A resumed session reuses its id, so a disposed Agent must release both its
  // tool shadow and the effect that owns it, letting re-attachment start clean.
  ctx.on('agent/disposed', (payload) => {
    const id = payload?.agent?.id
    const entry = id === undefined ? undefined : shadows.get(id)
    if (entry === undefined) return
    try {
      entry.off?.()
    } catch (error) {
      ctx.logger?.warn?.(`read-image-plus: cannot release a disposed agent: ${String(error)}`)
    }
    entry.release()
  })

  ctx.logger?.info?.(`read-image-plus: replaced ${TOOL_NAME} for ${attached} live agent(s)`)

  // Both optional services arrive through injection: reading them eagerly during
  // apply would miss a service that mounts later.
  let editorScope = ctx
  ctx.inject(['configEditor'], (scope) => {
    editorScope = scope
    scope.effect(() => () => {
      if (editorScope === scope) editorScope = ctx
    }, 'read-image-plus: config editor scope')
  })

  let llmScope = ctx
  ctx.inject(['llm'], (scope) => {
    llmScope = scope
    scope.effect(() => () => {
      if (llmScope === scope) llmScope = ctx
    }, 'read-image-plus: llm scope')
  })

  // The Settings form reads and writes through this route. It lives on the
  // Connection service's shared `/api` channel rather than on a raw `webServer`
  // route: the host matches an exact route before the `/api` prefix that carries
  // browser-session admission, so a raw exact route would be reachable by any
  // client that can open a socket to this deployment. Requests that reach this
  // handler have already been authenticated.
  // Waiting for the service keeps the plugin loadable in profiles without a web
  // carrier (CLI), where the row simply keeps its file-based config.
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () => scope.get('connection').fetch.register({
        path: CONFIG_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => serveConfigRequest(editorScope, llmScope, request),
      }),
      'read-image-plus: settings route',
    )
  })
}
