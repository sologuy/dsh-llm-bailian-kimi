/**
 * 把 SSE 字节流解码成 event data 载荷。分帧、UTF-8/CRLF/BOM、多 data 拼接
 * 全部交给 eventsource-parser；本模块只保留协议约定：字面量 [DONE] 会被产出，
 * 由调用方负责收尾；在 [DONE] 之前 EOF 视为截断，抛 STREAM_CLOSED。
 * @module dsh-llm-bailian-kimi/sse
 */
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** 最后一条 chunk 之后的终止载荷。 */
export const DONE = '[DONE]'

/**
 * 解析 SSE 字节流为 data 载荷。
 * @param {ReadableStream} stream - 原始 SSE 字节流，读取可能在任意位置切断。
 * @param {(comment: string) => void} [onComment] - 传输活跃回调；注释不进入产出流。
 * @returns 按到达顺序产出的 data 载荷，最后一个是 [DONE]。
 */
export async function* parseSse(stream, onComment) {
  const events = stream
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ onComment }))
  for await (const { data } of events) {
    yield data
    if (data === DONE) return
  }
  throw new LlmError('SSE stream ended without [DONE]', 'STREAM_CLOSED')
}
