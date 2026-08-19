"""探测百炼 kimi/kimi-k3 的 wire 兼容性边界——决定适配器该怎么发请求。用法: python3 t_wire.py"""
import json, os, os, re, urllib.request, urllib.error

BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
MODEL = 'kimi/kimi-k3'

def api_key():
    key = os.environ.get('DASHSCOPE_API_KEY')
    if not key:
        raise SystemExit('请先 export DASHSCOPE_API_KEY=<你的百炼 API Key>')
    return key

U = [{'role': 'user', 'content': '1+1=?只回数字'}]
TOOL = [{'type': 'function', 'function': {'name': 'get_weather', 'description': '查天气',
         'parameters': {'type': 'object', 'properties': {'city': {'type': 'string'}}, 'required': ['city']}}}]

def probe(label, body, expect_ok=True):
    body = {'model': MODEL, 'stream': False, 'max_tokens': 300, 'messages': U, **body}
    req = urllib.request.Request(f'{BASE}/chat/completions', data=json.dumps(body).encode(),
        headers={'Authorization': 'Bearer ' + api_key(), 'Content-Type': 'application/json'})
    try:
        urllib.request.urlopen(req, timeout=90).read()
        got_ok, detail = True, 'HTTP 200'
    except urllib.error.HTTPError as e:
        got_ok = False
        detail = f"HTTP {e.code}: {json.loads(e.read().decode()).get('error', {}).get('message', '')[:80]}"
    mark = 'PASS' if got_ok == expect_ok else 'UNEXPECTED'
    print(f'{mark:11s} {label:46s} {detail}')
    return got_ok == expect_ok

if __name__ == '__main__':
    r = [
        # 系统提示角色 —— 唯一的硬阻塞，也是本插件存在的理由
        probe('role=system            [插件采用]', {'messages': [{'role': 'system', 'content': '你是助手'}] + U}, True),
        probe('role=developer         [pi-ai 会发这个]', {'messages': [{'role': 'developer', 'content': '你是助手'}] + U}, False),
        # 思考控制 —— kimi-k3 不允许关思考
        probe('不带任何思考参数        [默认就思考]', {}, True),
        probe('thinking=enabled + reasoning_effort=max', {'thinking': {'type': 'enabled'}, 'reasoning_effort': 'max'}, True),
        probe('thinking=disabled      [插件绝不发]', {'thinking': {'type': 'disabled'}}, False),
        probe('enable_thinking=false  [插件绝不发]', {'enable_thinking': False}, False),
        # 以下两项 pi-ai 的默认行为其实百炼也收，不是阻塞点
        probe('max_tokens             [插件采用]', {'max_tokens': 200}, True),
        probe('max_completion_tokens  [pi-ai 默认]', {'max_completion_tokens': 200}, True),
        probe('tools 非严格模式        [插件采用]', {'tools': TOOL}, True),
    ]
    print(f'\n结论: {sum(r)}/{len(r)} 符合预期。'
          '\n  硬阻塞只有 role=developer —— 而该开关 DSH 的 PiAiCompatProfile 不暴露，'
          '\n  所以内置 pi-ai 适配器接不了百炼，必须自带插件控制 wire。')
