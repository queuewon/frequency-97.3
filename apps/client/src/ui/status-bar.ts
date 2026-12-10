import type { ClientState } from '../store';
import { type Component, changed, h, setText } from './dom';

// Title and connection lamp.
export function createStatusBar(): Component {
  const lamp = h('span', { className: 'lamp' });
  const label = h('span', { className: 'status-label' });
  const element = h('header', { className: 'status-bar' }, [
    h('h1', { className: 'title', text: 'FREQUENCY' }),
    h('div', { className: 'connection' }, [lamp, label]),
  ]);

  return {
    element,
    update(state: ClientState, previous) {
      if (!changed(state, previous, 'connected')) return;
      lamp.classList.toggle('on', state.connected);
      setText(label, state.connected ? '연결됨' : '연결 끊김 · 다시 연결하는 중');
    },
  };
}
