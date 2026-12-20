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
const guideUrl = computed(() => withBase("/guide/getting-started"));
const securityUrl = computed(() => withBase("/guide/security"));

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
        <h2 id="sec-demo-title">免部署，即刻上手真实 v1.3.0 监控看板</h2>
        <p>
          直接复用生产版纯静态前端并在浏览器内存模拟 6 节点 90 天时序数据：
          可自由切换浅/深色、点击卡片体验 24h–90d 交互式 SVG 双曲线、拖拽排序卡片、测试告警流与脱敏 JSON 备份。
        </p>
      </div>

      <div class="qp-demo-card">
        <div class="qp-demo-toolbar">
          <div class="qp-demo-toolbar-left">
            <span class="qp-dots" aria-hidden="true"><span></span><span></span><span></span></span>
            <span class="qp-demo-url">quietpulse / demo (6 nodes · 90d mock · 0 backend)</span>
          </div>
          <div class="qp-demo-controls">
            <button
              type="button"
              class="qp-btn"
              :aria-pressed="liveEmbedded && effectiveTheme === 'dark'"
              @click="setDemoTheme('dark')"
            >
              深色实盘交互
            </button>
            <button
              type="button"
              class="qp-btn"
              :aria-pressed="liveEmbedded && effectiveTheme === 'light'"
              @click="setDemoTheme('light')"
            >
              浅色实盘交互
            </button>
            <button
              v-if="liveEmbedded"
              type="button"
              class="qp-btn"
              @click="toggleEmbed"
            >
              收起内嵌预览
            </button>
            <a
              class="qp-btn qp-btn-primary"
              :href="demoFullUrl"
              target="_blank"
              rel="noopener"
            >
              全屏打开交互 Demo ↗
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
                成本 $0 · 零后端 · 绝不暴露任何真实生产节点或凭据 — 点击右侧按钮即可就地加载完整看板或新窗口全屏体验。
              </p>
              <button type="button" class="qp-btn qp-btn-primary" @click="toggleEmbed">
                ⚡ 就地加载实时交互看板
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
            支持单节点 1000 GB / 1024 GiB、自定义账单时区、排除总流量池、<code>CPU Steal %</code> 超售透视与防挖矿持续高载告警。纯复合主键 <code>WITHOUT ROWID</code> 极简索引让 D1 免费 10 万写/天轻松承载 20+ 节点。
          </p>
          <div class="qp-tag-row">
            <span class="qp-mini-tag">1000/1024 双进制</span>
            <span class="qp-mini-tag">LXC / OpenRC 自适应</span>
            <span class="qp-mini-tag">AES-256-GCM 凭证金库</span>
          </div>
        </article>
      </div>
    </section>

    <!-- 3. End-to-End Minimal Architecture Pipeline -->
    <section aria-labelledby="sec-arch-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">MINIMAL EDGE ARCHITECTURE</span>
        <h2 id="sec-arch-title">一条清晰、零第三方依赖的数据链路</h2>
        <p>整个系统仅由 1 个 Go 静态二进制 + 1 个 Cloudflare Worker + 1 个 D1 SQLite 构成，0 台中心监控服务器运维成本。</p>
      </div>

      <div class="qp-arch-grid">
        <div class="qp-arch-step">
          <span class="qp-arch-num">01 / LINUX AGENT</span>
          <h3>只读采集与最小沙箱</h3>
          <p>以 <code>qpagent</code> 无登录用户运行于 systemd 32MB 沙箱或 Alpine OpenRC，自动排除虚拟网卡与网桥，支持 <code>--cgroup-cpu</code> 与 LXC/OpenVZ/Xen 识别。</p>
        </div>
        <div class="qp-arch-step">
          <span class="qp-arch-num">02 / EDGE INGEST</span>
          <h3>短连接上报与单次核销</h3>
          <p>60s 一次 HTTPS POST，支持 Cloudflare Access Service Token 与独立上报域名解耦；未登录请求在触达 D1 前即返回 401，零免费读配额浪费。</p>
        </div>
        <div class="qp-arch-step">
          <span class="qp-arch-num">03 / D1 STORAGE</span>
          <h3>双层时序表与 Cron 聚合</h3>
          <p><code>metrics_raw</code>（8 天明细）+ <code>metrics_hourly</code>（180 天归档）均无冗余二级索引；1 分钟 Cron 仅扫小热表，正常心跳 0 次额外 <code>kv_meta</code> 读。</p>
        </div>
        <div class="qp-arch-step">
          <span class="qp-arch-num">04 / EDGE ALERTS</span>
          <h3>多通道边沿跃迁推送</h3>
          <p>离线/恢复、流量 80%&95%、续费到期、防挖矿 CPU 持续高载与爆盘/Swap 压力告警，支持 CF 原生邮件、Resend、Brevo、企微与 Telegram 并行推送。</p>
        </div>
      </div>
    </section>

    <!-- 4. Accessible Responsive Competitor Comparison -->
    <section aria-labelledby="sec-compare-title">
      <div class="qp-sec-head">
        <span class="qp-sec-eyebrow">POSITIONING &amp; COMPARISON</span>
        <h2 id="sec-compare-title">与主流开源服务器探针的定位对比</h2>
        <p>工具没有绝对的强弱，只有是否契合场景——QuietPulse 专注把「高隐私、零攻击面、Cloudflare 永久免费稳跑」做到极致。</p>
      </div>

      <div tabindex="0" role="region" aria-labelledby="qp-cmp-caption" class="qp-table-wrap">
        <table class="qp-cmp-table">
          <caption id="qp-cmp-caption">
            QuietPulse 与 Komari、CF-Server-Monitor、极简探针的核心架构与安全维度对比
          </caption>
          <thead>
            <tr>
              <th scope="col">维度</th>
              <th scope="col" class="qp-col-hl">QuietPulse (静默脉搏)</th>
              <th scope="col">Komari</th>
              <th scope="col">CF-Server-Monitor</th>
              <th scope="col">极简探针 (monitor)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">运行底座</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>Cloudflare Workers + D1</strong>（0 中心服务器运维）</td>
              <td data-col="Komari">自建 Go 中心服务端</td>
              <td data-col="CF-Server-Monitor">Cloudflare Workers + KV/D1</td>
              <td data-col="极简探针">自建中心端</td>
            </tr>
            <tr>
              <th scope="row">安全红线（零 RCE）</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>硬性零远控、零 WebSSH、零自动更新</strong></td>
              <td data-col="Komari">含 WebSSH / 远程执行 / 终端能力</td>
              <td data-col="CF-Server-Monitor">纯监控</td>
              <td data-col="极简探针">纯监控</td>
            </tr>
            <tr>
              <th scope="row">网络通信形态</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>60s 无状态短连接 HTTPS POST</strong>（断网 2h 缓存补传）</td>
              <td data-col="Komari">WebSocket 长连接</td>
              <td data-col="CF-Server-Monitor">HTTP POST</td>
              <td data-col="极简探针">WebSocket / HTTP</td>
            </tr>
            <tr>
              <th scope="row">敏感节点纯净度</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>零主动 Ping 拨测、零第三方 IP/GeoIP 查询</strong></td>
              <td data-col="Komari">含延迟拨测与 GeoIP</td>
              <td data-col="CF-Server-Monitor">轻量</td>
              <td data-col="极简探针">含多点延迟拨测</td>
            </tr>
            <tr>
              <th scope="row">宿主机最小权限</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>专用 <code>qpagent</code> + 32MB 沙箱 + LXC/OpenRC 自适应</strong></td>
              <td data-col="Komari">通常 root 运行</td>
              <td data-col="CF-Server-Monitor">脚本 / 容器</td>
              <td data-col="极简探针">通常 root 运行</td>
            </tr>
            <tr>
              <th scope="row">计费与资源深度</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>1000/1024 双进制 + 独立时区 + 排除总池 + CPU Steal + 防挖矿告警</strong></td>
              <td data-col="Komari">丰富监控与插件生态</td>
              <td data-col="CF-Server-Monitor">轻量化展示</td>
              <td data-col="极简探针">极简实时面板</td>
            </tr>
            <tr>
              <th scope="row">最适合场景</th>
              <td data-col="QuietPulse" class="qp-col-hl"><strong>高隐私/敏感节点、追求零攻击面与 CF 免费稳跑的个人机群</strong></td>
              <td data-col="Komari">公开展示站、需要 WebSSH 与多维拨测</td>
              <td data-col="CF-Server-Monitor">快速尝鲜 CF 监控</td>
              <td data-col="极简探针">极简公开状态页</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 5. Ready-to-Deploy Bottom CTA -->
    <section class="qp-cta-banner" aria-labelledby="sec-cta-title">
      <h2 id="sec-cta-title">5 分钟完成 Cloudflare 免费套餐部署</h2>
      <p>
        只需一个 Cloudflare 免费账号与托管在 CF DNS 的域名，即可部署完全私有、零第三方依赖、20+ 节点稳跑的边缘静默探针。
      </p>
      <div class="qp-cta-actions">
        <a class="qp-btn qp-btn-primary" :href="guideUrl">开始 0 → 1 部署指南</a>
        <a class="qp-btn" :href="securityUrl">阅读安全架构与红线</a>
        <a class="qp-btn" :href="demoFullUrl" target="_blank" rel="noopener">打开在线交互 Demo ↗</a>
      </div>
    </section>
  </div>
</template>
