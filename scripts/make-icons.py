#!/usr/bin/env python3
"""Перерисовывает иконки PWA из палитры DESIGN.md.

Запуск из корня репозитория: python3 scripts/make-icons.py
Требуется Pillow. Иконки — только растровые: луна-полумесяц и звезда, как в UI.
"""
from PIL import Image, ImageDraw

SS = 4                       # суперсэмплинг: рисуем крупно, отдаём уменьшенным
BASE = 512
PAPER = (251, 247, 241, 255)  # --bg, день
INK = (30, 26, 22, 255)       # --ink, день
AMBER = (169, 86, 31, 255)    # --accent, день
NIGHT = (18, 16, 14, 255)     # --bg, ночь
NIGHT_INK = (243, 237, 228, 255)
NIGHT_AMBER = (228, 160, 92, 255)


def art(size: int, bg, moon, star, *, rounded: bool) -> Image.Image:
    scale = size * SS / BASE
    canvas = Image.new("RGBA", (size * SS, size * SS), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    def box(cx, cy, r):
        return [(cx - r) * scale, (cy - r) * scale, (cx + r) * scale, (cy + r) * scale]

    if rounded:
        draw.rounded_rectangle([0, 0, canvas.width - 1, canvas.height - 1], radius=86 * scale, fill=bg)
    else:
        draw.rectangle([0, 0, canvas.width, canvas.height], fill=bg)

    crescent = Image.new("L", canvas.size, 0)
    cd = ImageDraw.Draw(crescent)
    cd.ellipse(box(202, 262, 146), fill=255)
    cd.ellipse(box(258, 216, 124), fill=0)
    canvas.paste(Image.new("RGBA", canvas.size, moon), (0, 0), crescent)

    sx, sy, sr = 352, 150, 30
    draw.polygon(
        [(sx * scale, (sy - sr) * scale), ((sx + sr * 0.58) * scale, sy * scale),
         (sx * scale, (sy + sr) * scale), ((sx - sr * 0.58) * scale, sy * scale)],
        fill=star,
    )
    return canvas.resize((size, size), Image.LANCZOS)


def main() -> None:
    out = "public/icons"
    jobs = [
        ("icon-48.png", 48, PAPER, AMBER, INK, True),
        ("icon-192.png", 192, PAPER, AMBER, INK, True),
        ("icon-512.png", 512, PAPER, AMBER, INK, True),
        ("apple-touch-icon.png", 180, PAPER, AMBER, INK, True),
        ("icon-maskable-192.png", 192, NIGHT, NIGHT_AMBER, NIGHT_INK, False),
        ("icon-maskable-512.png", 512, NIGHT, NIGHT_AMBER, NIGHT_INK, False),
    ]
    for name, size, bg, moon, star, rounded in jobs:
        image = art(size, bg, moon, star, rounded=rounded)
        flat = name.startswith("icon-maskable")
        image.convert("RGB" if flat else "RGBA").save(f"{out}/{name}", optimize=True)
        print(name, size)


if __name__ == "__main__":
    main()
