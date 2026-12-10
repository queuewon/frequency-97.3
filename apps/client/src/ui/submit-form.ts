import { STORY_CONTENT_MAX_LENGTH, STORY_NICKNAME_MAX_LENGTH } from '@frequency/contracts';
import { canRetrySubmit, type ClientState, type Store, submitBlock } from '../store';
import { type Component, changed, h, setDisabled, setHidden, setText } from './dom';
import { errorText, SUBMIT_BLOCK_TEXT } from './messages';

// Story form. Inputs push every keystroke to the store; the store's draft is
// written back only when it differs (after a successful submit clears it), so
// typing never loses the caret or focus.
export function createSubmitForm(store: Store): Component {
  const nickname = h('input', {
    className: 'field',
    attrs: {
      type: 'text',
      maxlength: String(STORY_NICKNAME_MAX_LENGTH),
      placeholder: '닉네임 (비우면 익명)',
      autocomplete: 'off',
      'aria-label': '닉네임',
    },
  });
  const content = h('textarea', {
    className: 'field',
    attrs: {
      rows: '4',
      maxlength: String(STORY_CONTENT_MAX_LENGTH),
      placeholder: '이 주파수에 띄울 사연을 적어 주세요',
      'aria-label': '사연',
    },
  });
  const counter = h('span', { className: 'counter' });
  const send = h('button', { className: 'btn', text: '사연 보내기', attrs: { type: 'submit' } });
  const retry = h('button', {
    className: 'btn btn-small',
    text: '같은 사연 다시 보내기',
    attrs: { type: 'button' },
  });
  const message = h('p', { className: 'form-message', attrs: { 'aria-live': 'polite' } });
  const element = h('form', { className: 'panel submit-form' }, [
    h('h2', { className: 'panel-title', text: '사연 보내기' }),
    nickname,
    content,
    h('div', { className: 'form-row' }, [counter, retry, send]),
    message,
  ]);

  nickname.addEventListener('input', () => store.setDraft({ nickname: nickname.value }));
  content.addEventListener('input', () => store.setDraft({ content: content.value }));
  retry.addEventListener('click', () => store.retrySubmit());
  element.addEventListener('submit', (event) => {
    event.preventDefault();
    store.submit();
  });

  return {
    element,
    update(state: ClientState, previous) {
      if (changed(state, previous, 'draft')) {
        if (content.value !== state.draft.content) content.value = state.draft.content;
        if (nickname.value !== state.draft.nickname) nickname.value = state.draft.nickname;
        setText(counter, `남은 글자 ${STORY_CONTENT_MAX_LENGTH - state.draft.content.length}`);
      }

      const block = submitBlock(state);
      setDisabled(send, block !== null);
      setHidden(retry, !canRetrySubmit(state));

      const { submission } = state;
      let text = block ? SUBMIT_BLOCK_TEXT[block] : '';
      if (submission.status === 'done' && block !== 'disconnected' && block !== 'notTuned') {
        const { queuePosition, duplicate } = submission.result;
        text = duplicate
          ? `이미 접수된 사연입니다 (${queuePosition}번째)`
          : `${queuePosition}번째로 접수되었습니다`;
      } else if (submission.status === 'failed' && block !== 'disconnected') {
        text = `보내지 못했습니다: ${errorText(submission.error.code)}`;
      }
      setText(message, text);
    },
  };
}
