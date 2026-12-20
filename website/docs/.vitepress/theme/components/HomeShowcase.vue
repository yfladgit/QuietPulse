<script setup lang="ts">
import { computed, ref } from "vue";
import { useData, withBase } from "vitepress";

const { isDark } = useData();
const liveEmbedded = ref(false);
const themeOverride = ref<"auto" | "dark" | "light">("auto");

const effectiveTheme = computed(() => {
  if (themeOverride.value !== "auto") return themeOverride.value;
  return isDark.value ? "dark" : "light";
});

const demoFullUrl = computed(() => withBase(`/demo/index.html?theme=${effectiveTheme.value}`));
const demoEmbedUrl = computed(() => withBase(`/demo/index.html?theme=${effectiveTheme.value}`));
const socialPreviewUrl = computed(() => withBase("/social-preview.png"));
const archDiagramUrl = computed(() => withBase("/diagrams/system-architecture.png"));
const aiDeployUrl = computed(() => withBase("/guide/ai-deploy"));
const guideUrl = computed(() => withBase("/guide/getting-started"));

function toggleEmbed() {
  liveEmbedded.value = !liveEmbedded.value;
}

function setDemoTheme(mode: "dark" | "light") {
  themeOverride.value = mode;
  if (!liveEmbedded.value) {
    liveEmbedded.value = true;
  }
}
</script>

<template>
  <div class="qp-home-wrap">
    <!-- 1. Zero-Backend Interactive Demo Showcase -->
    <section aria-labelledby="sec-demo-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">ZERO-BACKEND LIVE SANDBOX</span>
        <h2 id="sec-demo-title">免部署，即刻上手真实 v1.4.0 监控看板</h2>
        <p>
          直接复用生产版纯静态前端并在浏览器内存模拟 6 节点 90 天时序数据：
          可自由切换中/英双语与浅/深色、体验 24h–90d 实时加权 SVG 双曲线、维护静音、FinOps 成本折算、拖拽排序卡片与脱敏 JSON 备份。
        </p>
      </div>

      <div class="qp-demo-card">
        <div class="qp-demo-toolbar">
          <div class="qp-demo-toolbar-left">
            <span class="qp-dots" aria-hidden="true"><span></span><span></span><span></span></span>
            <span class="qp-demo-url">quietpulse / demo · 6 nodes · 90d mock</span>
          </div>

          <div class="qp-demo-controls">
            <div class="qp-seg" role="group" aria-label="演示主题切换">
              <button
                type="button"
                class="qp-seg-btn"
                :aria-pressed="effectiveTheme === 'dark'"
                @click="setDemoTheme('dark')"
              >
                深色
              </button>
              <button
                type="button"
                class="qp-seg-btn"
                :aria-pressed="effectiveTheme === 'light'"
                @click="setDemoTheme('light')"
              >
                浅色
              </button>
            </div>

            <button
              type="button"
              class="qp-btn"
              :aria-pressed="liveEmbedded"
              @click="toggleEmbed"
            >
              {{ liveEmbedded ? "收起内嵌预览" : "页内试玩" }}
            </button>

            <a
              class="qp-btn qp-btn-primary"
              :href="demoFullUrl"
              target="_blank"
              rel="noopener"
            >
              全屏打开 Demo ↗
            </a>
          </div>
        </div>

        <div class="qp-demo-stage">
          <div v-if="!liveEmbedded" class="qp-demo-poster">
            <img
              :src="socialPreviewUrl"
              alt="QuietPulse 零远控边缘静默探针总览封面：展示东京、首尔 ARM 与上海节点实时状态、流量配额与零入站红线"
              width="1280"
              height="640"
              loading="eager"
              decoding="async"
            />
            <div class="qp-demo-poster-bar">
              <p class="qp-demo-poster-note">
                成本 $0 · 零后端 · 绝不暴露任何真实生产节点或凭据；点击封面可放大，或直接开启交互看板。
              </p>
              <button type="button" class="qp-btn qp-btn-accent" @click="toggleEmbed">
                就地加载实时交互看板
              </button>
            </div>
          </div>

          <iframe
            v-else
            :key="demoEmbedUrl"
            :src="demoEmbedUrl"
            title="QuietPulse 零后端交互式静态演示看板"
            class="qp-demo-iframe"
          ></iframe>
        </div>
      </div>
    </section>

    <!-- 2. Four Non-Negotiable Architectural Redlines -->
    <section aria-labelledby="sec-redlines-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">DEFENSE-IN-DEPTH REDLINES</span>
        <h2 id="sec-redlines-title">四条写进架构底层的安全红线</h2>
        <p>
          专为高隐私与对网络指纹敏感的国内外混合 Linux VPS 机群设计，从协议与权限层面根除供应链与 RCE 攻击面。
        </p>
      </div>

      <div class="qp-bento-grid">
        <article class="qp-bento-item">
          <div class="qp-bento-top">
            <div class="qp-bento-icon is-emerald" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <path d="m9 12 2 2 4-4"/>
              </svg>
            </div>
            <div>
              <h3>天生零远控 (Zero-RCE)</h3>
              <span class="qp-bento-sub">READ-ONLY PUSH TELEMETRY</span>
            </div>
          </div>
          <p>
            Go 静态 Agent 仅采集只读 <code>/proc</code>、<code>/sys</code> 与 <code>statfs</code> 指标，无 WebSSH、无远程命令执行、无远程配置下发、无静默自动更新。即使面板凭据泄露，攻击者也无法向宿主机下发任何指令。
          </p>
          <div class="qp-tag-row">
            <span class="qp-mini-tag">CGO_ENABLED=0</span>
            <span class="qp-mini-tag">ELF + SHA-256 强校验</span>
            <span class="qp-mini-tag">每机独立 Token</span>
          </div>
        </article>

        <article class="qp-bento-item">
          <div class="qp-bento-top">
            <div class="qp-bento-icon is-cyan" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                <circle cx="12" cy="12" r="9"/>
                <path d="m4.9 4.9 14.2 14.2"/>
              </svg>
            </div>
            <div>
              <h3>零入站端口 · 零主动拨测</h3>
              <span class="qp-bento-sub">ZERO LISTENING SOCKETS</span>
            </div>
          </div>
          <p>
            宿主机不监听任何 TCP/UDP 端口，不向第三方发 Ping/TCP 延迟探测，不外连第三方 IP/GeoIP 查询接口（直接由 Cloudflare 边缘 <code>request.cf</code> 原生判别国内外与推荐防抖阈值），保护敏感节点纯净度。
          </p>
          <div class="qp-tag-row">
            <span class="qp-mini-tag">0 Open Ports</span>
            <span class="qp-mini-tag">无第三方 GeoIP</span>
            <span class="qp-mini-tag">qpagent 32MB 沙箱</span>
          </div>
        </article>

        <article class="qp-bento-item">
          <div class="qp-bento-top">
            <div class="qp-bento-icon is-indigo" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                <path d="M22 12h-4l-3 9L9 3l-3 9H2"/>
              </svg>
            </div>
            <div>
              <h3>60s 无状态短连接 + 断网补传</h3>
              <span class="qp-bento-sub">STATELESS EPHEMERAL HTTPS</span>
            </div>
          </div>
          <p>
            放弃常驻 WebSocket 与 Durable Objects；每 60s 发起一次禁用 HTTP/TCP Keep-Alive 的短连接 HTTPS POST，发完即断。国内机晚高峰跨境抖动时在内存环形缓存 2–3 小时采样点，恢复后单次批量补传不丢曲线。
          </p>
          <div class="qp-tag-row">
            <span class="qp-mini-tag">120–180 点内存缓存</span>
            <span class="qp-mini-tag">优选 CF IP 故障切换</span>
            <span class="qp-mini-tag">v4/v6 协议栈锁定</span>
          </div>
        </article>

        <article class="qp-bento-item">
          <div class="qp-bento-top">
            <div class="qp-bento-icon is-amber" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
                <ellipse cx="12" cy="5" rx="9" ry="3"/>
                <path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/>
                <path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
              </svg>
            </div>
            <div>
              <h3>精准计费 · 防挖矿告警 · D1 免费稳跑</h3>
              <span class="qp-bento-sub">CLOUDFLARE FREE TIER NATIVE</span>
            </div>
          </div>
          <p>
            支持单节点 1000 GB / 1024 GiB、自定义账单时区历史回溯重算、FinOps 成本折算、<code>CPU Steal %</code>、内核 OOM 与 8 通道加密边沿告警（含 WebAuthn Passkey 免密解锁）。纯复合主键 <code>WITHOUT ROWID</code> 极简索引让 D1 免费 10 万写/天轻松承载 20+ 节点。
          </p>
          <div class="qp-tag-row">
            <span class="qp-mini-tag">Passkey 免密解锁</span>
            <span class="qp-mini-tag">OpenWrt / FreeBSD</span>
            <span class="qp-mini-tag">8 通道 AES 金库</span>
          </div>
        </article>
      </div>
    </section>

    <!-- 3. End-to-End Minimal Architecture Pipeline -->
    <section aria-labelledby="sec-arch-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">MINIMAL EDGE ARCHITECTURE</span>
        <h2 id="sec-arch-title">一张图看懂零依赖边缘数据链路</h2>
        <p>整个系统仅由 1 个 Go 静态二进制 + 1 个 Cloudflare Worker + 1 个 D1 SQLite 构成，0 台中心监控服务器运维成本。</p>
      </div>

      <figure class="qp-diagram-frame">
        <img
          :src="archDiagramUrl"
          alt="QuietPulse 上线后全景架构图：左侧被监控 Linux 节点通过 60 秒无长连接 HTTPS 上报至 Cloudflare Workers + D1 + 1 分钟 Cron，右侧驱动原生私有管理看板与邮件、企业微信、Telegram 多通道边沿告警。"
          width="2240"
          height="1480"
          loading="lazy"
          decoding="async"
        />
        <figcaption class="qp-diagram-cap">
          <span>2× 高清架构图 · 点击图片可打开大图预览并缩放细节</span>
          <button type="button" class="qp-btn qp-btn-sm" data-qp-zoom-target>
            放大查看原图
          </button>
        </figcaption>
      </figure>
    </section>

    <!-- 4. Design Philosophy & Explicit Non-Goals -->
    <section aria-labelledby="sec-philosophy-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">DESIGN PHILOSOPHY &amp; TRADE-OFFS</span>
        <h2 id="sec-philosophy-title">清晰的设计边界：坚持做什么，刻意不做什么</h2>
        <p>
          不同监控架构服务于不同诉求。QuietPulse 不追求大而全，而是把「高隐私、零攻击面、Cloudflare 免费稳跑」做成明确的工程取舍，帮你一眼判断它是否契合你的机群。
        </p>
      </div>

      <div class="qp-tradeoff-grid">
        <article class="qp-tradeoff-card is-do">
          <h3>✓ QuietPulse 坚持把这些做到极致</h3>
          <ul>
            <li><strong>纯只读单向观测</strong>：Agent 只采集本机系统指标并主动推送，从代码根部杜绝远程命令执行面。</li>
            <li><strong>极低网络存在感</strong>：每 60s 一次无 Keep-Alive 短连接，国内晚高峰断网缓存 2–3 小时无损补传。</li>
            <li><strong>精细化账单与资源透视</strong>：单节点 1000/1024 进制、独立时区、排除总流量池、CPU Steal 与防挖矿持续高载告警。</li>
            <li><strong>零中心机维护</strong>：直接跑在 Cloudflare 免费套餐（20+ 节点），搭配一键脱敏 JSON 配置迁移。</li>
          </ul>
        </article>

        <article class="qp-tradeoff-card is-nongoal">
          <h3>✕ QuietPulse 刻意不做的事（Explicit Non-Goals）</h3>
          <ul>
            <li><strong>不做 WebSSH / 远程脚本下发</strong>：如果你需要从浏览器直接操控终端或批量执行运维命令，全功能中心化面板更合适。</li>
            <li><strong>不做三网 ICMP/TCP 主动延迟拨测</strong>：为保护敏感节点网络指纹纯净，Agent 绝不向外部目标发 Ping 探测。</li>
            <li><strong>不做免登录公开状态页</strong>：默认全站私有鉴权且未登录零 D1 读，避免免费配额被公网爬虫或刷量耗尽。</li>
            <li><strong>不做 1 秒级 WebSocket 实时动画</strong>：以 60s 低频脉搏换取极低宿主机功耗（&lt;15MB RAM）与零常驻连接开销。</li>
          </ul>
        </article>
      </div>

      <div tabindex="0" role="region" aria-labelledby="qp-paradigm-caption" class="qp-table-wrap qp-mt-lg">
        <table class="qp-cmp-table">
          <caption id="qp-paradigm-caption">
            两种常见监控架构范式的客观权衡（按技术路线与适用场景划分）
          </caption>
          <thead>
            <tr>
              <th scope="col">架构维度</th>
              <th scope="col" class="qp-col-hl">静默边缘短连接范式（QuietPulse）</th>
              <th scope="col">自建中心端 + 长连接 / 全功能运维范式</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">部署与运维成本</th>
              <td data-col="QuietPulse 边缘短连接" class="qp-col-hl"><strong>托管在 Cloudflare Workers + D1</strong>，无需单独买监控中心机，免费套餐稳跑 20+ 节点</td>
              <td data-col="自建中心端全功能范式">需独立维护 1 台中心服务器（及反向代理 / 备份），但完全自主可控、不受边缘配额限制</td>
            </tr>
            <tr>
              <th scope="row">权限边界与攻击面</th>
              <td data-col="QuietPulse 边缘短连接" class="qp-col-hl"><strong>只读单向推送 + 非特权 <code>qpagent</code> 沙箱</strong>，无远控指令通道，攻击面收敛到最小</td>
              <td data-col="自建中心端全功能范式">常整合 WebSSH、批量命令、插件市场等运维利器，功能丰富但需更严格保护中心端权限</td>
            </tr>
            <tr>
              <th scope="row">网络特征与抗抖动</th>
              <td data-col="QuietPulse 边缘短连接" class="qp-col-hl"><strong>60s 无状态短连接 + 断网内存缓存补传</strong>，零主动拨测，适合对网络特征敏感的节点</td>
              <td data-col="自建中心端全功能范式">WebSocket 长连接秒级刷新、支持三网多点延迟拨测与公开状态页展示，实时观感极佳</td>
            </tr>
            <tr>
              <th scope="row">最契合的使用场景</th>
              <td data-col="QuietPulse 边缘短连接" class="qp-col-hl"><strong>个人私有混合机群、高隐私敏感节点、关注月流量精算与 0 运维成本</strong></td>
              <td data-col="自建中心端全功能范式"><strong>对外公开探针展示站、需要在线终端/批量运维、追求秒级实时波动与线路测速</strong></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 5. Ready-to-Deploy Bottom CTA -->
    <section class="qp-cta-banner" aria-labelledby="sec-cta-title">
      <h2 id="sec-cta-title">不懂命令行？让你的 AI Agent 一键代劳部署</h2>
      <p>
        复制一份专属提示词发给 Antigravity / Claude Code / Cursor / Codex，AI 会依次询问你的域名与偏好并自动完成建库、迁移、发版与 6 项线上验收；当然也可以按图解 5 分钟手动部署。
      </p>
      <div class="qp-cta-actions">
        <a class="qp-btn qp-btn-primary qp-btn-lg" :href="aiDeployUrl">AI Agent 一键部署指南</a>
        <a class="qp-btn qp-btn-lg" :href="guideUrl">图解 0 → 1 部署教程</a>
        <a class="qp-btn qp-btn-lg" :href="demoFullUrl" target="_blank" rel="noopener">全屏打开交互 Demo ↗</a>
      </div>
    </section>
  </div>
</template>
