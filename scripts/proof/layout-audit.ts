import type { Page } from 'playwright-core'

export type LayoutViolation =
  | { kind: 'horizontal-overflow'; detail: string; target?: string; source?: string }
  | { kind: 'hard-clipped-control'; target: string; detail: string; source?: string }
  | {
      kind: 'occluded-control'
      target: string
      blocker: string
      detail: string
      source?: string
      blockerSource?: string
    }
  | { kind: 'text-clipped-no-ellipsis'; target: string; detail: string; source?: string }
  | { kind: 'sibling-overlap'; target: string; detail: string; source?: string }
  | { kind: 'clipped-table'; target: string; detail: string; source?: string }

export interface LayoutAuditResult {
  elapsedMs: number
  controlsChecked: number
  violations: LayoutViolation[]
}

const INTERACTIVE_SELECTOR =
  'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"]'

const TEXT_CLIP_SELECTOR = 'button, [role="tab"], [role="menuitem"], h1, h2, h3, h4, label'

const INTENTIONAL_SCROLL_X_SELECTOR =
  'table, [role="grid"], pre, code, .cm-editor, [data-slot="table-container"], [data-scroll-x]'

const SAFE_TEXT_TAGS = new Set(['button', 'a', 'label', 'h1', 'h2', 'h3', 'h4'])
const SAFE_TEXT_ROLES = new Set(['button', 'tab', 'menuitem', 'heading'])

const INSTALL_LAYOUT_AUDIT_SCRIPT = `(() => {
  if (typeof window.__etloProofAudit === 'function') return;
  const INTERACTIVE_SEL = ${JSON.stringify(INTERACTIVE_SELECTOR)};
  const TEXT_SEL = ${JSON.stringify(TEXT_CLIP_SELECTOR)};
  const INTENTIONAL_SCROLL_X_SEL = ${JSON.stringify(INTENTIONAL_SCROLL_X_SELECTOR)};
  const SAFE_TAGS = new Set(${JSON.stringify([...SAFE_TEXT_TAGS])});
  const SAFE_ROLES = new Set(${JSON.stringify([...SAFE_TEXT_ROLES])});

  const isVisibleBox = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  };

  const describeControl = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const aria = (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
    const safeText = (SAFE_TAGS.has(tag) || (role && SAFE_ROLES.has(role)))
      ? (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 48)
      : '';
    const label = aria || safeText;
    const base = role ? tag + '[role=' + role + ']' : tag;
    return label ? base + ' "' + label + '"' : base;
  };

  const describeBlocker = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    return role ? tag + '[role=' + role + ']' : tag;
  };

  const reviewLocOf = (el) => el.closest('[data-review-loc]')?.getAttribute('data-review-loc') || undefined;

  const collectSelfAndDescendants = (root, selector) => {
    const matches = [];
    if (root instanceof Element && root.matches(selector)) matches.push(root);
    for (const child of root.querySelectorAll(selector)) matches.push(child);
    return matches.filter(isVisibleBox);
  };

  const walkAncestorBounds = (el, stopAtScrollable) => {
    let left = stopAtScrollable ? -Infinity : 0;
    let top = stopAtScrollable ? -Infinity : 0;
    let right = stopAtScrollable ? Infinity : window.innerWidth;
    let bottom = stopAtScrollable ? Infinity : window.innerHeight;
    let scrollX = false;
    let scrollY = false;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      if (cur.matches('[popover]:popover-open, dialog:modal')) break;
      const s = getComputedStyle(cur);
      const r = cur.getBoundingClientRect();
      if (!stopAtScrollable) {
        if (/(hidden|clip|auto|scroll)/.test(s.overflowX)) {
          left = Math.max(left, r.left);
          right = Math.min(right, r.right);
        }
        if (/(hidden|clip|auto|scroll)/.test(s.overflowY)) {
          top = Math.max(top, r.top);
          bottom = Math.min(bottom, r.bottom);
        }
      } else {
        if (!scrollX) {
          if (/(auto|scroll)/.test(s.overflowX) && cur.scrollWidth > cur.clientWidth + 2) scrollX = true;
          else if (/(hidden|clip)/.test(s.overflowX)) {
            left = Math.max(left, r.left);
            right = Math.min(right, r.right);
          }
        }
        if (!scrollY) {
          if (/(auto|scroll)/.test(s.overflowY) && cur.scrollHeight > cur.clientHeight + 2) scrollY = true;
          else if (/(hidden|clip)/.test(s.overflowY)) {
            top = Math.max(top, r.top);
            bottom = Math.min(bottom, r.bottom);
          }
        }
      }
      cur = cur.parentElement;
    }
    return { left, top, right, bottom };
  };

  const auditControls = (controls, violations) => {
    for (const el of controls) {
      const s = getComputedStyle(el);
      if (s.pointerEvents === 'none' || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
      const r = el.getBoundingClientRect();
      const hardClip = walkAncestorBounds(el, true);
      if (
        r.bottom > hardClip.bottom + 4 ||
        r.right > hardClip.right + 4 ||
        r.top < hardClip.top - 4 ||
        r.left < hardClip.left - 4
      ) {
        const visibleH = Math.max(0, Math.min(r.bottom, hardClip.bottom) - Math.max(r.top, hardClip.top));
        const visibleW = Math.max(0, Math.min(r.right, hardClip.right) - Math.max(r.left, hardClip.left));
        if (visibleH < r.height * 0.7 || visibleW < r.width * 0.7) {
          violations.push({
            kind: 'hard-clipped-control',
            target: describeControl(el),
            detail: 'Clipped by overflow:hidden ancestor (visible ' + Math.round(visibleW) + 'x' + Math.round(visibleH) + ' of ' + Math.round(r.width) + 'x' + Math.round(r.height) + ')',
            ...(reviewLocOf(el) ? { source: reviewLocOf(el) } : {}),
          });
          continue;
        }
      }

      const clip = walkAncestorBounds(el, false);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx > clip.left + 1 && cx < clip.right - 1 && cy > clip.top + 1 && cy < clip.bottom - 1) {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
          const floatingOverlay = hit.closest('[data-floating-chat][data-state="open"]');
          if (floatingOverlay && !el.closest('[data-floating-chat]')) continue;
          const label = el.closest('label');
          if (!(label && label.contains(hit))) {
            const target = describeControl(el);
            const blocker = describeBlocker(hit);
            const src = reviewLocOf(el);
            const blkSrc = reviewLocOf(hit);
            violations.push({
              kind: 'occluded-control',
              target,
              blocker,
              detail: 'Center (' + Math.round(cx) + ',' + Math.round(cy) + ') hit ' + blocker + ' instead of ' + target,
              ...(src ? { source: src } : {}),
              ...(blkSrc ? { blockerSource: blkSrc } : {}),
            });
          }
        }
      }
    }
  };

  const auditClippedText = (root, violations) => {
    for (const el of collectSelfAndDescendants(root, TEXT_SEL)) {
      const s = getComputedStyle(el);
      if (/(hidden|clip)/.test(s.overflowX) && s.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 4) {
        const hasEllipsisChild = [...el.querySelectorAll('*')].some((c) => getComputedStyle(c).textOverflow === 'ellipsis');
        if (!hasEllipsisChild) {
          const src = reviewLocOf(el);
          violations.push({
            kind: 'text-clipped-no-ellipsis',
            target: describeControl(el),
            detail: 'scrollWidth ' + el.scrollWidth + ' > clientWidth ' + el.clientWidth + ' without ellipsis',
            ...(src ? { source: src } : {}),
          });
        }
      }
    }
  };

  const auditSiblingOverlaps = (controls, violations) => {
    const byParent = new Map();
    for (const el of controls) {
      const p = el.parentElement;
      if (!p) continue;
      const arr = byParent.get(p) ?? [];
      arr.push(el);
      byParent.set(p, arr);
    }
    for (const siblings of byParent.values()) {
      if (siblings.length < 2) continue;
      const rects = siblings.map((el) => ({ el, r: el.getBoundingClientRect() }));
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
          const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
          if (ox > 4 && oy > 4) {
            const minArea = Math.min(a.r.width * a.r.height, b.r.width * b.r.height);
            if ((ox * oy) / minArea > 0.12) {
              const src = reviewLocOf(a.el);
              violations.push({
                kind: 'sibling-overlap',
                target: describeControl(a.el) + ' <-> ' + describeControl(b.el),
                detail: 'Overlap ' + Math.round(ox) + 'x' + Math.round(oy) + 'px (' + Math.round(((ox * oy) / minArea) * 100) + '%)',
                ...(src ? { source: src } : {}),
              });
            }
          }
        }
      }
    }
  };

  const hasIntermediateScrollX = (el, ancestor) => {
    let cur = el.parentElement;
    while (cur && cur !== ancestor) {
      if (cur.matches(INTENTIONAL_SCROLL_X_SEL)) return true;
      const cs = getComputedStyle(cur);
      if (/(auto|scroll)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 2) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const findOverflowOffender = (container, limitRight) => {
    let best = null;
    let bestDepth = -1;
    let bestRight = limitRight;
    for (const el of container.querySelectorAll('*')) {
      if (!isVisibleBox(el)) continue;
      if (el.matches(INTENTIONAL_SCROLL_X_SEL) || hasIntermediateScrollX(el, container)) continue;
      const r = el.getBoundingClientRect();
      if (r.right <= limitRight + 4) continue;
      let depth = 0;
      let cur = el;
      while (cur && cur !== container) {
        depth += 1;
        cur = cur.parentElement;
      }
      if (r.right > bestRight + 2 || (Math.abs(r.right - bestRight) <= 2 && depth > bestDepth)) {
        best = el;
        bestDepth = depth;
        bestRight = r.right;
      }
    }
    return best;
  };

  const collectOverflowContainers = (root, isDialogLayer) => {
    const candidates = [];
    const seen = new Set();
    const add = (el) => {
      if (!(el instanceof Element) || seen.has(el) || !isVisibleBox(el)) return;
      if (el.matches(INTENTIONAL_SCROLL_X_SEL) || el.closest(INTENTIONAL_SCROLL_X_SEL)) return;
      seen.add(el);
      candidates.push(el);
    };
    if (isDialogLayer) {
      add(root);
      const rootW = root.getBoundingClientRect().width;
      for (const el of root.querySelectorAll('*')) {
        const s = getComputedStyle(el);
        if (/(auto|scroll)/.test(s.overflowY) && el.clientWidth >= rootW * 0.5) add(el);
      }
    } else {
      for (const el of collectSelfAndDescendants(root, '[data-scroll-pane], main')) add(el);
    }
    return candidates;
  };

  const auditHorizontalOverflow = (root, explicitRoot, visibleLayers, violations) => {
    if (!explicitRoot && visibleLayers.length === 0) {
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      if (overflowX > 4) {
        const offender = findOverflowOffender(document.body, window.innerWidth);
        const src = offender ? reviewLocOf(offender) : undefined;
        violations.push({
          kind: 'horizontal-overflow',
          ...(offender ? { target: describeControl(offender) } : {}),
          detail: 'Document scrollWidth exceeds viewport by ' + Math.round(overflowX) + 'px',
          ...(src ? { source: src } : {}),
        });
      }
    }
    const candidates = collectOverflowContainers(root, visibleLayers.length > 0);
    const overflowing = [];
    for (const el of candidates) {
      const overflowX = el.scrollWidth - el.clientWidth;
      if (overflowX <= 4) continue;
      const offender = findOverflowOffender(el, el.getBoundingClientRect().right);
      const s = getComputedStyle(el);
      if (!offender && !/(auto|scroll)/.test(s.overflowX)) continue;
      overflowing.push({ el, overflowX, offender });
    }
    for (const entry of overflowing) {
      if (overflowing.some((other) => other.el !== entry.el && entry.el.contains(other.el))) continue;
      const src = (entry.offender && reviewLocOf(entry.offender)) || reviewLocOf(entry.el);
      const containerLabel = describeBlocker(entry.el);
      const target = entry.offender ? describeControl(entry.offender) : containerLabel;
      violations.push({
        kind: 'horizontal-overflow',
        target,
        detail:
          containerLabel +
          ' scrollWidth (' +
          Math.round(entry.el.scrollWidth) +
          'px) exceeds clientWidth (' +
          Math.round(entry.el.clientWidth) +
          'px) by ' +
          Math.round(entry.overflowX) +
          'px',
        ...(src ? { source: src } : {}),
      });
    }
  };

  const auditClippedTables = (root, violations) => {
    for (const table of collectSelfAndDescendants(root, 'table')) {
      const rows = [...table.querySelectorAll('tbody tr')].filter(isVisibleBox);
      if (rows.length < 3) continue;
      const scroller = table.closest('[data-slot="table-container"], [data-scroll-x]') || table.parentElement;
      if (!scroller) continue;
      const scrollerRect = scroller.getBoundingClientRect();
      if (scrollerRect.height < 16) continue;
      const thead = table.querySelector('thead');
      const headerHeight = thead ? thead.getBoundingClientRect().height : 0;
      const firstRowHeight = rows[0].getBoundingClientRect().height;
      const visibleBodyHeight = scrollerRect.height - headerHeight;
      if (firstRowHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 8 && visibleBodyHeight < firstRowHeight * 2.8) {
        const card = table.closest('article, section, [data-widget-id]') || scroller;
        const heading = card.querySelector('h1, h2, h3, h4')?.textContent?.trim()?.slice(0, 48);
        const src = reviewLocOf(table) || reviewLocOf(scroller);
        violations.push({
          kind: 'clipped-table',
          target: heading ? 'table "' + heading + '"' : 'table',
          detail:
            'Only ' +
            Math.max(0, Number((visibleBodyHeight / firstRowHeight).toFixed(1))) +
            ' of ' +
            rows.length +
            ' rows visible (body ' +
            Math.round(visibleBodyHeight) +
            'px, scrollHeight ' +
            Math.round(scroller.scrollHeight) +
            'px)',
          ...(src ? { source: src } : {}),
        });
      }
    }
  };

  window.__etloProofAudit = (explicitRoot) => {
    const t0 = performance.now();
    const visibleLayers = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')].filter(isVisibleBox);
    const root = explicitRoot ?? visibleLayers.at(-1) ?? document.body;
    if (!root) return { elapsedMs: 0, controlsChecked: 0, violations: [] };
    const violations = [];
    auditHorizontalOverflow(root, explicitRoot, visibleLayers, violations);
    const controls = collectSelfAndDescendants(root, INTERACTIVE_SEL);
    auditControls(controls, violations);
    auditClippedText(root, violations);
    auditSiblingOverlaps(controls, violations);
    auditClippedTables(root, violations);
    return {
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      controlsChecked: controls.length,
      violations,
    };
  };
})();`

export async function runLayoutAudit(page: Page, scope?: string): Promise<LayoutAuditResult> {
  await page.evaluate(INSTALL_LAYOUT_AUDIT_SCRIPT)
  if (scope !== undefined) {
    const locator = page.locator(scope).first()
    if ((await locator.count()) === 0) {
      return { elapsedMs: 0, controlsChecked: 0, violations: [] }
    }
    return locator.evaluate((element) =>
      (
        globalThis as typeof globalThis & {
          __etloProofAudit: (root: unknown) => LayoutAuditResult
        }
      ).__etloProofAudit(element),
    )
  }
  return page.evaluate<LayoutAuditResult>('window.__etloProofAudit(null)')
}
