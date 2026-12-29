<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useData, withBase } from "vitepress";

const { isDark } = useData();
const liveEmbedded = ref(false);
const themeOverride = ref<"auto" | "dark" | "light">("auto");

onMounted(() => {
  if (window.matchMedia("(min-width: 768px)").matches) {
    liveEmbedded.value = true;
  }
});

const effectiveTheme = computed(() => {
  if (themeOverride.value !== "auto") return themeOverride.value;
  return isDark.value ? "dark" : "light";
});

const demoFullUrl = computed(() => withBase(`/demo/index.html?theme=${effectiveTheme.value}`));
const demoEmbedUrl = computed(() => withBase(`/demo/index.html?theme=${effectiveTheme.value}`));
const coverPngUrl = computed(() => withBase("/social-preview.png"));
const coverWebpSrcset = computed(
  () => `${withBase("/social-preview-640.webp")} 640w, ${withBase("/social-preview-1280.webp")} 1280w`
);
const archThumbWebp = computed(() => withBase("/diagrams/system-architecture-1120.webp"));
const archFullWebp = computed(() => withBase("/diagrams/system-architecture.webp"));
const archFallbackPng = computed(() => withBase("/diagrams/system-architecture.png"));
const aiDeployUrl = computed(() => withBase("/guide/ai-deploy"));
const guideUrl = computed(() => withBase("/guide/getting-started"));
const billingGuideUrl = computed(() => withBase("/guide/billing-and-alerts"));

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
    <!-- 0. 10-Second Fit & Prerequisites Decision Strip -->
    <section aria-labelledby="sec-fit-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">QUICK FIT CHECK</span>
        <h2 id="sec-fit-title">10 秒判断是否适合你</h2>
      </div>

      <div class="qp-decision-panel">
        <article class="qp-decision-col is-yes">
          <h3>
            <svg class="qp-col-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
            <span>适合谁</span>
          </h3>
          <ul>
            <li>个人混合 VPS 机群（海内外节点混用）</li>
            <li>对网络指纹与入站端口敏感的主机</li>
            <li>重视月流量计费口径与 0 运维成本</li>
          </ul>
        </article>
        <article class="qp-decision-col is-no">
          <h3>
            <svg class="qp-col-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
            <span>不适合谁</span>
          </h3>
          <ul>
            <li>需要 WebSSH 或远程批量执行命令</li>
            <li>需要三网 ICMP / TCP 主动延迟拨测</li>
            <li>需要免登录对外公开的探针状态页</li>
          </ul>
        </article>
        <article class="qp-decision-col is-req">
          <h3>
            <svg class="qp-col-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 10 3 2-3 2"/><path d="M13 14h4"/></svg>
            <span>前置条件</span>
          </h3>
          <ul>
            <li>1 个 Cloudflare 免费账号（Workers + D1）</li>
            <li>Linux / OpenWrt / Alpine / FreeBSD 主机</li>
            <li>主机只需允许出站 HTTPS（零入站端口）</li>
          </ul>
        </article>
      </div>
    </section>

    <!-- 1. Zero-Backend Interactive Demo Showcase -->
    <section aria-labelledby="sec-demo-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">IN-BROWSER SIMULATION</span>
        <h2 id="sec-demo-title">免部署体验 v1.6.1 监控看板</h2>
        <p>
          纯浏览器内存模拟 6 节点 90 天数据：可自由体验中英切换、深浅主题、SVG 双曲线趋势、静音、拖拽排序与配置编辑，所有操作不连接任何真实后端。
        </p>
      </div>

      <div class="qp-demo-card">
        <div class="qp-demo-toolbar">
          <div class="qp-demo-toolbar-left">
            <span class="qp-demo-chip">
              <span class="qp-demo-chip-dot" aria-hidden="true"></span>
              <span>SIMULATION · v1.6.1</span>
            </span>
            <span class="qp-demo-url">6 mock nodes · local memory only</span>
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
            <picture>
              <source
                type="image/webp"
                :srcset="coverWebpSrcset"
                sizes="(max-width: 720px) 100vw, 1120px"
              />
              <img
                :src="coverPngUrl"
                :data-full-src="coverPngUrl"
                alt="QuietPulse v1.6.1 零远控边缘静默探针总览封面：展示东京、首尔 ARM 与上海节点状态、流量配额与零入站红线"
                width="1280"
                height="640"
                loading="lazy"
                decoding="async"
              />
            </picture>
            <div class="qp-demo-poster-bar">
              <p class="qp-demo-poster-note">
                点击右侧按钮即可在当前页面加载 v1.6.1 交互看板（纯前端内存模拟，不连接真实后端，也无需口令）。
              </p>
              <button type="button" class="qp-btn qp-btn-accent" @click="toggleEmbed">
                就地加载交互看板
              </button>
            </div>
          </div>

          <iframe
            v-else
            :key="demoEmbedUrl"
            :src="demoEmbedUrl"
            title="QuietPulse 纯前端交互式模拟看板"
            loading="lazy"
            class="qp-demo-iframe"
          ></iframe>
        </div>
      </div>
    </section>

    <!-- 2. Four Non-Negotiable Architectural Redlines -->
    <section aria-labelledby="sec-redlines-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">SECURITY REDLINES</span>
        <h2 id="sec-redlines-title">四条写进架构底层的安全红线</h2>
      </div>

      <div class="qp-redlines-grid">
        <article class="qp-redline-item">
          <div class="qp-redline-top">
            <span class="qp-redline-num" aria-hidden="true">01</span>
            <div class="qp-redline-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <path d="m9 12 2 2 4-4"/>
              </svg>
            </div>
            <div>
              <h3>天生零远控</h3>
              <span class="qp-bento-sub">READ-ONLY PUSH</span>
            </div>
          </div>
          <p>
            Go 静态 Agent 仅采集只读 <code>/proc</code>、<code>/sys</code> 与 <code>statfs</code>，无 WebSSH、无远程执行、无自动更新。即便面板凭据泄露，也无法向宿主机下发任何指令。
          </p>
        </article>

        <article class="qp-redline-item">
          <div class="qp-redline-top">
            <span class="qp-redline-num" aria-hidden="true">02</span>
            <div class="qp-redline-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="9"/>
                <path d="m4.9 4.9 14.2 14.2"/>
              </svg>
            </div>
            <div>
              <h3>零入站 · 零拨测</h3>
              <span class="qp-bento-sub">ZERO OPEN PORTS</span>
            </div>
          </div>
          <p>
            不监听任何端口，不向外发 Ping/TCP 延迟探测，不请求第三方 GeoIP（直接由 Cloudflare 边缘 <code>request.cf</code> 判别区域），运行在 32MB <code>qpagent</code> 只读沙箱。
          </p>
        </article>

        <article class="qp-redline-item">
          <div class="qp-redline-top">
            <span class="qp-redline-num" aria-hidden="true">03</span>
            <div class="qp-redline-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <path d="M22 12h-4l-3 9L9 3l-3 9H2"/>
              </svg>
            </div>
            <div>
              <h3>60s 短连接 + 断网补传</h3>
              <span class="qp-bento-sub">STATELESS HTTPS</span>
            </div>
          </div>
          <p>
            不用 WebSocket 与 Durable Objects；每 60s 一次关闭 Keep-Alive 的短连接 POST，发完即断。链路抖动时内存环形缓存采样点，恢复后批量补传不丢曲线与月流量。
          </p>
        </article>

        <article class="qp-redline-item">
          <div class="qp-redline-top">
            <span class="qp-redline-num" aria-hidden="true">04</span>
            <div class="qp-redline-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                <ellipse cx="12" cy="5" rx="9" ry="3"/>
                <path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/>
                <path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>
              </svg>
            </div>
            <div>
              <h3>精准计费与 8 通道告警</h3>
              <span class="qp-bento-sub">BILLING &amp; ALERTS</span>
            </div>
          </div>
          <p>
            支持单节点 1000/1024 进制、自定义时区账单重算、CPU Steal、内核 OOM 与 8 路 AES-256-GCM 加密推送（含 Passkey 免密解锁）。
          </p>
        </article>
      </div>
    </section>

    <!-- 3. Verifiable Capacity & Quota Bounds -->
    <section aria-labelledby="sec-bounds-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">VERIFIABLE ENGINEERING BOUNDS</span>
        <h2 id="sec-bounds-title">免费额度与容量边界：公开估算前提</h2>
        <p>
          所有容量数字都基于可复核的默认参数（60s 上报间隔、每节点 1,440 次/天、整点归档 + 每日清理、Cloudflare D1 免费额度 10 万写/天 &amp; 500 万读/天）。
        </p>
      </div>

      <div tabindex="0" role="region" aria-labelledby="qp-bounds-caption" class="qp-table-wrap">
        <table class="qp-cmp-table">
          <caption id="qp-bounds-caption">
            默认 60s 采样间隔下的 Cloudflare D1 免费额度消耗与缓存边界估算（详见
            <a :href="billingGuideUrl">计费口径与 D1 配额文档</a>）
          </caption>
          <thead>
            <tr>
              <th scope="col">机群规模</th>
              <th scope="col" class="qp-col-hl">预估 D1 日写入占比</th>
              <th scope="col">断网环形缓存窗口</th>
              <th scope="col">适用边界与注意事项</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">6–10 节点</th>
              <td data-col="D1 日写入占比" class="qp-col-hl"><strong>~27%–44%</strong>（10 万写/天）</td>
              <td data-col="断网缓存">默认 120 点（约 2 小时）</td>
              <td data-col="边界说明">余量充裕，适合常规个人机群与频繁开面板查看</td>
            </tr>
            <tr>
              <th scope="row">20 节点</th>
              <td data-col="D1 日写入占比" class="qp-col-hl"><strong>~88%</strong>（10 万写/天）</td>
              <td data-col="断网缓存">120–180 点（2–3 小时，RAM &lt;15MB）</td>
              <td data-col="边界说明">免费写入接近上限；建议保留 60s 间隔，避免缩短至 30s</td>
            </tr>
            <tr>
              <th scope="row">25+ 节点或 30s 间隔</th>
              <td data-col="D1 日写入占比" class="qp-col-hl"><strong>&gt; 100%</strong>（超免费写入）</td>
              <td data-col="断网缓存">需调大间隔或升级 Workers Paid</td>
              <td data-col="边界说明">将上报间隔调至 <code>120s</code> 可使承载上限翻倍，或开启 CF 付费套餐</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 4. End-to-End Minimal Architecture Pipeline -->
    <section aria-labelledby="sec-arch-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">MINIMAL EDGE ARCHITECTURE</span>
        <h2 id="sec-arch-title">零依赖边缘数据链路</h2>
        <p>1 个 Go 静态二进制 + 1 个 Cloudflare Worker + 1 个 D1 数据库，0 台中心监控服务器。</p>
      </div>

      <figure class="qp-diagram-frame">
        <picture>
          <source type="image/webp" :srcset="archThumbWebp" />
          <img
            :src="archFallbackPng"
            :data-full-src="archFullWebp"
            alt="QuietPulse 全景架构图：左侧节点通过 60 秒无长连接 HTTPS 上报至 Cloudflare Workers + D1 + Cron，右侧驱动私有管理看板与多通道边沿告警。"
            width="2240"
            height="1480"
            loading="lazy"
            decoding="async"
          />
        </picture>
        <figcaption class="qp-diagram-cap">
          <span>架构预览图（点击按需加载 2× 高清原图并支持缩放）</span>
          <button type="button" class="qp-btn qp-btn-sm" data-qp-zoom-target>
            放大查看原图
          </button>
        </figcaption>
      </figure>
    </section>

    <!-- 5. Paradigm Comparison -->
    <section aria-labelledby="sec-philosophy-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">ARCHITECTURE TRADE-OFFS</span>
        <h2 id="sec-philosophy-title">与其他监控方案的客观取舍</h2>
      </div>

      <div tabindex="0" role="region" aria-labelledby="qp-paradigm-caption" class="qp-table-wrap">
        <table class="qp-cmp-table">
          <caption id="qp-paradigm-caption">
            按技术路线与使用场景划分的客观对比
          </caption>
          <thead>
            <tr>
              <th scope="col">维度</th>
              <th scope="col" class="qp-col-hl">QuietPulse（静默边缘短连接）</th>
              <th scope="col">自建中心端 + 长连接 / 全功能面板</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">部署与成本</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>Cloudflare Workers + D1 托管</strong>，无需单独中心机，免费套餐覆盖常规个人机群</td>
              <td data-col="全功能面板">需维护 1 台中心服务器（反代/备份），但完全自主、无边缘配额限制</td>
            </tr>
            <tr>
              <th scope="row">权限与攻击面</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>只读单向推送 + 非特权沙箱</strong>，无远控指令通道</td>
              <td data-col="全功能面板">常带 WebSSH、批量运维等强功能，需更严格保护中心端凭据</td>
            </tr>
            <tr>
              <th scope="row">网络特征</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>60s 短连接 + 断网补传</strong>，零主动拨测</td>
              <td data-col="全功能面板">WebSocket 秒级刷新、三网延迟拨测、公开探针状态页</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 6. Focused Bottom CTA -->
    <section class="qp-cta-banner" aria-labelledby="sec-cta-title">
      <h2 id="sec-cta-title">5 分钟完成 0 → 1 私有部署</h2>
      <p>
        按图解手册一步步手动上线，或复制提示词交由 AI Agent 自动建库、迁移、发版与验收。
      </p>
      <div class="qp-cta-actions">
        <a class="qp-btn qp-btn-primary qp-btn-lg" :href="guideUrl">图解 0 → 1 部署教程</a>
        <a class="qp-btn qp-btn-lg" :href="aiDeployUrl">AI Agent 一键部署</a>
        <a class="qp-btn qp-btn-lg" :href="demoFullUrl" target="_blank" rel="noopener">体验交互 Demo ↗</a>
      </div>
    </section>
  </div>
</template>
