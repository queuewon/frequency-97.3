import type { SubmitBlock } from '../store';

const ERROR_TEXT: Record<string, string> = {
  INTERNAL: '서버에 문제가 생겼습니다',
  CLIENT_TIMEOUT: '서버 응답이 없습니다',
  VALIDATION_FAILED: '요청 형식이 올바르지 않습니다',
  RADIO_FREQUENCY_OUT_OF_RANGE: '수신할 수 없는 주파수입니다',
  STORY_NOT_TUNED: '주파수가 맞춰져 있지 않습니다',
  STORY_CONTENT_TOO_LONG: '사연이 너무 깁니다',
  STORY_CONTENT_EMPTY: '사연 내용을 적어 주세요',
};

export function errorText(code: string): string {
  return ERROR_TEXT[code] ?? `알 수 없는 오류 (${code})`;
}

export const SUBMIT_BLOCK_TEXT: Record<SubmitBlock, string> = {
  disconnected: '연결이 끊겨 보낼 수 없습니다',
  notTuned: '주파수를 먼저 맞춰 주세요',
  tuning: '주파수를 맞추는 중입니다',
  sending: '보내는 중…',
  empty: '',
  contentTooLong: '사연이 너무 깁니다',
  nicknameTooLong: '닉네임이 너무 깁니다',
};

export function displayNickname(nickname: string | null): string {
  return nickname ?? '익명';
}
