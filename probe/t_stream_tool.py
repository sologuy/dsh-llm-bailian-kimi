import json, os, urllib.request, re
key = os.environ.get('DASHSCOPE_API_KEY') or exit('请先 export DASHSCOPE_API_KEY')
body = {"model":"kimi/kimi-k3","stream":True,"stream_options":{"include_usage":True},
 "messages":[{"role":"user","content":"用 get_weather 工具查一下上海的天气。"}],
 "tools":[{"type":"function","function":{"name":"get_weather","description":"查询城市天气",
   "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}],
 "max_tokens":800}
req = urllib.request.Request("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  data=json.dumps(body).encode(), headers={"Authorization":"Bearer "+key,"Content-Type":"application/json"})
tc_frames=[]; reasoning=0; text=0; finish=None; usage=None
for raw in urllib.request.urlopen(req, timeout=120):
    line = raw.decode().strip()
    if not line.startswith("data:"): continue
    p = line[5:].strip()
    if p == "[DONE]": break
    d = json.loads(p)
    if d.get("usage"): usage = d["usage"]
    for ch in d.get("choices", []):
        delta = ch.get("delta") or {}
        if delta.get("reasoning_content"): reasoning += 1
        if delta.get("content"): text += 1
        for tc in (delta.get("tool_calls") or []):
            tc_frames.append({"index":tc.get("index"),"id":tc.get("id"),
                              "name":(tc.get("function") or {}).get("name"),
                              "args":(tc.get("function") or {}).get("arguments")})
        if ch.get("finish_reason"): finish = ch["finish_reason"]
print("reasoning_deltas =", reasoning, "| text_deltas =", text, "| finish =", finish)
print("usage =", usage)
print("tool_call 分片数 =", len(tc_frames))
for f in tc_frames[:8]: print("  ", f)
if len(tc_frames)>8: print("   ...")
