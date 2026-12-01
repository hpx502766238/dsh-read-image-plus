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

import { apply } from '../index.js'

/** Bytes of a 1x1 PNG; the plugin only needs a supported signature. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

/** Build a fake host plus the registered tool definition. */
function mountHost(options = {}) {
  const registered = []
  const streamed = []
  const saved = []
  const routeInfo = {
    'glm/GLM-5.3': { inputModalities: ['text'] },
    'litellm/Qwen3.8-27B': { inputModalities: ['text', 'image'] },
  }
  const services = {
    llm: {
      resolveModelInfo(provider, model) {
        const info = routeInfo[`${provider}/${model}`]
        if (info === undefined) throw new Error(`unknown route ${provider}/${model}`)
        return info
      },
      async *stream(request) {
        streamed.push(request)
        yield { type: 'reasoning-delta', text: 'thinking' }
        yield { type: 'text-delta', text: 'a screenshot of a settings page' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    fs: {
      resolve(source) {
        return { displayPath: source }
      },
      stat() {
        return { type: 'file' }
      },
      readBytes() {
        return PNG
      },
    },
    attachments: {
      imageLimits: {
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
        maxImageBytes: 20 * 1024 * 1024,
        maxMessageImageBytes: 20 * 1024 * 1024,
      },
      saveImage({ mediaType, name }) {
        const ref = { attachmentId: `att-${saved.length}`, mediaType, bytes: PNG.byteLength, width: 1, height: 1, name }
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
  }
  const agentContext = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
  }
  const pluginContext = {
    get: name => services[name],
    on: () => {},
    effect: () => {},
    inject: () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  apply(pluginContext, options.config ?? {})
  assert.equal(registered.length, 1, 'the plugin must shadow read_image in one agent scope')
  return { definition: registered[0], streamed, saved }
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
  assert.deepEqual(value.answeredBy, { provider: 'litellm', model: 'Qwen3.8-27B' })
})
