import type { BroadcastOnAirPayload } from '@frequency/contracts';
import type { ClientState } from '../store';
import { broadcastProgress } from '../store/broadcast-time';
import { type Component, changed, h, setHidden, setText } from './dom';
import { displayNickname } from './messages';

function formatRemaining(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// ON AIR panel. Remaining time and the typewriter text are computed from
// Date.now() every animation frame; the store itself never holds "now".
export function createOnAir(now: () => number = Date.now): Component {
  const lamp = h('span', { className: 'on-air-lamp', text: 'ON AIR' });
  const nickname = h('span', { className: 'on-air-nickname' });
  const body = h('p', { className: 'on-air-body' });
  const cursor = h('span', { className: 'cursor', text: '▌' });
  const remaining = h('span', { className: 'on-air-remaining' });
  const barFill = h('div', { className: 'bar-fill' });
  const idle = h('p', { className: 'on-air-idle', text: '지금은 아무 사연도 흐르지 않습니다' });
  const live = h('div', { className: 'on-air-live' }, [
    h('div', { className: 'on-air-meta' }, [nickname, remaining]),
    h('div', { className: 'on-air-text' }, [body, cursor]),
    h('div', { className: 'bar' }, [barFill]),
  ]);
  const element = h('section', { className: 'panel on-air' }, [lamp, idle, live]);

  let story: BroadcastOnAirPayload | null = null;
  let frame: number | null = null;

  function draw(): void {
    frame = null;
    if (!story) return;
    const progress = broadcastProgress(story, now());
    setText(body, story.content.slice(0, progress.typedLength));
    setText(remaining, formatRemaining(progress.remainingMs));
    const width = `${(progress.ratio * 100).toFixed(1)}%`;
    if (barFill.style.width !== width) barFill.style.width = width;
    // Keep animating until the server's broadcast:ended clears the story.
    frame = requestAnimationFrame(draw);
  }

  function stopAnimation(): void {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  return {
    element,
    update(state: ClientState, previous) {
      if (!changed(state, previous, 'onAir')) return;
      if (state.onAir?.storyId === story?.storyId && state.onAir !== null) {
        story = state.onAir;
        return;
      }
      story = state.onAir;
      lamp.classList.toggle('lit', story !== null);
      setHidden(idle, story !== null);
      setHidden(live, story === null);
      stopAnimation();
      if (story) {
        setText(nickname, displayNickname(story.nickname));
        draw();
      } else {
        setText(body, '');
      }
    },
    dispose: stopAnimation,
  };
}
