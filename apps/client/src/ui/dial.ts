import { FREQUENCY_MAX, FREQUENCY_MIN, formatFrequency } from '@frequency/contracts';
import type { ClientState, Store } from '../store';
import { type Component, changed, h, setText } from './dom';

// The slider works in tenths of MHz so its values are integers (no float steps).
const toTenths = (mhz: number) => String(Math.round(mhz * 10));

function isEditable(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

// Dial: ◀ ▶ buttons, a slider and ← → keys. Only moves the dial value; the
// store tunes after the dial has been still for a moment.
export function createDial(store: Store): Component {
  const readout = h('span', { className: 'dial-readout' });
  const down = h('button', {
    className: 'btn dial-step',
    text: '◀',
    attrs: { type: 'button', 'aria-label': '주파수 내리기' },
  });
  const up = h('button', {
    className: 'btn dial-step',
    text: '▶',
    attrs: { type: 'button', 'aria-label': '주파수 올리기' },
  });
  const slider = h('input', {
    className: 'dial-slider',
    attrs: {
      type: 'range',
      min: toTenths(FREQUENCY_MIN),
      max: toTenths(FREQUENCY_MAX),
      step: '1',
      'aria-label': '주파수 다이얼',
    },
  });
  const element = h('section', { className: 'panel dial' }, [
    h('div', { className: 'dial-row' }, [
      down,
      h('div', { className: 'dial-display' }, [
        readout,
        h('span', { className: 'unit', text: 'MHz' }),
      ]),
      up,
    ]),
    slider,
    h('p', { className: 'hint', text: '← → 키로도 돌릴 수 있습니다' }),
  ]);

  down.addEventListener('click', () => store.stepDial(-1));
  up.addEventListener('click', () => store.stepDial(1));
  slider.addEventListener('input', () => store.setDial(Number(slider.value) / 10));

  const onKey = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Leave text fields and the slider (which handles arrows itself) alone.
    if (isEditable(event.target)) return;
    if (event.key === 'ArrowLeft') store.stepDial(-1);
    else if (event.key === 'ArrowRight') store.stepDial(1);
    else return;
    event.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  return {
    element,
    update(state: ClientState, previous) {
      if (!changed(state, previous, 'dial')) return;
      setText(readout, formatFrequency(state.dial));
      const value = toTenths(state.dial);
      if (slider.value !== value) slider.value = value;
    },
    dispose() {
      document.removeEventListener('keydown', onKey);
    },
  };
}
