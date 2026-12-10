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

- [x] 제출 검증 순수 함수: 본문 비어 있음(`STORY_CONTENT_EMPTY`), 500자 초과(`STORY_CONTENT_TOO_LONG`), 닉네임 20자 제한
  - `story.domain.ts`의 `validateStorySubmission`. 본문·닉네임은 trim 후 길이 검사(UTF-16 단위, 클라이언트 maxlength와 동일). 빈 닉네임은 `null`
  - 닉네임 초과·형식 오류(clientRequestId 누락, 타입 불일치)는 전용 코드가 없어 `VALIDATION_FAILED`
- [x] MongoDB 연결(`MongooseModule.forRootAsync`, `MONGO_URI`)과 Story 스키마
  - 연결은 `StoryModule` imports에 둠. `lazyConnection: true`라 DB 없이 모듈 compile 가능
  - 종료 시 연결 중이면 시도를 중단(`beforeApplicationShutdown`). 안 하면 Mongo가 없을 때 close가 최대 30초 대기
- [x] `clientRequestId` 멱등 저장 (Mongo unique index, 중복 시 저장된 결과 + `duplicate: true`)
  - 조회 → 없으면 enqueue → insert. 동시 제출로 E11000이 나면 enqueue를 롤백(LREM)하고 승자 문서를 `duplicate: true`로 반환
  - 중복 응답의 `frequency`·`queuePosition`은 최초 제출 시 저장된 값
- [x] 주파수별 대기열 서비스 (Redis)
  - `StoryQueueService`, Redis list `story:queue:<freq 소수 1자리>` (RPUSH, 위치 = 반환된 길이)
- [x] 결과 `{ storyId, frequency, queuePosition, duplicate }` 및 신규일 때만 `story:submitted` 페이로드 반환
- [x] 단위 테스트 (검증 순수 함수) + 서비스 테스트(Mongo model·Redis mock)

요청:

- (gateway) `StoryService.submit`은 검증 실패는 `ok: false` ack로 반환하고, Mongo/Redis 장애는 throw한다. gateway에서 throw를 `INTERNAL` ack로 바꿔 주세요.
- (gateway) 사연이 큐에서 빠지는 송출 단계(LPOP `story:queue:<freq>`)는 이번 범위에 없음. 송출을 만들 때 큐 소비 API를 story 모듈 공개 API로 추가할 예정.
- (추후 infra) event/admin도 Mongo를 쓰게 되면 `MongooseModule.forRootAsync`를 `src/infra/mongo`로 옮겨야 한다(루트 연결은 전역 하나여야 함).

## gateway

담당: `apps/server/src/gateway/` — `AppGateway` (`handleTune`, `handleSubmit`, `handleDisconnect`)

- [ ] Socket.IO `radio:tune` 핸들러, `WsAck` 응답
- [ ] Socket.IO `story:submit` 핸들러, `WsAck` 응답
- [ ] room 입장·퇴장 (tune 시 이전 room 퇴장 → 새 room 입장, 끊김 포함)
- [ ] `radio:listeners` 방송 (이전 room과 새 room 둘 다)
- [ ] `story:submitted` 방송
- [ ] 사연 제출 시 주파수는 서버 세션의 현재 주파수 사용, 없으면 `STORY_NOT_TUNED`

요청:

## client

담당: `apps/client/src/`

- [ ] store: 소켓 연결, ack·room 이벤트를 상태로 반영
- [ ] renderer: store 상태만 구독 (소켓 직접 사용 금지)
- [ ] 입력 길이를 contracts 상수(`STORY_CONTENT_MAX_LENGTH`, `STORY_NICKNAME_MAX_LENGTH`)로 제한

요청:

## event / admin

이번 단계에서는 변경 없음.
