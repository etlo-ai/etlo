import type { CDPSession, Page } from 'playwright-core'

export interface ProofCspViolation {
  directive: string
  blockedUri: string
  sourceFile?: string
  lineNumber?: number
}

export interface ProofUiSdkWarning {
  component: string
  id: string
  message: string
  source?: string
}

export interface ProofUiSdkRelay {
  component: string
  id: string
  keys: string[]
}

interface ProofUiSdkLayer {
  component: string
  id: string
  modal: boolean | 'pointer'
  blocking: boolean
}

export interface ProofUiSdkReport {
  available: boolean
  warnings: ProofUiSdkWarning[]
  relays: ProofUiSdkRelay[]
  layers: ProofUiSdkLayer[]
  maxLayers: number
  createdUnique: number
  destroyedUnique: number
}

interface ProofPatternAuditEntry {
  pattern: string
  selector: string
  label?: string
  source?: string
  ok: boolean
  error?: string
}

export interface ProofPatternAuditResult {
  checked: number
  failed: number
  results: ProofPatternAuditEntry[]
}

export interface ProofTelemetrySnapshot {
  apiRequests: number
  duplicateFetches: { key: string; count: number }[]
  longTasksCount: number
  longTasksMaxMs: number
  domNodes: number
  jsHeapUsedMb: number
}

export const INSTALL_ORACLES_INIT_SCRIPT = `(() => {
  if (window.__etloProofOracles) return;
  const hookKey = Symbol.for('ui-sdk.devtools@1');
  const seenWarns = new Set();
  const seenRelays = new Set();
  const createdIds = new Set();
  const destroyedIds = new Set();
  const state = {
    warnings: [],
    relays: [],
    layers: [],
    maxLayers: 0,
    longTasks: [],
    createdIds,
    destroyedIds,
  };
  window.__etloProofOracles = state;

  const prevHook = globalThis[hookKey];
  globalThis[hookKey] = {
    emit(event) {
      prevHook?.emit?.(event);
      if (!event || typeof event !== 'object') return;
      if (event.type === 'warn') {
        const key = String(event.component ?? '') + '#' + String(event.id ?? '') + ':' + String(event.message ?? '');
        if (seenWarns.has(key)) return;
        seenWarns.add(key);
        const id = String(event.id ?? '');
        const el = id ? document.querySelector('[id^="' + CSS.escape(id) + '"]') : null;
        const source = el?.closest?.('[data-review-loc]')?.getAttribute('data-review-loc') || undefined;
        state.warnings.push({
          component: String(event.component ?? 'unknown'),
          id,
          message: String(event.message ?? ''),
          ...(source ? { source } : {}),
        });
      } else if (event.type === 'relay') {
        const keys = Array.isArray(event.keys) ? event.keys.map(String) : [];
        const key = String(event.component ?? '') + '#' + String(event.id ?? '') + ':' + keys.join(',');
        if (seenRelays.has(key)) return;
        seenRelays.add(key);
        state.relays.push({
          component: String(event.component ?? 'unknown'),
          id: String(event.id ?? ''),
          keys,
        });
      } else if (event.type === 'layers' && Array.isArray(event.stack)) {
        state.maxLayers = Math.max(state.maxLayers, event.stack.length);
        state.layers = event.stack.map((layer) => ({
          component: String(layer.component ?? ''),
          id: String(layer.id ?? ''),
          modal: layer.modal,
          blocking: Boolean(layer.blocking),
        }));
      } else if (event.type === 'instance') {
        const instanceKey = String(event.component ?? '') + '#' + String(event.id ?? '');
        if (event.action === 'create') createdIds.add(instanceKey);
        else if (event.action === 'destroy') destroyedIds.add(instanceKey);
      }
    },
  };

  document.addEventListener('securitypolicyviolation', (event) => {
    const violation = {
      directive: event.effectiveDirective || event.violatedDirective || 'unknown',
      blockedUri: event.blockedURI || 'inline',
      ...(event.sourceFile ? { sourceFile: event.sourceFile } : {}),
      ...(event.lineNumber ? { lineNumber: event.lineNumber } : {}),
    };
    window.__etloProofRecordCsp?.(violation);
  });

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          state.longTasks.push(Math.round(entry.duration));
        }
      }).observe({ entryTypes: ['longtask'] });
    } catch {}
  }
})();`

const AUTO_PATTERN_SELECTORS: readonly [string, string][] = [
  ['tabs', '[role="tablist"]'],
  ['radio-group', '[role="radiogroup"]'],
  ['slider', '[role="slider"]'],
  ['switch', '[role="switch"]'],
  ['checkbox', '[role="checkbox"]'],
  ['combobox', '[role="combobox"]'],
  ['listbox', '[role="listbox"]'],
  ['toolbar', '[role="toolbar"]'],
  ['tree', '[role="tree"]'],
  ['dialog', '[role="dialog"]'],
  ['alertdialog', '[role="alertdialog"]'],
  ['menu', '[role="menu"]'],
]

interface DiscoveredPatternCandidate {
  pattern: string
  selector: string
  label?: string
  source?: string
}

export async function readUiSdkReport(page: Page): Promise<ProofUiSdkReport> {
  return page.evaluate<ProofUiSdkReport>(`(() => {
    const state = window.__etloProofOracles;
    const available = Boolean(globalThis.__UI_SDK__) || Boolean(state && state.createdIds.size > 0);
    if (!state) {
      return {
        available,
        warnings: [],
        relays: [],
        layers: [],
        maxLayers: 0,
        createdUnique: 0,
        destroyedUnique: 0,
      };
    }
    return {
      available,
      warnings: state.warnings.slice(),
      relays: state.relays.slice(),
      layers: state.layers.slice(),
      maxLayers: state.maxLayers,
      createdUnique: state.createdIds.size,
      destroyedUnique: state.destroyedIds.size,
    };
  })()`)
}

export async function clearUiSdkOracles(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const state = window.__etloProofOracles;
    if (!state) return;
    state.warnings.length = 0;
    state.relays.length = 0;
    state.longTasks.length = 0;
  })()`)
}

export async function runAutoPatternAudit(
  page: Page,
  checkPattern: (selector: string, pattern: string) => Promise<{ ok: boolean; error?: string }>,
  scope?: string,
): Promise<ProofPatternAuditResult> {
  const candidates = await page.evaluate<DiscoveredPatternCandidate[]>(`(() => {
    const scopeSel = ${JSON.stringify(scope ?? null)};
    const root = scopeSel ? document.querySelector(scopeSel) : document.body;
    if (!root) return [];
    const isVisible = (el) => {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
      if (el.closest('[aria-hidden="true"], [inert]')) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 4 && r.height >= 4;
    };
    const specs = ${JSON.stringify(AUTO_PATTERN_SELECTORS)};
    const found = [];
    let counter = 0;
    for (const [pattern, sel] of specs) {
      const nodes = [];
      if (root instanceof Element && root.matches(sel)) nodes.push(root);
      for (const child of root.querySelectorAll(sel)) nodes.push(child);
      for (const el of nodes) {
        if (!isVisible(el)) continue;
        const token = 'p-' + (++counter);
        el.setAttribute('data-etlo-pattern-target', token);
        const label = (el.getAttribute('aria-label') || '').trim() || undefined;
        const source = el.closest('[data-review-loc]')?.getAttribute('data-review-loc') || undefined;
        found.push({
          pattern,
          selector: '[data-etlo-pattern-target="' + token + '"]',
          ...(label ? { label } : {}),
          ...(source ? { source } : {}),
        });
      }
    }
    return found;
  })()`)

  const results: ProofPatternAuditEntry[] = []
  try {
    for (const candidate of candidates) {
      const check = await checkPattern(candidate.selector, candidate.pattern)
      results.push({
        pattern: candidate.pattern,
        selector: candidate.selector,
        ...(candidate.label ? { label: candidate.label } : {}),
        ...(candidate.source ? { source: candidate.source } : {}),
        ok: check.ok,
        ...(check.error ? { error: check.error } : {}),
      })
    }
  } finally {
    await page
      .evaluate(`(() => {
        for (const el of document.querySelectorAll('[data-etlo-pattern-target]')) {
          el.removeAttribute('data-etlo-pattern-target');
        }
      })()`)
      .catch(() => {})
  }

  return {
    checked: results.length,
    failed: results.filter((entry) => !entry.ok).length,
    results,
  }
}

export function summarizeDuplicateFetches(requests: readonly string[]): { key: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const key of requests) counts.set(key, (counts.get(key) ?? 0) + 1)
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count)
}

export async function readPageTelemetry(
  page: Page,
  cdp: CDPSession | undefined,
  apiRequests: readonly string[],
): Promise<ProofTelemetrySnapshot> {
  const domStats = await page.evaluate<{ domNodes: number; longTasks: number[] }>(`(() => ({
    domNodes: document.querySelectorAll('*').length,
    longTasks: (window.__etloProofOracles?.longTasks ?? []).slice(),
  }))()`)
  let jsHeapUsedMb = 0
  if (cdp) {
    try {
      const { metrics } = await cdp.send('Performance.getMetrics')
      const heap = metrics.find((entry) => entry.name === 'JSHeapUsedSize')?.value ?? 0
      jsHeapUsedMb = Math.round((heap / (1024 * 1024)) * 100) / 100
    } catch {
      jsHeapUsedMb = 0
    }
  }
  const longTasksMaxMs = domStats.longTasks.reduce((max, value) => Math.max(max, value), 0)
  return {
    apiRequests: apiRequests.length,
    duplicateFetches: summarizeDuplicateFetches(apiRequests),
    longTasksCount: domStats.longTasks.length,
    longTasksMaxMs,
    domNodes: domStats.domNodes,
    jsHeapUsedMb,
  }
}
