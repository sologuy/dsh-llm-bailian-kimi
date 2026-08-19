/**
 * 把百炼 SSE 载荷翻译成 harness 的 StreamChunk 协议：按 content / reasoning /
 * tool call 各自维护一个有状态的块。finish 与最新 usage 都推迟到 [DONE]，
 * 以便同时覆盖"usage 挂在 finish 上"和"结尾单独一条 usage"两种形态，
 * 并保证 finish 之后不再有任何 chunk。
 * @module dsh-llm-bailian-kimi/translate
 */
import { CallId, EMPTY_RESPONSE_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import { DONE } from './sse.js'

/**
 * 把 wire 的 finish_reason 映射成 harness 的 FinishReason。
 * @param {string} reason - wire 上的 finish_reason。
 * @returns 映射结果；无法识别的值变成 error，并把大写后的值当 code。
 */
export function mapFinishReason(reason) {
  switch (reason) {
    case 'stop': return { kind: 'stop' }
    case 'tool_calls': return { kind: 'tool-calls' }
    case 'length': return { kind: 'max-tokens' }
    default:
      return { kind: 'error', failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() } }
  }
}

/**
 * 映射 usage。百炼的 prompt_tokens 含缓存命中，而 harness 约定各计数互斥，
 * 因此把 cacheRead 从 inputTokens 里减掉。
 * @param {object} usage - finish chunk 或结尾 usage-only chunk 上的 wire usage。
 * @returns 互斥口径的 harness 计数。
 */
export function mapUsage(usage) {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: Math.max(0, (usage.prompt_tokens ?? 0) - (cacheRead ?? 0)),
    outputTokens: usage.completion_tokens ?? 0,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

/** 组装一个已打开块的最终 ContentBlock。 */
function closeBlock(block) {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: CallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

/**
 * 判断一个 wire 上的 tool-call 字段是否携带了有效值。
 *
 * 这是百炼专属的关键点：工具调用的续片会把 id / name 发成 JSON `null`
 * （既不是空串也不是缺字段）。写成 `!== undefined` 会被 null 击穿，
 * 首片的有效 id/name 会被续片的 null 覆盖掉。
 * @param {unknown} value - wire 上的 id 或 function.name。
 * @returns 该值是否可用于覆盖已记录的值。
 */
function usable(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * 消费 SSE data 载荷（以 [DONE] 结尾）并产出 StreamChunk。
 * @param {AsyncIterable<string>} payloads - parseSse 的产出，以 [DONE] 结尾。
 * @returns 增量按到达顺序产出；block-end / usage / finish 全部推迟到 [DONE]。
 */
export async function* translate(payloads) {
  let nextIndex = 0
  let textBlock
  let reasoningBlock
  const toolBlocks = new Map()
  const order = []
  let pendingFinish
  let pendingUsage

  function open(kind) {
    const block = { index: nextIndex++, kind, text: '' }
    order.push(block)
    return block
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      for (const block of order) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
      const reason = pendingFinish ?? { kind: 'stop' }
      yield {
        type: 'finish',
        reason: reason.kind === 'stop' && order.length === 0
          ? {
              kind: 'error',
              failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
            }
          : reason,
      }
      return
    }

    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      throw new LlmError(`malformed SSE payload: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }

    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta

      // 思考先于正文：Kimi K3 会先吐一大段 reasoning_content。
      // 首个空串增量不应开块。
      const reasoning = delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        if (!reasoningBlock) {
          reasoningBlock = open('reasoning')
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }

      const content = delta?.content
      if (typeof content === 'string' && content.length > 0) {
        if (!textBlock) {
          textBlock = open('text')
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        textBlock.text += content
        yield { type: 'text-delta', index: textBlock.index, text: content }
      }

      for (const call of delta?.tool_calls ?? []) {
        let block = toolBlocks.get(call.index)
        if (!block) {
          block = open('tool-call')
          toolBlocks.set(call.index, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (usable(call.id)) block.callId = call.id
        if (usable(call.function?.name)) block.name = call.function.name
        const fragment = call.function?.arguments ?? ''
        block.text += fragment
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: CallId(block.callId ?? ''),
          ...block.name !== undefined ? { name: block.name } : {},
          argumentsDelta: fragment,
        }
      }

      if (typeof choice.finish_reason === 'string') {
        pendingFinish = mapFinishReason(choice.finish_reason)
      }
    }

    // usage 可能挂在 finish chunk 上，也可能是结尾单独一条——保留最新的。
    if (chunk.usage) pendingUsage = mapUsage(chunk.usage)
  }

  throw new LlmError('SSE payload stream ended without [DONE]', 'STREAM_CLOSED')
}
