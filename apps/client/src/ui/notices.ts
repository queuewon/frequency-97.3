import type { StorySubmittedPayload } from '@frequency/contracts';
import type { ClientState } from '../store';
import { type Component, changed, h } from './dom';
import { displayNickname } from './messages';

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function noticeItem(story: StorySubmittedPayload): HTMLLIElement {
  return h('li', {}, [
    h('span', { className: 'notice-time', text: formatTime(story.submittedAt) }),
    h('span', { text: `${displayNickname(story.nickname)}님의 사연이 접수되었습니다` }),
  ]);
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

  return {
    element,
    update(state: ClientState, previous) {
      if (!changed(state, previous, 'recentSubmitted')) return;
      // At most three short items with no inputs, so rebuilding them is fine.
      list.replaceChildren(...state.recentSubmitted.map(noticeItem));
      empty.hidden = state.recentSubmitted.length > 0;
    },
  };
}
