# PLAN — MVP 병렬 작업 (radio / story / gateway / client)

> **규칙: 각 세션은 자기 섹션만 수정한다.** 체크 표시와 하위 항목 추가는 자기 섹션 안에서만 한다.
> 다른 섹션이나 `packages/contracts`, `app.module.ts`, `src/infra/` 변경이 필요하면 직접 고치지 말고 자기 섹션의 "요청" 항목에 적는다.
> 모듈 간 import는 상대 모듈의 `index.ts`(공개 API)만 쓴다. 계약(DTO·WS 이벤트)은 `@frequency/contracts`에만 정의한다.

공통 토대(main에 이미 있음): 서비스 시그니처 뼈대, `src/infra/redis`의 전역 `REDIS_CLIENT`(ioredis, lazyConnect), Jest(`pnpm test`).

## radio

담당: `apps/server/src/radio/` — `RadioService` (`tune`, `getFrequency`, `leave`, `getListeners`)

- [x] 주파수 정규화 순수 함수 (`Math.round(f * 10) / 10`)
- [x] 범위 검증 순수 함수 (`FREQUENCY_MIN`~`FREQUENCY_MAX`, 범위 밖이면 `RADIO_FREQUENCY_OUT_OF_RANGE`)
  - 정규화한 뒤 범위를 검사한다 (87.46 → 87.5 허용).
  - 숫자가 아니거나 NaN/Infinity면 `VALIDATION_FAILED` (`CommonErrorCode`).
- [x] Redis: 소켓별 현재 주파수 저장·조회·삭제
- [x] Redis: 주파수별 청취자 Set (tune 시 이전 Set에서 빼고 새 Set에 추가, leave 시 제거)
  - tune/leave는 Lua 스크립트(`radio.scripts.ts`)로 세션 키와 Set 소속을 한 번에 바꾼다.
- [x] 청취자 수 변화 시 `radio:listeners`용 `{ frequency, count }` 계산 (`getListeners` = `SCARD`)
- [x] `tune`이 `{ ack, previousFrequency }` 반환
  - 같은 주파수로 다시 tune하면 `previousFrequency`는 `null` (떠난 room이 없음).
  - 검증 실패 시 Redis를 건드리지 않고 `previousFrequency: null`.
- [x] 단위 테스트 (순수 함수 `radio.domain.spec.ts`, 서비스는 Redis mock `radio.service.spec.ts`)

Redis 키 규칙 (radio 모듈 소유, 생성은 `radio.domain.ts`의 함수로만):

| 키                            | 타입   | 값                                    | 생성/삭제                             |
| ----------------------------- | ------ | ------------------------------------- | ------------------------------------- |
| `radio:socket:<socketId>`     | String | 현재 주파수, 소수 한 자리 (`"108.0"`) | tune 시 SET, leave 시 DEL             |
| `radio:listeners:<frequency>` | Set    | 해당 주파수를 듣는 socketId           | tune 시 SADD/이전 SREM, leave 시 SREM |

- `<frequency>`는 정규화 후 `toFixed(1)` (`108` → `108.0`)이라 같은 주파수는 항상 같은 키.
- 이전 주파수의 Set 키는 Lua 안에서 접두사로 조립한다. 단일 Redis 전제이며, Cluster로 가면 해시 태그 등 재설계 필요.
- TTL 없음. 서버가 비정상 종료하면 키가 남는다 (아래 제안 참고).

요청: 없음 (서비스 시그니처·contracts·app.module.ts·infra 변경 불필요)

제안 (MVP 범위 밖, 구현 안 함):

- 서버 재시작/크래시 시 남은 `radio:*` 키 정리. 멀티 인스턴스로 가면 인스턴스별 소켓 목록으로 정리하는 방식 검토.
- 실제 Redis를 띄운 통합 테스트로 Lua 스크립트 검증 (현재 단위 테스트는 호출 인자만 확인).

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

## 후속 작업

gateway 병합 리뷰와 E2E 확인(2026-12-10)에서 나온 항목을 2차 병렬로 나눈다. MVP 범위 안에서 처리한다.

> 문서 맨 위 규칙이 여기에도 적용된다: 각 세션은 아래 자기 하위 섹션만 수정하고, 그 밖의 변경이 필요하면 자기 하위 섹션의 '요청:'에 적는다.

### main (완료)

- [x] contracts 보강: `formatFrequency`, `STORY_CLIENT_REQUEST_ID_MAX_LENGTH`, nickname 정책 주석
  - gateway `frequencyRoom`, radio `frequencyToKeyPart`, story 대기열 키가 각자 `toFixed(1)`을 쓰고 있어서, 주파수 문자열 표기를 contracts 한 곳으로 모았다.
- [x] `enableShutdownHooks`: `main.ts`에서 켜서 종료 시 Redis/Mongo 연결을 정리하고 소켓 정리가 돌게 한다.
  - Nest 기본 동작대로 훅 실행 후 같은 시그널을 다시 보내므로, 프로세스는 exit code가 아니라 SIGTERM 시그널로 끝난다.

요청: 없음

### radio

- [ ] `formatFrequency` 적용 (`frequencyToKeyPart`의 `toFixed(1)` 대체)
- [ ] 기동 시 남은 `radio:*` 키 정리 (TTL 대신, 단일 인스턴스 전제)
  - `radio:socket:*`, `radio:listeners:*`에 TTL이 없어 서버가 비정상 종료되면 끊긴 소켓이 청취자 수에 남는다.
  - 멀티 인스턴스로 가면 인스턴스별 소켓 목록으로 정리하는 방식을 다시 검토한다.

요청:

### story

- [ ] `formatFrequency` 적용 (대기열 키 `story:queue:<freq>`의 `toFixed(1)` 대체)
- [ ] `clientRequestId` 최대 길이 검증
  - 지금은 빈 문자열만 거절한다. contracts의 `STORY_CLIENT_REQUEST_ID_MAX_LENGTH`로 story 검증에서 확인한다.
- [ ] `nickname: null` 거절
  - story 도메인은 `null`을 닉네임 없음으로 받지만 gateway 타입 가드는 `VALIDATION_FAILED`로 거절한다. 계약(`nickname?: string`)에 맞춰 거절로 통일하고, 클라이언트는 빈 닉네임이면 필드를 생략한다.
- [ ] 송출용 `takeNext` (Mongo에 없는 id는 건너뛰기)
  - story는 Redis 대기열에 먼저 넣고 Mongo에 저장한다. 그 사이 프로세스가 죽으면 문서 없는 storyId가 대기열에 남는다. 송출 시 Mongo에 없는 id는 건너뛰고 대기열에서 제거한다.

요청:

### gateway

- [x] `formatFrequency` 적용 (`frequencyRoom`의 `toFixed(1)` 대체)
  - room 이름 형식(`freq:97.3`, `freq:100.0`)은 그대로다.
- [x] 소켓별 직렬화 (tune / submit / disconnect)
  - 한 소켓이 `radio:tune`을 연속으로 보내 응답 전에 겹치면 room 이동 순서가 꼬일 수 있다.
  - `gateway/socket-task-queue.ts`의 `SocketTaskQueue`: socketId마다 Promise 체인을 두어 같은 소켓의 작업은 도착 순서대로 하나씩 실행하고, 다른 소켓끼리는 병렬로 둔다. 앞 작업이 throw해도 다음 작업은 실행된다.
  - disconnect도 같은 큐로 처리해서, tune이 진행 중일 때 들어온 끊김의 `radio.leave`는 tune이 끝난 뒤에 실행된다. 그래서 끊긴 소켓이 Redis 청취자 Set에 유령으로 남지 않는다. (socket.io 4.8은 끊긴 소켓의 `join`을 noop으로 바꾸므로 room 쪽에는 유령이 생기지 않는다.)
  - 큐가 비면 Map 항목을 지운다. disconnect는 항상 소켓의 마지막 작업이므로 소켓이 끊긴 뒤 항목이 남지 않는다.
  - payload 형태 검증(`VALIDATION_FAILED`)은 상태를 바꾸지 않으므로 큐에 넣지 않고 바로 응답한다.
- [x] tune 이후 단계 실패 처리
  - `radio.tune`이 Redis를 바꾼 뒤 room 이동·방송이 실패하면 ack는 `INTERNAL`인데 Redis에는 새 주파수가 남는다. 직렬화와 함께 보상 처리를 검토한다.
  - 상태 변경(이전 room 퇴장 → 새 room 입장)과 알림(`radio:listeners` 방송)으로 나눴다. 방송 실패는 경고 로그만 남기고 ack는 ok다. 방송은 room별로 따로 시도한다.
  - room 이동이 실패하면 `radio.leave`로 Redis 세션을 지우고 `freq:*` room에서 모두 나간 뒤 `INTERNAL`을 돌려준다. Redis와 room 모두 "주파수 없음"이 되므로 클라이언트는 다시 tune해야 하고, 그 사이 `story:submit`은 `STORY_NOT_TUNED`로 거절된다. 그다음 영향받은 주파수의 청취자 수를 best-effort로 방송한다.
  - `radio.tune(이전 주파수)`로 되돌리는 방식은 쓰지 않았다. radio가 처음 tune과 같은 주파수 재tune을 둘 다 `previousFrequency: null`로 돌려주므로 되돌릴 대상을 알 수 없고, 되돌리려면 room 이동을 한 번 더 해야 하는데 그것도 실패할 수 있다.
  - 보상의 `radio.leave`마저 실패하면 로그를 남긴다. Redis에 남은 세션은 disconnect 때 `radio.leave`로 정리된다.
- [x] 단위 테스트: 큐(`socket-task-queue.spec.ts`), gateway의 직렬화·방송 실패·보상(`app.gateway.spec.ts`)

요청:

- (radio) gateway는 `RadioService`가 지금 계약을 지킨다고 가정한다. `tune`은 `{ ack, previousFrequency }`를 돌려주고(검증 실패는 `ok:false`, 인프라 장애는 throw), `leave`는 멱등이며 떠난 주파수나 `null`을 돌려준다. 바뀌면 알려 주세요. 보상과 disconnect 정리가 `leave`에 의존한다.
- (story) `StoryService.submit`의 실패 방식(검증은 `ok:false`, 장애는 throw)을 유지해 주세요. gateway는 throw를 `INTERNAL`로 바꾼다.
- (main) 위쪽 `## gateway` 섹션의 room 규칙 문구(`toFixed(1)`)와 "알려진 한계"(tune 겹침)는 이제 맞지 않는다. 이 하위 섹션 밖이라 수정하지 않았으니 병합할 때 정리해 주세요.
