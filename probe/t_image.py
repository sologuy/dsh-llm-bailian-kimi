"""实测百炼 kimi/kimi-k3 是否接受 base64 data URI 图片。用法: python3 t_image.py"""
import base64, json, os, re, sys, time, urllib.request, urllib.error

BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
MODEL = 'kimi/kimi-k3'
HERE = os.path.dirname(os.path.abspath(__file__))

def api_key():
    env = os.environ.get('DASHSCOPE_API_KEY')
    if env: return env
    return re.search(r'^DEEPSEEK_API_KEY:\s*(\S+)', open(CRED).read(), re.M).group(1)

def ask(name, mime, prompt, expect):
    b64 = base64.b64encode(open(f'{HERE}/{name}', 'rb').read()).decode()
    body = {'model': MODEL, 'stream': False, 'max_tokens': 1500,
            'messages': [{'role': 'user', 'content': [
                {'type': 'text', 'text': prompt},
                {'type': 'image_url', 'image_url': {'url': f'data:{mime};base64,{b64}'}}]}]}
    req = urllib.request.Request(f'{BASE}/chat/completions', data=json.dumps(body).encode(),
        headers={'Authorization': 'Bearer ' + api_key(), 'Content-Type': 'application/json'})
    t = time.time()
    try:
        d = json.load(urllib.request.urlopen(req, timeout=180))
        content = (d['choices'][0]['message'].get('content') or '').strip()
        ok = expect in content
        print(f'{"PASS" if ok else "FAIL"}  {name:12s} b64={len(b64)//1024:>5d}KB  {time.time()-t:5.1f}s  '
              f'prompt_tokens={d["usage"]["prompt_tokens"]:>5d}  -> {content!r} (期望含 {expect!r})')
        return ok
    except urllib.error.HTTPError as e:
        print(f'FAIL  {name:12s} HTTP {e.code}: {e.read().decode()[:400]}'); return False

if __name__ == '__main__':
    r = [
        ask('small.png',  'image/png',  '这张图左右两半分别是什么颜色？只答两个颜色词。', '红'),
        ask('medium.png', 'image/png',  '图里白框中的红色数字是什么？只回数字本身。', '779935'),
        ask('medium.jpg', 'image/jpeg', '图里白框中的红色数字是什么？只回数字本身。', '779935'),
        ask('large.png',  'image/png',  '图里白框中的红色数字是什么？只回数字本身。', '428613'),
        ask('large.jpg',  'image/jpeg', '图里白框中的红色数字是什么？只回数字本身。', '428613'),
    ]
    print(f'\n结论: {sum(r)}/{len(r)} 通过 —— 百炼 kimi/kimi-k3 '
          + ('接受 base64 图片，无需 OSS/URL 方案' if all(r) else '存在失败项，需复查'))
    sys.exit(0 if all(r) else 1)
