/**
 * 在 ctx.llm 上为 `bailian` 提供方路由注册一个 BailianAdapter。
 * 连接事实按请求解析而非加载时冻结：插件把自己的 cordis.yml 条目配置
 * 分层到可选的 `llm-bailian-kimi` 用户设置段（ctx.settings）之下，
 * API key 通过凭证 seam（ctx.credentials）解析，
 * 因此改 baseURL / 模型目录 / key 都会在下一次请求生效而无需重启，
 * 进行中的流则保持它开始时的那份事实。
 * @module dsh-llm-bailian-kimi
 */
import z from '@deepseek-ai/schemastery'
import { assertUsableApiKey, LlmError } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import {
  BailianAdapter,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} from './adapter.js'

export { BailianAdapter, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, DEFAULT_STREAM_IDLE_TIMEOUT_MS } from './adapter.js'

export const name = 'llm-bailian-kimi'
export const inject = ['llm']

const NS = settingsNamespace('llm-bailian-kimi')
const DEFAULT_API_KEY_ENV = 'DASHSCOPE_API_KEY'
/** 本插件拥有的唯一提供方路由。 */
const PROVIDER = 'bailian-kimi'
/** 百炼 OpenAI 兼容端点。 */
export const PUBLIC_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'

const DEFAULT_MODELS = [
  {
    id: 'kimi/kimi-k3',
    name: 'Kimi K3 · 百炼',
    description: '1M 上下文 · 支持图片',
    contextWindow: 1_000_000,
    input: ['text', 'image'],
  },
]

const catalogModel = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  // 声明图片才让该模型在 DSH 里可以收图；不声明即文本单模态。
  input: z.array(z.union(['text', 'image'])),
})

export const Config = z.object({
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(PUBLIC_BASE_URL),
  reasoningEffort: z.union(['high', 'max']).default('max'),
  maxTokens: z.number().step(1).min(1).default(DEFAULT_MAX_TOKENS),
  defaultContextWindow: z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW),
  models: z.array(catalogModel).default(DEFAULT_MODELS),
  headers: z.dict(z.string()).default({}),
  streamIdleTimeoutMs: z.number().min(1).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
})

/** 解析、校验并脱离引用地拷出模型目录。 */
function resolveModels(models) {
  const seen = new Set()
  return (models ?? DEFAULT_MODELS).map((model) => {
    if (!model.id || model.id.length === 0) throw new Error('llm-bailian-kimi: catalog model ids must be non-empty')
    if (seen.has(model.id)) throw new Error(`llm-bailian-kimi: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.description === undefined ? {} : { description: model.description },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
      ...model.input === undefined || model.input.length === 0 ? {} : { input: [...model.input] },
    }
  })
}

/**
 * 从原始配置到已校验连接事实的唯一显式解析步骤。
 * @param {object} config - 原始插件配置或已解析的设置快照。
 * @returns 已校验的连接事实，外加凭证引用。
 */
export function resolveAdapterOptions(config) {
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) {
    throw new Error('llm-bailian-kimi: streamIdleTimeoutMs must be a positive finite number')
  }
  return {
    apiKeyEnv: credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV),
    baseURL: (config.baseURL ?? PUBLIC_BASE_URL).replace(/\/+$/, ''),
    defaults: { reasoningEffort: config.reasoningEffort ?? 'max' },
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    models: resolveModels(config.models),
    headers: { ...config.headers },
    streamIdleTimeoutMs,
  }
}

export function apply(ctx, config) {
  let current = () => config
  let lastRaw
  let lastGood
  const options = () => {
    const raw = current()
    if (raw === lastRaw && lastGood !== undefined) return lastGood
    try {
      const next = resolveAdapterOptions(raw)
      lastRaw = raw
      lastGood = next
      return next
    } catch (error) {
      // 静态组合在任何注册之前就完成解析，所以这条分支只会看到
      // 一份实时设置快照没通过 schema 之外的约束：
      // 继续用上一份有效事实，并对每份坏快照说明一次。
      if (lastGood === undefined) throw error
      lastRaw = raw
      ctx.logger.error('llm-bailian-kimi: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
      return lastGood
    }
  }
  options()

  const resolveApiKey = async (connection) => {
    // 每一项凭证事实都来自调用方的快照，因此被拒绝的设置代次
    // 不会把它的 key 泄漏到上一个端点上。
    const ref = connection.apiKeyEnv
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref)
      if (hit !== undefined) return assertUsableApiKey(hit.value, 'llm-bailian-kimi', ref)
    }
    throw new LlmError(
      `llm-bailian-kimi: no API key for provider route "${PROVIDER}"; store ${ref} through the credentials`
      + ` service (the web Models page writes it), or export ${ref} in the launching environment`,
      'MISSING_CREDENTIAL',
    )
  }

  const adapter = new BailianAdapter({
    options,
    resolveApiKey,
    resolveAttachments: () => ctx.get('attachments'),
  })

  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER, displayName: '阿里云百炼', settingsNs: NS, settingsPath: [] },
  ])
  ctx.llm.registerAdapter([PROVIDER], adapter)

  installSettingsSection(ctx, NS, Config, config, {
    setSource: (source) => { current = source },
    // 每一项连接事实都是按请求解析的，注册期没有捕获任何东西，
    // 所以这里只需要让下一次 options() 重新判断。
    onChange: () => { lastRaw = undefined },
  })
}
