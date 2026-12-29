<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";

const dialogRef = ref<HTMLDialogElement | null>(null);
const stageRef = ref<HTMLElement | null>(null);
const zoomImgRef = ref<HTMLImageElement | null>(null);
const imgSrc = ref("");
const imgAlt = ref("");
const zoomPct = ref(100);
const baseFitWidth = ref(0);
let lastTrigger: HTMLElement | null = null;
let stageObserver: ResizeObserver | null = null;

function clampZoom(val: number): number {
  return Math.min(250, Math.max(50, Math.round(val)));
}

function measureBaseFitWidth(): void {
  const stage = stageRef.value;
  const img = zoomImgRef.value;
  if (!stage || !img || !img.naturalWidth || !img.naturalHeight) return;
  const cs = window.getComputedStyle(stage);
  const padX = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
  const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
  const availW = Math.max(160, stage.clientWidth - padX - 4);
  const availH = Math.max(120, stage.clientHeight - padY - 4);
  const ratio = img.naturalWidth / img.naturalHeight;
  const fittedW = Math.min(availW, availH * ratio, img.naturalWidth);
  baseFitWidth.value = Math.max(120, Math.floor(fittedW));
}

const computedImgStyle = computed(() => {
  if (baseFitWidth.value > 0) {
    const targetW = Math.max(80, Math.round((baseFitWidth.value * zoomPct.value) / 100));
    return {
      inlineSize: `${targetW}px`,
      blockSize: "auto",
      maxInlineSize: "none",
      maxBlockSize: "none",
    };
  }
  return undefined;
});

function zoomIn() {
  measureBaseFitWidth();
  zoomPct.value = clampZoom(zoomPct.value + 25);
}

function zoomOut() {
  measureBaseFitWidth();
  zoomPct.value = clampZoom(zoomPct.value - 25);
}

function resetZoom() {
  measureBaseFitWidth();
  zoomPct.value = 100;
}

function toggleDoubleClickZoom() {
  measureBaseFitWidth();
  zoomPct.value = zoomPct.value > 110 ? 100 : 175;
}

function onZoomImgLoad() {
  measureBaseFitWidth();
}

async function openImage(img: HTMLImageElement) {
  const src = img.dataset.fullSrc || img.currentSrc || img.getAttribute("src") || "";
  if (!src) return;
  lastTrigger = img;
  imgSrc.value = src;
  imgAlt.value = img.getAttribute("alt") || "QuietPulse 高清示意图";
  zoomPct.value = 100;
  baseFitWidth.value = 0;
  const dlg = dialogRef.value;
  if (dlg && !dlg.open) {
    dlg.showModal();
  }
  await nextTick();
  measureBaseFitWidth();
}

function closeDialog() {
  const dlg = dialogRef.value;
  if (dlg?.open) {
    dlg.close();
  }
}

function handleDialogClose() {
  zoomPct.value = 100;
  baseFitWidth.value = 0;
  if (lastTrigger && typeof lastTrigger.focus === "function") {
    lastTrigger.focus({ preventScroll: true });
  }
  lastTrigger = null;
}

function isZoomableImage(el: EventTarget | null): el is HTMLImageElement {
  if (!(el instanceof HTMLImageElement)) return false;
  if (el.dataset.noZoom !== undefined) return false;
  if (el.closest(".qp-zoom-dialog")) return false;
  if (el.closest(".VPNavBarTitle") || el.closest(".VPHero")) return false;
  if (el.closest(".vp-doc") || el.closest(".qp-diagram-frame") || el.closest(".qp-demo-poster")) {
    const rect = el.getBoundingClientRect();
    return rect.width >= 160 && rect.height >= 80;
  }
  return false;
}

function onDocumentClick(event: MouseEvent) {
  const target = event.target;
  if (isZoomableImage(target)) {
    event.preventDefault();
    void openImage(target);
    return;
  }
  // Support dedicated zoom trigger buttons next to diagrams
  if (target instanceof Element) {
    const btn = target.closest<HTMLElement>("[data-qp-zoom-target]");
    if (btn) {
      const container = btn.closest(".qp-diagram-frame, .qp-demo-poster");
      const img = container?.querySelector<HTMLImageElement>("img");
      if (img) {
        event.preventDefault();
        void openImage(img);
      }
    }
  }
}

function onDialogClick(event: MouseEvent) {
  const dlg = dialogRef.value;
  if (!dlg) return;
  // Safari fallback for closedby="any" + clicking empty stage backdrop
  if (event.target === dlg) {
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const rect = dlg.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) {
        dlg.close();
      }
    }
  }
}

function onStageClick(event: MouseEvent) {
  // Clicking the dark backdrop space around the image inside stage closes cleanly
  if (event.target === event.currentTarget) {
    closeDialog();
  }
}

function onStageWheel(event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey && zoomPct.value === 100 && Math.abs(event.deltaY) < 4) {
    return;
  }
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    measureBaseFitWidth();
    zoomPct.value = clampZoom(zoomPct.value + (event.deltaY < 0 ? 15 : -15));
  }
}

function onKeyDown(event: KeyboardEvent) {
  const dlg = dialogRef.value;
  if (!dlg?.open) return;
  if (event.key === "+" || event.key === "=") {
    event.preventDefault();
    zoomIn();
  } else if (event.key === "-" || event.key === "_") {
    event.preventDefault();
    zoomOut();
  } else if (event.key === "0") {
    event.preventDefault();
    resetZoom();
  }
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick);
  window.addEventListener("keydown", onKeyDown);
  if (typeof ResizeObserver !== "undefined" && stageRef.value) {
    let rafId = 0;
    stageObserver = new ResizeObserver(() => {
      if (!dialogRef.value?.open) return;
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (dialogRef.value?.open) {
          measureBaseFitWidth();
        }
      });
    });
    stageObserver.observe(stageRef.value);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick);
  window.removeEventListener("keydown", onKeyDown);
  stageObserver?.disconnect();
  stageObserver = null;
});
</script>

<template>
  <dialog
    ref="dialogRef"
    class="qp-zoom-dialog"
    role="dialog"
    closedby="any"
    aria-labelledby="qp-zoom-caption"
    @close="handleDialogClose"
    @click="onDialogClick"
  >
    <div class="qp-zoom-shell">
      <header class="qp-zoom-bar">
        <p id="qp-zoom-caption" class="qp-zoom-caption">{{ imgAlt }}</p>
        <div class="qp-zoom-controls">
          <button
            type="button"
            class="qp-zoom-btn"
            aria-label="缩小图片"
            :disabled="zoomPct <= 50"
            @click="zoomOut"
          >
            −
          </button>
          <button
            type="button"
            class="qp-zoom-btn qp-zoom-pct"
            aria-label="重置缩放为 100%"
            @click="resetZoom"
          >
            {{ zoomPct }}%
          </button>
          <button
            type="button"
            class="qp-zoom-btn"
            aria-label="放大图片"
            :disabled="zoomPct >= 250"
            @click="zoomIn"
          >
            +
          </button>
          <a
            v-if="imgSrc"
            class="qp-zoom-btn qp-zoom-link"
            :href="imgSrc"
            target="_blank"
            rel="noopener"
          >
            原图
          </a>
          <button
            type="button"
            class="qp-zoom-btn qp-zoom-close"
            autofocus
            @click="closeDialog"
          >
            关闭 (Esc)
          </button>
        </div>
      </header>

      <div ref="stageRef" class="qp-zoom-stage" @click="onStageClick" @wheel="onStageWheel">
        <img
          v-if="imgSrc"
          ref="zoomImgRef"
          :src="imgSrc"
          :alt="imgAlt"
          class="qp-zoom-img"
          :class="{ 'is-zoomed': zoomPct > 100 }"
          :style="computedImgStyle"
          @load="onZoomImgLoad"
          @dblclick="toggleDoubleClickZoom"
        />
      </div>

      <footer class="qp-zoom-foot">
        <span>双击图片切换 100% / 175% · 支持 +/- 快捷键或滚动查看细节 · 点击空白处或按 Esc 关闭</span>
      </footer>
    </div>
  </dialog>
</template>
