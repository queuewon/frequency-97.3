import { h, setHidden, setText } from '../ui/dom';
import type { AdminView } from './view-model';

// DOM renderer for the admin screen. Builds the nodes once; update() writes only what differs
// (setText / class toggles / keyed table rows), following the src/ui rule, so the 1 s countdown
// redraw touches only the cells whose text changed. It knows nothing about fetch or polling.

export interface AdminScreenHandlers {
  onSubmitToken(token: string): void;
  onClearToken(): void;
}

export interface AdminScreen {
  readonly element: HTMLElement;
  // Shows the token form (dashboard hidden) with an optional message above it.
  showTokenForm(message: string | null, token?: string): void;
  showDashboard(): void;
  // Warning banner above the dashboard; null hides it.
  setNotice(text: string | null): void;
  // null: no data yet ("loading").
  update(view: AdminView | null): void;
}

interface TableRow {
  key: string;
  cells: readonly string[];
  className?: string;
}

interface Table {
  readonly element: HTMLElement;
  update(rows: readonly TableRow[]): void;
}

function setClass(element: Element, className: string): void {
  if (element.className !== className) element.className = className;
}

// A table whose rows are kept by key: existing rows are updated in place, new ones created,
// missing ones removed, and order fixed with the fewest moves.
function createTable(headers: readonly string[], emptyText: string): Table {
  const body = h('tbody');
  const table = h('table', { className: 'admin-table' }, [
    h('thead', {}, [
      h(
        'tr',
        {},
        headers.map((text) => h('th', { text })),
      ),
    ]),
    body,
  ]);
  const empty = h('p', { className: 'hint', text: emptyText });
  const element = h('div', { className: 'admin-table-wrap' }, [table, empty]);
  const rows = new Map<string, HTMLTableRowElement>();

  return {
    element,
    update(next) {
      const keep = new Set(next.map((row) => row.key));
      for (const [key, tr] of rows) {
        if (!keep.has(key)) {
          tr.remove();
          rows.delete(key);
        }
      }
      next.forEach((row, index) => {
        let tr = rows.get(row.key);
        if (!tr) {
          tr = h(
            'tr',
            {},
            headers.map(() => h('td')),
          );
          rows.set(row.key, tr);
        }
        row.cells.forEach((text, cell) => {
          const td = tr.cells[cell];
          if (td) setText(td, text);
        });
        setClass(tr, row.className ?? '');
        const at = body.children[index];
        if (at !== tr) body.insertBefore(tr, at ?? null);
      });
      setHidden(table, next.length === 0);
      setHidden(empty, next.length > 0);
    },
  };
}

function panel(title: string, children: readonly Node[]): HTMLElement {
  return h('section', { className: 'panel' }, [
    h('h2', { className: 'panel-title', text: title }),
    ...children,
  ]);
}

// <dl> of label/value pairs; returns the value nodes by key.
function createFacts<K extends string>(
  labels: Record<K, string>,
): { element: HTMLElement; values: Record<K, HTMLElement> } {
  const values = {} as Record<K, HTMLElement>;
  const items: Node[] = [];
  for (const key of Object.keys(labels) as K[]) {
    values[key] = h('dd', { text: '—' });
    items.push(h('div', {}, [h('dt', { text: labels[key] }), values[key]]));
  }
  return { element: h('dl', { className: 'admin-facts' }, items), values };
}

export function createAdminScreen(handlers: AdminScreenHandlers): AdminScreen {
  // Token form.
  const formMessage = h('p', { className: 'admin-form-message' });
  const tokenInput = h('input', {
    className: 'admin-input',
    attrs: { type: 'password', name: 'token', autocomplete: 'off', placeholder: 'ADMIN_TOKEN' },
  });
  const form = h('form', { className: 'panel admin-form' }, [
    h('h2', { className: 'panel-title', text: '관리자 토큰' }),
    formMessage,
    h('div', { className: 'admin-form-row' }, [
      tokenInput,
      h('button', { className: 'btn', text: '연결', attrs: { type: 'submit' } }),
    ]),
    h('p', {
      className: 'hint',
      text: '토큰은 이 탭의 sessionStorage에만 저장됩니다.',
    }),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const token = tokenInput.value.trim();
    if (token) handlers.onSubmitToken(token);
  });

  const clearButton = h('button', {
    className: 'btn admin-clear',
    text: '토큰 비우기',
    attrs: { type: 'button' },
  });
  clearButton.addEventListener('click', () => handlers.onClearToken());

  const notice = h('p', { className: 'admin-notice' });
  const loading = h('p', { className: 'hint', text: '불러오는 중…' });

  // Summary.
  const summary = createFacts({
    listeners: '청취자 합',
    activeFrequencies: '활성 주파수',
    queued: '대기 사연',
    onAir: '송출 중',
    freshness: '갱신',
    generatedAt: '서버 시각(KST)',
  });

  const frequencies = createTable(
    ['주파수', '청취자', '대기열', '송출 중 사연', '남은 시간', '이상 현상'],
    '청취자·대기열·송출·이상 현상이 있는 주파수가 없습니다',
  );
  const active = createTable(
    ['주파수', '종류', '문장', '남은 시간'],
    '진행 중인 이상 현상이 없습니다',
  );
  const cooldowns = createTable(['주파수', 'ruleId', '남은 시간'], '쿨다운 중인 규칙이 없습니다');
  const alone = createTable(
    ['주파수', '혼자 머문 시간', '상태'],
    '혼자 듣고 있는 주파수가 없습니다',
  );
  const eventFacts = createFacts({
    rumorCooldown: '전체 알림(rumor) 쿨다운',
    ghostAloneThreshold: '혼자 머문 시간 기준',
    tick: '판정 tick 주기',
    timeScale: 'timeScale',
  });
  const history = createTable(
    ['시각(KST)', '주파수', '종류', 'ruleId', '청취자', 'rumor', '문장'],
    '이력이 없습니다',
  );
  const historyError = h('p', { className: 'admin-notice' });

  const sections = h('div', { className: 'admin-sections' }, [
    panel('요약', [summary.element]),
    panel('주파수', [frequencies.element]),
    panel('이상 현상', [
      h('h3', { className: 'admin-subtitle', text: '진행 중' }),
      active.element,
      h('h3', { className: 'admin-subtitle', text: '규칙 쿨다운' }),
      cooldowns.element,
      h('h3', { className: 'admin-subtitle', text: '혼자 머문 시간' }),
      alone.element,
      eventFacts.element,
    ]),
    panel('이상 현상 이력', [historyError, history.element]),
  ]);
  const dashboard = h('div', { className: 'admin-dashboard' }, [loading, sections]);

  const element = h('main', { className: 'admin' }, [
    h('header', { className: 'admin-header' }, [
      h('h1', { className: 'admin-title', text: 'FREQUENCY 97.3 — 관리자' }),
      clearButton,
    ]),
    form,
    notice,
    dashboard,
  ]);

  setHidden(notice, true);
  setHidden(formMessage, true);
  setHidden(historyError, true);

  return {
    element,
    showTokenForm(message, token) {
      setText(formMessage, message ?? '');
      setHidden(formMessage, message === null);
      if (token !== undefined) tokenInput.value = token;
      setHidden(form, false);
      setHidden(dashboard, true);
      setHidden(clearButton, true);
      tokenInput.focus();
    },
    showDashboard() {
      setHidden(form, true);
      setHidden(dashboard, false);
      setHidden(clearButton, false);
    },
    setNotice(text) {
      setText(notice, text ?? '');
      setHidden(notice, text === null);
    },
    update(view) {
      setHidden(loading, view !== null);
      setHidden(sections, view === null);
      if (!view) return;

      const s = summary.values;
      setText(s.listeners, view.summary.listeners);
      setText(s.activeFrequencies, view.summary.activeFrequencies);
      setText(s.queued, view.summary.queued);
      setText(s.onAir, view.summary.onAir);
      setText(s.freshness, view.freshness.text);
      s.freshness.classList.toggle('is-stale', view.freshness.stale);
      setText(s.generatedAt, view.generatedAt);

      frequencies.update(
        view.frequencies.map((row) => ({
          key: row.key,
          cells: [
            row.frequency,
            row.listeners,
            row.queueLength,
            row.onAir,
            row.onAirRemaining,
            row.anomaly,
          ],
        })),
      );
      active.update(
        view.active.map((row) => ({
          key: row.key,
          cells: [row.frequency, row.kind, row.message, row.remaining],
          className: row.ended ? 'is-done' : '',
        })),
      );
      cooldowns.update(
        view.cooldowns.map((row) => ({
          key: row.key,
          cells: [row.frequency, row.ruleId, row.remaining],
          className: row.ready ? 'is-ready' : '',
        })),
      );
      alone.update(
        view.alone.map((row) => ({
          key: row.key,
          cells: [row.frequency, row.aloneFor, row.note],
          className: row.canFire ? 'is-alert' : '',
        })),
      );

      const e = eventFacts.values;
      setText(e.rumorCooldown, view.rumorCooldown.text);
      e.rumorCooldown.classList.toggle('is-ready', view.rumorCooldown.ready);
      setText(e.ghostAloneThreshold, view.ghostAloneThreshold);
      setText(e.tick, view.tick);
      setText(e.timeScale, view.timeScale);

      if (view.history.ok) {
        setHidden(historyError, true);
        setHidden(history.element, false);
        history.update(
          view.history.rows.map((row) => ({
            key: row.key,
            cells: [
              row.time,
              row.frequency,
              row.kind,
              row.ruleId,
              row.listenerCount,
              row.rumorSent,
              row.message,
            ],
          })),
        );
      } else {
        setText(historyError, view.history.text);
        setHidden(historyError, false);
        setHidden(history.element, true);
      }
    },
  };
}
