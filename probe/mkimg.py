"""生成三档测试图：小/中/大。中大图带不可猜的随机数字，用于确认模型真读了图而非幻觉。"""
from PIL import Image, ImageDraw, ImageFont
import random, os, struct, zlib

OUT = os.path.dirname(os.path.abspath(__file__))

def small():
    W = H = 32
    rows = []
    for y in range(H):
        row = b'\x00'
        for x in range(W):
            px = (255,255,255) if 14 <= y <= 17 else ((220,30,30) if x < W//2 else (30,60,220))
            row += bytes(px)
        rows.append(row)
    def chunk(t, d):
        c = t + d
        return struct.pack('>I', len(d)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(b''.join(rows), 9))
           + chunk(b'IEND', b''))
    open(f'{OUT}/small.png', 'wb').write(png)
    return '左半红 右半蓝'

def medium():
    random.seed(20260819)
    code = ''.join(random.choice('13579') for _ in range(6))
    img = Image.new('RGB', (900, 600), (245,245,240))
    d = ImageDraw.Draw(img)
    f  = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 130)
    fs = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf', 46)
    d.rectangle([0,0,900,120], fill=(20,90,180))
    d.text((30,30), 'DSH BAILIAN VISION TEST', font=fs, fill=(255,255,255))
    d.text((60,220), code, font=f, fill=(200,20,20))
    d.ellipse([620,230,860,470], outline=(20,150,60), width=14)
    d.text((660,300), 'OK', font=f, fill=(20,150,60))
    img.save(f'{OUT}/medium.png'); img.save(f'{OUT}/medium.jpg', quality=88)
    return code

def large():
    random.seed(7)
    W, H = 3000, 2000
    img = Image.new('RGB', (W, H)); px = img.load()
    for y in range(0, H, 2):                      # 高熵噪声，防止 PNG 压缩过头
        for x in range(0, W, 2):
            c = (random.randrange(256), random.randrange(256), random.randrange(256))
            for dy in (0,1):
                for dx in (0,1):
                    if x+dx < W and y+dy < H: px[x+dx, y+dy] = c
    d = ImageDraw.Draw(img)
    f = ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial Bold.ttf', 400)
    d.rectangle([300,700,2700,1300], fill=(255,255,255))
    d.text((520,780), '428613', font=f, fill=(180,0,0))
    img.save(f'{OUT}/large.png', compress_level=1); img.save(f'{OUT}/large.jpg', quality=92)
    return '428613'

if __name__ == '__main__':
    print('small  ->', small())
    print('medium -> 期望答案', medium())
    print('large  -> 期望答案', large())
    for n in ('small.png','medium.png','medium.jpg','large.png','large.jpg'):
        print(f'  {n:12s} {os.path.getsize(f"{OUT}/{n}")/1e6:.2f} MB')
