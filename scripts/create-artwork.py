"""生成原创分支增强图标的透明位图，不下载字体或第三方素材。"""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SCALE = 32
image = Image.new("RGBA", (36 * SCALE, 36 * SCALE), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
blue = "#6488D5"
green = "#45AA96"


def line(points, color, width):
    coords = [(round(x * SCALE), round(y * SCALE)) for x, y in points]
    draw.line(coords, fill=color, width=round(width * SCALE), joint="curve")
    for x, y in (coords[0], coords[-1]):
        radius = width * SCALE / 2
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color)


line([(11, 11), (11, 25)], blue, 2.8)
# 二次采样圆弧，保持 SVG 与位图相同的分支轮廓。
import math
arc = [(17 + 8 * math.cos(a), 12 + 8 * math.sin(a))
       for a in [math.pi / 2 * (1 - index / 64) for index in range(65)]]
line([(11, 20), (17, 20), *arc, (25, 11)], blue, 2.8)
for x, y, color in [(11, 10, blue), (11, 26, blue), (25, 10, green)]:
    radius = 3.4
    draw.ellipse(tuple(round(v * SCALE) for v in (x - radius, y - radius, x + radius, y + radius)), fill=color)
line([(22, 26), (29, 26)], green, 2.5)
line([(25.5, 22.5), (25.5, 29.5)], green, 2.5)
for size in [180, 256]:
    path = ROOT / "assets" / f"icon-{size}.png"
    image.resize((size, size), Image.Resampling.LANCZOS).save(path, optimize=True)
    print(path, path.stat().st_size)
