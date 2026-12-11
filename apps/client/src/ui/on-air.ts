import type { BroadcastOnAirPayload } from '@frequency/contracts';
import { broadcastProgress, type ClientState, reversedOnAir } from '../store';
import { type Component, changed, h, setHidden, setText } from './dom';
import { displayNickname, formatRemaining } from './messages';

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
  // Latest state, for the REVERSED anomaly (which ends with no state change).
  let latest: ClientState | null = null;
  let frame: number | null = null;

  function draw(): void {
    frame = null;
    if (!story) return;
    const nowMs = now();
    // While a REVERSED anomaly targets this story, read it backwards with the
    // foreign line mixed in; same typing position as everyone else.
    const reversed = latest ? reversedOnAir(latest, nowMs) : null;
    const content = reversed ?? story.content;
    const progress = broadcastProgress({ ...story, content }, nowMs);
    body.classList.toggle('reversed', reversed !== null);
    setText(body, content.slice(0, progress.typedLength));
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
      latest = state;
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
