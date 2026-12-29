<script setup lang="ts">
import { computed } from "vue";
import { useData, withBase } from "vitepress";

const { isDark } = useData();
const demoUrl = computed(() => withBase(`/demo/index.html?theme=${isDark.value ? "dark" : "light"}`));
</script>

<template>
  <div class="qp-hero-panel" aria-label="QuietPulse 边缘探针实时遥测与架构摘要">
    <div class="qp-hero-panel-head">
      <div class="qp-hero-panel-brand">
        <svg viewBox="0 0 64 64" width="22" height="22" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id="hero-card-mark" x1="6" y1="6" x2="58" y2="58" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="#0f766e" />
              <stop offset="100%" stop-color="#0e7490" />
            </linearGradient>
          </defs>
          <rect x="4" y="4" width="56" height="56" rx="14" fill="url(#hero-card-mark)" />
          <path
            d="M14 34h9l5-13 8 24 6-16 4 5h4"
            stroke="#ffffff"
            stroke-width="4.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="qp-hero-panel-title">EDGE TELEMETRY</span>
      </div>
      <span class="qp-hero-live-tag">
        <span class="qp-hero-live-dot" aria-hidden="true"></span>
        <span>60s 短连接</span>
      </span>
    </div>

    <div class="qp-hero-wave">
      <div class="qp-hero-wave-row">
        <span class="qp-hero-node-name">Tokyo-Edge-01 <span class="qp-hero-node-tag">JP · KVM</span></span>
        <span class="qp-hero-mono">CPU 4.8% · Load 0.14</span>
      </div>

      <svg
        class="qp-hero-spark"
        viewBox="0 0 360 56"
        preserveAspectRatio="none"
        role="img"
        aria-label="示例节点近 30 分钟平稳负载走势"
      >
        <defs>
          <linearGradient id="qp-hero-spark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" class="qp-hero-spark-stop-top" />
            <stop offset="100%" class="qp-hero-spark-stop-end" />
          </linearGradient>
        </defs>
        <line x1="0" y1="18" x2="360" y2="18" class="qp-hero-spark-grid" />
        <line x1="0" y1="38" x2="360" y2="38" class="qp-hero-spark-grid" />
        <path
          d="M0 40 L24 38 L48 35 L72 37 L96 30 L120 33 L144 26 L168 29 L192 24 L216 31 L240 28 L264 21 L288 26 L312 24 L336 27 L360 23 L360 56 L0 56 Z"
          fill="url(#qp-hero-spark-fill)"
        />
        <path
          d="M0 40 L24 38 L48 35 L72 37 L96 30 L120 33 L144 26 L168 29 L192 24 L216 31 L240 28 L264 21 L288 26 L312 24 L336 27 L360 23"
          class="qp-hero-spark-line"
        />
        <circle cx="360" cy="23" r="3" class="qp-hero-spark-dot" />
      </svg>

      <div class="qp-hero-wave-row qp-hero-wave-foot">
        <span class="qp-hero-mono">
          <span class="qp-hero-rx">↓ 432 KB/s</span>
          <span class="qp-hero-sep">·</span>
          <span class="qp-hero-tx">↑ 408 KB/s</span>
        </span>
        <span class="qp-hero-mono">月流量 184.6 / 1000 GB</span>
      </div>
    </div>

    <dl class="qp-hero-specs">
      <div class="qp-hero-spec-row">
        <dt>宿主机沙箱</dt>
        <dd>只读 /proc · &lt;15 MB RAM · 无远控</dd>
      </div>
      <div class="qp-hero-spec-row">
        <dt>上报与补传</dt>
        <dd>单向 HTTPS POST · 断网缓存 120 点</dd>
      </div>
      <div class="qp-hero-spec-row">
        <dt>边缘与鉴权</dt>
        <dd>Workers + D1 · 未登录 0 D1 读取</dd>
      </div>
    </dl>

    <div class="qp-hero-metrics">
      <div class="qp-hero-metric">
        <strong>0</strong>
        <span>入站端口</span>
      </div>
      <div class="qp-hero-metric">
        <strong>60s</strong>
        <span>脉搏间隔</span>
      </div>
      <div class="qp-hero-metric">
        <strong>8</strong>
        <span>加密告警通道</span>
      </div>
    </div>

    <div class="qp-hero-panel-foot">
      <span class="qp-hero-foot-note">演示示例 · 6 节点 90 天数据</span>
      <a class="qp-hero-foot-link" :href="demoUrl" target="_blank" rel="noopener">
        打开完整看板 ↗
      </a>
    </div>
  </div>
</template>
