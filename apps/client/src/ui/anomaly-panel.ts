import { activeAnomaly, anomalyProgress, type ClientState } from '../store';
import { type Component, h, setHidden, setText } from './dom';
import { ANOMALY_NAME, formatRemaining } from './messages';

// Shown only while an anomaly runs on this frequency: its name, its line typed
// out over the duration, and the remaining time. Driven by tick() only.
export function createAnomalyPanel(): Component {
  const name = h('span', { className: 'anomaly-name' });
  const remaining = h('span', { className: 'anomaly-remaining' });
  const message = h('p', { className: 'anomaly-message' });
  const barFill = h('div', { className: 'bar-fill' });
  const element = h('section', { className: 'panel anomaly', attrs: { 'aria-live': 'polite' } }, [
    h('div', { className: 'anomaly-meta' }, [name, remaining]),
    message,
    h('div', { className: 'bar' }, [barFill]),
  ]);
  element.hidden = true;

  return {
    element,
    update() {
      // Everything here depends on time; see tick().
    },
    tick(state: ClientState, nowMs: number) {
      const anomaly = activeAnomaly(state, nowMs);
      setHidden(element, anomaly === null);
      if (!anomaly) return;
      const progress = anomalyProgress(anomaly, nowMs);
      setText(name, `⚠ ${ANOMALY_NAME[anomaly.kind]}`);
      setText(remaining, formatRemaining(progress.remainingMs));
      setText(message, (anomaly.message ?? '').slice(0, progress.typedLength));
      setHidden(message, anomaly.message === null);
      // The bar drains: it shows the time left.
      const width = `${((1 - progress.ratio) * 100).toFixed(1)}%`;
      if (barFill.style.width !== width) barFill.style.width = width;
    },
  };
}
