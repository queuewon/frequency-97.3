import { formatFrequency } from '@frequency/contracts';
import { type ClientState, displayedListenerCount, needsRetune, type Store } from '../store';
import { type Component, changed, h, setHidden, setText } from './dom';
import { errorText } from './messages';

// Confirmed frequency, tune status, listener count and queue length.
export function createStation(store: Store): Component {
  const frequency = h('span', { className: 'station-frequency' });
  const tuneStatus = h('span', { className: 'tune-status' });
  const retune = h('button', {
    className: 'btn btn-small',
    text: '다시 맞추기',
    attrs: { type: 'button' },
  });
  const listeners = h('span');
  const queue = h('span');
  const element = h('section', { className: 'panel station' }, [
    h('div', { className: 'station-main' }, [
      h('span', { className: 'label', text: '수신 중' }),
      frequency,
    ]),
    h('div', { className: 'tune-line' }, [tuneStatus, retune]),
    h('div', { className: 'station-stats' }, [listeners, queue]),
  ]);

  retune.addEventListener('click', () => store.retune());

  // A GHOST_LISTENER anomaly shows one listener too many (blinking); the real
  // count in state is untouched.
  function drawListeners(state: ClientState, nowMs: number): void {
    const shown = displayedListenerCount(state, nowMs);
    setText(listeners, `청취자 ${shown ?? '—'}명`);
    listeners.classList.toggle('ghost', shown !== null && shown !== state.listeners);
  }

  return {
    element,
    update(state: ClientState, previous) {
      if (changed(state, previous, 'tunedFrequency')) {
        setText(
          frequency,
          state.tunedFrequency === null ? '---.-' : formatFrequency(state.tunedFrequency),
        );
      }
      if (
        changed(
          state,
          previous,
          'connected',
          'pendingTune',
          'tuneError',
          'tunedFrequency',
          'wantedFrequency',
        )
      ) {
        const retuneNeeded = needsRetune(state);
        setHidden(retune, !retuneNeeded);
        let status = '';
        if (state.pendingTune) {
          status = `${formatFrequency(state.pendingTune.frequency)} MHz 맞추는 중…`;
        } else if (retuneNeeded) {
          status = `주파수를 놓쳤습니다${state.tuneError ? ` (${errorText(state.tuneError.code)})` : ''}`;
        } else if (state.tuneError) {
          status = errorText(state.tuneError.code);
        }
        setText(tuneStatus, status);
      }
      if (changed(state, previous, 'listeners')) drawListeners(state, Date.now());
      if (changed(state, previous, 'queueLength')) {
        setText(queue, `대기 사연 ${state.queueLength ?? '—'}건`);
      }
    },
    tick: drawListeners,
  };
}
