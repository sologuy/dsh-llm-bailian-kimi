# 百炼 Kimi K3 实测结果

- 时间：2026-08-19
- 端点：`https://dashscope.aliyuncs.com/compatible-mode/v1`（直连，未过 LiteLLM）
- 模型：`kimi/kimi-k3`
- 凭证：环境变量 `DASHSCOPE_API_KEY`（百炼 API Key）

## 复现

```sh
python3 mkimg.py      # 生成 small / medium / large 三档测试图
python3 t_image.py    # 图片 base64 验证（本次 5/5 PASS）
python3 t_stream_tool.py   # 流式 + 工具调用分片形态
```

## 1. base64 图片输入 —— 5/5 通过

中/大图印有**随机生成、不可猜**的 6 位数字，模型准确读出，排除幻觉。

| 图 | 尺寸 | base64 体积 | 耗时 | prompt_tokens | 结果 |
|---|---|---|---|---|---|
| small.png | 32×32 | <1 KB | 13.0s | 110 | ✅ 答"红色 蓝色" |
| medium.png | 900×600 | 33 KB | 5.5s | 833 | ✅ 答 `779935` |
| medium.jpg | 900×600 | 63 KB | 4.9s | 833 | ✅ 答 `779935` |
| large.png | 3000×2000 | **7192 KB** | 9.4s | 7885 | ✅ 答 `428613` |
| large.jpg | 3000×2000 | 5963 KB | 9.8s | 7885 | ✅ 答 `428613` |

**结论：百炼 Kimi K3 接受 base64 data URI，含 7MB 级大图。"只接受公网 URL"的说法不成立，OSS 签名 URL / 临时文件服务方案不必要。**

补充：3000×2000 一张图消耗 7885 prompt tokens。降采样到 1024 宽可省约一个数量级——属于成本优化，不是功能前提。

## 2. 模型可用性

`/models` 返回 239 个模型，Kimi 系包含：
`kimi/kimi-k3`、`kimi/kimi-k2.7-code-highspeed`、`kimi/kimi-k2.7-code`、`kimi-k2.7-code`、`kimi/kimi-k2.6`、`kimi-k2.6`、`kimi/kimi-k2.5`、`kimi-k2.5`、`kimi-k2-thinking`

## 3. 流式 + 工具调用

```
reasoning_deltas = 47 | text_deltas = 6 | finish = tool_calls
usage = {'total_tokens': 277, 'completion_tokens': 106, 'prompt_tokens': 171}
tool_call 分片数 = 5
   {'index': 0, 'id': 'get_weather_0', 'name': 'get_weather', 'args': ''}
   {'index': 0, 'id': None, 'name': None, 'args': '{"city":"'}
   {'index': 0, 'id': None, 'name': None, 'args': '上海'}
   {'index': 0, 'id': None, 'name': None, 'args': '"'}
   {'index': 0, 'id': None, 'name': None, 'args': '}'}
```

要点：

- 思考链走 `reasoning_content`，对应 pi-ai 的 `compat.thinkingFormat: deepseek`
- **续片的 `id` / `name` 是 JSON `null`**，既不是空串也不是缺字段
  - `dsh-llm-deepseek` 原版写 `if (call.id !== void 0)`，被 null 击穿 → 这也正是社区里给 `dsh-llm-deepseek` 打百炼兼容补丁时要修的问题
  - `pi-ai` 写 `if (!block.id && toolCall.id)`，null 为假值天然跳过 → **走 pi-ai 路线不需要该补丁**

## 4. Wire 兼容性边界（决定了必须自带插件）

`python3 t_wire.py` — 本次 9/9 符合预期。

| 探测项 | 结果 |
|---|---|
| `role: system` | ✅ HTTP 200 —— **插件采用** |
| `role: developer` | ❌ 400 `role 'developer' is not allowed` —— **pi-ai 会发这个** |
| 不带任何思考参数 | ✅ 200，默认就思考 |
| `thinking:{enabled}` + `reasoning_effort:max` | ✅ 200 —— 插件采用 |
| `thinking:{disabled}` | ❌ 400 `invalid temperature: only 0.6 is allowed`（文案误导，实为"不允许关思考"） |
| `enable_thinking:false` | ❌ 400，同上 |
| `max_tokens` | ✅ 200 |
| `max_completion_tokens` | ✅ 200（pi-ai 默认，百炼也收，不是阻塞点） |
| tools 非严格模式 / strict:true | ✅ 200（两者都收，不是阻塞点） |

**结论：硬阻塞只有 `role: developer` 一项。**

`dsh-llm-pi-ai` 对未知 baseURL 自动推断
`supportsDeveloperRole = !isNonStandard && !isOpenRouter` → `true`
（`pi-ai/dist/api/openai-completions.js:1148`），于是
`useDeveloperRole = model.reasoning && compat.supportsDeveloperRole` → 发 `developer`
（同文件 `:787`）。

而 DSH 的 `PiAiCompatProfile` 只暴露 `thinkingFormat` 和 `supportsReasoningEffort` 两个开关
（`llm-pi-ai/src/catalog.ts:194-199`，注释明说"其余 compat 面保留 baseURL 推断"），
**配置层够不到 `supportsDeveloperRole`** —— 这就是必须自带适配器插件的根本原因。
