# PLAN — MVP 병렬 작업 (radio / story / gateway / client)

> **규칙: 각 세션은 자기 섹션만 수정한다.** 체크 표시와 하위 항목 추가는 자기 섹션 안에서만 한다.
> 다른 섹션이나 `packages/contracts`, `app.module.ts`, `src/infra/` 변경이 필요하면 직접 고치지 말고 자기 섹션의 "요청" 항목에 적는다.
> 모듈 간 import는 상대 모듈의 `index.ts`(공개 API)만 쓴다. 계약(DTO·WS 이벤트)은 `@frequency/contracts`에만 정의한다.

공통 토대(main에 이미 있음): 서비스 시그니처 뼈대, `src/infra/redis`의 전역 `REDIS_CLIENT`(ioredis, lazyConnect), Jest(`pnpm test`).

## radio

담당: `apps/server/src/radio/` — `RadioService` (`tune`, `getFrequency`, `leave`, `getListeners`)

- [ ] 주파수 정규화 순수 함수 (`Math.round(f * 10) / 10`)
- [ ] 범위 검증 순수 함수 (`FREQUENCY_MIN`~`FREQUENCY_MAX`, 범위 밖이면 `RADIO_FREQUENCY_OUT_OF_RANGE`)
- [ ] Redis: 소켓별 현재 주파수 저장·조회·삭제
- [ ] Redis: 주파수별 청취자 Set (tune 시 이전 Set에서 빼고 새 Set에 추가, leave 시 제거)
- [ ] 청취자 수 변화 시 `radio:listeners`용 `{ frequency, count }` 계산
- [ ] `tune`이 `{ ack, previousFrequency }` 반환
- [ ] 단위 테스트 (순수 함수)

요청:

## story

담당: `apps/server/src/story/` — `StoryService` (`submit`)

- [ ] 제출 검증 순수 함수: 본문 비어 있음(`STORY_CONTENT_EMPTY`), 500자 초과(`STORY_CONTENT_TOO_LONG`), 닉네임 20자 제한
- [ ] MongoDB 연결(`MongooseModule.forRoot`, `MONGO_URI`)과 Story 스키마
- [ ] `clientRequestId` 멱등 저장 (Mongo unique index, 중복 시 저장된 결과 + `duplicate: true`)
- [ ] 주파수별 대기열 서비스 (Redis)
- [ ] 결과 `{ storyId, frequency, queuePosition, duplicate }` 및 신규일 때만 `story:submitted` 페이로드 반환
- [ ] 단위 테스트 (검증 순수 함수)

요청:

## gateway

담당: `apps/server/src/gateway/` — `AppGateway` (`handleTune`, `handleSubmit`, `handleDisconnect`)

- [x] Socket.IO `radio:tune` 핸들러, `WsAck` 응답
- [x] Socket.IO `story:submit` 핸들러, `WsAck` 응답
- [x] room 입장·퇴장 (tune 시 이전 room 퇴장 → 새 room 입장, 끊김 포함)
- [x] `radio:listeners` 방송 (이전 room과 새 room 둘 다)
- [x] `story:submitted` 방송
- [x] 사연 제출 시 주파수는 서버 세션의 현재 주파수 사용, 없으면 `STORY_NOT_TUNED`
- [x] 단위 테스트 (`@nestjs/testing`으로 RadioService·StoryService mock)

room 이름 규칙:

- 주파수당 room 하나: `freq:<MHz 소수 첫째 자리>` — 예: `freq:97.3`, `freq:100.0`, `freq:87.5`.
- `gateway/rooms.ts`의 `frequencyRoom(f)`(`toFixed(1)`)만 써서 만든다. 정수 주파수도 `.0`을 붙이고 부동소수 오차(`97.30000000000001`)도 같은 이름이 된다.
- room은 gateway 내부 구현이다. 클라이언트는 room 이름을 보내거나 받지 않으므로 contracts에 넣지 않는다.

동작 메모:

- tune: `radio.tune` 성공 시 이전 room 퇴장 → 이전 room에 `radio:listeners` → 새 room 입장 → 새 room에 `radio:listeners`(본인도 수신). 같은 주파수 재tune이면 퇴장하지 않는다. 실패 ack이면 room을 건드리지 않는다.
- 끊김: Socket.IO가 room에서 자동으로 빼므로 `radio.leave` 후 남은 청취자에게 `radio:listeners`만 보낸다.
- payload 형태가 계약 타입과 다르면 gateway가 `VALIDATION_FAILED`로 거절한다(범위·길이 같은 도메인 규칙은 radio/story 책임). 서비스 예외는 로그 후 `INTERNAL` ack.
- 알려진 한계: 한 소켓이 `radio:tune`을 연속으로 보내 응답 전에 겹치면 room 이동 순서가 꼬일 수 있다. MVP에서는 두고, 필요하면 gateway에서 소켓별 직렬화를 추가한다.

요청: 없음 (서비스 시그니처·contracts·app.module·infra 변경 불필요)

## client

담당: `apps/client/src/`

- [ ] store: 소켓 연결, ack·room 이벤트를 상태로 반영
- [ ] renderer: store 상태만 구독 (소켓 직접 사용 금지)
- [ ] 입력 길이를 contracts 상수(`STORY_CONTENT_MAX_LENGTH`, `STORY_NICKNAME_MAX_LENGTH`)로 제한

요청:

## event / admin

이번 단계에서는 변경 없음.
