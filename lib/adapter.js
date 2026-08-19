/**
 * BailianAdapter：对百炼（OpenAI 兼容）chat-completions 端点做 fetch + SSE，
 * 产出 harness StreamChunk。适配器只管传输：连接事实通过 thunk 每次操作解析一次，
 * bearer token 通过 per-request resolver 解析，校验/分层/凭证策略归注册插件所有。
 * @module dsh-llm-bailian-kimi/adapter
 */
import {
  attributionHeaders,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmAdapter,
  LlmError,
  ProviderRequestId,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { serializeRequest } from './serialize.js'
import { parseSse } from './sse.js'
import { translate } from './translate.js'

/** 一次流式读取未产出数据的最大空闲间隔。 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
/** 未知模型的默认上下文容量。 */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000
/** 默认单请求输出上限。 */
export const DEFAULT_MAX_TOKENS = 65_536
const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

const HIGH = ReasoningEffortId('high')
const MAX = ReasoningEffortId('max')
/**
 * 提供的思考档位。刻意不提供 off：kimi-k3 不允许关思考，
 * 提供一个会被服务端 400 拒绝的档位等于埋雷。
 */
const REASONING_EFFORTS = [
  { id: HIGH, name: 'High' },
  { id: MAX, name: 'Max' },
]

function modelInfo(provider, model) {
  return {
    provider,
    id: model.id,
    name: model.name ?? model.id,
    ...model.description === undefined ? {} : { description: model.description },
    inputModalities: model.input ?? ['text'],
  }
}

function providerRetryAfterMs(value) {
  if (value === null) return undefined
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1_000
    return Number.isFinite(delay) && delay > 0 ? delay : undefined
  }
  const delay = Date.parse(value) - Date.now()
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

function requestId(headers) {
  const value = headers.get('x-request-id') ?? headers.get('x-dashscope-request-id')
  return value === null || value.length === 0 ? undefined : ProviderRequestId(value)
}

/**
 * 把 HTTP 状态映射成稳定的 LlmError code。
 * @param {number} status - 非 2xx 响应的状态码。
 * @param {object} [error] - 已解析的服务端错误体。
 * @returns 归一化后的 harness 错误码。
 */
export function httpErrorCode(status, error) {
  if (status === 401 || status === 403) return 'AUTH'
  const detail = [error?.code, error?.type, error?.message].filter(Boolean).join(' ')
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) {
    if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE
    return 'INVALID_REQUEST'
  }
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/** 百炼 LLM 适配器。一个实例服务它被注册的每个模型名（harness 模型名即 wire 模型名）。 */
export class BailianAdapter extends LlmAdapter {
  constructor(config) {
    super()
    this.config = config
  }

  providerInfo(provider) {
    return { id: provider, name: '阿里云百炼' }
  }

  listModels(provider) {
    return Promise.resolve(this.config.options().models.map(model => modelInfo(provider, model)))
  }

  resolveModel(provider, model) {
    const connection = this.config.options()
    const configured = connection.models.find(entry => entry.id === model)
    return Promise.resolve({
      ...configured === undefined
        ? { provider, id: model, name: model, inputModalities: ['text'] }
        : modelInfo(provider, configured),
      context: { contextWindow: configured?.contextWindow ?? connection.defaultContextWindow },
      defaultMaxTokens: configured?.maxTokens ?? connection.maxTokens,
      reasoning: {
        efforts: REASONING_EFFORTS,
        defaultEffort: connection.defaults.reasoningEffort === 'high' ? HIGH : MAX,
      },
    })
  }

  async * stream(options) {
    // 一次 stream 调用只解析一次：连接事实与凭证在此冻结并覆盖整个请求，
    // 因此进行中的流不会观察到配置变更，下一次调用则重新解析。
    const connection = this.config.options()
    const apiKey = await this.config.resolveApiKey(connection)
    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    // 显式 dispose 而非 `using`：Node 22 的原生 ESM 还不支持显式资源管理语法，
    // 而本插件刻意不带构建步骤。
    const watchdog = idleWatchdog(upstream, connection.streamIdleTimeoutMs, STREAM_IDLE_TIMEOUT_CODE)
    const iterator = this.request(
      options,
      watchdog.signal,
      connection,
      apiKey,
      () => { watchdog.pulse() },
    )[Symbol.asyncIterator]()
    let exhausted = false
    try {
      while (true) {
        const result = await watchdog.next(iterator)
        if (result.done) {
          exhausted = true
          return
        }
        yield result.value
      }
    } catch (error) {
      if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
        throw new LlmError(
          `bailian stream idle timeout after ${connection.streamIdleTimeoutMs}ms`,
          'TIMEOUT',
          { cause: error },
        )
      }
      if (options.signal?.aborted) {
        throw new LlmError('bailian request aborted by caller', 'ABORTED', { cause: error })
      }
      if (error instanceof LlmError) throw error
      throw new LlmError(`bailian API stream from ${connection.baseURL} failed`, 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort('bailian stream consumer stopped')
      if (!exhausted && iterator.return !== undefined) {
        try {
          await iterator.return()
        } catch {
          // 消费方的 controller 已经负责终止；return 时的 abort 不会带来第二个结果。
        }
      }
      watchdog[Symbol.dispose]()
    }
  }

  async * request(options, signal, connection, apiKey, onComment) {
    const body = await serializeRequest(options, connection.defaults, this.config.resolveAttachments?.())
    // 放在 try 之外，让下面的 TRANSPORT 标签精确覆盖传输边界，而不会盖到序列化失败。
    const payload = JSON.stringify(body)
    const headers = {
      'authorization': `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'accept': 'text/event-stream',
      ...attributionHeaders(),
      ...connection.headers,
    }

    let response
    try {
      response = await fetch(`${connection.baseURL}/chat/completions`, {
        method: 'POST',
        headers,
        body: payload,
        signal,
      })
    } catch (error) {
      // 外层 stream 负责区分调用方取消与 watchdog 到期。
      if (signal.aborted) throw error
      throw new LlmError(`bailian API request to ${connection.baseURL} failed`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      let message = `bailian API error (HTTP ${response.status})`
      let providerError
      try {
        const parsed = await response.json()
        providerError = parsed.error
        if (providerError?.message) message = providerError.message
      } catch {
        // 只吞掉错误体解析：HTTP 状态本身仍然标识了故障，
        // 网关返回的畸形 JSON 不该把它盖掉。
      }
      const delay = providerRetryAfterMs(response.headers.get('retry-after'))
      const id = requestId(response.headers)
      throw new LlmError(message, httpErrorCode(response.status, providerError), {
        status: response.status,
        ...delay === undefined ? {} : { providerRetryAfterMs: delay },
        ...id === undefined ? {} : { requestId: id },
      })
    }
    if (!response.body) {
      throw new LlmError('bailian API returned no response body', 'EMPTY_RESPONSE')
    }

    yield* translate(parseSse(response.body, onComment))
  }
}
