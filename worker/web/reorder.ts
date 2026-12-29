import { tr } from "./i18n";

export interface ReorderCallbacks {
  isDragging: () => boolean;
  isEnabled?: () => boolean;
  setDragging: (val: boolean) => void;
  onCommit: (grid: HTMLElement, movedId: string, targetId: string, placeAfter: boolean) => Promise<void>;
}

let announceTimer = 0;

export function announceReorder(msg: string): void {
  const statusEl = document.getElementById("reorder-status");
  if (!statusEl) return;
  window.clearTimeout(announceTimer);
  statusEl.textContent = "";
  announceTimer = window.setTimeout(() => {
    statusEl.textContent = msg;
  }, 60);
}

function moveNodeAtomic(container: HTMLElement, item: HTMLElement, refNode: ChildNode | null): void {
  const maybeMoveBefore = (
    container as HTMLElement & {
      moveBefore?: (node: Node, child: Node | null) => void;
    }
  ).moveBefore;
  if (typeof maybeMoveBefore === "function") {
    maybeMoveBefore.call(container, item, refNode);
  } else if (refNode) {
    container.insertBefore(item, refNode);
  } else {
    container.append(item);
  }
}

function flipAnimateCards(
  grid: HTMLElement,
  beforeRects: Map<HTMLElement, DOMRect>,
  releasedCard?: HTMLElement,
  releasedRect?: DOMRect
): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const cards = Array.from(grid.children).filter((c): c is HTMLElement => c instanceof HTMLElement);
  for (const card of cards) {
    const prev = card === releasedCard && releasedRect ? releasedRect : beforeRects.get(card);
    if (!prev) continue;
    const next = card.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    card.animate(
      [
        { translate: `${dx}px ${dy}px` },
        { translate: "0px 0px" },
      ],
      { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  }
}

/**
 * Container-level delegated pointer drag & keyboard arrow reordering (bound ONCE in bootstrap).
 */
export function initCardReorderDelegation(grid: HTMLElement, cb: ReorderCallbacks): void {
  grid.addEventListener("click", (e) => {
    const handle = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".qp-drag-handle");
    if (!handle) return;
    e.stopPropagation();
    e.preventDefault();
  });

  grid.addEventListener("keydown", (e) => {
    const handle = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".qp-drag-handle");
    if (!handle || handle.disabled || (cb.isEnabled && !cb.isEnabled())) return;

    const isPrev = e.key === "ArrowLeft" || e.key === "ArrowUp";
    const isNext = e.key === "ArrowRight" || e.key === "ArrowDown";
    if (!isPrev && !isNext) return;

    e.preventDefault();
    e.stopPropagation();

    const card = handle.closest<HTMLElement>(".qp-node-card");
    if (!card) return;
    const cards = Array.from(grid.children).filter((c): c is HTMLElement => c instanceof HTMLElement);
    const idx = cards.indexOf(card);
    const targetIdx = isPrev ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= cards.length) return;

    const beforeRects = new Map<HTMLElement, DOMRect>();
    cards.forEach((c) => beforeRects.set(c, c.getBoundingClientRect()));

    const targetCard = cards[targetIdx];
    const refNode = isPrev ? targetCard : targetCard.nextSibling;
    moveNodeAtomic(grid, card, refNode);
    card.scrollIntoView({ block: "nearest", inline: "nearest" });
    handle.focus({ preventScroll: true });
    flipAnimateCards(grid, beforeRects);

    const movedId = card.dataset.serverId || "";
    const targetId = targetCard.dataset.serverId || "";
    void cb.onCommit(grid, movedId, targetId, isNext);
  });

  grid.addEventListener("pointerdown", (e) => {
    const handle = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".qp-drag-handle");
    if (!handle || handle.disabled || (cb.isEnabled && !cb.isEnabled())) return;
    if (e.button !== 0 || cb.isDragging()) return;

    e.stopPropagation();
    e.preventDefault();

    const card = handle.closest<HTMLElement>(".qp-node-card");
    if (!card) return;
    const cards = Array.from(grid.children).filter((c): c is HTMLElement => c instanceof HTMLElement);
    if (cards.length <= 1) return;

    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const startScrollY = window.scrollY;
    const startScrollX = window.scrollX;

    card.getAnimations().forEach((a) => a.finish());
    const layoutRects = new Map<HTMLElement, DOMRect>();
    cards.forEach((c) => layoutRects.set(c, c.getBoundingClientRect()));

    cb.setDragging(true);
    document.documentElement.classList.add("qp-dragging");
    card.classList.add("is-dragging");
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }

    let dropTarget: { card: HTMLElement; after: boolean } | null = null;
    let ended = false;
    const r0 = layoutRects.get(cards[0])!;
    const r1 = layoutRects.get(cards[1])!;
    const isSingleCol = Math.abs(r0.left - r1.left) < 4;

    const clearIndicators = () => {
      cards.forEach((c) => c.classList.remove("qp-drop-before", "qp-drop-after"));
    };

    const updateDropTarget = (clientX: number, clientY: number) => {
      const scrollDx = window.scrollX - startScrollX;
      const scrollDy = window.scrollY - startScrollY;

      let bestCard: HTMLElement | null = null;
      let bestDist = Infinity;

      for (const c of cards) {
        const base = layoutRects.get(c)!;
        const left = base.left - scrollDx;
        const right = base.right - scrollDx;
        const top = base.top - scrollDy;
        const bottom = base.bottom - scrollDy;

        if (clientX >= left && clientX <= right && clientY >= top && clientY <= bottom) {
          bestCard = c;
          bestDist = 0;
          break;
        }
        const cx = (left + right) / 2;
        const cy = (top + bottom) / 2;
        const dist = Math.hypot(clientX - cx, clientY - cy);
        if (dist < bestDist) {
          bestDist = dist;
          bestCard = c;
        }
      }

      clearIndicators();
      dropTarget = null;
      if (!bestCard || bestCard === card) return;

      const base = layoutRects.get(bestCard)!;
      const cx = base.left - scrollDx + base.width / 2;
      const cy = base.top - scrollDy + base.height / 2;
      const after = isSingleCol ? clientY > cy : clientX > cx;

      const cardIdx = cards.indexOf(card);
      const targetIdx = cards.indexOf(bestCard);
      if ((after && targetIdx === cardIdx - 1) || (!after && targetIdx === cardIdx + 1)) {
        return;
      }

      dropTarget = { card: bestCard, after };
      bestCard.classList.add(after ? "qp-drop-after" : "qp-drop-before");
    };

    const finishDrag = (commit: boolean) => {
      if (ended) return;
      ended = true;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("keydown", onKeyDown);
      handle.removeEventListener("lostpointercapture", onLostCapture);

      const releasedRect = card.getBoundingClientRect();
      clearIndicators();
      card.style.translate = "";
      card.classList.remove("is-dragging");
      document.documentElement.classList.remove("qp-dragging");

      try {
        if (handle.hasPointerCapture(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore
      }

      if (commit && dropTarget) {
        const beforeRects = new Map<HTMLElement, DOMRect>();
        cards.forEach((c) => beforeRects.set(c, c.getBoundingClientRect()));
        const refNode = dropTarget.after ? dropTarget.card.nextSibling : dropTarget.card;
        moveNodeAtomic(grid, card, refNode);
        card.scrollIntoView({ block: "nearest", inline: "nearest" });
        flipAnimateCards(grid, beforeRects, card, releasedRect);

        const movedId = card.dataset.serverId || "";
        const targetId = dropTarget.card.dataset.serverId || "";
        void cb.onCommit(grid, movedId, targetId, dropTarget.after);
      } else {
        const beforeRects = new Map<HTMLElement, DOMRect>([[card, releasedRect]]);
        flipAnimateCards(grid, beforeRects, card, releasedRect);
        if (!commit) announceReorder(tr("已取消卡片排序", "Card reorder cancelled"));
      }

      window.setTimeout(() => {
        cb.setDragging(false);
      }, 40);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX + (window.scrollX - startScrollX);
      const dy = ev.clientY - startY + (window.scrollY - startScrollY);
      card.style.translate = `${dx}px ${dy}px`;
      updateDropTarget(ev.clientX, ev.clientY);
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      finishDrag(true);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      finishDrag(false);
    };

    const onLostCapture = () => {
      finishDrag(false);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        finishDrag(false);
      }
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onCancel);
    document.addEventListener("keydown", onKeyDown);
    handle.addEventListener("lostpointercapture", onLostCapture);
  });
}
