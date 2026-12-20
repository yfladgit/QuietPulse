#!/usr/bin/env python3
"""
Generate two high-legibility 2x Retina visual explanation diagrams for QuietPulse docs & README:
  1. deploy-workflow.png     (logical 1120x890 -> saved 2240x1780 Retina PNG)
  2. system-architecture.png (logical 1120x740 -> saved 2240x1480 Retina PNG)

Designed with large typography (>= 15-17px on 1120px logical width) so diagrams stay effortlessly
readable inline inside narrow documentation columns AND stay razor-sharp when zoomed in the lightbox.
"""

from __future__ import annotations

from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[2]
OUT_DIRS = [
    REPO_ROOT / "docs" / "assets",
    REPO_ROOT / "website" / "docs" / "public" / "diagrams",
]
FONTS_DIR = Path(r"C:\Windows\Fonts")
# Render at 2x Retina resolution and save at 2x for 4K-sharp lightbox zoom
S = 2


def load_font(candidates: list[str], size: int) -> ImageFont.FreeTypeFont:
    for name in candidates:
        p = FONTS_DIR / name
        if p.exists():
            return ImageFont.truetype(str(p), size * S)
    return ImageFont.load_default()


def hex_rgba(h: str, alpha: int = 255) -> tuple[int, int, int, int]:
    h = h.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)


def draw_aurora(base: Image.Image, cx: int, cy: int, rx: int, ry: int, color: str, alpha: int, blur: int) -> None:
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse(((cx - rx) * S, (cy - ry) * S, (cx + rx) * S, (cy + ry) * S), fill=hex_rgba(color, alpha))
    layer = layer.filter(ImageFilter.GaussianBlur(radius=blur * S))
    base.alpha_composite(layer)


def draw_dot_grid(base: Image.Image, w: int, h: int) -> None:
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    step = 28 * S
    r = max(1, int(1.1 * S))
    for y in range(20 * S, h * S, step):
        fade = max(0.14, 1.0 - (y / (h * S)) * 0.72)
        a = int(34 * fade)
        for x in range(20 * S, w * S, step):
            d.ellipse((x - r, y - r, x + r, y + r), fill=(148, 163, 184, a))
    base.alpha_composite(layer)


def draw_card(
    base: Image.Image,
    box: tuple[int, int, int, int],
    radius: int,
    fill: tuple[int, int, int, int],
    border: tuple[int, int, int, int],
    top_accent: str | None = None,
    shadow: bool = False,
) -> None:
    x0, y0, x1, y1 = [v * S for v in box]
    r = radius * S
    if shadow:
        sh = Image.new("RGBA", base.size, (0, 0, 0, 0))
        sd = ImageDraw.Draw(sh)
        sd.rounded_rectangle((x0, y0 + 8 * S, x1, y1 + 12 * S), radius=r, fill=(0, 0, 0, 125))
        sh = sh.filter(ImageFilter.GaussianBlur(radius=18 * S))
        base.alpha_composite(sh)

    ov = Image.new("RGBA", base.size, (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)
    od.rounded_rectangle((x0, y0, x1, y1), radius=r, fill=fill, outline=border, width=max(1, int(1.3 * S)))
    if top_accent:
        od.line([(x0 + r, y0 + S), (x1 - r, y0 + S)], fill=hex_rgba(top_accent, 225), width=int(2.8 * S))
    else:
        od.line([(x0 + r, y0 + S), (x1 - r, y0 + S)], fill=(255, 255, 255, 26), width=S)
    base.alpha_composite(ov)


def draw_pill(
    base: Image.Image,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    text: str,
    font: ImageFont.FreeTypeFont,
    accent: str,
) -> None:
    draw_card(
        base,
        (x0, y0, x1, y1),
        (y1 - y0) // 2,
        fill=hex_rgba(accent, 36),
        border=hex_rgba(accent, 140),
    )
    d = ImageDraw.Draw(base)
    d.text((((x0 + x1) / 2) * S, ((y0 + y1) / 2) * S), text, font=font, fill=hex_rgba(accent), anchor="mm")


def draw_arrow_right(base: Image.Image, x0: int, y: int, x1: int, color: str, label: str = "", font=None) -> None:
    d = ImageDraw.Draw(base)
    col = hex_rgba(color, 240)
    d.line([(x0 * S, y * S), ((x1 - 12) * S, y * S)], fill=col, width=int(3.2 * S))
    d.polygon(
        [
            (x1 * S, y * S),
            ((x1 - 15) * S, (y - 8) * S),
            ((x1 - 15) * S, (y + 8) * S),
        ],
        fill=col,
    )
    if label and font is not None:
        mx = (x0 + x1) / 2
        d.text((mx * S, (y - 19) * S), label, font=font, fill=hex_rgba("#e2e8f0"), anchor="mm")


def draw_deploy_workflow() -> Image.Image:
    W, H = 1120, 890
    img = Image.new("RGBA", (W * S, H * S), hex_rgba("#070b12"))

    draw_aurora(img, 200, 110, 300, 200, "#10b981", 46, 95)
    draw_aurora(img, 560, 150, 330, 220, "#06b6d4", 42, 105)
    draw_aurora(img, 930, 130, 300, 220, "#6366f1", 50, 105)
    draw_dot_grid(img, W, H)

    f_title = load_font(["msyhbd.ttc", "simhei.ttf"], 30)
    f_sub = load_font(["msyh.ttc", "segoeui.ttf"], 16)
    f_badge = load_font(["msyhbd.ttc", "simhei.ttf"], 13)
    f_badge_en = load_font(["consolab.ttf", "segoeuib.ttf"], 13)
    f_h2 = load_font(["msyhbd.ttc", "simhei.ttf"], 21)
    f_h3 = load_font(["msyhbd.ttc", "segoeuib.ttf"], 16)
    f_body = load_font(["msyh.ttc", "segoeui.ttf"], 14)
    f_mono = load_font(["consolab.ttf", "consola.ttf"], 14)

    d = ImageDraw.Draw(img)

    # Header
    draw_pill(img, 36, 28, 250, 58, "DEPLOYMENT PIPELINE", f_badge_en, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text((36 * S, 70 * S), "为什么需要 Node.js / pnpm？一张图看懂部署流水线", font=f_title, fill=hex_rgba("#f8fafc"))
    d.text(
        (36 * S, 114 * S),
        "Node.js + pnpm + Wrangler 仅在部署那一分钟充当「打包施工工具」；上线后电脑关机，CF 边缘 7×24 独立运行。",
        font=f_sub,
        fill=hex_rgba("#cbd5e1"),
    )

    # Row 1: 3 Spacious Pipeline Stages (y: 156 .. 516)
    y0, y1 = 156, 516
    cw = 312
    gap = 56  # arrow gap

    c1x0, c1x1 = 36, 36 + cw
    c2x0, c2x1 = c1x1 + gap, c1x1 + gap + cw
    c3x0, c3x1 = c2x1 + gap, c2x1 + gap + cw

    # Card 1
    draw_card(img, (c1x0, y0, c1x1, y1), 18, (14, 21, 34, 230), (16, 185, 129, 78), top_accent="#10b981", shadow=True)
    draw_pill(img, c1x0 + 18, y0 + 18, c1x0 + 158, y0 + 46, "STEP 01 · 原料", f_badge, "#10b981")
    d = ImageDraw.Draw(img)
    d.text(((c1x0 + 18) * S, (y0 + 58) * S), "GitHub 仓库源码", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c1x0 + 18) * S, (y0 + 90) * S), "未编译的 .ts 源码，无法直接运行", font=f_body, fill=hex_rgba("#94a3b8"))

    for i, (t1, t2) in enumerate([
        ("worker/web & src/*.ts", "前后端 TypeScript 源码"),
        ("migrations/0001-0007", "7 份 D1 数据库建表图纸"),
        ("GitHub Releases", "预编译 Linux/FreeBSD 二进制"),
    ]):
        by = y0 + 126 + i * 74
        draw_card(img, (c1x0 + 16, by, c1x1 - 16, by + 64), 11, (8, 13, 22, 210), (148, 163, 184, 38))
        d = ImageDraw.Draw(img)
        d.text(((c1x0 + 28) * S, (by + 10) * S), t1, font=f_mono, fill=hex_rgba("#34d399"))
        d.text(((c1x0 + 28) * S, (by + 34) * S), t2, font=f_body, fill=hex_rgba("#e2e8f0"))

    draw_arrow_right(img, c1x1 + 5, 336, c2x0 - 5, "#22d3ee", "拉取", f_badge)

    # Card 2
    draw_card(img, (c2x0, y0, c2x1, y1), 18, (14, 21, 34, 236), (34, 211, 238, 100), top_accent="#06b6d4", shadow=True)
    draw_pill(img, c2x0 + 18, y0 + 18, c2x0 + 206, y0 + 46, "STEP 02 · 一次性施工", f_badge, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text(((c2x0 + 18) * S, (y0 + 58) * S), "Node + pnpm + Wrangler", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c2x0 + 18) * S, (y0 + 90) * S), "全自动完成打包、建表与推送", font=f_body, fill=hex_rgba("#94a3b8"))

    for i, (t1, t2) in enumerate([
        ("1. esbuild 打包前端", "编译生成纯静态 public/app.js"),
        ("2. wrangler 迁移建表", "在云端 D1 自动执行 7 份 SQL"),
        ("3. 写 Secret 并发布", "加密注入密码并上传到 CF 边缘"),
    ]):
        by = y0 + 126 + i * 74
        draw_card(img, (c2x0 + 16, by, c2x1 - 16, by + 64), 11, (8, 13, 22, 210), (34, 211, 238, 48))
        d = ImageDraw.Draw(img)
        d.text(((c2x0 + 28) * S, (by + 10) * S), t1, font=f_h3, fill=hex_rgba("#38bdf8"))
        d.text(((c2x0 + 28) * S, (by + 35) * S), t2, font=f_body, fill=hex_rgba("#e2e8f0"))

    draw_arrow_right(img, c2x1 + 5, 336, c3x0 - 5, "#818cf8", "deploy", f_badge_en)

    # Card 3
    draw_card(img, (c3x0, y0, c3x1, y1), 18, (14, 21, 34, 230), (129, 140, 248, 86), top_accent="#6366f1", shadow=True)
    draw_pill(img, c3x0 + 18, y0 + 18, c3x0 + 196, y0 + 46, "STEP 03 · 永续运行", f_badge, "#818cf8")
    d = ImageDraw.Draw(img)
    d.text(((c3x0 + 18) * S, (y0 + 58) * S), "Cloudflare 边缘成品", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c3x0 + 18) * S, (y0 + 90) * S), "彻底脱离本地电脑，7×24 免费稳跑", font=f_body, fill=hex_rgba("#94a3b8"))

    for i, (t1, t2) in enumerate([
        ("HTTPS 私有监控看板", "自定义域名 + Passkey/Cookie"),
        ("D1 免费 SQLite + Cron", "稳跑 20+ VPS · 1 分钟自动巡检"),
        ("一键装全平台探针", "一行 POSIX sh 接入，无需 Go"),
    ]):
        by = y0 + 126 + i * 74
        draw_card(img, (c3x0 + 16, by, c3x1 - 16, by + 64), 11, (8, 13, 22, 210), (129, 140, 248, 48))
        d = ImageDraw.Draw(img)
        d.text(((c3x0 + 28) * S, (by + 10) * S), t1, font=f_h3, fill=hex_rgba("#a5b4fc"))
        d.text(((c3x0 + 28) * S, (by + 35) * S), t2, font=f_body, fill=hex_rgba("#e2e8f0"))

    # Row 2: 3 Wide Horizontal Rows for Execution Modes (y: 544 .. 856) -> Huge legible text!
    my0, my1 = 544, 856
    draw_card(img, (36, my0, W - 36, my1), 18, (12, 18, 30, 232), (148, 163, 184, 56))
    d = ImageDraw.Draw(img)
    d.text((58 * S, (my0 + 18) * S), "STEP 02 有 3 种执行方式，任选其一即可上线：", font=f_h2, fill=hex_rgba("#f8fafc"))

    rows = [
        (
            "#10b981",
            "方式 A · AI Agent 一键代劳",
            "最推荐 · ~3 分钟",
            "把提示词发给 Antigravity / Claude Code / Cursor / Codex：自动查环境 → 问你 4 个偏好 → 全自动建库迁移发版并完成 6 项验收。",
        ),
        (
            "#06b6d4",
            "方式 B · 本机命令行部署",
            "经典可控 · ~5 分钟",
            "在自己电脑安装 Node.js 22+ 与 pnpm，按文档依次执行命令；无需建私有 Git 仓库，适合习惯终端的开发者。",
        ),
        (
            "#818cf8",
            "方式 C · Cloudflare Git 云端构建",
            "0 本地 Node.js",
            "导入为个人私有仓库后在 Cloudflare 控制台关联 Git 自动构建；由 CF 云端容器执行打包迁移，网页端补填 2 个 Secret 即可。",
        ),
    ]
    ry = my0 + 60
    rh = 74
    rgap = 12
    for acc, title, tag, desc in rows:
        rx0, rx1 = 58, W - 58
        draw_card(img, (rx0, ry, rx1, ry + rh), 12, (7, 11, 18, 215), hex_rgba(acc, 96))
        d = ImageDraw.Draw(img)
        d.rounded_rectangle(((rx0 + 12) * S, (ry + 14) * S, (rx0 + 18) * S, (ry + rh - 14) * S), radius=3 * S, fill=hex_rgba(acc))
        d.text(((rx0 + 32) * S, (ry + 12) * S), title, font=f_h3, fill=hex_rgba(acc))
        draw_pill(img, rx1 - 178, ry + 10, rx1 - 16, ry + 36, tag, f_badge, acc)
        d = ImageDraw.Draw(img)
        d.text(((rx0 + 32) * S, (ry + 42) * S), desc, font=f_body, fill=hex_rgba("#e2e8f0"))
        ry += rh + rgap

    # Save at full 2x Retina resolution (2240x1780) for ultra-crisp lightbox zooming!
    return img.convert("RGB")


def draw_system_architecture() -> Image.Image:
    W, H = 1120, 740
    img = Image.new("RGBA", (W * S, H * S), hex_rgba("#070b12"))

    draw_aurora(img, 180, 140, 290, 210, "#10b981", 46, 95)
    draw_aurora(img, 560, 160, 320, 230, "#06b6d4", 44, 105)
    draw_aurora(img, 940, 180, 290, 220, "#6366f1", 50, 105)
    draw_dot_grid(img, W, H)

    f_title = load_font(["msyhbd.ttc", "simhei.ttf"], 30)
    f_sub = load_font(["msyh.ttc", "segoeui.ttf"], 16)
    f_badge = load_font(["msyhbd.ttc", "simhei.ttf"], 13)
    f_badge_en = load_font(["consolab.ttf", "segoeuib.ttf"], 13)
    f_h2 = load_font(["msyhbd.ttc", "simhei.ttf"], 21)
    f_h3 = load_font(["msyhbd.ttc", "segoeuib.ttf"], 16)
    f_body = load_font(["msyh.ttc", "segoeui.ttf"], 14)

    d = ImageDraw.Draw(img)
    draw_pill(img, 36, 28, 256, 58, "RUNTIME ARCHITECTURE", f_badge_en, "#10b981")
    d = ImageDraw.Draw(img)
    d.text((36 * S, 70 * S), "上线后全景架构：Linux 探针 × Cloudflare 边缘 × 多通道告警", font=f_title, fill=hex_rgba("#f8fafc"))
    d.text(
        (36 * S, 114 * S),
        "全程零入站端口、零 WebSocket 常驻长连接、零远程控制指令、零第三方运行时依赖。",
        font=f_sub,
        fill=hex_rgba("#cbd5e1"),
    )

    y0, y1 = 160, 700
    # Left (36..356) -> Arrow (68) -> Middle (424..754) -> Arrow (56) -> Right (810..1084)
    lx0, lx1 = 36, 354
    mx0, mx1 = 426, 756
    rx0, rx1 = 816, 1084

    # Left: Linux VPS
    draw_card(img, (lx0, y0, lx1, y1), 18, (14, 21, 34, 230), (16, 185, 129, 88), top_accent="#10b981", shadow=True)
    draw_pill(img, lx0 + 18, y0 + 18, lx0 + 184, y0 + 46, "LINUX VPS FLEET", f_badge_en, "#10b981")
    d = ImageDraw.Draw(img)
    d.text(((lx0 + 18) * S, (y0 + 58) * S), "被监控 Linux 节点", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((lx0 + 18) * S, (y0 + 90) * S), "海外 + 国内机群 · amd64 / arm64", font=f_body, fill=hex_rgba("#94a3b8"))

    for i, (t1, t2) in enumerate([
        ("Go 静态只读 Agent", "零 WebSSH · 零远控 · 零自动更新"),
        ("qpagent 最小权限沙箱", "systemd / OpenRC / procd / rc.d"),
        ("2–3 小时断网内存缓冲", "国内晚高峰抖动恢复后批量补传"),
        ("0 监听端口 · 0 主动拨测", "支持优选 CF IP 与 CF Access"),
    ]):
        by = y0 + 128 + i * 98
        draw_card(img, (lx0 + 16, by, lx1 - 16, by + 84), 12, (8, 13, 22, 210), (16, 185, 129, 46))
        d = ImageDraw.Draw(img)
        d.text(((lx0 + 28) * S, (by + 14) * S), t1, font=f_h3, fill=hex_rgba("#34d399"))
        d.text(((lx0 + 28) * S, (by + 44) * S), t2, font=f_body, fill=hex_rgba("#e2e8f0"))

    # Arrow Left -> Middle
    draw_arrow_right(img, lx1 + 4, 415, mx0 - 4, "#10b981", "60s POST", f_badge_en)
    d = ImageDraw.Draw(img)
    d.text((((lx1 + mx0) / 2) * S, 444 * S), "无长连接", font=f_badge, fill=hex_rgba("#94a3b8"), anchor="mm")
    d.text((((lx1 + mx0) / 2) * S, 468 * S), "独立Token", font=f_badge, fill=hex_rgba("#94a3b8"), anchor="mm")

    # Middle: Cloudflare Edge
    draw_card(img, (mx0, y0, mx1, y1), 18, (14, 21, 34, 236), (34, 211, 238, 96), top_accent="#06b6d4", shadow=True)
    draw_pill(img, mx0 + 18, y0 + 18, mx0 + 230, y0 + 46, "CLOUDFLARE FREE TIER", f_badge_en, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text(((mx0 + 18) * S, (y0 + 58) * S), "Workers + D1 + Cron", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((mx0 + 18) * S, (y0 + 90) * S), "0 台中心运维 · 未鉴权零 D1 读", font=f_body, fill=hex_rgba("#94a3b8"))

    for i, (t1, t2) in enumerate([
        ("API & 边缘鉴权网关", "Passkey · Cookie · CSRF · 限流"),
        ("1 分钟 Cron 定时巡检", "离线跃迁 · 小时聚合 · 周报提醒"),
        ("D1 极简索引 SQLite", "servers + 8天 raw + 180天 hourly"),
        ("AES-256-GCM 凭证金库", "只写不回显 · 脱敏 JSON 备份迁移"),
    ]):
        by = y0 + 128 + i * 98
        draw_card(img, (mx0 + 16, by, mx1 - 16, by + 84), 12, (8, 13, 22, 210), (34, 211, 238, 46))
        d = ImageDraw.Draw(img)
        d.text(((mx0 + 28) * S, (by + 14) * S), t1, font=f_h3, fill=hex_rgba("#38bdf8"))
        d.text(((mx0 + 28) * S, (by + 44) * S), t2, font=f_body, fill=hex_rgba("#e2e8f0"))

    # Arrows Middle -> Right
    draw_arrow_right(img, mx1 + 4, 290, rx0 - 4, "#818cf8", "HTTPS", f_badge_en)
    draw_arrow_right(img, mx1 + 4, 560, rx0 - 4, "#f59e0b", "告警", f_badge)

    # Right Top: Dashboard (y0 .. 418)
    draw_card(img, (rx0, y0, rx1, 418), 18, (14, 21, 34, 230), (129, 140, 248, 88), top_accent="#6366f1", shadow=True)
    draw_pill(img, rx0 + 16, y0 + 16, rx0 + 166, y0 + 44, "WEB DASHBOARD", f_badge_en, "#818cf8")
    d = ImageDraw.Draw(img)
    d.text(((rx0 + 16) * S, (y0 + 56) * S), "原生私有看板", font=f_h2, fill=hex_rgba("#f8fafc"))
    for i, line in enumerate([
        "• 中英双语 PWA · 严格 CSP",
        "• 24h–90d 实时加权 SVG 曲线",
        "• 1000/1024 进制 + 时区回溯",
        "• FinOps · OOM · 拖拽排序",
    ]):
        d.text(((rx0 + 16) * S, (y0 + 98 + i * 36) * S), line, font=f_body, fill=hex_rgba("#e2e8f0"))

    # Right Bottom: Alerts (440 .. y1)
    ay0 = 440
    draw_card(img, (rx0, ay0, rx1, y1), 18, (14, 21, 34, 230), (245, 158, 11, 88), top_accent="#f59e0b", shadow=True)
    draw_pill(img, rx0 + 16, ay0 + 16, rx0 + 174, ay0 + 44, "EDGE ALERTING", f_badge_en, "#f59e0b")
    d = ImageDraw.Draw(img)
    d.text(((rx0 + 16) * S, (ay0 + 56) * S), "多通道并行告警", font=f_h2, fill=hex_rgba("#f8fafc"))
    for i, line in enumerate([
        "• 邮件：CF / Resend / Brevo",
        "• 8 通道：企微/TG/Bark/飞书等",
        "• 离线/恢复 · 流量 · 周报",
        "• OOM/防挖矿/爆盘 · 维护静音",
    ]):
        d.text(((rx0 + 16) * S, (ay0 + 98 + i * 36) * S), line, font=f_body, fill=hex_rgba("#e2e8f0"))

    # Save at full 2x Retina resolution (2240x1480) for ultra-crisp lightbox zooming!
    return img.convert("RGB")


def main() -> None:
    targets = [
        ("deploy-workflow.png", draw_deploy_workflow()),
        ("system-architecture.png", draw_system_architecture()),
    ]
    for name, image in targets:
        for out_dir in OUT_DIRS:
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / name
            image.save(out_path, format="PNG", optimize=True)
            print(f"[QuietPulse] Generated {out_path} ({image.size[0]}x{image.size[1]}, {out_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
