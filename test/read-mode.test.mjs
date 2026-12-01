/**
 * Regression tests for the read-mode decision this plugin makes before it
 * touches any service.
 *
 * The bug these cover: a session whose model declares no image input, with a
 * VQA route configured, used to reject `read_image` without a prompt even
 * though the configured route could have answered it.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig, selectReadMode } from '../index.js'

test('attach when the calling model declares image input', () => {
  const decision = selectReadMode({ callingCapability: 'yes', hasVqaRoute: true })
  assert.equal(decision.mode, 'attach')
})

test('a text-only session with a VQA route is told to retry with a prompt', () => {
  const decision = selectReadMode({ callingCapability: 'no', hasVqaRoute: true })
  assert.equal(decision.mode, 'retry')
  assert.equal(decision.reason, 'prompt-required-for-vqa')
})

test('attach when the calling route cannot be probed and a VQA route is configured', () => {
  const decision = selectReadMode({ callingCapability: 'unknown', hasVqaRoute: true })
  assert.equal(decision.mode, 'attach')
})

test('attach when the calling route is unknown and no VQA route is configured', () => {
  const decision = selectReadMode({ callingCapability: 'unknown', hasVqaRoute: false })
  assert.equal(decision.mode, 'attach')
})

test('refuse a text-only calling model without a VQA route', () => {
  const decision = selectReadMode({ callingCapability: 'no', hasVqaRoute: false })
  assert.equal(decision.mode, null)
})

test('a prompt always uses one-shot VQA', () => {
  for (const callingCapability of ['yes', 'no', 'unknown']) {
    for (const hasVqaRoute of [true, false]) {
      const decision = selectReadMode({ prompt: 'what is on screen?', callingCapability, hasVqaRoute })
      assert.equal(decision.mode, 'vqa')
    }
  }
})

test('config defaults keep the VQA route unset', () => {
  const config = resolveConfig({})
  assert.equal(config.vqaProvider, undefined)
  assert.equal(config.vqaModel, undefined)
  assert.equal(config.vqaMaxTokens, 4096)
})

test('config rejects a half-configured VQA route', () => {
  assert.throws(() => resolveConfig({ vqaProvider: 'litellm' }), /set together/)
  assert.throws(() => resolveConfig({ vqaModel: 'Qwen3.8-27B' }), /set together/)
})

test('config clears an empty route field from the form', () => {
  const config = resolveConfig({ vqaProvider: '', vqaModel: '' })
  assert.equal(config.vqaProvider, undefined)
  assert.equal(config.vqaModel, undefined)
})

test('config rejects an empty system prompt', () => {
  assert.throws(() => resolveConfig({ vqaSystem: '  ' }), /non-empty string/)
})
