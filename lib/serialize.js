/**
 * 把 harness 消息序列化成百炼（OpenAI 兼容）chat-completions 请求。
 *
 * 与 dsh-llm-deepseek 的三处关键差异（均为实测确定，见 probe/RESULTS.md）：
 *  1. 系统提示用 role: 'system'。百炼拒绝 role: 'developer'
 *     （400 "role 'developer' is not allowed"），而 pi-ai 对未知 baseURL
 *     会自动推断成 developer，且该开关 DSH 的 PiAiCompatProfile 不暴露——
 *     这正是本插件存在的理由。
 *  2. 支持图片：ImageBlock 读成 base64 data URI 放进 image_url。
 *     百炼官方文档称仅支持公网 URL，但实测 base64 完全可用，含 7MB 大图。
 *  3. 绝不发 thinking: {type: 'disabled'}。kimi-k3 不允许关思考，
 *     会以一条误导性的 "invalid temperature" 400 拒绝。
 *
 * @module dsh-llm-bailian-kimi/serialize
 */
import { LlmError } from '@deepseek-ai/dsh-llm'

/** 拼接消息里的文本块。 */
function flattenText(blocks) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('')
}

/**
 * 把一个图片块读成百炼 wire 的 image_url 部件。
 * @param {object} block - harness 的 ImageBlock。
 * @param {object} attachments - 附件服务（ctx.attachments）。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns image_url 部件。
 */
async function imagePart(block, attachments, signal) {
  const stored = await attachments.readImage(block.attachment, signal)
  const base64 = Buffer.from(stored.data).toString('base64')
  return { type: 'image_url', image_url: { url: `data:${stored.ref.mediaType};base64,${base64}` } }
}

/** 序列化一条 assistant 消息（正文 + 思考 + 工具调用）。 */
function serializeAssistant(message) {
  const text = flattenText(message.content)
  const reasoning = message.content
    .filter(block => block.type === 'reasoning')
    .map(block => block.text)
    .join('')
  const toolCalls = message.content
    .filter(block => block.type === 'tool-call')
    .map(block => ({
      id: block.id,
      type: 'function',
      function: { name: block.name, arguments: block.arguments },
    }))

  return {
    role: 'assistant',
    // 无正文的轮次发 ""，绝不发 null。纯工具调用轮和纯思考轮都会走到这里；
    // 发 null 会被 400 拒绝，而这条消息已经落进会话日志，
    // 会把该 session 后续所有轮次一起弄坏。
    content: text,
    // 思考模式回传：reasoning_content 只在工具调用轮回传，普通轮丢弃省 token。
    ...toolCalls.length > 0 && reasoning.length > 0 ? { reasoning_content: reasoning } : {},
    ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
  }
}

/**
 * 序列化整段对话。tool-result 块在 harness 里挂在 user 消息上，
 * 这里拆成独立的 role:'tool' 消息。
 * @param {Array} messages - 按顺序的 harness 对话。
 * @param {object} [attachments] - 附件服务；有图片时必需。
 * @param {AbortSignal} [signal] - 取消信号。
 * @returns wire 消息数组。
 */
export async function serializeMessages(messages, attachments, signal) {
  const wire = []
  for (const message of messages) {
    if (message.role === 'system') {
      wire.push({ role: 'system', content: flattenText(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      wire.push(serializeAssistant(message))
      continue
    }

    // user 角色
    const images = message.content.filter(block => block.type === 'image')
    const toolResults = message.content.filter(block => block.type === 'tool-result')
    const text = flattenText(message.content)

    if (images.length > 0) {
      if (attachments === undefined) {
        throw new LlmError('bailian image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
      }
      const parts = []
      if (text.length > 0) parts.push({ type: 'text', text })
      for (const image of images) parts.push(await imagePart(image, attachments, signal))
      wire.push({ role: 'user', content: parts })
    } else if (text.length > 0 || toolResults.length === 0) {
      wire.push({ role: 'user', content: text })
    }

    for (const result of toolResults) {
      wire.push({
        role: 'tool',
        tool_call_id: result.toolCallId,
        // 空的工具输出在 wire 上仍然需要有内容。
        content: flattenText(result.content) || '(no output)',
      })
    }
  }
  return wire
}

/**
 * 解析本次请求的思考参数。
 *
 * kimi-k3 默认就思考，且无法关闭，因此这里只有两种合法产出：
 *  - 指定了 effort → thinking: enabled（外加 reasoning_effort）
 *  - 未指定 → 什么都不发，走模型自身默认
 * @param {object} options - harness 请求。
 * @param {object} defaults - 插件级默认。
 * @returns 要合并进请求体的思考字段。
 */
function resolveThinking(options, defaults) {
  const effort = options.reasoningEffort ?? defaults.reasoningEffort
  if (effort === undefined) return {}
  if (effort !== 'high' && effort !== 'max') {
    throw new LlmError(`bailian does not support reasoning effort "${effort}"`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  return { thinking: { type: 'enabled' }, reasoning_effort: effort }
}

/**
 * 组装完整的 wire 请求。恒为流式（含 usage 上报）；
 * 未设置的字段一律省略而不是发 null，以便沿用服务端默认。
 * @param {object} options - harness 请求（模型、历史、system、工具、采样）。
 * @param {object} [defaults] - 插件级默认。
 * @param {object} [attachments] - 附件服务；有图片时必需。
 * @returns chat-completions 请求体。
 */
export async function serializeRequest(options, defaults = {}, attachments) {
  const messages = []
  if (options.system !== undefined) {
    messages.push({ role: 'system', content: options.system })
  }
  messages.push(...await serializeMessages(options.messages, attachments, options.signal))

  const tools = options.tools?.map(tool => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))

  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...resolveThinking(options, defaults),
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens },
    ...options.stop !== undefined ? { stop: options.stop } : {},
  }
}
