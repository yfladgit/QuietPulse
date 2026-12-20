#!/usr/bin/env python3
"""
Generate two crisp 2x-supersampled visual explanation diagrams for QuietPulse docs & README:
  1. deploy-workflow.png     (1400x780): Why Node.js/pnpm is used during build, 3 deploy paths, and zero local dependency after deploy.
  2. system-architecture.png (1400x680): End-to-end runtime collaboration between Linux VPS Agent, Cloudflare Edge, D1, and Alerts.

Outputs to both docs/assets/ and website/docs/public/diagrams/.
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
    r = max(1, int(1.0 * S))
    for y in range(20 * S, h * S, step):
        fade = max(0.15, 1.0 - (y / (h * S)) * 0.72)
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
    od.rounded_rectangle((x0, y0, x1, y1), radius=r, fill=fill, outline=border, width=max(1, int(1.2 * S)))
    if top_accent:
        od.line([(x0 + r, y0 + S), (x1 - r, y0 + S)], fill=hex_rgba(top_accent, 210), width=int(2.4 * S))
    else:
        od.line([(x0 + r, y0 + S), (x1 - r, y0 + S)], fill=(255, 255, 255, 24), width=S)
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
        fill=hex_rgba(accent, 34),
        border=hex_rgba(accent, 130),
    )
    d = ImageDraw.Draw(base)
    d.text((((x0 + x1) / 2) * S, ((y0 + y1) / 2) * S), text, font=font, fill=hex_rgba(accent), anchor="mm")


def draw_arrow_right(base: Image.Image, x0: int, y: int, x1: int, color: str, label: str = "", font=None) -> None:
    d = ImageDraw.Draw(base)
    col = hex_rgba(color, 230)
    d.line([(x0 * S, y * S), ((x1 - 10) * S, y * S)], fill=col, width=int(2.8 * S))
    d.polygon(
        [
            (x1 * S, y * S),
            ((x1 - 13) * S, (y - 7) * S),
            ((x1 - 13) * S, (y + 7) * S),
        ],
        fill=col,
    )
    if label and font is not None:
        mx = (x0 + x1) / 2
        d.text((mx * S, (y - 16) * S), label, font=font, fill=hex_rgba("#cbd5e1"), anchor="mm")


def draw_deploy_workflow() -> Image.Image:
    W, H = 1400, 780
    img = Image.new("RGBA", (W * S, H * S), hex_rgba("#070b12"))

    draw_aurora(img, 240, 120, 340, 220, "#10b981", 44, 100)
    draw_aurora(img, 700, 160, 380, 240, "#06b6d4", 40, 110)
    draw_aurora(img, 1160, 140, 340, 240, "#6366f1", 48, 110)
    draw_dot_grid(img, W, H)

    f_title = load_font(["msyhbd.ttc", "simhei.ttf"], 28)
    f_sub = load_font(["msyh.ttc", "segoeui.ttf"], 15)
    f_badge = load_font(["consolab.ttf", "segoeuib.ttf"], 12)
    f_badge_cn = load_font(["msyhbd.ttc", "simhei.ttf"], 12)
    f_h2 = load_font(["msyhbd.ttc", "simhei.ttf"], 19)
    f_h3 = load_font(["msyhbd.ttc", "segoeuib.ttf"], 15)
    f_body = load_font(["msyh.ttc", "segoeui.ttf"], 13)
    f_body_sm = load_font(["msyh.ttc", "segoeui.ttf"], 12)
    f_mono = load_font(["consolab.ttf", "consola.ttf"], 12)
    f_arrow = load_font(["msyhbd.ttc", "segoeui.ttf"], 12)

    d = ImageDraw.Draw(img)

    # Header
    draw_pill(img, 48, 34, 242, 62, "DEPLOYMENT PIPELINE", f_badge, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text((48 * S, 76 * S), "为什么需要 Node.js / pnpm？一张图看懂从 GitHub 源码到 Cloudflare 上线", font=f_title, fill=hex_rgba("#f8fafc"))
    d.text(
        (48 * S, 118 * S),
        "核心结论：GitHub 仓库放的是 TypeScript 源码与建表图纸；Node.js + pnpm + Wrangler 只是「一次性施工工具」，部署完成后即可关机，0 本地依赖长期运行。",
        font=f_sub,
        fill=hex_rgba("#94a3b8"),
    )

    # 3 Main Columns (y: 162 .. 530)
    col_y0, col_y1 = 162, 534

    # Column 1: GitHub Source (x: 48 .. 412)
    c1x0, c1x1 = 48, 412
    draw_card(img, (c1x0, col_y0, c1x1, col_y1), 18, (14, 21, 34, 225), (148, 163, 184, 52), top_accent="#10b981", shadow=True)
    draw_pill(img, c1x0 + 20, col_y0 + 18, c1x0 + 150, col_y0 + 44, "STEP 01 · 原料", f_badge_cn, "#10b981")
    d = ImageDraw.Draw(img)
    d.text(((c1x0 + 20) * S, (col_y0 + 56) * S), "GitHub 仓库源码", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c1x0 + 20) * S, (col_y0 + 86) * S), "浏览器和 CF 边缘无法直接运行 .ts 源码", font=f_body, fill=hex_rgba("#94a3b8"))

    c1_items = [
        ("worker/web/*.ts", "前端面板源码（需打包成 app.js）"),
        ("worker/src/*.ts", "Worker 后端逻辑（需编译成 JS）"),
        ("migrations/0001-0006.sql", "D1 数据库 6 份建表与索引图纸"),
        ("GitHub Releases", "已预编译好的 Linux amd64/arm64 探针"),
    ]
    iy = col_y0 + 124
    for title, desc in c1_items:
        draw_card(img, (c1x0 + 18, iy, c1x1 - 18, iy + 54), 10, (8, 13, 22, 200), (148, 163, 184, 34))
        d = ImageDraw.Draw(img)
        d.text(((c1x0 + 30) * S, (iy + 9) * S), title, font=f_mono, fill=hex_rgba("#34d399"))
        d.text(((c1x0 + 30) * S, (iy + 29) * S), desc, font=f_body, fill=hex_rgba("#cbd5e1"))
        iy += 62

    # Arrow 1 -> 2
    draw_arrow_right(img, 418, 348, 488, "#22d3ee", "拉取源码", f_arrow)

    # Column 2: Build & Deploy Toolchain (x: 494 .. 906)
    c2x0, c2x1 = 494, 906
    draw_card(img, (c2x0, col_y0, c2x1, col_y1), 18, (14, 21, 34, 232), (34, 211, 238, 90), top_accent="#06b6d4", shadow=True)
    draw_pill(img, c2x0 + 20, col_y0 + 18, c2x0 + 196, col_y0 + 44, "STEP 02 · 一次性施工", f_badge_cn, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text(((c2x0 + 20) * S, (col_y0 + 56) * S), "Node.js + pnpm + Wrangler", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c2x0 + 20) * S, (col_y0 + 86) * S), "全自动完成编译、建表、写密钥与推送 4 件事", font=f_body, fill=hex_rgba("#94a3b8"))

    c2_items = [
        ("1. esbuild 打包前端", "将 worker/web/*.ts 压成纯静态 public/app.js"),
        ("2. wrangler 迁移 D1", "在 Cloudflare 云端执行 0001–0006 建表 SQL"),
        ("3. 加密注入 Secret", "安全写入 ADMIN_PASSWORD 与 SESSION_SECRET"),
        ("4. 推送至 CF 边缘", "上传 Worker、静态面板与同源 Agent 二进制"),
    ]
    iy = col_y0 + 124
    for title, desc in c2_items:
        draw_card(img, (c2x0 + 18, iy, c2x1 - 18, iy + 54), 10, (8, 13, 22, 200), (34, 211, 238, 42))
        d = ImageDraw.Draw(img)
        d.text(((c2x0 + 30) * S, (iy + 9) * S), title, font=f_h3, fill=hex_rgba("#38bdf8"))
        d.text(((c2x0 + 30) * S, (iy + 30) * S), desc, font=f_body, fill=hex_rgba("#cbd5e1"))
        iy += 62

    # Arrow 2 -> 3
    draw_arrow_right(img, 912, 348, 982, "#818cf8", "deploy", f_arrow)

    # Column 3: Cloudflare Edge Running (x: 988 .. 1352)
    c3x0, c3x1 = 988, 1352
    draw_card(img, (c3x0, col_y0, c3x1, col_y1), 18, (14, 21, 34, 225), (129, 140, 248, 82), top_accent="#6366f1", shadow=True)
    draw_pill(img, c3x0 + 20, col_y0 + 18, c3x0 + 188, col_y0 + 44, "STEP 03 · 永续运行", f_badge_cn, "#818cf8")
    d = ImageDraw.Draw(img)
    d.text(((c3x0 + 20) * S, (col_y0 + 56) * S), "Cloudflare 边缘成品", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((c3x0 + 20) * S, (col_y0 + 86) * S), "上线后彻底脱离你的电脑，7×24 免费稳跑", font=f_body, fill=hex_rgba("#94a3b8"))

    c3_items = [
        ("私有监控面板 HTTPS", "自定义域名访问 + HttpOnly Cookie 鉴权"),
        ("Cloudflare D1 SQLite", "免费 5GB / 10万日写，稳跑 20+ VPS"),
        ("1 分钟 Cron 巡检", "边缘自动离线检测、小时归档与到期提醒"),
        ("一键接入脚本与二进制", "VPS 一行 curl 即可装好，完全无需 Go"),
    ]
    iy = col_y0 + 124
    for title, desc in c3_items:
        draw_card(img, (c3x0 + 18, iy, c3x1 - 18, iy + 54), 10, (8, 13, 22, 200), (129, 140, 248, 42))
        d = ImageDraw.Draw(img)
        d.text(((c3x0 + 30) * S, (iy + 9) * S), title, font=f_h3, fill=hex_rgba("#a5b4fc"))
        d.text(((c3x0 + 30) * S, (iy + 30) * S), desc, font=f_body, fill=hex_rgba("#cbd5e1"))
        iy += 62

    # Bottom Banner: 3 Ways to Execute Step 02 (y: 562 .. 742)
    by0, by1 = 562, 742
    draw_card(img, (48, by0, 1352, by1), 18, (12, 18, 30, 228), (148, 163, 184, 52))
    d = ImageDraw.Draw(img)
    d.text((70 * S, (by0 + 16) * S), "STEP 02 有 3 种执行方式，按你的习惯任选其一：", font=f_h3, fill=hex_rgba("#f8fafc"))

    modes = [
        (
            "#10b981",
            "方式 A · AI Agent 一键代劳（最推荐）",
            "发一段提示词给 Antigravity / Claude Code / Cursor",
            "自动查环境 → 问 4 个配置项 → 自动建库发版 + 6 项验收",
        ),
        (
            "#06b6d4",
            "方式 B · 本机命令行部署（经典可控）",
            "电脑装 Node.js 22+ 与 pnpm，全程约 5 分钟",
            "本地完全掌控流程，无需私有库，适合习惯终端的开发者",
        ),
        (
            "#818cf8",
            "方式 C · CF Workers Git 构建（零本地 Node）",
            "私有 Fork 仓库并在 CF 控制台关联 Git 自动构建",
            "CF 云端容器自动执行打包，免装本地环境（网页配 D1/Secret）",
        ),
    ]
    mw = 406
    mgap = 18
    mx0 = 70
    my0 = by0 + 50
    for idx, (acc, title, l1, l2) in enumerate(modes):
        x0 = mx0 + idx * (mw + mgap)
        draw_card(img, (x0, my0, x0 + mw, by1 - 18), 12, (7, 11, 18, 210), hex_rgba(acc, 95))
        d = ImageDraw.Draw(img)
        d.rounded_rectangle(((x0 + 12) * S, (my0 + 14) * S, (x0 + 17) * S, (by1 - 32) * S), radius=3 * S, fill=hex_rgba(acc))
        d.text(((x0 + 28) * S, (my0 + 14) * S), title, font=f_h3, fill=hex_rgba(acc))
        d.text(((x0 + 28) * S, (my0 + 43) * S), l1, font=f_body_sm, fill=hex_rgba("#e2e8f0"))
        d.text(((x0 + 28) * S, (my0 + 67) * S), l2, font=f_body_sm, fill=hex_rgba("#94a3b8"))

    return img.convert("RGB").resize((W, H), Image.Resampling.LANCZOS)


def draw_system_architecture() -> Image.Image:
    W, H = 1400, 660
    img = Image.new("RGBA", (W * S, H * S), hex_rgba("#070b12"))

    draw_aurora(img, 200, 140, 320, 220, "#10b981", 46, 100)
    draw_aurora(img, 700, 160, 360, 240, "#06b6d4", 44, 110)
    draw_aurora(img, 1200, 180, 340, 240, "#6366f1", 48, 110)
    draw_dot_grid(img, W, H)

    f_title = load_font(["msyhbd.ttc", "simhei.ttf"], 28)
    f_sub = load_font(["msyh.ttc", "segoeui.ttf"], 15)
    f_badge = load_font(["consolab.ttf", "segoeuib.ttf"], 12)
    f_badge_cn = load_font(["msyhbd.ttc", "simhei.ttf"], 12)
    f_h2 = load_font(["msyhbd.ttc", "simhei.ttf"], 19)
    f_h3 = load_font(["msyhbd.ttc", "segoeuib.ttf"], 15)
    f_body = load_font(["msyh.ttc", "segoeui.ttf"], 13)
    f_body_xs = load_font(["msyh.ttc", "segoeui.ttf"], 11)
    f_mono = load_font(["consolab.ttf", "consola.ttf"], 12)

    d = ImageDraw.Draw(img)
    draw_pill(img, 48, 34, 248, 62, "RUNTIME ARCHITECTURE", f_badge, "#10b981")
    d = ImageDraw.Draw(img)
    d.text((48 * S, 76 * S), "上线后全景架构：Linux 静默探针 × Cloudflare 边缘 × 多通道告警", font=f_title, fill=hex_rgba("#f8fafc"))
    d.text(
        (48 * S, 118 * S),
        "全程零入站端口、零 WebSocket 常驻长连接、零远程控制指令、零第三方运行时依赖。",
        font=f_sub,
        fill=hex_rgba("#94a3b8"),
    )

    y0, y1 = 168, 608

    # Left: Monitored Linux VPS Fleet (x: 48 .. 412)
    lx0, lx1 = 48, 412
    draw_card(img, (lx0, y0, lx1, y1), 18, (14, 21, 34, 225), (16, 185, 129, 85), top_accent="#10b981", shadow=True)
    draw_pill(img, lx0 + 20, y0 + 18, lx0 + 178, y0 + 44, "LINUX VPS FLEET", f_badge, "#10b981")
    d = ImageDraw.Draw(img)
    d.text(((lx0 + 20) * S, (y0 + 56) * S), "被监控 Linux 节点", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((lx0 + 20) * S, (y0 + 84) * S), "海外 + 国内混合机群 · amd64 / arm64", font=f_body, fill=hex_rgba("#94a3b8"))

    vps_boxes = [
        ("Go 静态只读 Agent (CGO=0)", "仅读 /proc、/sys 与 statfs，无 WebSSH"),
        ("最小权限沙箱 (qpagent)", "systemd 32MB 沙箱 / LXC 兼容 / Alpine OpenRC"),
        ("2–3 小时断网内存环形缓冲", "国内晚高峰断连不丢点，恢复后批量补传"),
        ("0 个监听端口 · 0 次主动 Ping", "支持优选 CF IP、v4/v6 锁定与 CF Access"),
    ]
    by = y0 + 124
    for t1, t2 in vps_boxes:
        draw_card(img, (lx0 + 18, by, lx1 - 18, by + 68), 11, (8, 13, 22, 205), (16, 185, 129, 44))
        d = ImageDraw.Draw(img)
        d.text(((lx0 + 30) * S, (by + 12) * S), t1, font=f_h3, fill=hex_rgba("#34d399"))
        d.text(((lx0 + 30) * S, (by + 38) * S), t2, font=f_body, fill=hex_rgba("#cbd5e1"))
        by += 78

    # Arrow Left -> Middle
    draw_arrow_right(img, 418, 360, 502, "#10b981", "60s HTTPS", f_badge)
    d = ImageDraw.Draw(img)
    d.text((460 * S, 384 * S), "无长连接", font=f_body_xs, fill=hex_rgba("#94a3b8"), anchor="mm")
    d.text((460 * S, 404 * S), "独立 Token", font=f_body_xs, fill=hex_rgba("#94a3b8"), anchor="mm")

    # Middle: Cloudflare Workers + D1 (x: 508 .. 928)
    mx0, mx1 = 508, 928
    draw_card(img, (mx0, y0, mx1, y1), 18, (14, 21, 34, 232), (34, 211, 238, 92), top_accent="#06b6d4", shadow=True)
    draw_pill(img, mx0 + 20, y0 + 18, mx0 + 226, y0 + 44, "CLOUDFLARE EDGE FREE TIER", f_badge, "#22d3ee")
    d = ImageDraw.Draw(img)
    d.text(((mx0 + 20) * S, (y0 + 56) * S), "Workers + D1 + Cron", font=f_h2, fill=hex_rgba("#f8fafc"))
    d.text(((mx0 + 20) * S, (y0 + 84) * S), "0 台中心服务器运维 · 未鉴权零 D1 读消耗", font=f_body, fill=hex_rgba("#94a3b8"))

    cf_boxes = [
        ("API & 边缘鉴权 (worker/src)", "HMAC Cookie + 同源 CSRF + 413 包体上限"),
        ("1 分钟 Cron 巡检 (* * * * *)", "离线状态跃迁 · 小时聚合归档 · 每日续费提醒"),
        ("D1 极简索引 SQLite (quietpulse-db)", "servers 热表 + 8天 raw + 180天 hourly (WITHOUT ROWID)"),
        ("AES-256-GCM 凭证金库", "只写不回显存储 IM 密钥 · 脱敏 JSON 备份导出"),
    ]
    by = y0 + 124
    for t1, t2 in cf_boxes:
        draw_card(img, (mx0 + 18, by, mx1 - 18, by + 68), 11, (8, 13, 22, 205), (34, 211, 238, 44))
        d = ImageDraw.Draw(img)
        d.text(((mx0 + 30) * S, (by + 12) * S), t1, font=f_h3, fill=hex_rgba("#38bdf8"))
        d.text(((mx0 + 30) * S, (by + 38) * S), t2, font=f_body, fill=hex_rgba("#cbd5e1"))
        by += 78

    # Arrows Middle -> Right (Top: Browser UI, Bottom: Multi-Channel Alerts)
    draw_arrow_right(img, 934, 286, 1004, "#818cf8", "HTTPS", f_badge)
    draw_arrow_right(img, 934, 492, 1004, "#f59e0b", "边沿告警", f_badge_cn)

    # Right Top: Browser Dashboard (x: 1010 .. 1352, y: 168 .. 378)
    rx0, rx1 = 1010, 1352
    draw_card(img, (rx0, y0, rx1, 382), 18, (14, 21, 34, 225), (129, 140, 248, 86), top_accent="#6366f1", shadow=True)
    draw_pill(img, rx0 + 18, y0 + 16, rx0 + 158, y0 + 40, "WEB DASHBOARD", f_badge, "#818cf8")
    d = ImageDraw.Draw(img)
    d.text(((rx0 + 18) * S, (y0 + 52) * S), "原生私有管理看板", font=f_h2, fill=hex_rgba("#f8fafc"))
    for idx, line in enumerate([
        "• 零框架纯静态 + 严格 script-src 'self' CSP",
        "• 24h / 7d / 30d / 90d 交互式 SVG 双曲线",
        "• 1000/1024 双进制 + 独立时区 + 排除总池",
        "• FLIP 拖拽排序 · 浅/深色主题 · CPU Steal",
    ]):
        d.text(((rx0 + 18) * S, (y0 + 88 + idx * 27) * S), line, font=f_body, fill=hex_rgba("#cbd5e1"))

    # Right Bottom: Multi-Channel Edge Alerts (x: 1010 .. 1352, y: 400 .. 608)
    ay0 = 400
    draw_card(img, (rx0, ay0, rx1, y1), 18, (14, 21, 34, 225), (245, 158, 11, 86), top_accent="#f59e0b", shadow=True)
    draw_pill(img, rx0 + 18, ay0 + 16, rx0 + 168, ay0 + 40, "EDGE ALERTING", f_badge, "#f59e0b")
    d = ImageDraw.Draw(img)
    d.text(((rx0 + 18) * S, (ay0 + 52) * S), "多通道边沿并行推送", font=f_h2, fill=hex_rgba("#f8fafc"))
    for idx, line in enumerate([
        "• 邮件：CF 原生 send_email / Resend / Brevo",
        "• 即时 IM：企业微信群机器人 + Telegram Bot",
        "• 告警类型：离线/恢复 · 流量 80%/95% · 续费",
        "• 持续异常：防挖矿高 CPU · 爆盘 · Swap 压力",
    ]):
        d.text(((rx0 + 18) * S, (ay0 + 88 + idx * 27) * S), line, font=f_body, fill=hex_rgba("#cbd5e1"))

    return img.convert("RGB").resize((W, H), Image.Resampling.LANCZOS)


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
