#!/usr/bin/env python3
"""desktop/icon.png (アプリのアイコン) を描く。Pillow が必要: python3 scripts/make-icon.py"""

import math
import os

from PIL import Image, ImageDraw

S = 1024           # 描画サイズ (縮小してなめらかにする)
OUT = 512
HERE = os.path.dirname(os.path.abspath(__file__))


def bezier(p0, p1, p2, p3, n=64):
    pts = []
    for i in range(n + 1):
        t = i / n
        u = 1 - t
        pts.append(tuple(u ** 3 * a + 3 * u * u * t * b + 3 * u * t * t * c + t ** 3 * d
                         for a, b, c, d in zip(p0, p1, p2, p3)))
    return pts


def main():
    # 背景: 角丸の正方形に、水中のような縦グラデーション
    grad = Image.new("RGBA", (S, S))
    top, bottom = (24, 74, 128), (6, 22, 44)
    for y in range(S):
        t = y / (S - 1)
        grad.paste(tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)) + (255,), (0, y, S, y + 1))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle((40, 40, S - 40, S - 40), radius=210, fill=255)
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    img.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(img)

    # ノードを結ぶ線と、その上を流れる粒
    cpu, gpu, mem = (300, 560), (730, 330), (730, 750)
    links = [bezier(cpu, (520, 560), (520, gpu[1]), gpu), bezier(cpu, (520, 560), (520, mem[1]), mem)]
    for pts in links:
        d.line(pts, fill=(120, 200, 255, 120), width=30, joint="curve")
    for pts in links:
        for k in (0.3, 0.55, 0.8):
            x, y = pts[round(k * (len(pts) - 1))]
            d.ellipse((x - 22, y - 22, x + 22, y + 22), fill=(210, 240, 255, 255))

    # ノード (CPU・GPU・メモリの色)
    for (x, y), half, color in ((cpu, 120, (57, 135, 229)), (gpu, 95, (27, 175, 122)), (mem, 95, (235, 104, 52))):
        d.rounded_rectangle((x - half, y - half, x + half, y + half), radius=half * 0.34, fill=color + (255,),
                            outline=(255, 255, 255, 235), width=14)

    # 泡
    for x, y, r in ((215, 285, 34), (300, 190, 22), (190, 150, 15)):
        d.ellipse((x - r, y - r, x + r, y + r), outline=(190, 228, 255, 210), width=9)

    img.resize((OUT, OUT), Image.LANCZOS).save(os.path.join(HERE, "..", "icon.png"))


if __name__ == "__main__":
    main()
