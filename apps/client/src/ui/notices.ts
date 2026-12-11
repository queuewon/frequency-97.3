import { type AnomalyPayload, AnomalyKind, type StorySubmittedPayload } from '@frequency/contracts';
import { activeAnomaly, type ClientState } from '../store';
import { type Component, changed, h } from './dom';
import { displayNickname, formatTime } from './messages';

const GHOST_FALLBACK = '익명님의 사연이 접수되었습니다';

function noticeItem(time: string, text: string, className = ''): HTMLLIElement {
  return h('li', { className }, [
    h('span', { className: 'notice-time', text: formatTime(time) }),
    h('span', { text }),
  ]);
}

function storyItem(story: StorySubmittedPayload): HTMLLIElement {
  return noticeItem(
    story.submittedAt,
    `${displayNickname(story.nickname)}님의 사연이 접수되었습니다`,
  );
}

// The GHOST_LISTENER anomaly's notice for a story that does not exist.
function ghostItem(anomaly: AnomalyPayload): HTMLLIElement {
  return noticeItem(anomaly.startedAt, anomaly.message ?? GHOST_FALLBACK, 'ghost-notice');
}

// The last few story:submitted notices (no content; it is revealed on air).
export function createNotices(): Component {
  const list = h('ul', { className: 'notices-list' });
  const empty = h('p', { className: 'hint', text: '아직 접수된 사연이 없습니다' });
  const element = h('section', { className: 'panel notices' }, [
    h('h2', { className: 'panel-title', text: '최근 접수' }),
    list,
    empty,
  ]);

  let shownGhost: AnomalyPayload | null = null;

  function draw(state: ClientState, ghost: AnomalyPayload | null): void {
    shownGhost = ghost;
    // At most four short items with no inputs, so rebuilding them is fine.
    const items = state.recentSubmitted.map(storyItem);
    if (ghost) items.unshift(ghostItem(ghost));
    list.replaceChildren(...items);
    empty.hidden = items.length > 0;
  }

  function ghostAt(state: ClientState, nowMs: number): AnomalyPayload | null {
    const anomaly = activeAnomaly(state, nowMs);
    return anomaly?.kind === AnomalyKind.GhostListener ? anomaly : null;
  }

  return {
    element,
    update(state: ClientState, previous) {
      if (!changed(state, previous, 'recentSubmitted')) return;
      draw(state, ghostAt(state, Date.now()));
    },
    tick(state, nowMs) {
      // Rebuild only when the fake notice appears, changes or goes away.
      const ghost = ghostAt(state, nowMs);
      if (ghost !== shownGhost) draw(state, ghost);
    },
  };
}
