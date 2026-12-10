import type { Page } from 'playwright-core'

type GridlinesIssue =
  | { kind: 'row-height-mismatch'; target: string; detail: string; source?: string }
  | { kind: 'rail-miss'; target: string; detail: string; source?: string }
  | { kind: 'concentric-radius-miss'; target: string; detail: string; source?: string }

export interface GridlinesResult {
  elapsedMs: number
  controlsChecked: number
  issues: GridlinesIssue[]
}

const INTERACTIVE_SELECTOR =
  'button, input:not([type="hidden"]), select, [role="tab"], [role="combobox"], [role="button"]'

const INSTALL_GRIDLINES_SCRIPT = `(() => {
  if (typeof window.__etloGridlines === 'function') return;
  const SEL = ${JSON.stringify(INTERACTIVE_SELECTOR)};

  const isVisible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  };

  const labelOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const slot = el.getAttribute('data-slot');
    const aria = (el.getAttribute('aria-label') || '').trim().slice(0, 32);
    const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 32);
    const name = aria || text;
    const prefix = slot ? tag + '[' + slot + ']' : tag;
    return name ? prefix + ' "' + name + '"' : prefix;
  };

  const reviewLocOf = (el) => el.closest('[data-review-loc]')?.getAttribute('data-review-loc') || undefined;

  const clearOverlay = () => {
    document.getElementById('__etlo_gridlines_overlay')?.remove();
  };

  const drawOverlay = (guides, boxes) => {
    clearOverlay();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = '__etlo_gridlines_overlay';
    svg.setAttribute('width', String(window.innerWidth));
    svg.setAttribute('height', String(window.innerHeight));
    Object.assign(svg.style, {
      position: 'fixed',
      inset: '0',
      width: '100vw',
      height: '100vh',
      pointerEvents: 'none',
      zIndex: '2147483647',
    });
    for (const x of guides) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(x));
      line.setAttribute('x2', String(x));
      line.setAttribute('y1', '0');
      line.setAttribute('y2', String(window.innerHeight));
      line.setAttribute('stroke', 'rgba(56, 189, 248, 0.55)');
      line.setAttribute('stroke-width', '1');
      line.setAttribute('stroke-dasharray', '3 3');
      svg.appendChild(line);
    }
    for (const box of boxes) {
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', String(box.left));
      rect.setAttribute('y', String(box.top));
      rect.setAttribute('width', String(box.width));
      rect.setAttribute('height', String(box.height));
      rect.setAttribute('fill', 'rgba(244, 63, 94, 0.12)');
      rect.setAttribute('stroke', 'rgba(244, 63, 94, 0.9)');
      rect.setAttribute('stroke-width', '1.5');
      svg.appendChild(rect);
    }
    document.body.appendChild(svg);
  };

  window.__etloGridlinesClear = clearOverlay;

  window.__etloGridlines = (explicitRoot, draw) => {
    const t0 = performance.now();
    const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(isVisible);
    const root = explicitRoot ?? dialogs.at(-1) ?? document.body;
    if (!root) return { elapsedMs: 0, controlsChecked: 0, issues: [] };

    const controls = [...root.querySelectorAll(SEL)].filter(isVisible);
    const issues = [];
    const boxes = [];
    const railCounts = new Map();

    const byParent = new Map();
    for (const el of controls) {
      const p = el.parentElement;
      if (!p) continue;
      const arr = byParent.get(p) ?? [];
      arr.push({ el, r: el.getBoundingClientRect() });
      byParent.set(p, arr);
      const lx = Math.round(el.getBoundingClientRect().left);
      railCounts.set(lx, (railCounts.get(lx) ?? 0) + 1);
    }

    for (const items of byParent.values()) {
      if (items.length < 2) continue;
      const sameRow = items.every((item) => Math.abs((item.r.top + item.r.height / 2) - (items[0].r.top + items[0].r.height / 2)) <= 4);
      if (sameRow) {
        const heights = items.map((item) => Math.round(item.r.height));
        const minH = Math.min(...heights);
        const maxH = Math.max(...heights);
        const diff = maxH - minH;
        if (diff >= 1 && diff <= 4) {
          const src = reviewLocOf(items[0].el);
          issues.push({
            kind: 'row-height-mismatch',
            target: labelOf(items[0].el) + ' .. ' + labelOf(items[items.length - 1].el),
            detail: 'Sibling controls on one row differ in height by ' + diff + 'px (' + minH + 'px vs ' + maxH + 'px)',
            ...(src ? { source: src } : {}),
          });
          for (const item of items) boxes.push(item.r);
        }
      }
      const stacked = items.every((item, i) => i === 0 || item.r.top >= items[i - 1].r.bottom - 2);
      if (stacked) {
        const lefts = items.map((item) => Math.round(item.r.left));
        const minL = Math.min(...lefts);
        const maxL = Math.max(...lefts);
        const diff = maxL - minL;
        if (diff >= 1 && diff <= 4) {
          const src = reviewLocOf(items[0].el);
          issues.push({
            kind: 'rail-miss',
            target: labelOf(items[0].el) + ' .. ' + labelOf(items[items.length - 1].el),
            detail: 'Stacked siblings miss shared left rail by ' + diff + 'px (' + minL + 'px vs ' + maxL + 'px)',
            ...(src ? { source: src } : {}),
          });
          for (const item of items) boxes.push(item.r);
        }
      }
    }

    const hasVisibleEdge = (s) => {
      const bw = Math.max(
        parseFloat(s.borderTopWidth) || 0,
        parseFloat(s.borderRightWidth) || 0,
        parseFloat(s.borderBottomWidth) || 0,
        parseFloat(s.borderLeftWidth) || 0,
      );
      if (bw > 0 && s.borderTopColor !== 'rgba(0, 0, 0, 0)' && s.borderTopStyle !== 'none') return true;
      if (s.boxShadow && s.boxShadow !== 'none') return true;
      const bg = s.backgroundColor;
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return true;
      return false;
    };

    const isSurfaceContainer = (el) => {
      if (!isVisible(el)) return false;
      if (el.matches('button, input, textarea, select, svg, img, a, span, p, h1, h2, h3, h4, label, li, td, th')) return false;
      const s = getComputedStyle(el);
      const r = parseFloat(s.borderTopLeftRadius) || 0;
      if (r < 6 || r >= 999) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 28) return false;
      if (r >= Math.min(rect.width, rect.height) / 2 - 1) return false;
      return hasVisibleEdge(s);
    };

    const isFramedChild = (el) => {
      if (!isVisible(el)) return false;
      const s = getComputedStyle(el);
      const r = parseFloat(s.borderTopLeftRadius) || 0;
      if (r < 4 || r >= 999) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 16 || rect.height < 16) return false;
      if (r >= Math.min(rect.width, rect.height) / 2 - 1) return false;
      return hasVisibleEdge(s);
    };

    const containers = [
      ...(root instanceof Element && isSurfaceContainer(root) ? [root] : []),
      ...[...root.querySelectorAll('*')].filter(isSurfaceContainer),
    ];
    const seenPairs = new Set();
    for (const container of containers) {
      const cr = container.getBoundingClientRect();
      const outerR = parseFloat(getComputedStyle(container).borderTopLeftRadius) || 0;
      const queue = [...container.children].map((el) => ({ el, depth: 1 }));
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next || !(next.el instanceof Element) || !isVisible(next.el)) continue;
        const child = next.el;
        if (isFramedChild(child)) {
          const innerR = parseFloat(getComputedStyle(child).borderTopLeftRadius) || 0;
          const r = child.getBoundingClientRect();
          const leftInset = Math.round(r.left - cr.left);
          const rightInset = Math.round(cr.right - r.right);
          const topInset = Math.round(r.top - cr.top);
          const bottomInset = Math.round(cr.bottom - r.bottom);
          const hInset = Math.min(leftInset, rightInset);
          const vInset = Math.min(topInset, bottomInset);
          const nearSide = hInset >= 2 && hInset <= 32 && topInset >= 2 && bottomInset >= 2;
          if (nearSide) {
            const pad = Math.min(hInset, vInset);
            const key = labelOf(container) + ' > ' + labelOf(child);
            const expected = Math.max(0, outerR - pad);
            const tightCorner = hInset <= 12 && vInset <= 12 && pad <= 8 && Math.abs(hInset - vInset) <= 4;
            if (!seenPairs.has(key) && (innerR >= outerR || (tightCorner && pad < outerR && Math.abs(innerR - expected) > 1.5))) {
              seenPairs.add(key);
              const src = reviewLocOf(child) || reviewLocOf(container);
              issues.push({
                kind: 'concentric-radius-miss',
                target: key,
                detail: 'Outer radius ' + outerR + 'px with ' + hInset + 'px side inset' + (tightCorner ? ' (' + pad + 'px corner expects ~' + expected + 'px)' : ' expects < ' + outerR + 'px') + ', got ' + innerR + 'px',
                ...(src ? { source: src } : {}),
              });
              boxes.push(r);
            }
          }
          if (isSurfaceContainer(child)) continue;
        }
        if (next.depth < 5) {
          for (const grand of child.children) queue.push({ el: grand, depth: next.depth + 1 });
        }
      }
    }

    if (draw) {
      const guides = [...railCounts.entries()].filter(([, count]) => count >= 2).map(([x]) => x);
      drawOverlay(guides, boxes);
    }

    return {
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      controlsChecked: controls.length,
      issues,
    };
  };
})();`

export async function runGridlinesAudit(
  page: Page,
  options: { scope?: string; draw?: boolean } = {},
): Promise<GridlinesResult> {
  await page.evaluate(INSTALL_GRIDLINES_SCRIPT)
  const draw = Boolean(options.draw)
  if (options.scope !== undefined) {
    const locator = page.locator(options.scope).first()
    if ((await locator.count()) === 0) return { elapsedMs: 0, controlsChecked: 0, issues: [] }
    return locator.evaluate(
      (element, shouldDraw) =>
        (
          globalThis as typeof globalThis & {
            __etloGridlines: (root: unknown, draw: boolean) => GridlinesResult
          }
        ).__etloGridlines(element, shouldDraw),
      draw,
    )
  }
  return page.evaluate<GridlinesResult>(`window.__etloGridlines(null, ${JSON.stringify(draw)})`)
}

export async function clearGridlinesOverlay(page: Page): Promise<void> {
  await page.evaluate('window.__etloGridlinesClear?.()')
}
