/**
 * Client half of read-image-plus.
 *
 * Registering into `plugins.row.config` is what makes the row's configure
 * control appear on the bundle page in Settings: DSH ships no generic
 * schema-driven form renderer, so every plugin that wants one contributes it.
 * The key is `<package name>#<row id>` exactly as this bundle's patch declares
 * the row.
 *
 * Reading and writing the row config goes through the Host route this plugin
 * registers at `/api/read-image-plus/config`, which persists through the
 * `configEditor` service and also reports the provider routes the Host's `llm`
 * service currently serves, so the VQA route is picked from real options
 * instead of typed by hand. The route is an absolute path: the page can be
 * served under any prefix, and only `/api/...` reaches the Host's authenticated
 * channel.
 */

window.__ModuleLoader__.load({
  id: 'dsh-read-image-plus',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PACKAGE_NAME = 'dsh-read-image-plus'
    const ROW_ID = 'read-image-plus'
    const ENDPOINT = '/api/read-image-plus/config'

    /** Plain fields rendered above the route pickers. */
    const FIELDS = [
      {
        key: 'maxImages',
        label: '单次最多图片数',
        type: 'number',
        hint: '一次调用可读取的图片上限，正整数。',
      },
      {
        key: 'maxUrlBytes',
        label: '在线图片字节上限',
        type: 'number',
        hint: '下载超过此字节数即中止，默认 20971520（20 MiB）。',
      },
      {
        key: 'fetchTimeoutMs',
        label: '在线请求超时（毫秒）',
        type: 'number',
        hint: '单个 URL 的抓取超时，默认 30000。',
      },
      {
        key: 'vqaMaxTokens',
        label: 'VQA 最大输出 token',
        type: 'number',
        hint: 'prompt 回答的输出上限，默认 4096（含模型思考消耗的 token）。',
      },
      {
        key: 'vqaSystem',
        label: 'VQA system 提示词',
        type: 'text',
        hint: 'prompt 模式一次性调用的 system 提示词。',
      },
    ]

    const styles = {
      section: {
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
        padding: '2px 0 4px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
      },
      row: { display: 'flex', flexDirection: 'column', gap: '6px' },
      label: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5 },
      control: {
        boxSizing: 'border-box',
        width: '100%',
        maxWidth: '520px',
        padding: '6px 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        fontFamily: 'inherit',
      },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', paddingTop: '4px' },
      save: {
        padding: '6px 16px',
        borderRadius: '8px',
        border: 'none',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
        fontSize: '13px',
        fontWeight: 600,
        cursor: 'pointer',
      },
      discard: {
        padding: '6px 14px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        cursor: 'pointer',
      },
      status: { fontSize: '12px', lineHeight: 1.5 },
      divider: {
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        margin: '2px 0',
      },
    }

    function statusStyle(kind) {
      const color = kind === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : kind === 'ok'
          ? 'var(--dsw-alias-state-success-primary)'
          : 'var(--dsw-alias-label-secondary)'
      return { ...styles.status, color }
    }

    function endpointUrl() {
      return new URL(ENDPOINT, document.baseURI).href
    }

    async function request(method, body) {
      // A host that never answers must not leave the form stuck on "读取中…".
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20_000)
      let response
      let text
      try {
        response = await fetch(endpointUrl(), {
          method,
          credentials: 'same-origin',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        })
        text = await response.text()
      } catch (error) {
        if (controller.signal.aborted) throw new Error('宿主没有在 20 秒内响应该配置请求')
        throw error
      } finally {
        clearTimeout(timer)
      }
      let parsed
      try {
        parsed = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error(`服务返回了非 JSON 响应（HTTP ${response.status}）`)
      }
      if (parsed.ok !== true) {
        throw new Error(typeof parsed.error === 'string' ? parsed.error : `请求失败（HTTP ${response.status}）`)
      }
      return parsed
    }

    /** Server values to editable text, one entry per form field. */
    function toDraft(value) {
      const draft = {}
      for (const field of FIELDS) {
        const current = value === undefined ? undefined : value[field.key]
        draft[field.key] = current === undefined || current === null ? '' : String(current)
      }
      for (const key of ['vqaProvider', 'vqaModel', 'vqaFallbackProvider', 'vqaFallbackModel']) {
        const current = value === undefined ? undefined : value[key]
        draft[key] = current === undefined || current === null ? '' : String(current)
      }
      return draft
    }

    /** Editable text to the patch payload; empty fields clear the value. */
    function toPayload(draft) {
      const payload = {}
      for (const field of FIELDS) {
        const raw = typeof draft[field.key] === 'string' ? draft[field.key].trim() : ''
        if (raw === '') {
          payload[field.key] = null
          continue
        }
        if (field.type === 'number') {
          const parsed = Number(raw)
          if (!Number.isInteger(parsed) || parsed < 1) {
            throw new Error(`「${field.label}」需要正整数`)
          }
          payload[field.key] = parsed
          continue
        }
        payload[field.key] = raw
      }
      for (const pair of [
        {
          label: 'VQA',
          providerKey: 'vqaProvider',
          modelKey: 'vqaModel',
          missingProvider: '已选择 VQA model 但没有 provider，请先选 provider 或把 model 一并清空',
          missingModel: '已选择 VQA provider，请再选一个 model（宿主校验要求两者同时存在）',
        },
        {
          label: '备选',
          providerKey: 'vqaFallbackProvider',
          modelKey: 'vqaFallbackModel',
          missingProvider: '已选择备选 model 但没有备选 provider，请先选 provider 或把 model 一并清空',
          missingModel: '已选择备选 provider，请再选一个备选 model（宿主校验要求两者同时存在）',
        },
      ]) {
        const provider = typeof draft[pair.providerKey] === 'string' ? draft[pair.providerKey].trim() : ''
        const model = typeof draft[pair.modelKey] === 'string' ? draft[pair.modelKey].trim() : ''
        if (provider === '' && model !== '') throw new Error(pair.missingProvider)
        if (provider !== '' && model === '') throw new Error(pair.missingModel)
        payload[pair.providerKey] = provider === '' ? null : provider
        payload[pair.modelKey] = provider === '' ? null : model
      }
      return payload
    }

    function Summary() {
      return h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
        '在线图片与批量读图；prompt 模式可指定独立模型。')
    }

    function FieldRow({ field, draft, change, disabled }) {
      return h('div', { style: styles.row },
        h('label', { style: styles.label, htmlFor: `read-image-plus-${field.key}` }, field.label),
        h('input', {
          id: `read-image-plus-${field.key}`,
          style: styles.control,
          type: field.type === 'number' ? 'number' : 'text',
          inputMode: field.type === 'number' ? 'numeric' : undefined,
          min: field.type === 'number' ? 1 : undefined,
          spellCheck: false,
          value: draft[field.key] ?? '',
          onChange: event => change(field.key, event.target.value),
          disabled,
        }),
        h('div', { style: styles.hint }, field.hint))
    }

    /**
     * Provider and model pickers for one route pair, fed by the Host's live
     * `llm` directory. The primary pair answers prompts; the fallback pair only
     * takes over when the session model cannot receive images.
     */
    function RouteFields({ routes, draft, change, disabled, kind }) {
      const fallback = kind === 'fallback'
      const providerKey = fallback ? 'vqaFallbackProvider' : 'vqaProvider'
      const modelKey = fallback ? 'vqaFallbackModel' : 'vqaModel'
      const providerLabel = fallback ? '备选 provider（可选）' : 'VQA provider'
      const modelLabel = fallback ? '备选 model（可选）' : 'VQA model'
      const emptyProvider = fallback ? '（不启用备选）' : '（沿用当前模型路由）'
      const emptyModel = fallback ? '（不启用备选）' : '（沿用当前模型路由）'
      const provider = draft[providerKey] ?? ''
      const model = draft[modelKey] ?? ''

      // Only models that declare image input can serve a VQA call, so both
      // pickers are restricted to them. A route that offers none stays visible
      // as an explanation instead of silently vanishing from the list.
      const capable = routes
        .map(route => ({ ...route, models: route.models.filter(item => item.image) }))
        .filter(route => route.models.length > 0)
      const known = capable.find(route => route.id === provider)
      const models = known === undefined ? [] : known.models
      const providerMissing = provider !== '' && !routes.some(route => route.id === provider)
      const providerUnusable = provider !== '' && known === undefined && !providerMissing
      const modelMissing = model !== '' && !models.some(item => item.id === model)
      // A stored value that the directory does not offer (an unregistered
      // provider, or one without image models) stays editable, not wiped.
      const modelNeedsText = provider !== '' && (models.length === 0 || modelMissing)

      // No live directory (for example a build without the `llm` service):
      // fall back to free text so the fields stay usable.
      if (routes.length === 0) {
        return h(React.Fragment, null,
          h('div', { style: styles.row },
            h('label', { style: styles.label, htmlFor: `read-image-plus-${providerKey}` }, providerLabel),
            h('input', {
              id: `read-image-plus-${providerKey}`,
              style: styles.control,
              type: 'text',
              spellCheck: false,
              value: provider,
              onChange: event => change(providerKey, event.target.value),
              disabled,
            }),
            h('div', { style: styles.hint }, fallback
              ? '宿主没有报告任何已配置的提供商，只能手填 provider id；留空表示不启用备选。'
              : '宿主没有报告任何已配置的提供商，只能手填 provider id；留空沿用当前模型路由。')),
          h('div', { style: styles.row },
            h('label', { style: styles.label, htmlFor: `read-image-plus-${modelKey}` }, modelLabel),
            h('input', {
              id: `read-image-plus-${modelKey}`,
              style: styles.control,
              type: 'text',
              spellCheck: false,
              value: model,
              onChange: event => change(modelKey, event.target.value),
              disabled,
            }),
            h('div', { style: styles.hint }, '需与 provider 同时填写。')))
      }

      const label = route => (route.name === route.id ? route.id : `${route.name}（${route.id}）`)
      const providerOptions = [h('option', { key: '', value: '' }, emptyProvider)]
      for (const route of capable) {
        providerOptions.push(h('option', { key: route.id, value: route.id }, label(route)))
      }
      for (const route of routes) {
        if (route.id === provider || capable.some(item => item.id === route.id)) continue
        providerOptions.push(h('option', { key: `no-image:${route.id}`, value: route.id, disabled: true },
          `${label(route)} · 无声明图片输入的模型`))
      }
      if (providerMissing || providerUnusable) {
        providerOptions.push(h('option', { key: `saved:${provider}`, value: provider },
          `已配置：${provider}${providerUnusable ? '（无声明图片输入的模型）' : '（当前未注册）'}`))
      }

      const modelOptions = []
      if (provider === '') {
        modelOptions.push(h('option', { key: '', value: '' }, emptyModel))
      } else if (models.length === 0) {
        modelOptions.push(h('option', { key: '', value: '' }, '（没有可选的图片模型）'))
      } else {
        for (const item of models) {
          modelOptions.push(h('option', { key: item.id, value: item.id }, item.name || item.id))
        }
        if (modelMissing) {
          modelOptions.push(h('option', { key: `saved:${model}`, value: model },
            `已配置：${model}（当前未声明图片输入）`))
        }
      }

      const onProvider = (event) => {
        const next = event.target.value
        change(providerKey, next)
        if (next === '') {
          change(modelKey, '')
          return
        }
        // Keep the pair valid: adopt the first image-capable model.
        const preferred = capable.find(route => route.id === next)?.models[0]
        change(modelKey, preferred === undefined ? '' : preferred.id)
      }

      return h(React.Fragment, null,
        h('div', { style: styles.row },
          h('label', { style: styles.label, htmlFor: `read-image-plus-${providerKey}` }, providerLabel),
          h('select', {
            id: `read-image-plus-${providerKey}`,
            style: styles.control,
            value: provider,
            onChange: onProvider,
            disabled,
          }, providerOptions),
          h('div', { style: styles.hint }, fallback
            ? '只列出至少有一个「声明支持图片输入」模型的提供商；留空表示不启用备选。备选只在主路由（未配置 VQA 路由时即会话模型）不能收图时接管。'
            : '只列出至少有一个「声明支持图片输入」模型的提供商；灰显项是本机已注册但不能用于读图的路由。留空则沿用调用方 Agent 的当前路由。')),
        h('div', { style: styles.row },
          h('label', { style: styles.label, htmlFor: `read-image-plus-${modelKey}` }, modelLabel),
          modelNeedsText
            ? h('input', {
              id: `read-image-plus-${modelKey}`,
              style: styles.control,
              type: 'text',
              spellCheck: false,
              value: model,
              placeholder: providerMissing
                ? 'provider 未在本机注册，请手填 model id'
                : '该 provider 没有声明图片输入的模型，只能手填',
              onChange: event => change(modelKey, event.target.value),
              disabled,
            })
            : h('select', {
              id: `read-image-plus-${modelKey}`,
              style: styles.control,
              value: model,
              onChange: event => change(modelKey, event.target.value),
              disabled: disabled || provider === '',
            }, modelOptions),
          h('div', { style: styles.hint },
            provider === ''
              ? '先选择 provider，这里才会列出它声明支持图片输入的模型。'
              : modelNeedsText
                ? '当前选择没有可用的图片模型，只能手填 model id；仍需与 provider 成对。'
                : `该 provider 有 ${models.length} 个声明支持图片输入的模型，全部可选。`)),
        h('div', { style: styles.divider }))
    }

    function ConfigPage() {
      const [draft, setDraft] = React.useState(undefined)
      const [routes, setRoutes] = React.useState([])
      const [status, setStatus] = React.useState({ kind: 'loading', text: '读取中…' })
      const [saving, setSaving] = React.useState(false)

      const load = React.useCallback(async () => {
        try {
          const result = await request('GET')
          setDraft(toDraft(result.value))
          setRoutes(Array.isArray(result.routes) ? result.routes : [])
          setStatus({ kind: 'idle', text: '' })
          return true
        } catch (error) {
          setStatus({ kind: 'error', text: `读取失败：${error.message}` })
          return false
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      const change = (key, value) => {
        setDraft(previous => ({ ...(previous ?? {}), [key]: value }))
        setStatus({ kind: 'idle', text: '' })
      }

      const save = async () => {
        setSaving(true)
        setStatus({ kind: 'idle', text: '保存中…' })
        try {
          const payload = toPayload(draft ?? {})
          await request('POST', payload)
          // Reload first, then report the save: `load()` clears the status line,
          // so setting the confirmation before it would erase it immediately.
          const reloaded = await load()
          if (reloaded) {
            setStatus({ kind: 'ok', text: '已保存。配置变更会重启本插件，下一轮对话即生效。' })
          }
        } catch (error) {
          setStatus({ kind: 'error', text: `保存失败：${error.message}` })
        } finally {
          setSaving(false)
        }
      }

      const discard = async () => {
        setStatus({ kind: 'idle', text: '读取中…' })
        await load()
      }

      if (draft === undefined) {
        return h('div', { style: styles.section },
          h('div', { style: statusStyle(status.kind), role: 'status' }, status.text))
      }

      return h('div', { style: styles.section },
        FIELDS.map(field => h(FieldRow, {
          key: field.key,
          field,
          draft,
          change,
          disabled: saving,
        })),
        h(RouteFields, { routes, draft, change, disabled: saving, kind: 'primary' }),
        h('div', { style: styles.row },
          h('div', { style: styles.label }, 'VQA 备选模型（可选）'),
          h('div', { style: styles.hint },
            '平常把上面的 VQA provider/model 留空即可继续用会话模型；会话模型不声明图片输入时，'
            + 'prompt 读图会自动交给这里的备选路由，不用来回改配置。备选本身也必须是声明支持图片输入的模型。')),
        h(RouteFields, { routes, draft, change, disabled: saving, kind: 'fallback' }),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: { ...styles.save, opacity: saving ? 0.6 : 1 },
            onClick: save,
            disabled: saving,
          }, saving ? '保存中…' : '保存'),
          h('button', {
            type: 'button',
            style: styles.discard,
            onClick: discard,
            disabled: saving,
          }, '重新读取'),
          status.text === ''
            ? null
            : h('span', { style: statusStyle(status.kind), role: 'status' }, status.text)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const view = slotProps => (slotProps && slotProps.view === 'summary'
          ? h(Summary)
          : h(ConfigPage))
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: `${PACKAGE_NAME}#${ROW_ID}`,
        }, view))
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
        }, view))
      },
    }
  },
})
