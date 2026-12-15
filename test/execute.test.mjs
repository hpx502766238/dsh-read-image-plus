/**
 * End-to-end checks of the `read_image` replacement against a fake host.
 *
 * These drive the real `apply()` and the real `execute()` (attachment saving,
 * prompt handling, rendering) with only the host services stubbed, so the
 * regression that rejected a text-only session is covered where it happened:
 * in tool execution, not only in the decision helper.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, resolveConfig, shouldUseFallback } from '../index.js'

/** Bytes of a 1x1 PNG; the plugin only needs a supported signature. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

/** Bytes of a JPEG header, used to prove the extension does not win. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])

/** Build a fake host plus the registered tool definition. */
function mountHost(options = {}) {
  const registered = []
  const streamed = []
  const saved = []
  const routes = []
  const writes = []
  const disposed = []
  const effectCleanups = []
  const probeSignals = []
  const bytes = options.readBytes ?? PNG
  const chunks = options.chunks ?? [
    { type: 'reasoning-delta', text: 'thinking' },
    { type: 'text-delta', text: 'a screenshot of a settings page' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const routeInfo = options.routeInfo ?? {
    'glm/GLM-5.3': { inputModalities: ['text'] },
    'litellm/Qwen3.8-27B': { inputModalities: ['text', 'image'] },
  }
  const entry = { id: 'read-image-plus', options: { id: 'read-image-plus' } }
  const services = {
    llm: {
      resolveModelInfo(provider, model, signal) {
        probeSignals.push(signal)
        const info = routeInfo[`${provider}/${model}`]
        if (info === undefined || options.probeThrows === true) {
          throw new Error(`unknown route ${provider}/${model}`)
        }
        return info
      },
      listProviders() {
        return [{ id: 'litellm', name: 'LiteLLM' }]
      },
      listModels() {
        return [{ id: 'Qwen3.8-27B', name: 'Qwen 3.8', inputModalities: ['text', 'image'] }]
      },
      async *stream(request) {
        streamed.push(request)
        for (const chunk of chunks) yield chunk
      },
    },
    fs: {
      resolve(source) {
        return { displayPath: source }
      },
      stat() {
        return options.stat ?? { type: 'file' }
      },
      readBytes() {
        return bytes
      },
    },
    attachments: {
      imageLimits: {
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
        maxImageBytes: 20 * 1024 * 1024,
        maxMessageImageBytes: 20 * 1024 * 1024,
      },
      saveImage({ mediaType, name }) {
        const ref = { attachmentId: `att-${saved.length}`, mediaType, bytes: bytes.byteLength, width: 1, height: 1, name }
        saved.push(ref)
        return ref
      },
    },
    workingDirectory: {
      ensure() {
        return 'C:/work'
      },
    },
    agents: {
      list() {
        return [{ id: 'agent-1', ctx: agentContext }]
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {}
        },
      },
    },
    configEditor: {
      entries() {
        return [entry]
      },
      configuration() {
        return [{ entry, inherited: options.storedConfig ?? {}, override: {} }]
      },
      async edit(target, update) {
        writes.push({ target, value: update({ ...(options.storedConfig ?? {}) }) })
      },
    },
    ...options.services,
  }
  const agentContext = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          disposed.push(definition)
        }
      },
    },
  }
  /** Mirror the Cordis effect contract: run now, collect the disposer, hand back an idempotent one. */
  const runEffect = (execute) => {
    const disposables = [execute()].filter(value => typeof value === 'function')
    effectCleanups.push(disposables)
    let spent = false
    return () => {
      if (spent) return
      spent = true
      for (const dispose of disposables.reverse()) dispose()
    }
  }
  const listeners = []
  const pluginContext = {
    get: name => services[name],
    on(event, listener) {
      listeners.push({ event, listener })
    },
    effect: execute => runEffect(execute),
    inject(dependencies, callback) {
      if (dependencies.some(name => services[name] === undefined)) return
      callback({ get: name => services[name], effect: execute => runEffect(execute), on: () => {} })
    },
    logger: { info: () => {}, warn: () => {} },
  }
  apply(pluginContext, options.config ?? {})
  if (options.noAgents !== true) {
    assert.equal(registered.length, 2, 'the plugin must register the shadow and its PTC-safe alias')
  }
  return {
    definition: registered.find(item => item.name === 'read_image'),
    ptcDefinition: registered.find(item => item.name === 'read_image_plus'),
    streamed,
    saved,
    routes,
    writes,
    disposed,
    probeSignals,
    emit(event, payload) {
      for (const item of listeners) if (item.event === event) item.listener(payload)
    },
  }
}

/** A tool execution pinned to one calling route. */
function execution(provider, model) {
  return {
    signal: new AbortController().signal,
    agent: {
      id: 'agent-1',
      options: { provider, model },
      session: { requestHeader: () => ({ config: { provider, model } }) },
    },
  }
}

/** Mark an execution as a PTC nested call, as ToolExecution.parent does in the Host. */
function ptcExecution(provider, model) {
  return {
    ...execution(provider, model),
    parent: { token: Symbol('ptc-run'), host: undefined },
  }
}


test('a text-only session is told to retry with a prompt when a VQA route exists', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, execution('glm', 'GLM-5.3')),
    (error) => {
      assert.match(error.message, /without a prompt/u)
      assert.match(error.message, /GLM-5\.3/u)
      assert.match(error.message, /litellm\/Qwen3\.8-27B/u)
      assert.match(error.message, /Call read_image again with the same sources plus a "prompt"/u)
      return true
    },
  )
  assert.equal(host.streamed.length, 0, 'the refusal must not spend a model call')
  assert.equal(host.saved.length, 0, 'nothing is saved when the call cannot be served')
})

test('retrying with a prompt reads through the configured VQA route', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    execution('glm', 'GLM-5.3'),
  )
  assert.equal(value.mode, 'vqa')
  assert.equal(value.answer, 'a screenshot of a settings page')
  assert.equal(value.prompt, 'what is on screen?')
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
  assert.equal(host.streamed.length, 1)
  assert.equal(host.streamed[0].provider, 'litellm')
  // The VQA request carries the image block, not the calling session.
  const content = host.streamed[0].messages[0].content
  assert.equal(content[0].type, 'text')
  assert.equal(content[1].type, 'image')

  const rendered = host.definition.output.render({ sources: ['C:/work/shot.png'] }, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /a screenshot of a settings page/u)
  assert.doesNotMatch(rendered[0].text, /<note>/u)
})

test('an image-capable session still attaches the images without a prompt', async () => {
  const host = mountHost({ config: {} })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'] },
    execution('litellm', 'Qwen3.8-27B'),
  )
  assert.equal(value.mode, 'attach')
  assert.equal(value.answer, undefined)
  assert.equal(host.streamed.length, 0)

  const rendered = host.definition.output.render({ sources: ['C:/work/shot.png'] }, value)
  assert.equal(rendered.length, 2)
  assert.equal(rendered[1].type, 'image')
})

test('PTC redirects multi-image and prompt reads from read_image before doing any work', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  for (const args of [
    { sources: ['C:/work/one.png', 'C:/work/two.png'] },
    { sources: ['C:/work/one.png'], prompt: 'what is on screen?' },
  ]) {
    await assert.rejects(
      host.definition.execute(args, ptcExecution('litellm', 'Qwen3.8-27B')),
      (error) => {
        assert.match(error.message, /tools\.read_image_plus/u)
        assert.match(error.message, /inspect/u)
        return true
      },
    )
  }
  assert.equal(host.saved.length, 0, 'the redirect must happen before reading or saving images')
  assert.equal(host.streamed.length, 0, 'the redirect must not spend a VQA call')
})

test('the PTC alias returns a generic value reference for every image', async () => {
  const host = mountHost({ config: {} })
  const args = { sources: ['C:/work/one.png', 'C:/work/two.png'] }
  const value = await host.ptcDefinition.execute(args, ptcExecution('litellm', 'Qwen3.8-27B'))
  assert.equal(value.mode, 'attach')
  assert.equal(value.images.length, 2)
  const aliasRequired = host.ptcDefinition.output.schema.properties.images.items.required
  assert.ok(aliasRequired.includes('type') && aliasRequired.includes('attachment'))
  assert.equal(host.definition.output.schema.properties.images.items.required.includes('attachment'), false)

  const content = host.ptcDefinition.output.render(args, value)
  const finalImages = content.filter(block => block.type === 'image')
  assert.equal(finalImages.length, 2)
  const finalRefs = new Map(finalImages.map(block => [block.attachment.attachmentId, block.attachment]))
  for (const image of value.images) {
    // These are the exact fields substituteProgramImages() looks for. Every
    // finalized image has a matching value entry, so none is deferred/lost.
    assert.equal(image.type, 'image')
    assert.deepEqual(image.attachment, finalRefs.get(image.attachment.attachmentId))
  }

  // The original read_image value remains backward-compatible.
  const single = await host.definition.execute(
    { sources: ['C:/work/single.png'] },
    ptcExecution('litellm', 'Qwen3.8-27B'),
  )
  assert.equal(single.images.length, 1)
  assert.equal(single.images[0].type, undefined)
  assert.equal(single.images[0].attachment, undefined)
})

test('the PTC alias returns prompt answers without an image block', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  const value = await host.ptcDefinition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    ptcExecution('glm', 'GLM-5.3'),
  )
  assert.equal(value.mode, 'vqa')
  assert.equal(value.answer, 'a screenshot of a settings page')
  assert.equal(host.streamed.length, 1)
  const content = host.ptcDefinition.output.render({}, value)
  assert.equal(content.length, 1)
  assert.equal(content[0].type, 'text')
  assert.match(content[0].text, /a screenshot of a settings page/u)
})

test('a text-only PTC session is told to retry through the alias', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, ptcExecution('glm', 'GLM-5.3')),
    (error) => {
      assert.match(error.message, /tools\.read_image_plus/u)
      assert.match(error.message, /same sources plus a "prompt"/u)
      assert.doesNotMatch(error.message, /Call read_image again/u)
      return true
    },
  )
  await assert.rejects(
    host.ptcDefinition.execute({ sources: ['C:/work/shot.png'] }, ptcExecution('glm', 'GLM-5.3')),
    /Call read_image_plus again with the same sources plus a "prompt"/u,
  )
})

test('a text-only session without a VQA route gets an actionable error', async () => {
  const host = mountHost({ config: {} })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, execution('glm', 'GLM-5.3')),
    (error) => {
      assert.match(error.message, /GLM-5\.3/u)
      assert.match(error.message, /config\.vqaProvider/u)
      return true
    },
  )
  assert.equal(host.saved.length, 0)
})

test('a prompt still answers through the calling route when no VQA route is configured', async () => {
  const host = mountHost({ config: {} })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    execution('litellm', 'Qwen3.8-27B'),
  )
  assert.equal(value.mode, 'vqa')
  assert.equal(value.fallbackUsed, false)
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
})

test('a prompt in a text-only session is answered by the configured fallback route', async () => {
  const host = mountHost({ config: { vqaFallbackProvider: 'litellm', vqaFallbackModel: 'Qwen3.8-27B' } })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    execution('glm', 'GLM-5.3'),
  )
  assert.equal(value.mode, 'vqa')
  assert.equal(value.fallbackUsed, true)
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
  assert.equal(host.streamed.length, 1, 'exactly one model call answers the prompt')
  assert.equal(host.streamed[0].provider, 'litellm')
  assert.equal(host.streamed[0].model, 'Qwen3.8-27B')

  // The calling model never saw the image, so the rendered result names the
  // route that actually looked at it.
  const rendered = host.definition.output.render({ sources: ['C:/work/shot.png'] }, value)
  assert.match(rendered[0].text, /<answeredBy>litellm\/Qwen3\.8-27B \(fallback route\)<\/answeredBy>/u)
  assert.match(rendered[0].text, /a screenshot of a settings page/u)
})

test('the fallback route never answers a prompt-less call by itself', async () => {
  const host = mountHost({ config: { vqaFallbackProvider: 'litellm', vqaFallbackModel: 'Qwen3.8-27B' } })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, execution('glm', 'GLM-5.3')),
    (error) => {
      assert.match(error.message, /without a prompt/u)
      assert.match(error.message, /GLM-5\.3/u)
      assert.match(error.message, /litellm\/Qwen3\.8-27B/u)
      assert.match(error.message, /Call read_image again with the same sources plus a "prompt"/u)
      return true
    },
  )
  assert.equal(host.streamed.length, 0, 'a fallback does not turn a silent attach into a model call')
  assert.equal(host.saved.length, 0)
})

test('an explicitly configured VQA route is trusted instead of being replaced by the fallback', async () => {
  const host = mountHost({
    config: {
      vqaProvider: 'litellm',
      vqaModel: 'text-only-model',
      vqaFallbackProvider: 'litellm',
      vqaFallbackModel: 'Qwen3.8-27B',
    },
    routeInfo: {
      'glm/GLM-5.3': { inputModalities: ['text'] },
      'litellm/text-only-model': { inputModalities: ['text'] },
    },
  })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    execution('glm', 'GLM-5.3'),
  )
  assert.equal(value.fallbackUsed, false, 'the directory must not overrule an explicit choice')
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'text-only-model' })
})

test('the fallback answers when the calling route cannot be resolved at all', async () => {
  const host = mountHost({ config: { vqaFallbackProvider: 'litellm', vqaFallbackModel: 'Qwen3.8-27B' } })
  const exec = {
    signal: new AbortController().signal,
    agent: { id: 'agent-2', options: {}, session: { requestHeader: () => ({}) } },
  }
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    exec,
  )
  assert.equal(value.mode, 'vqa')
  assert.equal(value.fallbackUsed, true)
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
})

test('the fallback pair is validated as a pair and may be cleared with empty strings', () => {
  assert.throws(
    () => resolveConfig({ vqaFallbackProvider: 'litellm' }),
    /vqaFallbackProvider and config\.vqaFallbackModel must be set together/u,
  )
  assert.throws(
    () => resolveConfig({ vqaFallbackModel: 'Qwen3.8-27B' }),
    /must be set together/u,
  )
  assert.equal(resolveConfig({ vqaFallbackProvider: '  ', vqaFallbackModel: '' }).vqaFallbackProvider, undefined)
  assert.equal(
    resolveConfig({ vqaFallbackProvider: 'litellm', vqaFallbackModel: 'Qwen3.8-27B' }).vqaFallbackModel,
    'Qwen3.8-27B',
  )
})

test('only a text-only implicit route hands the prompt to the fallback', () => {
  assert.equal(shouldUseFallback({ hasFallback: true, configuredPreferred: false, preferredCapability: 'no' }), true)
  assert.equal(shouldUseFallback({ hasFallback: false, configuredPreferred: false, preferredCapability: 'no' }), false)
  assert.equal(shouldUseFallback({ hasFallback: true, configuredPreferred: true, preferredCapability: 'no' }), false)
  assert.equal(shouldUseFallback({ hasFallback: true, configuredPreferred: false, preferredCapability: 'unknown' }), false)
  assert.equal(shouldUseFallback({ hasFallback: true, configuredPreferred: false, preferredCapability: 'yes' }), false)
})

test('the file signature wins over a wrong extension', async () => {
  // A .png that actually holds JPEG bytes would be stored as image/png by an
  // extension-trusting reader and then fail to render.
  const host = mountHost({ config: {}, readBytes: JPEG })
  const value = await host.definition.execute(
    { sources: ['C:/work/shot.png'] },
    execution('litellm', 'Qwen3.8-27B'),
  )
  assert.equal(value.images[0].mediaType, 'image/jpeg')
  assert.equal(host.saved[0].mediaType, 'image/jpeg')
})

test('a file whose content is not an image is refused even when the extension lies', async () => {
  const host = mountHost({ config: {}, readBytes: new TextEncoder().encode('<html>nope</html>') })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, execution('litellm', 'Qwen3.8-27B')),
    (error) => {
      assert.match(error.message, /not a supported image format/u)
      assert.match(error.message, /\.png extension claims image\/png/u)
      return true
    },
  )
  assert.equal(host.saved.length, 0)
})

test('an error finish without a failure message still reports something actionable', async () => {
  const host = mountHost({
    config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' },
    chunks: [{ type: 'finish', reason: { kind: 'error' } }],
  })
  await assert.rejects(
    host.definition.execute(
      { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
      execution('glm', 'GLM-5.3'),
    ),
    (error) => {
      assert.match(error.message, /cannot answer the prompt: the model route reported an error/u)
      return true
    },
  )
})

test('a file over the per-image limit is refused before it is read', async () => {
  const host = mountHost({ config: {}, stat: { type: 'file', size: 64 * 1024 * 1024 } })
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/huge.png'] }, execution('litellm', 'Qwen3.8-27B')),
    (error) => {
      assert.match(error.message, /over the deployment's/u)
      assert.match(error.message, /per-image limit/u)
      return true
    },
  )
  assert.equal(host.saved.length, 0)
})

test('a session whose requestHeader throws degrades to the unknown route instead of crashing', async () => {
  const host = mountHost({ config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' } })
  const throwing = execution('glm', 'GLM-5.3')
  throwing.agent.session.requestHeader = () => {
    throw new Error('session not ready')
  }
  // The route still resolves from `agent.options`, so the prompt-less call gets
  // the normal retry-with-prompt refusal instead of crashing on the exception.
  await assert.rejects(
    host.definition.execute({ sources: ['C:/work/shot.png'] }, throwing),
    (error) => {
      assert.match(error.message, /without a prompt/u)
      return true
    },
  )

  const answered = await host.definition.execute(
    { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
    throwing,
  )
  assert.equal(answered.mode, 'vqa')
  assert.deepEqual(answered.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
})

test('a remote image is downloaded, sniffed, and named after its URL', async () => {
  const host = mountHost({ config: {} })
  const previous = globalThis.fetch
  globalThis.fetch = async () => new Response(PNG, {
    headers: { 'content-type': 'image/png', 'content-length': String(PNG.byteLength) },
  })
  try {
    const value = await host.definition.execute(
      { sources: ['https://example.test/shots/ui%20copy.png'] },
      execution('litellm', 'Qwen3.8-27B'),
    )
    assert.equal(value.mode, 'attach')
    assert.equal(value.images[0].mediaType, 'image/png')
    assert.equal(value.images[0].name, 'ui copy.png')
    assert.equal(host.saved.length, 1)
  } finally {
    globalThis.fetch = previous
  }
})

test('a remote response over the byte cap is refused from its declared length', async () => {
  const host = mountHost({ config: { maxUrlBytes: 8 } })
  const previous = globalThis.fetch
  globalThis.fetch = async () => new Response(PNG, {
    headers: { 'content-type': 'image/png', 'content-length': String(PNG.byteLength) },
  })
  try {
    await assert.rejects(
      host.definition.execute(
        { sources: ['https://example.test/big.png'] },
        execution('litellm', 'Qwen3.8-27B'),
      ),
      (error) => {
        assert.match(error.message, /over the 8-byte remote limit/u)
        return true
      },
    )
    assert.equal(host.saved.length, 0)
  } finally {
    globalThis.fetch = previous
  }
})

test('the settings route registers on the authenticated connection channel, not a raw web route', async () => {
  const host = mountHost({ config: {} })
  assert.equal(host.routes.length, 1)
  const route = host.routes[0]
  assert.equal(route.path, '/api/read-image-plus/config')
  assert.deepEqual(route.methods, ['GET', 'POST'])
  assert.equal(route.requestBody, 'buffered')
  assert.equal(typeof route.fetch, 'function')
})

test('the settings route reads the stored row and the live provider routes', async () => {
  const host = mountHost({ config: {}, storedConfig: { maxImages: 3 } })
  const response = await host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.value.maxImages, 3)
  assert.deepEqual(body.routes, [
    {
      id: 'litellm',
      name: 'LiteLLM',
      models: [{ id: 'Qwen3.8-27B', name: 'Qwen 3.8', image: true }],
    },
  ])
})

test('the settings route writes numbers and rejects values the schema would refuse', async () => {
  const host = mountHost({ config: {} })
  const post = payload => host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))

  let response = await post({ maxImages: '4', vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B' })
  assert.equal(response.status, 200)
  assert.deepEqual(host.writes.at(-1).value, {
    maxImages: 4,
    vqaProvider: 'litellm',
    vqaModel: 'Qwen3.8-27B',
  })

  response = await post({ maxImages: 100_000 })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /maxImages 需要 1 到 64 之间的整数/u)

  response = await post({ vqaMaxTokens: 2.5 })
  assert.equal(response.status, 400)

  response = await post({ vqaProvider: 'litellm' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /同时填写或同时留空/u)

  response = await post({ maxImages: '' })
  assert.equal(response.status, 200)
  assert.equal('maxImages' in host.writes.at(-1).value, false, 'an empty field clears the override')
})

test('the settings route stores, pairs, and clears the optional fallback route', async () => {
  const host = mountHost({ config: {} })
  const post = payload => host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))

  let response = await post({ vqaFallbackProvider: 'litellm', vqaFallbackModel: 'Qwen3.8-27B' })
  assert.equal(response.status, 200)
  assert.deepEqual(host.writes.at(-1).value, {
    vqaFallbackProvider: 'litellm',
    vqaFallbackModel: 'Qwen3.8-27B',
  })

  response = await post({ vqaFallbackProvider: 'litellm' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /备选 provider 与备选 model/u)

  response = await post({ vqaFallbackProvider: null, vqaFallbackModel: null })
  assert.equal(response.status, 200)
  assert.equal('vqaFallbackProvider' in host.writes.at(-1).value, false, 'clearing removes both keys')
})

test('the settings route answers 405 for unsupported methods and 400 for a broken body', async () => {
  const host = mountHost({ config: {} })
  const put = await host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config', { method: 'PUT' }))
  assert.equal(put.status, 405)
  const broken = await host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not json',
  }))
  assert.equal(broken.status, 400)
  assert.match((await broken.json()).error, /不是合法的 JSON/u)
})

test('the settings route is skipped when no config editor is mounted', async () => {
  const host = mountHost({ config: {}, services: { configEditor: undefined } })
  assert.equal(host.routes.length, 1, 'the route itself still registers')
  const response = await host.routes[0].fetch(new Request('http://127.0.0.1/api/read-image-plus/config'))
  assert.equal(response.status, 503)
  assert.equal((await response.json()).ok, false)
})

test('the image capability probe observes the call signal', async () => {
  const host = mountHost({ config: {} })
  const exec = execution('litellm', 'Qwen3.8-27B')
  await host.definition.execute({ sources: ['C:/work/shot.png'] }, exec)
  assert.equal(host.probeSignals.length, 1)
  assert.equal(host.probeSignals[0], exec.signal)
})

test('a prompt that hits the escalation ceiling reports the ceiling, not a fake retry', async () => {
  const host = mountHost({
    config: { vqaProvider: 'litellm', vqaModel: 'Qwen3.8-27B', vqaMaxTokens: 8192 },
    chunks: [
      { type: 'reasoning-delta', text: 'thinking hard' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
  })
  await assert.rejects(
    host.definition.execute(
      { sources: ['C:/work/shot.png'], prompt: 'what is on screen?' },
      execution('glm', 'GLM-5.3'),
    ),
    (error) => {
      assert.match(error.message, /已达自动升级上限 8192/u)
      assert.doesNotMatch(error.message, /提升到/u)
      return true
    },
  )
  assert.equal(host.streamed.length, 1, 'no second call can raise the budget past the ceiling')
})

test('a remote read on an already-cancelled call never starts the download', async () => {
  const host = mountHost({ config: {} })
  const controller = new AbortController()
  controller.abort()
  const exec = { ...execution('litellm', 'Qwen3.8-27B'), signal: controller.signal }
  const previous = globalThis.fetch
  let called = false
  globalThis.fetch = async () => {
    called = true
    return new Response(PNG, { headers: { 'content-type': 'image/png' } })
  }
  try {
    await assert.rejects(
      host.definition.execute({ sources: ['http://example.test/shot.png'] }, exec),
      (error) => {
        assert.match(error.message, /the call was cancelled/u)
        return true
      },
    )
    assert.equal(called, false)
  } finally {
    globalThis.fetch = previous
  }
})

test('a disposed agent releases its tool shadow and effect so a resume can re-attach', async () => {
  const host = mountHost({ config: {} })
  // The fake host never reports its live agents here, so attach through the event.
  host.emit('agent/disposed', { agent: { id: 'agent-1' } })
  assert.equal(host.disposed.length, 2, 'disposing the agent must release both registered definitions')
})
