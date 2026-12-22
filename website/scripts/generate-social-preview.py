#!/usr/bin/env python3
"""
Generate the 1280x640 QuietPulse GitHub Repository Social Preview cover image.
Renders at 2x supersampling (2560x1280) and downsamples via LANCZOS for crisp typography and smooth curves.
Outputs both:
  - docs/assets/social-preview.png
  - website/docs/public/social-preview.png
"""

from __future__ import annotations

import math
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[2]
OUT_PATHS = [
    REPO_ROOT / "docs" / "assets" / "social-preview.png",
    REPO_ROOT / "website" / "docs" / "public" / "social-preview.png",
]

# 2x supersampling canvas -> final 1280x640
S = 2
W, H = 1280 * S, 640 * S

FONTS_DIR = Path(r"C:\Windows\Fonts")


def load_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont:
    for name in candidates:
        p = FONTS_DIR / name
        if p.exists():
            return ImageFont.truetype(str(p), size * S)
    return ImageFont.load_default()


def hex_rgba(h: str, alpha: int = 255) -> tuple[int, int, int, int]:
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)


def draw_aurora_blob(base: Image.Image, cx: int, cy: int, rx: int, ry: int, color: str, alpha: int, blur: int) -> None:
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=hex_rgba(color, alpha))
    layer = layer.filter(ImageFilter.GaussianBlur(radius=blur * S))
    base.alpha_composite(layer)


def draw_dot_grid(base: Image.Image) -> None:
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    step = 28 * S
    r = max(1, int(1.1 * S))
    for y in range(18 * S, H, step):
        fade = max(0.0, 1.0 - (y / H) * 0.78)
        a = int(42 * fade)
        if a <= 2:
            continue
        for x in range(18 * S, W, step):
            d.ellipse((x - r, y - r, x + r, y + r), fill=(148, 163, 184, a))
    base.alpha_composite(layer)


def create_gradient_rect(width: int, height: int, radius: int, stops: list[tuple[float, tuple[int, int, int]]]) -> Image.Image:
    grad = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    px = grad.load()
    denom = max(1, (width - 1) + (height - 1))
    for y in range(height):
        for x in range(width):
            t = (x + y) / denom
            c = stops[-1][1]
            for i in range(len(stops) - 1):
                t0, c0 = stops[i]
                t1, c1 = stops[i + 1]
                if t0 <= t <= t1:
                    u = (t - t0) / max(1e-6, t1 - t0)
                    c = (
                        int(c0[0] + (c1[0] - c0[0]) * u),
                        int(c0[1] + (c1[1] - c0[1]) * u),
                        int(c0[2] + (c1[2] - c0[2]) * u),
                    )
                    break
            px[x, y] = (c[0], c[1], c[2], 255)
    mask = Image.new("L", (width, height), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle((0, 0, width - 1, height - 1), radius=radius, fill=255)
    grad.putalpha(mask)
    return grad


def draw_logo(base: Image.Image, x: int, y: int, size: int) -> None:
    sz = size * S
    rad = int(sz * 16 / 56)
    stops = [
        (0.0, (16, 185, 129)),   # #10b981
        (0.55, (6, 182, 212)),   # #06b6d4
        (1.0, (99, 102, 241)),   # #6366f1
    ]
    icon = create_gradient_rect(sz, sz, rad, stops)

    # Subtle ambient glow behind icon
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.rounded_rectangle((x * S - 6 * S, y * S - 6 * S, x * S + sz + 6 * S, y * S + sz + 6 * S), radius=rad + 4 * S, fill=(6, 182, 212, 70))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=16 * S))
    base.alpha_composite(glow)

    base.alpha_composite(icon, (x * S, y * S))

    # Draw authentic favicon.svg pulse polyline: M14 34 h9 l5-13 8 24 6-16 4 5 h4 (in 56x56 inner space, offset by 4)
    # Coordinates in 64x64 viewBox -> mapped cleanly into sz x sz
    pts_vb = [(14, 34), (23, 34), (28, 21), (36, 45), (42, 29), (46, 34), (50, 34)]
    pts = [((px - 4) / 56 * sz + x * S, (py - 4) / 56 * sz + y * S) for px, py in pts_vb]

    d = ImageDraw.Draw(base)
    stroke_w = max(2, int(round(4.4 / 56 * sz)))
    d.line(pts, fill=(255, 255, 255, 255), width=stroke_w, joint="curve")
    # Rounded caps + crisp vertex circles
    cap_r = stroke_w / 2
    for px, py in pts:
        d.ellipse((px - cap_r, py - cap_r, px + cap_r, py + cap_r), fill=(255, 255, 255, 255))


def draw_glass_rect(
    base: Image.Image,
    box: tuple[int, int, int, int],
    radius: int,
    fill: tuple[int, int, int, int],
    border: tuple[int, int, int, int],
    specular: bool = True,
    shadow: bool = False,
) -> None:
    x0, y0, x1, y1 = [v * S for v in box]
    r = radius * S
    if shadow:
        sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        sd = ImageDraw.Draw(sh)
        sd.rounded_rectangle((x0, y0 + 10 * S, x1, y1 + 14 * S), radius=r, fill=(0, 0, 0, 145))
        sh = sh.filter(ImageFilter.GaussianBlur(radius=22 * S))
        base.alpha_composite(sh)

    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.rounded_rectangle((x0, y0, x1, y1), radius=r, fill=fill, outline=border, width=max(1, int(1.1 * S)))
    if specular:
        od.line([(x0 + r, y0 + S), (x1 - r, y0 + S)], fill=(255, 255, 255, 28), width=S)
    base.alpha_composite(overlay)


def draw_sparkline(
    base: Image.Image,
    x0: int,
    y0: int,
    w: int,
    h: int,
    values: list[float],
    stroke_hex: str,
) -> None:
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    pts = []
    n = len(values)
    for i, v in enumerate(values):
        px = (x0 + (w * i / max(1, n - 1))) * S
        py = (y0 + h - v * h) * S
        pts.append((px, py))

    # Area fill under sparkline
    poly = pts + [((x0 + w) * S, (y0 + h) * S), (x0 * S, (y0 + h) * S)]
    d.polygon(poly, fill=hex_rgba(stroke_hex, 34))
    d.line(pts, fill=hex_rgba(stroke_hex, 235), width=int(2.1 * S), joint="curve")
    # Glowing end point
    lx, ly = pts[-1]
    d.ellipse((lx - 4.5 * S, ly - 4.5 * S, lx + 4.5 * S, ly + 4.5 * S), fill=hex_rgba(stroke_hex, 75))
    d.ellipse((lx - 2.3 * S, ly - 2.3 * S, lx + 2.3 * S, ly + 2.3 * S), fill=hex_rgba(stroke_hex, 255))
    base.alpha_composite(overlay)


def draw_progress_bar(base: Image.Image, x: int, y: int, w: int, h: int, pct: float, fill_hex: str) -> None:
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    r = (h * S) // 2
    d.rounded_rectangle((x * S, y * S, (x + w) * S, (y + h) * S), radius=r, fill=(148, 163, 184, 34))
    fw = max(h, int(w * max(0.0, min(1.0, pct))))
    d.rounded_rectangle((x * S, y * S, (x + fw) * S, (y + h) * S), radius=r, fill=hex_rgba(fill_hex, 235))
    base.alpha_composite(overlay)


def render() -> Image.Image:
    img = Image.new("RGBA", (W, H), hex_rgba("#070b12", 255))

    # 1. Ambient Aurora glows matching QuietPulse CSS
    draw_aurora_blob(img, 240 * S, 90 * S, 380 * S, 230 * S, "#10b981", 56, 105)
    draw_aurora_blob(img, 540 * S, 130 * S, 360 * S, 220 * S, "#06b6d4", 46, 110)
    draw_aurora_blob(img, 1040 * S, 180 * S, 410 * S, 280 * S, "#6366f1", 62, 115)
    draw_aurora_blob(img, 980 * S, 540 * S, 340 * S, 200 * S, "#0ea5e9", 36, 110)

    # 2. Telemetry dot grid
    draw_dot_grid(img)

    # Subtle outer accent border frame
    frame = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    fd = ImageDraw.Draw(frame)
    fd.rectangle((0, 0, W - 1, H - 1), outline=(148, 163, 184, 28), width=2 * S)
    img.alpha_composite(frame)

    # Fonts
    f_brand = load_font(["segoeuib.ttf", "arialbd.ttf"], 42)
    f_badge = load_font(["consolab.ttf", "segoeuib.ttf"], 14)
    f_subbrand = load_font(["msyh.ttc", "segoeui.ttf"], 16)
    f_h1_cn = load_font(["msyhbd.ttc", "simhei.ttf"], 40)
    f_en = load_font(["segoeui.ttf", "arial.ttf"], 17)
    f_chip_t = load_font(["msyhbd.ttc", "segoeuib.ttf"], 15)
    f_chip_s = load_font(["msyh.ttc", "segoeui.ttf"], 12)

    f_win = load_font(["segoeuib.ttf", "arialbd.ttf"], 14)
    f_mono_sm = load_font(["consolab.ttf", "consola.ttf"], 12)
    f_kpi_lbl = load_font(["msyh.ttc", "segoeui.ttf"], 12)
    f_kpi_val = load_font(["segoeuib.ttf", "consolab.ttf"], 22)
    f_node_name = load_font(["segoeuib.ttf", "arialbd.ttf"], 16)
    f_node_meta = load_font(["msyh.ttc", "segoeui.ttf"], 12)
    f_node_num = load_font(["consolab.ttf", "consola.ttf"], 13)

    d = ImageDraw.Draw(img)

    # ================= LEFT COLUMN: Brand + Value Prop + 4 Redline Chips =================
    lx = 64

    # Brand mark + Wordmark + v1.4.2 pill
    draw_logo(img, lx, 62, 66)
    d = ImageDraw.Draw(img)
    d.text(((lx + 84) * S, 58 * S), "QuietPulse", font=f_brand, fill=hex_rgba("#f8fafc"))

    # v1.4.2 Pill dynamically positioned & dead-centered
    brand_w = int(d.textlength("QuietPulse", font=f_brand) / S)
    px0, py0, px1, py1 = lx + 84 + brand_w + 18, 70, lx + 84 + brand_w + 94, 100
    draw_glass_rect(img, (px0, py0, px1, py1), 15, hex_rgba("#10b981", 34), hex_rgba("#10b981", 130), specular=False)
    d = ImageDraw.Draw(img)
    d.text((((px0 + px1) / 2) * S, ((py0 + py1) / 2) * S), "v1.4.2", font=f_badge, fill=hex_rgba("#34d399"), anchor="mm")

    d.text(((lx + 85) * S, 109 * S), "静默脉搏  ·  Cloudflare Workers + D1 边缘私有监控", font=f_subbrand, fill=hex_rgba("#94a3b8"))

    # Main Chinese Headline (2 crisp lines)
    d.text((lx * S, 168 * S), "零远控 · 零入站端口", font=f_h1_cn, fill=hex_rgba("#f8fafc"))
    d.text((lx * S, 224 * S), "边缘静默 Linux VPS 探针", font=f_h1_cn, fill=hex_rgba("#38bdf8"))

    # Concise English subtitle
    d.text((lx * S, 294 * S), "Zero-RCE, zero-inbound silent monitor on Cloudflare Workers + D1.", font=f_en, fill=hex_rgba("#cbd5e1"))
    d.text((lx * S, 320 * S), "60s stateless push, accurate quota billing & anti-miner edge alerts.", font=f_en, fill=hex_rgba("#94a3b8"))

    # 4 Security Redlines (2x2 Aurora Glass Bento Chips)
    chips = [
        ("#10b981", "零远控 Zero-RCE", "无 WebSSH / 无远程命令下发"),
        ("#06b6d4", "零入站 Zero-Inbound", "零监听端口 / 零 Ping 主动拨测"),
        ("#6366f1", "60s 无状态短连接", "发完即断 / 2h 断网环形缓存补传"),
        ("#a78bfa", "CF 免费套餐稳跑", "极简 D1 索引 · 20+ 节点零运维"),
    ]
    cw, ch = 286, 78
    gap_x, gap_y = 18, 16
    cy_start = 376

    for idx, (accent, title, sub) in enumerate(chips):
        col = idx % 2
        row = idx // 2
        cx0 = lx + col * (cw + gap_x)
        cy0 = cy_start + row * (ch + gap_y)
        draw_glass_rect(
            img,
            (cx0, cy0, cx0 + cw, cy0 + ch),
            14,
            fill=(15, 23, 38, 215),
            border=(148, 163, 184, 48),
            specular=True,
        )
        d = ImageDraw.Draw(img)
        # Left vertical accent pill
        d.rounded_rectangle(
            ((cx0 + 14) * S, (cy0 + 18) * S, (cx0 + 19) * S, (cy0 + ch - 18) * S),
            radius=3 * S,
            fill=hex_rgba(accent, 235),
        )
        d.text(((cx0 + 30) * S, (cy0 + 16) * S), title, font=f_chip_t, fill=hex_rgba("#f1f5f9"))
        d.text(((cx0 + 30) * S, (cy0 + 44) * S), sub, font=f_chip_s, fill=hex_rgba("#94a3b8"))

    # Footer micro strip on left
    d.text((lx * S, 574 * S), "github.com/yfladgit/QuietPulse   ·   Go Static Binary (CGO=0)   ·   MIT License", font=f_mono_sm, fill=hex_rgba("#64748b"))

    # ================= RIGHT COLUMN: Live Telemetry Bento Preview Card =================
    rx0, ry0, rx1, ry1 = 694, 52, 1218, 588
    draw_glass_rect(
        img,
        (rx0, ry0, rx1, ry1),
        22,
        fill=(13, 19, 31, 228),
        border=(148, 163, 184, 58),
        specular=True,
        shadow=True,
    )
    d = ImageDraw.Draw(img)

    # Window top chrome
    for i, dot_col in enumerate(["#f43f5e", "#f59e0b", "#10b981"]):
        dx = rx0 + 24 + i * 18
        dy = ry0 + 24
        d.ellipse(((dx - 5) * S, (dy - 5) * S, (dx + 5) * S, (dy + 5) * S), fill=hex_rgba(dot_col, 215))

    d.text(((rx0 + 84) * S, (ry0 + 15) * S), "QuietPulse Edge Telemetry", font=f_win, fill=hex_rgba("#e2e8f0"))

    # Live pill on top right of window (vertically centered)
    lp0, lp1 = rx1 - 144, rx1 - 20
    lpy0, lpy1 = ry0 + 11, ry0 + 37
    lpmy = (lpy0 + lpy1) / 2
    draw_glass_rect(img, (lp0, lpy0, lp1, lpy1), 13, hex_rgba("#10b981", 32), hex_rgba("#10b981", 120), specular=False)
    d = ImageDraw.Draw(img)
    d.ellipse(((lp0 + 12) * S, (lpmy - 3.5) * S, (lp0 + 19) * S, (lpmy + 3.5) * S), fill=hex_rgba("#10b981", 255))
    d.text(((lp0 + 26) * S, lpmy * S), "60s Stateless", font=f_mono_sm, fill=hex_rgba("#34d399"), anchor="lm")

    # Subtle divider
    d.line([(rx0 * S, (ry0 + 48) * S), (rx1 * S, (ry0 + 48) * S)], fill=(148, 163, 184, 34), width=S)

    # Top 3 Mini KPI Tiles inside preview
    kpis = [
        ("在线节点", "5 / 6", "#10b981", "12m 国内防抖"),
        ("监听入站端口", "0 Open", "#06b6d4", "Zero-RCE 只读"),
        ("D1 免费写额", "26.6%", "#818cf8", "100K/日 宽裕"),
    ]
    kw = 152
    kgap = 12
    kx_start = rx0 + 20
    ky0 = ry0 + 62
    for i, (lbl, val, col, sub) in enumerate(kpis):
        x0 = kx_start + i * (kw + kgap)
        draw_glass_rect(img, (x0, ky0, x0 + kw, ky0 + 78), 12, fill=(7, 11, 18, 195), border=(148, 163, 184, 36), specular=False)
        d = ImageDraw.Draw(img)
        d.text(((x0 + 14) * S, (ky0 + 10) * S), lbl, font=f_kpi_lbl, fill=hex_rgba("#94a3b8"))
        d.text(((x0 + 14) * S, (ky0 + 29) * S), val, font=f_kpi_val, fill=hex_rgba(col))
        d.text(((x0 + 14) * S, (ky0 + 57) * S), sub, font=f_chip_s, fill=hex_rgba("#64748b"))

    # 3 Live Node Telemetry Rows inside preview
    nodes = [
        {
            "code": "JP",
            "code_bg": "#10b981",
            "name": "Tokyo-Edge-01",
            "meta": "KVM · 1C1G · v1.4.2 · UTC+9",
            "cpu": "4.8%",
            "mem": "22%",
            "traffic": "184.6 / 1000 GB",
            "pct": 0.185,
            "bar": "#10b981",
            "spark": [0.22, 0.30, 0.25, 0.42, 0.35, 0.28, 0.50, 0.38, 0.32, 0.46, 0.34, 0.40, 0.29, 0.36],
        },
        {
            "code": "KR",
            "code_bg": "#06b6d4",
            "name": "Oracle-Seoul-ARM",
            "meta": "ARM64 · 4C24G · v1.4.2 · TX Only",
            "cpu": "19.4%",
            "mem": "27%",
            "traffic": "612.4 / 10000 GiB",
            "pct": 0.062,
            "bar": "#06b6d4",
            "spark": [0.45, 0.52, 0.48, 0.62, 0.58, 0.72, 0.64, 0.56, 0.68, 0.61, 0.75, 0.66, 0.59, 0.65],
        },
        {
            "code": "CN",
            "code_bg": "#f59e0b",
            "name": "CN-Shanghai-ECS",
            "meta": "国内 12m 防抖 · v1.4.2 · 剩余 6 天",
            "cpu": "13.8%",
            "mem": "58%",
            "traffic": "834.2 / 1000 GiB (83%)",
            "pct": 0.834,
            "bar": "#f59e0b",
            "spark": [0.32, 0.40, 0.38, 0.46, 0.54, 0.49, 0.44, 0.60, 0.52, 0.48, 0.55, 0.50, 0.46, 0.51],
        },
    ]

    ny_start = ry0 + 154
    nh = 104
    ngap = 12
    nw = (rx1 - rx0) - 40

    for idx, n in enumerate(nodes):
        nx0 = rx0 + 20
        ny0 = ny_start + idx * (nh + ngap)
        draw_glass_rect(img, (nx0, ny0, nx0 + nw, ny0 + nh), 14, fill=(17, 25, 40, 210), border=(148, 163, 184, 42), specular=True)
        d = ImageDraw.Draw(img)

        # Region Emblem (dead-centered)
        ex0, ey0 = nx0 + 14, ny0 + 15
        ex1, ey1 = ex0 + 38, ey0 + 34
        draw_glass_rect(img, (ex0, ey0, ex1, ey1), 9, fill=hex_rgba(n["code_bg"], 36), border=hex_rgba(n["code_bg"], 125), specular=False)
        d = ImageDraw.Draw(img)
        d.text((((ex0 + ex1) / 2) * S, ((ey0 + ey1) / 2) * S), n["code"], font=f_badge, fill=hex_rgba(n["code_bg"]), anchor="mm")

        # Node Name + Meta
        d.text(((nx0 + 64) * S, (ny0 + 13) * S), n["name"], font=f_node_name, fill=hex_rgba("#f8fafc"))
        d.text(((nx0 + 64) * S, (ny0 + 35) * S), n["meta"], font=f_node_meta, fill=hex_rgba("#94a3b8"))

        # Sparkline on right side of card
        draw_sparkline(img, nx0 + nw - 134, ny0 + 14, 118, 38, n["spark"], n["bar"])
        d = ImageDraw.Draw(img)

        # Bottom metric bar & text
        d.text(((nx0 + 16) * S, (ny0 + 62) * S), f"CPU {n['cpu']}   MEM {n['mem']}", font=f_node_num, fill=hex_rgba("#cbd5e1"))
        # Right-align traffic string
        tw = d.textlength(n["traffic"], font=f_node_num) / S
        d.text(((nx0 + nw - 16 - tw) * S, (ny0 + 62) * S), n["traffic"], font=f_node_num, fill=hex_rgba("#e2e8f0"))

        draw_progress_bar(img, nx0 + 16, ny0 + 86, nw - 32, 6, n["pct"], n["bar"])

    # Footer strip inside preview window (centered)
    d = ImageDraw.Draw(img)
    d.text(
        (((rx0 + rx1) / 2) * S, (ry1 - 24) * S),
        "systemd / LXC / OpenRC  ·  CPU Steal  ·  WeCom / Telegram / Email Alerts",
        font=f_mono_sm,
        fill=hex_rgba("#64748b"),
        anchor="mm",
    )

    # Downsample 2x -> exact 1280x640
    return img.convert("RGB").resize((1280, 640), Image.Resampling.LANCZOS)


def emit_webp_assets(cover_img: Image.Image) -> None:
    pub = REPO_ROOT / "website" / "docs" / "public"
    cover_img.save(pub / "social-preview-1280.webp", "WEBP", quality=84, method=6)
    cover_img.resize((640, 320), Image.Resampling.LANCZOS).save(
        pub / "social-preview-640.webp", "WEBP", quality=82, method=6
    )
    arch_png = pub / "diagrams" / "system-architecture.png"
    if arch_png.exists():
        arch = Image.open(arch_png)
        arch.save(pub / "diagrams" / "system-architecture.webp", "WEBP", quality=85, method=6)
        arch.resize((1120, 740), Image.Resampling.LANCZOS).save(
            pub / "diagrams" / "system-architecture-1120.webp", "WEBP", quality=84, method=6
        )
    for p in [
        pub / "social-preview-1280.webp",
        pub / "social-preview-640.webp",
        pub / "diagrams" / "system-architecture.webp",
        pub / "diagrams" / "system-architecture-1120.webp",
    ]:
        if p.exists():
            print(f"[QuietPulse] Emitted WebP {p} ({p.stat().st_size / 1024:.1f} KB)")


def main() -> None:
    final_img = render()
    assert final_img.size == (1280, 640), f"Unexpected size: {final_img.size}"
    for out_path in OUT_PATHS:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        final_img.save(out_path, format="PNG", optimize=True)
        print(f"[QuietPulse] Generated {out_path} ({final_img.size[0]}x{final_img.size[1]}, {out_path.stat().st_size:,} bytes)")
    emit_webp_assets(final_img)


if __name__ == "__main__":
    main()
