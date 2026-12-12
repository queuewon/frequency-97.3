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

- `<frequency>`는 정규화 후 contracts의 `formatFrequency` (`108` → `108.0`)라 같은 주파수는 항상 같은 키. TUNE Lua가 저장하는 세션 값도 같은 함수로 만든다.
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
- `gateway/rooms.ts`의 `frequencyRoom(f)`(contracts의 `formatFrequency`)만 써서 만든다. 정수 주파수도 `.0`을 붙이고 부동소수 오차(`97.30000000000001`)도 같은 이름이 된다.
- room은 gateway 내부 구현이다. 클라이언트는 room 이름을 보내거나 받지 않으므로 contracts에 넣지 않는다.

동작 메모:

- tune: `radio.tune` 성공 시 이전 room 퇴장 → 이전 room에 `radio:listeners` → 새 room 입장 → 새 room에 `radio:listeners`(본인도 수신). 같은 주파수 재tune이면 퇴장하지 않는다. 실패 ack이면 room을 건드리지 않는다.
- 끊김: Socket.IO가 room에서 자동으로 빼므로 `radio.leave` 후 남은 청취자에게 `radio:listeners`만 보낸다.
- payload 형태가 계약 타입과 다르면 gateway가 `VALIDATION_FAILED`로 거절한다(범위·길이 같은 도메인 규칙은 radio/story 책임). 서비스 예외는 로그 후 `INTERNAL` ack.
- tune 겹침: 한 소켓이 `radio:tune`을 연속으로 보내 응답 전에 겹치면 room 이동 순서가 꼬일 수 있던 한계는 후속 작업에서 소켓별 직렬화(`SocketTaskQueue`)로 해결했다. 아래 후속 작업의 gateway 하위 섹션 참고.

요청: 없음 (서비스 시그니처·contracts·app.module·infra 변경 불필요)

## 6단계 클라이언트

담당: `apps/client/` (이번 단계 한정). 서버, contracts, 다른 앱은 수정하지 않는다. 필요하면 아래 `요청:`에 적는다.

### 확정 설계

- 구조: `src/store/`(상태·소켓. DOM과 `window` 사용 금지 → Node에서 테스트하고, 나중에 Electron/Canvas 렌더러에서도 재사용), `src/ui/`(DOM 렌더러. store 상태만 구독하고 store 명령만 호출, 소켓 직접 사용 금지), `src/audio/`(소리), `src/main.ts`(배선만).
- 상태 전이는 순수 함수 `reduce(state, action)`로 한다. 소켓 이벤트·ack·타이머는 action으로 바꿔 dispatch한다.
- 이벤트 수용 규칙: 서버는 tune ack보다 먼저 그 소켓에 `radio:listeners`와 (송출 중이면) `broadcast:onAir`를 보낸다. 그래서 "확정 주파수"만 믿으면 이 이벤트를 버리게 된다. tune 대기 중에는 마지막으로 요청한 주파수, 아니면 확정 주파수와 같은 frequency의 이벤트만 반영하고(`formatFrequency`로 비교) 나머지는 버린다.
- tune을 시작하면 즉시 이전 주파수의 onAir, 청취자 수, 대기열 길이를 비운다(주파수를 바꾸면 이전 주파수의 `broadcast:ended`는 오지 않는다).
- tune 결과: 요청마다 순번을 붙이고 마지막 요청의 ack만 반영한다.
  - ok: 확정 주파수 = ack의 frequency.
  - `INTERNAL`: 서버가 "주파수 없음"으로 되돌렸으므로 확정 주파수 null + "다시 맞추기" 표시.
  - 그 밖의 에러(범위 밖 등): 서버는 이전 주파수에 그대로 있으므로 마지막 확정 주파수로 다시 tune해서 서버와 맞춘다(onAir도 다시 받는다).
- 다이얼: 화면 값(dial)과 서버 확정 값을 분리한다. 다이얼 값은 `FREQUENCY_MIN`~`FREQUENCY_MAX`로 clamp하고 `FREQUENCY_STEP` 단위로 움직인다. 조작이 200ms 멈추면 tune한다(debounce). tune마다 서버가 Redis·room·listeners 방송을 하므로 드래그 중 매 칸 tune하면 낭비다.
- 재접속: Socket.IO 자동 재접속 뒤에는 소켓 id가 바뀌어 서버가 이 클라이언트의 주파수를 모른다. connect 때 마지막 확정(또는 요청) 주파수가 있으면 다시 tune한다. 끊기면 onAir·청취자 수·대기열 길이를 비우고 제출을 막는다.
- 사연 제출: `clientRequestId = crypto.randomUUID()`. 실패(`INTERNAL`, 5초 timeout)한 제출을 다시 보낼 때는 같은 id를 써서 서버 멱등 처리를 받는다. 성공하면 입력을 비우고 다음 제출용 새 id를 만든다. 닉네임은 trim 후 비면 필드를 생략한다(null 금지). 길이는 `STORY_CONTENT_MAX_LENGTH`, `STORY_NICKNAME_MAX_LENGTH`로 막고 남은 글자 수를 표시한다. 확정 주파수가 없거나 끊겼으면 제출 버튼을 비활성화한다.
- 송출 표시: 남은 시간 = `startedAt + durationMs − now`, 0~`durationMs`로 clamp한다(클라이언트와 서버 시계가 다르면 어긋날 수 있다는 한계를 주석에 적는다). 시각 계산은 렌더러가 now로 하고 store 상태에는 now를 넣지 않는다. 본문은 경과 비율만큼 타자 효과로 보여 줘서 중간 입장자도 같은 위치에서 본다. `broadcast:ended`는 storyId가 지금 onAir와 같을 때만 비운다. 닉네임 null은 '익명'.
- 소리: 브라우저 자동재생 정책 때문에 첫 클릭("전원 ON") 전에는 AudioContext를 시작할 수 없다. `VoicePlayer` 인터페이스(송출 시작: voiceId, 시작 오프셋, 남은 길이 / 정지 / 주파수 사이 잡음 켜고 끄기)를 두고, 지금은 음성 파일이 없으니 Web Audio로 voiceId(0~`BROADCAST_VOICE_COUNT`-1)마다 다른 음색을 합성한다. 나중에 `public/voices/voice-<n>.mp3` 구현으로 바꿔도 인터페이스는 그대로다.
- 화면: 픽셀 느낌은 CSS만으로(외부 폰트·이미지·CDN 없음). 연결 상태, 다이얼(◀ ▶ 0.1 단위, 키보드 ← →, 슬라이더), 확정 주파수(`formatFrequency`), 청취자 수, 대기열 길이, ON AIR 패널(닉네임, 본문, 남은 시간 막대), 사연 입력, 최근 접수 알림(`story:submitted` 최근 3개, 본문 없음). 프레임워크 없이 바닐라 TS.

### store

- [x] `ClientState`, `Action` 타입과 `reduce` 순수 함수
- [x] `createStore`: `getState` / `subscribe`(해제 함수 반환) / 명령(`tune`, `submit`, `retrySubmit` 등)
- [x] 소켓 연결 계층: `Socket<ServerToClientEvents, ClientToServerEvents>`, `io()`는 같은 출처, `emitWithAck` + timeout 5초, 이벤트 → action
- [x] 테스트(Vitest): 이벤트 수용 규칙(ack 전 onAir 수용, 다른 주파수 이벤트 버림), 오래된 ack 무시, `INTERNAL`, 그 밖의 에러 시 재tune, tune 시 onAir 비움, ended storyId 일치, 재접속 시 재tune, 제출 재시도 시 같은 id, 닉네임 생략, debounce(가짜 타이머)

구현 메모:

- 파일: `state.ts`(타입·초기 상태), `reduce.ts`(순수 reducer, 수용 규칙), `selectors.ts`(`submitBlock`, `needsRetune`, `canRetrySubmit`), `store.ts`(`createStore`), `connection.ts`(store가 받는 작은 `RadioConnection` 인터페이스), `socket-connection.ts`(Socket.IO 구현), `broadcast-time.ts`(now를 인자로 받는 남은 시간·타자 위치 계산), `testing/`(가짜 연결·fixture).
- `wantedFrequency`: 마지막으로 요청한 주파수. 끊김·tune 실패로 확정(`tunedFrequency`)이 null이 돼도 남아서 재접속 재tune과 "다시 맞추기"의 대상이 된다. 한 번도 tune을 요청하지 않았으면(전원 ON 전) 연결·재연결 때 tune하지 않는다. 그 밖의 에러로 확정 주파수에 재tune할 때는 그 값으로 바뀐다.
- 끊긴 동안 요청한 tune은 보내지 않고 `wantedFrequency`에만 남긴다(Socket.IO가 버퍼링했다가 재접속 재tune과 겹쳐 보내는 것 방지). 끊기면 진행 중 tune의 ack는 무시한다.
- 시간·id 주입: `createStore({ connection, timers?, createId? })`. 기본값은 전역 `setTimeout`, `crypto.randomUUID`.
- 실패한 제출 뒤 입력을 고치면 새 id를 쓴다(예전 id가 서버에 들어갔다면 고친 내용 대신 예전 사연이 멱등 반환되므로). 그대로면 같은 id.

서버 코드와 대조한 점 (규칙은 그대로, 근거만 기록):

- `INTERNAL`은 gateway에서 두 경로로 나온다. `radio.tune`의 Redis 예외(서버는 **이전 주파수·room 그대로**)와 room 이동 실패(untune → 주파수 없음). 클라이언트는 둘을 구분할 수 없다. "확정 null + 다시 맞추기"는 두 경우 모두 안전하다(이벤트는 버리고 제출은 막는다).
- tune timeout(5초 안에 ack 없음)은 서버 상태를 알 수 없으므로 `INTERNAL`과 같게 처리한다.
- tune 대기 중에는 제출도 막는다. 서버는 소켓별로 직렬화하므로 새 주파수로 들어가지만, 화면의 확정 주파수와 다를 수 있다.
- tune 직후에는 대기열 길이를 알 수 없다(ack·`radio:listeners`에 없음). `story:submitted`/`broadcast:onAir`/`broadcast:ended`가 올 때까지 `—`로 표시한다.

### ui / audio

- [x] 렌더러: 상태 → DOM, 바뀐 부분만 갱신(매번 innerHTML 전체 교체 금지: 입력 중인 텍스트·포커스가 날아감)
- [x] 다이얼, ON AIR 패널(남은 시간·타자 효과는 `requestAnimationFrame`), 제출 폼, 접수 알림
- [x] `VoicePlayer`(Web Audio 합성), "전원 ON" 전에는 소리 없음
- [x] `main.ts` 배선

구현 메모:

- 컴포넌트는 `update(state, previous)`에서 상태 조각의 참조가 바뀐 경우에만 DOM을 건드린다. 입력창은 store draft와 값이 다를 때만(제출 성공 후 비울 때) 덮어쓴다. 접수 알림(최대 3개, 입력 없음)만 목록을 통째로 다시 만든다.
- 전원 ON 클릭에서 `store.tuneNow()`(기본 97.3)와 `AudioContext` 시작을 함께 한다. 전원 ON 전에는 tune도 소리도 없다.
- 잡음은 끊김, tune 대기, 확정 없음, 다이얼이 확정 주파수에서 벗어났을 때 켠다.
- 합성 음성은 offset을 의미 있게 쓸 수 없다(반복 패턴). 파일 기반 구현은 `offsetMs`로 seek하면 된다.

요청:

- (radio/gateway, contracts) tune 직후 그 소켓이 현재 대기열 길이를 알 수 있게 해 주세요. 예: tune ack의 `RadioTuneResult`나 `radio:listeners`에 `queueLength` 추가. 지금은 다음 story/broadcast 이벤트까지 대기열이 `—`로 보인다. 계약 변경이므로 제안만 한다.

## 7단계 이상 현상

이상 현상(`event:anomaly` / `event:rumor`)을 event(서버)와 client 두 worktree로 나눠 병렬로 만든다. 계약은 `packages/contracts/src/event.ts`.

> **규칙: 각 세션은 아래 자기 하위 섹션만 수정한다.** 체크 표시와 하위 항목 추가도 자기 하위 섹션 안에서만 한다.
> 범위 밖 파일의 변경이 필요하면 직접 고치지 말고 자기 하위 섹션의 '요청:'에 적는다.
> **이번 단계에 한해 gateway의 이상 현상 연결(`gateway/app.gateway.ts`, `app.gateway.spec.ts`)은 event 하위 섹션이 소유한다.**
> **8단계(관리자)와 겹치지 않기:** 7단계가 병합될 때까지 `app.gateway.ts`와 `apps/client/src/store`는 7단계 소유다. 관리자 화면은 이상 현상 이력을 `EventService.listRecent`로 읽는다(event 내부 파일 import 금지).

확정 설계:

- 판정은 서버만 한다. 규칙(조건 → 결과)은 서버 코드의 표(`event.rules.ts`)로 관리하고, 클라이언트에는 결과(`AnomalyPayload`)만 보낸다.
- 규칙 5개(표 순서 = 우선순위, 시간은 KST 기준):
  1. `witching-hour`: 03:00~03:59에 청취자 1명 이상인 주파수 → SILENCE, 길이 12초, 쿨다운 3600초
  2. `reversed-broadcast`: 사연이 송출 중이고 그 storyId의 해시 % 5 === 0(다섯 사연 중 하나 꼴, storyId로 결정되므로 테스트 가능) → REVERSED, 길이 10초, 쿨다운 300초. message는 섞여 들어갈 문장, storyId는 송출 중 사연
  3. `ghost-listener`: 청취자가 정확히 1명인 상태로 60초 이상 머문 주파수 → GHOST_LISTENER, 길이 15초, 쿨다운 600초. message는 가짜 접수 알림에 쓸 문장
  4. `cursed-104.4`: 104.4에 청취자 1명 이상 → WHISPER, 길이 9초, 쿨다운 90초
  5. `crowd`: 아무 주파수나 청취자 3명 이상 → STATIC, 길이 6초, 쿨다운 180초
- 길이, 쿨다운, ghost-listener의 60초에는 환경변수 `EVENT_TIME_SCALE`(기본 1)을 곱한다(통합 확인 때 줄이려고, `BROADCAST_DURATION_SCALE`과 같은 방식).
- 판정 시점:
  - (a) 그 주파수의 청취자 수가 바뀔 때. gateway가 `radio:listeners`를 방송한 직후 `notifyListeners`로 알려 준다.
  - (b) `EVENT_TICK_MS`(기본 30000)마다 도는 tick이 청취자가 있는 주파수들을 다시 판정한다(시간·머문 시간·송출 상태 조건용).
  - 주파수별 청취자 수와 "1명이 된 시각"은 (a)로 받은 값으로 메모리에 들고 있는다. **단일 인스턴스 전제**이고 radio 모듈은 건드리지 않는다. 재기동 후에는 재접속한 소켓들의 tune으로 다시 채워진다.
  - 송출 상태는 `BroadcastService.getCurrent`(공개 API)로 읽는다. event가 broadcast에 의존하고 그 반대는 없다.
- 전체 알림(`event:rumor`):
  - 이상 현상이 발화하면 전체 쿨다운 `event:rumor:cooldown`(SET NX PX 60초×scale)을 잡은 경우에만 접속한 모든 소켓에 보낸다. 여러 주파수에서 동시에 터져도 알림이 쏟아지지 않게 하려는 것이다.
  - frequencyHint는 발생 주파수의 숫자 하나를 ▒로 가린 문자열이다(가릴 자리는 주파수로 결정해 같은 주파수는 늘 같은 자리). message는 서버 문장 목록에서 고르고, durationMs는 5초×scale.
  - 클라이언트는 지직거리는 글리치로 몇 초간 띄운다. 조건·종류는 숨긴다.
- 중복 방지: Redis Lua 한 번으로 원자적으로 판단한다.
  - `event:active:<freq>`(진행 중 이상 현상 JSON, PX=길이)가 있으면 아무것도 안 한다(주파수마다 한 번에 하나).
  - 없으면 `event:cooldown:<freq>:<ruleId>`를 SET NX PX=쿨다운. 실패하면 다음 규칙으로 간다. 성공하면 active를 SET한다.
  - 키는 Redis에 있으므로 재기동해도 쿨다운과 진행 중 이상 현상이 남는다. 재접속 폭주가 이상 현상을 다시 터뜨리지 않고, 재기동 직후 tune한 소켓도 진행 중인 것을 받는다.
  - `event:*` 키는 radio 기동 정리 대상이 아니다.
- 전달은 at-most-once로 충분하다. 발화하면 구독자(gateway)에게 알려 room에 방송하고, 그다음 Mongo에 이력을 남긴다. Mongo 실패는 경고 로그만 남긴다. 이상 현상은 이미 일어났고, 이력이 빠지는 쪽이 이상 현상이 막히는 것보다 낫다. 사연(at-least-once)과 다른 이유는 잃었을 때의 비용이 다르기 때문이다.

main이 깐 공통 토대 (2026-12-11):

- Mongo 연결을 story 모듈에서 `apps/server/src/infra/mongo/`(`MongoModule`)로 옮겼다. `forRootAsync`(lazyConnection, error 로그)와 `beforeApplicationShutdown`(연결 중이면 abort)을 그대로 옮겼고 동작은 같다. 정적 모듈이라 story·event가 둘 다 import해도 연결은 하나다. `@Global`이 아니므로 Mongo를 쓰는 모듈은 `MongoModule`을 직접 import한다. `StoryModule`에는 `forFeature`만 남았다.
- `apps/server/src/event/` 뼈대:
  - `event.rules.ts`: `AnomalyRule` 타입, 규칙 5개(`ANOMALY_RULES`), 문장 목록(`WHISPER_LINES`, `REVERSED_LINES`, `GHOST_LISTENER_LINES`, `RUMOR_LINES`), `RUMOR_DURATION_MS`, `RUMOR_COOLDOWN_MS`. 실제 값으로 채운 데이터다.
  - `event.domain.ts`: `matchRules`, `isWithinKstHours`, `isReversalTarget`, `pickLine`, `maskFrequency`, `activeKey`, `cooldownKey`, `parseTimeScale` 시그니처(몸통 `not implemented`), `RUMOR_COOLDOWN_KEY` 상수, `MatchContext` 타입.
  - `event.schema.ts`: `anomalies` 컬렉션(`anomalyId` unique, `startedAt` 내림차순 인덱스).
  - `event.service.ts`: `EventService`(`notifyListeners`, `getActive`, `subscribe`, `listRecent`, 몸통 `not implemented`)와 `AnomalyListener`. 두 라이프사이클 훅(`onModuleInit`, `onModuleDestroy`)은 Nest가 자동으로 부르므로 빈 몸통 + TODO다.
  - `event.module.ts`: MongoModule, `forFeature(Anomaly)`, BroadcastModule import. `index.ts`가 공개 API(`EventModule`, `EventService`, `AnomalyListener`).
- `AppModule`과 `GatewayModule`이 `EventModule`을 import한다. `AppGateway`에는 아직 주입하지 않았다. `app.module.spec.ts`가 `EventService` 연결을 확인한다.
- `.env.example`에 `EVENT_TICK_MS=30000`, `EVENT_TIME_SCALE=1`을 추가했다.

### event (서버)

담당: `apps/server/src/event/`, 이번 단계에 한해 `gateway/app.gateway.ts`의 이상 현상 연결(관련 spec 포함). contracts와 다른 서버 모듈은 수정하지 않는다.

- [x] 순수 함수 구현과 테스트(`event.domain.spec.ts`)
  - `isWithinKstHours`: KST 경계 02:59 / 03:00 / 03:59 / 04:00, UTC 자정 넘김. `getTime() + 9h`의 `getUTCHours`로 계산해 서버 TZ와 무관
  - `matchRules`: 주파수 조건, minListeners, 혼자 머문 시간 경계(정확히 60초면 맞음, scale 반영), 뒤집기 대상, 표 순서
  - `isReversalTarget`, `pickLine`(같은 id → 같은 문장): FNV-1a 32bit 해시(broadcast `pickVoiceId`와 같은 방식, event 안에 따로 둠)
  - `maskFrequency`: 숫자 하나만 가리고 점은 유지
    - 공개 범위(87.5~108.0, 0.1 단위)에서 가린 자리에 0~9를 넣어 나오는 유효 주파수가 2개 이상인 자리만 가린다(`maskCandidates`, 예: `▒7.3`·`108.▒`처럼 하나로 복원되는 자리는 안 가림). 일의 자리는 206개 주파수 모두에서 후보라 후보가 없는 경우는 없다(전 범위 테스트로 확인).
    - 가릴 자리는 rumorId가 아니라 `formatFrequency` 문자열 해시로 고른다. 같은 주파수의 rumor는 늘 같은 자리를 가려서 여러 개를 겹쳐도 정확한 주파수가 복원되지 않는다(97.3 → `9▒.3`).
  - `activeKey` / `cooldownKey`는 `formatFrequency` 사용, `parseTimeScale`은 `BROADCAST_DURATION_SCALE`과 같은 규칙
  - 추가: `scaleMs(base, scale)` = `max(1, round(base × scale))` (PX와 durationMs는 양의 정수)
- [x] Lua 스크립트(`event.scripts.ts`의 `FIRE_ANOMALY_SCRIPT`): active 있으면 `'busy'`, 쿨다운 SET NX 실패면 `'cooldown'`, 성공하면 active SET 후 `'fired'`
- [x] 서비스 판정 흐름: 맞는 규칙을 표 순서대로 시도한다. busy면 중단하고, cooldown이면 다음 규칙으로 간다. 발화하면 구독자에게 `onAnomaly` → 전체 쿨다운을 잡았으면 `onRumor` → Mongo 기록 순서로 처리한다. Mongo 실패는 경고 한 줄만 남긴다.
  - payload는 시도마다 만들어 Lua에 넘긴다(anomalyId = `randomUUID`, message = `pickLine(lines, anomalyId)`). rumor의 message는 rumorId로, frequencyHint는 주파수로 고른다.
  - Redis/getCurrent 실패도 경고 한 줄이고 판정만 건너뛴다. `notifyListeners`는 throw하지 않고, 내부 판정 Promise는 reject하지 않는다.
- [x] 주파수별 청취자 수와 1명이 된 시각 기록(1명이 아니게 되면 초기화, 0이면 목록에서 뺌). 1→1로 다시 알려 오면 시각을 유지한다.
- [x] 송출 상태는 `BroadcastService.getCurrent`로 읽는다
- [x] tick: setInterval + unref, `onModuleDestroy`에서 정리, 겹친 tick 무시. 시계와 tick 주기를 주입할 수 있게
  - 주입: `EventServiceOptions { now, tickMs, timeScale }`(`@Optional() @Inject(EVENT_SERVICE_OPTIONS)`, provider는 등록하지 않아 운영에서는 환경변수 기본값)
- [x] 판정 시점 (c) 추가 (사용자 결정, 2026-12-11): 확정 설계의 (a)·(b) 다음에, 사연이 송출을 시작할 때(`BroadcastService.subscribe`의 `onAir`) 그 주파수를 판정한다. 송출은 8~45초인데 tick이 30초라 `reversed-broadcast`가 거의 터지지 않았기 때문이다. 청취자 수를 아는(추적 중인) 주파수만 판정한다. 판정은 Redis를 기다린 뒤 알리므로 room에는 항상 `broadcast:onAir` 다음에 `event:anomaly`가 간다. broadcast 모듈 코드는 그대로다.
- [x] `getActive`, `subscribe`, `listRecent` 구현
- [x] gateway 연결
  - `radio:listeners` 방송 직후 `notifyListeners`(방송한 frequency·count 그대로): `broadcastListeners` 한 곳에 넣어 tune한 새 주파수와 떠난 주파수, disconnect, untune 모두 지난다. 방송이 실패하면 알리지 않는다.
  - tune 성공 후 `getActive`가 있으면 그 소켓에만 `event:anomaly`. 순서: radio:listeners → broadcast:onAir → event:anomaly → ack
  - `subscribe`: `onAnomaly`는 room 방송, `onRumor`는 `server.emit`으로 전체 방송. `onModuleDestroy`에서 해제
  - 모두 best effort라 tune ack에는 영향 없음
- [x] 단위 테스트: Redis mock(Lua 의미를 동기 실행으로 흉내 낸 가짜 eval), Mongo model mock, 가짜 타이머
  - 한 주파수 동시 판정 → 하나만 발화하는 것은 가짜 eval 수준까지만 확인했다. 실제 Lua 원자성·TTL은 병합 후 통합 확인에서 본다.

요청: 없음

### client (이상 현상 수신)

담당: `apps/client/src/` 안(store, ui, audio). 서버와 contracts는 수정하지 않는다.

- [x] store: 진행 중 이상 현상 상태
  - 수용 규칙은 `broadcast:onAir`와 같다: tune 대기 중이면 요청 주파수, 아니면 확정 주파수와 `formatFrequency`가 같을 때만 받는다
  - anomalyId 중복 무시, tune 시작·끊김 시 비움
  - 끝 계산은 렌더러가 `startedAt + durationMs`와 now로 한다(store에 now 없음, `broadcastProgress`처럼 순수 선택자)
- [x] store: `event:rumor`는 주파수와 무관하게 받는다. rumorId 중복 무시, tune해도 안 지움, 끊기면 비움
- [x] 선택자: REVERSED는 지금 onAir의 storyId와 같을 때만 효과. GHOST_LISTENER는 표시용 청취자 수 = 실제 + 1(실제 상태는 안 바꿈)
- [x] ui
  - 이상 현상 패널: 종류 한국어 이름, 문장 타자 효과, 남은 시간
  - REVERSED: ON AIR 본문을 거꾸로 + 섞인 문장
  - GHOST_LISTENER: 청취자 수 +1 깜빡임과 가짜 접수 알림
  - 전체 알림: 화면 위 지직거리는 글리치 띠(frequencyHint + message, 몇 초)
- [x] audio: STATIC(잡음 크게), SILENCE(음성·잡음 모두 음소거), WHISPER(낮은 웅얼거림), REVERSED(음성 흔들림), 전체 알림(짧은 지직 소리). 끝나면 원래대로
- [x] 비주얼 디자인은 맨 마지막 단계라 기능만, 기존 스타일 수준으로
- [x] store 테스트(Vitest)
- [ ] 서버 event 모듈과 병합 후 브라우저 통합 확인

구현 메모:

- 상태: `anomaly`(이 주파수의 마지막 이상 현상, 끝나도 남겨 두고 진행 여부는 선택자로 판단), `rumor`(마지막 전체 알림 하나). `anomaly`는 `CLEARED_STATION`에 들어가 tune 시작·끊김·`STORY_NOT_TUNED`에서 비고, 확정이 null이 되는 tune `INTERNAL`·timeout에서도 비운다. `rumor`는 끊길 때만 비운다.
- `reduceServerEvent`는 rumor(frequency 없음)를 수용 규칙 앞에서 따로 처리한다(연결 중일 때만). anomaly는 기존 `acceptsFrequency`를 그대로 통과한 것만 받는다. 같은 id면 상태 참조를 그대로 돌려줘서 구독자가 불리지 않는다.
- 순수 선택자 `store/anomaly-time.ts`: `anomalyProgress`, `activeAnomaly`, `rumorVisible`, `displayedListenerCount`, `reversedOnAir`. 경과 계산은 `broadcast-time.ts`의 `timeWindow`를 `broadcastProgress`와 공유한다. 끝 경계: `now === startedAt + durationMs`부터 끝난 것으로 본다. 서버 시계가 앞서 startedAt이 미래면 경과 0으로 clamp하고 진행 중으로 본다(시계 차 한계는 송출과 같다).
- 역송출 문자열: 본문을 코드포인트 단위로 뒤집고 가운데에 `…message…`를 끼운다. 타자 위치는 송출과 같은 비율.
- audio: 순수 함수 `anomalySound(state, now)`가 효과를 고르고(REVERSED는 대상 사연이 송출 중일 때만), `connectAudio`가 적용한 뒤 이상 현상 끝 시각에 타이머로 한 번 더 sync해서 원래대로 돌린다. SILENCE는 음성을 멈추지 않고 voice bus gain만 0으로 내리므로 끝나면 송출 소리가 그대로 이어진다. 전체 알림 지직 소리는 destination으로 바로 가서 SILENCE 중에도 들린다. rumorId마다 한 번, 보이는 동안에만. 전원 ON 전에는 sync가 돌지 않아 소리가 없다.
- ui: `Component.tick?(state, now)`를 추가했다. 앱이 rAF 하나로, 이상 현상이 진행 중이거나 (전원 ON 뒤) 전체 알림이 보이는 동안만 tick을 부르고, `anomaly`·`rumor`가 바뀌면 즉시 한 번 다시 돈다. tick은 바뀐 값만 쓴다. 화면 전체 효과는 `.radio[data-anomaly]`(STATIC 흔들림, SILENCE 어둡게, WHISPER 약한 흐림, REVERSED 색조, GHOST 없음).

요청: 없음

### 통합 확인 결과 (2026-12-11)

5단계와 같은 환경에서 확인했다. 실제 서버(PORT 3999), Redis db15, Mongo `frequency_itest`, `BROADCAST_DURATION_SCALE=0.05`이고 여기에 `EVENT_TIME_SCALE=0.1`, `EVENT_TICK_MS=500`을 더했다. 스크립트는 `scripts/itest/event.ts`(11~20)이고 `run.ts`가 등록한다.

scale 0.1에서 실제 값은 WHISPER 900ms / 쿨다운 9s, crowd 600ms / 18s, ghost 6s, reversed 쿨다운 30s, rumor 쿨다운 6s다. 서버는 이상 현상이 발생할 때 로그를 남기지 않는다. 그래서 근거는 클라이언트 수신, Redis PTTL, Mongo `anomalies` 문서이고, 서버 로그는 경고·에러 유무를 보는 데 썼다.

| #   | 항목                        | 결과 | 근거(측정값)                                                                                                                                                                                                                                                                   |
| --- | --------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 11  | 저주 주파수 104.4           | 통과 | WHISPER가 tune 4ms 뒤에 왔다. message는 `WHISPER_LINES` 안에 있고 payload에 `ruleId` 키가 없다. 88.1의 C는 받은 것이 없다. 문서 1개(`cursed-104.4`, listenerCount 1, rumorSent true)                                                                                           |
| 12  | 동시 tune 50개(99.1)        | 통과 | 50개 소켓 모두 고유 anomalyId 1개(STATIC). 그대로 센 수는 50개 모두 2번(계약상 허용). 문서 1개(listenerCount 50), crowd 쿨다운 PTTL 17982(기대 18000)                                                                                                                          |
| 13  | 중간 입장                   | 통과 | D는 발생 3ms 뒤에 tune했고 event:anomaly(seq 2658)가 ack(seq 2659)보다 먼저 왔다. anomalyId와 startedAt이 같다. 끝난 뒤 다시 tune하면 받지 않는다(active 키 없음)                                                                                                              |
| 14  | 쿨다운                      | 통과 | 1.4s 뒤(PTTL 7582) 다시 들어오면 없음. 쿨다운은 발생 9005ms 뒤에 끝났고, 그 뒤 들어오면 새 anomalyId. 문서 2개                                                                                                                                                                 |
| 15  | tick 재발생                 | 통과 | 99.1에 3명이 그대로 머무는 동안 쿨다운 만료 18ms 뒤에 새 STATIC이 왔다(첫 발생과 18018ms 차이)                                                                                                                                                                                 |
| 16  | 재기동(scale 0.1)           | 통과 | 재기동에 0.47s밖에 안 걸려 active(600ms)가 86ms 남아 있었다. 다시 tune한 5개 소켓 모두 원래 anomalyId를 받았고 새 이상 현상은 없다(쿨다운 PTTL 17494 유지). 문서 1개                                                                                                           |
| 16b | 재기동(scale 1, WHISPER 9s) | 통과 | kill -9 → 재기동 396ms. 발생 442ms 뒤 다시 tune한 두 소켓이 같은 anomalyId·startedAt을 ack보다 먼저 받았다. 새 이상 현상 없음, 문서 1개                                                                                                                                        |
| 17  | Mongo 정지                  | 통과 | tune 6ms 뒤 anomaly가 오고 ack는 7ms(이상 현상이 막히지 않음). `anomaly history write … failed: MongoServerSelectionError …` 경고는 **tune 30.4초 뒤** 스택 없이 한 줄로 찍혔다. 복구 후 다음 이상 현상은 47ms 안에 기록됐다. 정지 중 이상 현상은 기록되지 않았다(재시도 없음) |
| 18  | 전체 알림                   | 통과 | C(88.1)와 E(tune 안 함)가 rumor를 1번씩 받았다. hint는 `10▒.4`, payload에 frequency·kind 없음. 1.0s 뒤 99.1 crowd에는 rumor가 없다(전체 쿨다운 PTTL 5597). rumorSent는 whisper true, crowd false                                                                               |
| 19  | 없는 청취자                 | 통과 | 91.1에 혼자 머물자 6498ms 뒤 GHOST_LISTENER(message 있음)가 왔다. `radio:listeners`는 count 1만 왔다. 92.1에서는 B가 3s에 들어와 7s에 나갔는데 7s까지 안 터졌고, B가 나가고 6176ms 뒤에 터졌다(혼자 시각 다시 시작)                                                            |
| 20  | 역송출                      | 통과 | 사연 30개 중 대상은 7·10·17·20·27·30번이고 첫 대상은 7번째다. REVERSED는 7·27번 송출 중에만 왔다(storyId 일치, onAir 다음). 10·17·20·30번은 쿨다운(30s) 안이라 안 터졌다. 대상이 아닌 사연 송출 중에는 아무 이상 현상도 없다                                                   |
| 21  | 회귀 1~10                   | 통과 | 이벤트 env를 넣은 상태로 65/66 통과. 8번 '실패 로그 2회 이상'만 기본 관찰 창 40s에서 1회라 FAIL이었다. `OBS_MS=75000`으로 다시 돌리면 2회, 간격 35007ms로 5단계와 같다                                                                                                         |

witching-hour(KST 03시)는 실제 시각을 바꿀 수 없어 단위 테스트(`event.domain.spec.ts`)로만 확인했다. 개발용 Redis db0의 `event:*` 키는 0개이고 Mongo `frequency` DB에는 손대지 않았다. 17번과 8번이 끝난 뒤 mongo 컨테이너는 healthy로 돌아왔다.

예상과 다른 점:

- 같은 이상 현상이 한 소켓에 2번 간다. 12번에서는 50개 소켓 **모두** 같은 anomalyId를 2번 받았고, 11번의 A도 2번 받았다. tune 처리에서 room join → `radio:listeners` 방송 → `notifyListeners`(판정 시작) → `getActive` 순서로 돌기 때문에, 판정이 `getActive`보다 먼저 끝나면 room 방송과 tune 재전송을 둘 다 받는다. 계약(`AnomalyEvent.Anomaly` 주석)과 클라이언트의 anomalyId 중복 무시가 전제한 동작이다.
- 16번(scale 0.1)에서 active가 재기동 전에 끝날 것으로 예상했지만, 로컬 재기동이 0.4s라 active가 86ms 남아 있었다. 그래서 0.1에서도 같은 anomalyId가 이어지는 것까지 확인됐다.
- 첫 실행에서는 발생 후 6~7ms 만에 kill -9를 해서 Mongo 이력이 남지 않았다(16·16b 모두 문서 0개). at-most-once 설계대로다. 판정용 실행은 이력이 기록된 뒤(약 30ms) kill했다.
- 17번 경고는 Mongoose 버퍼(10s)가 아니라 드라이버 `serverSelectionTimeoutMS`(30s) 뒤에 찍혔다(5단계와 같은 원인). 그 30초 동안 이상 현상 전달은 막히지 않았다. `BroadcastService`의 `completeAir` 실패와 달리 스택이 없는 한 줄이다.
- 20번: scale 0.1(쿨다운 30s)에서도 대상 6개 중 4개가 쿨다운 때문에 안 터졌다. 실제 값(300s)에서는 한 주파수에서 5분에 한 번이 최대다.
- 1~10 회귀 중 혼자 머무는 소켓이 있는 항목(7번, 8번 등)에서는 ghost-listener가 터진다. 8번에서는 그 이력 쓰기 경고가 함께 찍혔다. 기존 판정에는 영향이 없었다.

### 후속(9단계 후보)

- 발생 로그: 이상 현상이 발생해도 서버 로그에 아무것도 남지 않는다. 운영에서 "왜 터졌나/안 터졌나"를 볼 수 없으므로, 발생 시 info 한 줄(frequency, ruleId, anomalyId, rumorSent)을 검토한다. 관리자 화면 이력만으로 충분한지 8단계와 맞춰 정한다.
- 중복 전송 줄이기(선택): tune한 소켓이 room 방송과 `getActive` 재전송을 둘 다 받는 경우가 흔하다(12번에서 100%). 계약상 문제는 없지만 트래픽이 두 배가 된다. 예를 들어 `getActive` 결과의 startedAt이 join 이후면 재전송을 건너뛰는 방식을 검토할 수 있다.
- 이력 유실: Mongo 장애 중 발생한 이상 현상과, 발생 직후 크래시된 이상 현상의 이력은 재시도 없이 사라진다(17·16 첫 실행). 관리자 화면에 완전한 이력이 필요해지면 재시도나 Redis 버퍼를 검토한다.
- Mongo 서버 선택 타임아웃 30초: 5단계 후속 항목과 같은 원인이다. 이력 경고도 30초 늦게 드러난다.
- reversed-broadcast 쿨다운(300s)과 대상 비율(1/5)이 겹쳐서, 대상 사연 대부분이 실제로는 뒤집히지 않는다. 기획 의도에 맞는지 확인한다.
- witching-hour 통합 확인 수단이 없다(시각 주입은 `EventServiceOptions.now`뿐이고 환경변수로 노출되지 않음). 필요하면 테스트 전용 시계 오프셋을 검토하되, 운영 env에 노출하지 않는 방식이어야 한다.
- itest 하네스: 8번 기본 관찰 창(`OBS_MS` 40000)으로는 '실패 로그 2회 이상'을 볼 수 없다(두 번째 실패가 약 65초). 기본값을 75000으로 올린다.

## 8단계 관리자

운영자가 서버 안의 상태(청취자, 대기열, 송출, 이상 현상 판정 상태, 이력)를 한 화면에서 본다. admin(서버)과 admin-ui(관리자 페이지) 두 worktree로 나눠 병렬로 만든다. 계약은 `packages/contracts/src/admin.ts`(`AdminSnapshot`, REST).

> **규칙: 각 세션은 아래 자기 하위 섹션만 수정한다.** 체크 표시와 하위 항목 추가도 자기 하위 섹션 안에서만 한다.
> 범위 밖 파일의 변경이 필요하면 직접 고치지 말고 자기 하위 섹션의 '요청:'에 적는다.
> **8단계 동안 `apps/server/src/gateway/app.gateway.ts`와 `apps/client/src/store`는 아무도 수정하지 않는다.**
> tune 때 최근 접수 목록·`queueLength`를 받는 계약(6단계 요청)은 9단계(재접속·상태 동기화)에서 다룬다.

확정 설계:

- 전달: REST 스냅샷 + 2초 폴링. 관리자 페이지가 `GET /api/admin/snapshot`을 부르고 서버는 매번 전체 상태를 모아 `AdminSnapshot`으로 돌려준다.
  - push가 아닌 이유: 응답 하나가 늘 전체 상태라 놓친 변화를 맞출 필요가 없고(요청 하나를 놓쳐도 다음 요청이 고친다), gateway와 각 모듈의 흐름에 훅을 심지 않아도 된다.
  - 대가: 최대 2초 지연, 요청마다 Redis SCAN. 관리자 한두 명 규모에서는 괜찮다. 기기·청취자가 수백 단위가 되면 push + 증분을 다시 검토한다.
- 모듈 경계: admin은 Redis 키나 Mongo 컬렉션을 직접 읽지 않고, 각 모듈의 읽기 전용 공개 메서드만 부른다(각 모듈 `index.ts`로만 import). 키 모양을 아는 곳을 하나로 두기 위해서다.

  | 모듈      | 공개 메서드                              | 읽는 곳                                                                                                               |
  | --------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
  | radio     | `RadioService.listListeners()`           | SCAN `radio:listeners:*` + SCARD                                                                                      |
  | story     | `StoryService.listQueueLengths()`        | SCAN `story:queue:*` + LLEN                                                                                           |
  | broadcast | `BroadcastService.listCurrent()`         | 메모리                                                                                                                |
  | event     | `EventService.inspect()`                 | SCAN `event:active:*`(GET), `event:cooldown:*`(PTTL), `event:rumor:cooldown` PTTL, 메모리(tracked, tickMs, timeScale) |
  | event     | `EventService.listRecent(limit)` (7단계) | Mongo `anomalies`                                                                                                     |

  키를 주파수로 되돌리는 파싱 함수는 키 함수 왕복으로 검증한다(story `frequencyFromOnAirKey`와 같은 방식). `radio.domain.frequencyFromListenersKey`, `story.domain.frequencyFromQueueKey`, `event.domain.frequencyFromActiveKey`·`parseCooldownKey`(ruleId에 점이 있음: `cursed-104.4`).

- 보호: `x-admin-token` 헤더를 환경변수 `ADMIN_TOKEN`과 `timingSafeEqual`로 비교한다(길이가 다르면 바로 거부). `ADMIN_TOKEN`이 없거나 빈 문자열이면 관리자 API 전체가 404(기본이 안전한 쪽), 헤더가 없거나 틀리면 401. 관리자 응답에는 ruleId·쿨다운·혼자 머문 시간이 있어 청취자에게 새면 미스터리가 깨진다. 이 서버는 .env를 자동으로 읽지 않으므로 개발 때는 `ADMIN_TOKEN=dev-admin pnpm dev`.
- 부분 실패: 이력(Mongo)은 1500ms 타임아웃으로 끊고, 실패하면 `history { ok: false, error }`만 실패로 두고 나머지는 200으로 정상. Redis 실패는 503. 모니터링 화면이 장애 때 같이 죽으면 의미가 없다.
- 남은 시간(`remainingMs`)은 서버가 자기 시계로 계산한다. 페이지는 "응답을 받은 시각 + remainingMs"에서 줄여 표시한다(브라우저와 서버 시계 차이와 무관, 네트워크 지연만큼만 오차).
- 관리자 페이지는 `apps/client` 안의 두 번째 페이지(`admin.html`, 코드는 `src/admin/`). 라디오 store와 소켓은 쓰지 않는다. REST 경로가 `/api/admin`이라 Vite 프록시는 `/api`만 추가했다(`/admin`으로 하면 `/admin.html` 페이지까지 서버로 프록시됨).

main이 깐 공통 토대 (2026-12-11):

- 계약 `packages/contracts/src/admin.ts`: 상수(`ADMIN_API_PREFIX`, `ADMIN_SNAPSHOT_PATH`, `ADMIN_TOKEN_HEADER`, `ADMIN_HISTORY_LIMIT_DEFAULT` 20, `ADMIN_HISTORY_LIMIT_MAX` 100), `AdminSnapshot`과 하위 타입, 상태 코드 의미(404/401/503) 주석.
- 서버: 위 표의 공개 메서드 4개와 키 파싱 함수 시그니처(몸통 `not implemented`), `apps/server/src/admin/` 뼈대(`admin.module`, `admin.service`(`snapshot`), `admin.domain`(`buildSnapshot`, `clampHistoryLimit`, `isTokenValid`), `admin.guard`(`AdminTokenGuard`), `admin.controller`(`GET api/admin/snapshot`), `admin.options`(`AdminOptions`: token·now·historyTimeoutMs 주입, `ADMIN_HISTORY_TIMEOUT_MS` 1500)). `AppModule`이 `AdminModule`을 import한다. GatewayModule은 그대로.
- `.env.example`에 `ADMIN_TOKEN=`.
- 클라이언트: `vite.config.ts`에 `/api` 프록시와 진입점 두 개(`index.html`, `admin.html`), `admin.html`, `src/admin/main.ts` 뼈대.

### admin (서버)

담당: `apps/server/src/admin/` 전체, 그리고 이번 단계에 한해 radio/story/broadcast/event에 위 읽기 전용 공개 메서드와 그 키 파싱 함수·테스트를 구현하는 것만. 기존 동작은 바꾸지 않고 기존 테스트는 그대로 통과해야 한다. `app.gateway.ts`, contracts, `apps/client`, 의존성은 수정하지 않는다.

- [x] 공개 메서드 4개 구현과 테스트: Redis mock, SCAN 커서가 여러 번 도는 경우, 왕복 검증으로 이상한 키 무시, PTTL -2/-1 처리, 정렬
  - SCAN은 모두 `MATCH <패턴> COUNT 500`으로 커서가 `'0'`이 될 때까지 돌고, 같은 키가 두 번 나와도 한 번만 센다. `KEYS`는 쓰지 않는다.
  - 키 파싱(`frequencyFromListenersKey`, `frequencyFromQueueKey`, `frequencyFromActiveKey`, `parseCooldownKey`)은 키 함수로 다시 만들어 같은 키일 때만 인정한다. `97.30`, `97`, 다른 접두사는 버린다. `parseCooldownKey`는 접두사 뒤 첫 `:`에서 나누므로 `cursed-104.4`처럼 점이 있는 ruleId도 된다.
  - `listListeners`: SCARD 0(SCAN과 SCARD 사이에 비워진 Set)은 뺀다. `listQueueLengths`: SCAN은 `StoryQueueService.scanQueueKeys`(기존 `scanInFlightKeys`와 같은 SCAN 헬퍼 공유), LLEN 0은 뺀다. 둘 다 주파수 오름차순.
  - `listCurrent`: 메모리의 `onAir` 상태만(claiming/completing/retrying은 제외), 주파수 오름차순. `getCurrent`와 같은 객체.
  - `inspect`: active는 GET 값이 없으면(그 사이 만료) 조용히, JSON이 깨졌거나 `AnomalyPayload` 모양이 아니거나 `startedAt`을 읽을 수 없으면 경고 후 뺀다. `remainingMs = startedAt + durationMs - this.now()`, 0 아래로 안 감. cooldown은 PTTL -2면 조용히 빼고 -1이면 경고 후 뺀다. 정렬은 remainingMs 오름차순(같으면 주파수, ruleId). rumor PTTL이 -2면 `null`, -1이면 경고하고 `null`. alone은 tracked에서 count가 정확히 1인 것만, 주파수 오름차순. `ghostAloneThresholdMs`는 ghost-listener 규칙의 `aloneForMs × timeScale`(matchRules와 같이 반올림 없음).
  - 테스트: 서버 313개 → 375개(이 단계), 기존 테스트 그대로 통과.
- [x] `admin.domain` 순수 함수와 테스트: 주파수 합치기(청취자만/대기열만/송출만/이상 현상만 있는 주파수), totals, remainingMs가 0 아래로 안 감, historyLimit 자르기, 토큰 disabled/invalid/ok, 길이 다른 토큰
  - 행은 `formatFrequency` 키로 합치고 `frequency`는 그 문자열을 숫자로 되돌린 값이다. 청취자 0, 대기열 0인 항목은 행을 만들지 않는다. totals는 합친 행에서 계산한다.
  - `clampHistoryLimit`: 문자열·숫자만 받는다. 정수가 아니거나 0 이하이거나 쿼리가 반복돼 배열이면 기본값 20, 100 초과는 100.
  - `isTokenValid`: UTF-8 바이트 길이를 먼저 비교한 뒤 `timingSafeEqual`.
- [x] `AdminService`: Redis 쪽은 Promise.all, `listRecent`는 1500ms 타임아웃 → TIMEOUT, Mongo 에러 → MONGO_UNAVAILABLE, Redis 쪽 실패는 throw
  - 이력 읽기는 Redis 읽기와 동시에 시작한다. 결과를 `then(ok, err)`로 바꿔 두므로 타임아웃 뒤에 온 거부나 Redis 실패로 버려진 이력 읽기도 unhandled rejection이 되지 않는다. 타이머는 끝나면 clear한다. 경고 로그는 타임아웃 또는 에러 한 줄(에러 메시지의 첫 줄만).
  - `generatedAt`과 onAir `remainingMs`는 `AdminOptions.now`(기본 실제 시계), active anomaly의 `remainingMs`는 `EventService`의 시계로 계산한다. 운영에서는 둘 다 실제 시계다.
- [x] 가드와 컨트롤러: 404/401/200/503, 응답에 토큰이나 다른 env가 새지 않음
  - 가드는 기대 토큰을 생성 시 한 번 읽는다(`AdminOptions.token`이 있으면 그 값, `''`도 그대로 → 404). 헤더가 배열(반복)이면 invalid.
  - 응답 본문은 Nest 기본값만: 401 `{ statusCode: 401, message: 'Unauthorized' }`, 404 `{ statusCode: 404, message: 'Not Found' }`, 503 `{ statusCode: 503, message: 'Service Unavailable' }`. 에러 메시지와 토큰은 본문에 넣지 않고, 503 원인은 서버 로그 경고 한 줄로만 남긴다.
- [x] Nest 테스트 앱으로 라우트까지 확인(supertest 대신 `app.getHttpServer()`/`listen(0)` + Node fetch)
  - `admin.controller.spec.ts`: 실제 `AdminService` + mock 모듈 서비스로 `127.0.0.1:0`에 띄워 404/401/200/503, 응답 JSON 키가 계약 타입과 같은지, historyLimit 자르기, Mongo 실패 시 200 + history 실패를 확인한다. 서버 테스트 436개.
- 실제 Redis/Mongo 확인은 병합 후 따로 한다.

요청:

- (contracts) `ADMIN_HISTORY_LIMIT_*` 주석은 "범위 밖 값은 [1, MAX]로 자른다"인데, 확정 설계와 `admin.domain` 주석·구현은 "0 이하·정수 아님 → 기본값 20, MAX 초과 → MAX"다. 계약은 바꾸지 않았다. 주석을 구현에 맞춰 주세요.
- (infra, 9단계 후보) Redis가 꺼져 있으면 ioredis가 명령을 재시도하는 동안(PLAN radio 기록상 약 1분) `inspect` 등이 끝나지 않아 503이 늦게 나온다. 관리자 페이지는 응답이 와야 다음 요청을 예약하므로 그동안 갱신이 멈춘 것처럼 보인다. 필요하면 admin의 Redis 읽기에도 이력처럼 타임아웃을 두거나 Redis 클라이언트에 `commandTimeout`을 검토한다.
- (event) `event:rumor:cooldown`의 PTTL이 -1(만료 없음)이면 실제로는 rumor를 보낼 수 없는데 계약상 `null`(보낼 수 있음)로 나간다. 경고 로그로만 알린다. 생길 수 없는 상태라 계약은 그대로 두었다.

### admin-ui (관리자 페이지)

담당: `apps/client/src/admin/` 안(`admin.html` 본문 조정은 허용). `src/store`, `src/ui`, `src/audio`, `vite.config.ts`, 서버, contracts는 수정하지 않는다. `src/ui/messages.ts` 같은 기존 파일의 상수는 import해서 읽기만 한다.

- [x] `api.ts`: fetch 래퍼(토큰 헤더, 결과를 ok / disabled(404) / unauthorized(401) / unavailable(503) / network로 나눔, fetch 주입 가능)
  - `fetchSnapshot(token, { fetch, now, historyLimit })` → `{ kind: 'ok', snapshot, receivedAt }` 등. `receivedAt`은 fetch가 응답을 돌려준 직후의 브라우저 시각. 그 밖의 상태 코드, JSON 파싱 실패, 최소 모양 검사(`generatedAt`·`totals`·`frequencies`·`events`·`history`) 실패는 `network`(reason 포함).
- [x] `poller.ts`: setTimeout 사슬로 2초마다(응답이 오면 다음 예약이라 느린 요청이 겹치지 않음), stop 가능, 실패해도 계속, 타이머·fetch 주입
  - `createPoller({ load, onResult, intervalMs, timers })`. unauthorized·disabled면 멈추고 `onResult(result, { consecutiveFailures, stopped: true })`. stop()은 두 번 불러도 안전하고 진행 중이던 응답은 버린다(세대 번호). load가 throw하면 network로 취급.
- [x] `view-model.ts`(순수): 스냅샷 + 받은 시각 + now → 화면 행. 남은 시간은 `receivedAt + remainingMs - now`(0 아래로 안 감), 시각은 KST, 종류 한국어 이름, 혼자 머문 시간이 `ghostAloneThresholdMs`를 넘었는지, "마지막 갱신 n초 전", 연속 실패 시 stale
  - `buildAdminView(snapshot, receivedAt, now, consecutiveFailures)`. 시각은 `Intl.DateTimeFormat`(`Asia/Seoul`)으로 `MM-DD HH:mm:ss`라 머신 TZ와 무관. 종류 이름은 `ui/messages.ts`의 `ANOMALY_NAME`(모르는 kind는 원문), 카운트다운은 `formatRemaining`. 쿨다운·rumor 쿨다운이 0이 되면 "준비됨", 진행 중 이상 현상이 0이 되면 줄 긋기(다음 스냅샷에서 서버가 뺌). 혼자 머문 시간은 `aloneForMs + (now - receivedAt)`, 기준 이상이면 "다음 판정에서 발화 가능". 송출 중 사연은 앞 30자 + `…`. 연속 실패 2회 이상이면 stale.
- [x] `render.ts`(DOM), `main.ts`(배선: 토큰 입력 폼 → sessionStorage, 401이면 폼 다시, 404면 "서버에 ADMIN_TOKEN이 없음: ADMIN_TOKEN=dev-admin pnpm dev" 안내, 1초마다 남은 시간만 다시 그림), `admin.css`(기존 style.css 수준, 디자인은 맨 마지막 단계)
  - 노드는 한 번만 만들고 `setText`·class 토글·키 기반 행 재사용으로 바뀐 칸만 쓴다(`ui/dom.ts`의 `h`·`setText`·`setHidden` 재사용). sessionStorage 키는 `frequency.adminToken` 하나, "토큰 비우기" 버튼. 401이면 저장된 토큰을 지우고 "토큰이 틀림"과 폼, 404면 안내와 폼(토큰은 남김). 503·network는 마지막 데이터를 그대로 두고 상단 경고, 폴링 계속. 1초 `setInterval`은 마지막 스냅샷으로 view를 다시 계산해 그릴 뿐 요청하지 않는다. 스타일은 `ui/style.css`를 그대로 불러오고 `admin.css`에 표만 추가.
  - 빌드 확인: `dist/admin.html`이 생기고 admin 번들에는 socket.io가 없다.
- [x] 화면: 상단 요약(청취자 합, 활성 주파수, 대기 사연, 송출 중, 갱신 상태) / 주파수 표(주파수, 청취자, 대기열, 송출 중 사연 앞부분과 남은 시간, 진행 중 이상 현상) / 이상 현상 상태(진행 중 + 남은 시간, 쿨다운 표 카운트다운, 전체 알림 쿨다운, 혼자 머문 시간과 기준, tick 주기와 timeScale) / 이력 표(KST 시각, 주파수, 종류, ruleId, 청취자 수, rumor 여부, 문장, Mongo 실패면 "이력을 불러오지 못함(사유)")
  - 요약에 서버 시각(`generatedAt`, KST)도 함께 보인다. 실제 서버로 확인하는 것은 admin 병합 후.
- [x] 테스트(Vitest): 순수 함수·poller·api(가짜 fetch, 가짜 타이머), 계약 타입으로 만든 fixture
  - `api.spec.ts`, `poller.spec.ts`, `view-model.spec.ts`, fixture는 `src/admin/testing/fixtures.ts`. 클라이언트 테스트 118개(그중 admin 신규 46개). render·main은 DOM이라 테스트 대상이 아니다.

요청:

- (낮음, 9단계 이후) `ui/messages.ts`가 `import type { SubmitBlock } from '../store'`를 갖고 있어 관리자 페이지가 `ANOMALY_NAME`을 가져올 때 store 타입을 간접 참조한다(런타임 코드는 번들에 들어가지 않음). `ANOMALY_NAME`·`formatRemaining`을 store를 모르는 파일로 옮기면 경계가 더 깔끔하다.

### 통합 확인 결과 (2026-12-11)

7단계와 같은 환경(실제 서버 PORT 3999, Redis db15, Mongo `frequency_itest`, `BROADCAST_DURATION_SCALE=0.05`, `EVENT_TIME_SCALE=0.1`, `EVENT_TICK_MS=500`)에 `ADMIN_TOKEN=itest-admin`을 더했다(`lib.ts`가 모든 서버에 넣고 22번만 없이도 띄운다). 스크립트는 `scripts/itest/admin.ts`(22~31)이고 `run.ts`가 등록한다. HTTP는 Node fetch.

| #   | 항목           | 결과         | 근거(측정값)                                                                                                                                                                                                                              |
| --- | -------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 22  | 보호           | 통과         | 헤더 없음 401, 틀린 토큰 401, 맞는 토큰 200. `ADMIN_TOKEN` 없이 띄운 서버는 헤더가 있든 없든 404. 401·404 본문은 Nest 기본값(`{"message":"Unauthorized","statusCode":401}`)뿐이고 서버 로그에도 토큰 문자열이 없다                        |
| 23  | 빈 서버        | 통과         | 200(11ms), `frequencies []`, totals 모두 0, `history {ok:true, items:[]}`, events 비어 있고 `rumorCooldownMs null`, tickMs 500, timeScale 0.1                                                                                             |
| 24  | 청취자         | 통과         | 99.1(3), 88.1(1), tune 안 한 소켓은 안 셈(totals.listeners 4, activeFrequencies 2), 오름차순. 99.1 하나가 끊기고 150ms 뒤 스냅샷에서 2                                                                                                    |
| 25  | 대기열·송출    | 통과         | 사연 3개 → onAir remainingMs 2242/durationMs 2250, queueLength 2. 400ms 뒤 1832로 줄어듦. 모두 떠난 뒤 송출이 끝나면 95.1이 listeners 0, queueLength 2로 남아 표에 나온다                                                                 |
| 26  | 이상 현상 상태 | 통과         | active WHISPER remainingMs 883(Redis PTTL 879), 쿨다운 104.4/cursed-104.4 8984(PTTL 8979), rumorCooldownMs 5985(PTTL 5980). 500ms 뒤 쿨다운 8474. 끝난 뒤 active에서 사라지고, 7.5s 안에 cooldowns `[]`·rumor null                        |
| 27  | 혼자 머문 시간 | 통과         | 91.1 aloneForMs 322 → 1333, ghostAloneThresholdMs 6000, tickMs 500, timeScale 0.1. 두 번째 사람이 들어오면 alone에서 빠짐                                                                                                                 |
| 28  | 이력           | 통과         | items[0]이 Mongo 최신 문서와 같음(anomalyId, ruleId cursed-104.4, listenerCount 1, rumorSent true, startedAt). 가짜 문서 130개를 넣고 historyLimit 없음 20, 1 → 1, 0·-5·abc → 20, 1000 → 100. 최신순                                      |
| 29  | Mongo 정지     | 통과         | 4번 모두 200, 1505~1515ms, `history {ok:false, error:'TIMEOUT'}`, 나머지 정상(99.1 청취자 2). 경고 `history read timed out after 1500 ms` 한 줄씩. 복구 후 621ms 만에 ok:true                                                             |
| 30  | Redis 정지     | 통과(관찰)   | 503까지 **73.1초**(ioredis `maxRetriesPerRequest` 20회 재시도). 경고 `admin snapshot unavailable: Reached the max retries per request limit` 한 줄. 복구 후 5.0초 만에 200                                                                |
| 31  | 동시성         | 통과         | 소켓 30개가 주파수 6개를 211바퀴 도는 동안 스냅샷 20번 모두 200, 모든 스냅샷에서 totals와 frequencies 합(청취자·대기열·활성 주파수)이 일치. 최대 19ms, 평균 5ms. 멈춘 뒤 청취자 합 30                                                     |
| 32  | 회귀 1~21      | 통과(재실행) | 첫 실행 94 PASS / 6 FAIL. 8번은 7단계와 같은 관찰 창 문제(`OBS_MS=75000`로 다시 돌리면 2회, 간격 35008ms로 통과). 13·16b·17·18·20은 서버 기동 로그 2ms 뒤 첫 소켓 연결이 `websocket error`로 실패했고, 다섯 항목만 다시 돌리면 27/27 통과 |

개발용 Redis db0의 `event:*` 키는 0개이고 Mongo `frequency` DB에는 손대지 않았다. 29·30·8번 뒤 mongo·redis 컨테이너는 다시 띄웠다(healthy 확인).

예상과 다른 점:

- 22번 첫 실행에서 '헤더 없음'이 200으로 나왔다. 스크립트가 `snap(undefined)`로 기본 인자(맞는 토큰)를 보낸 **스크립트 판정 문제**였고, 헤더 없음을 `null`로 표시하도록 고친 뒤 401이다. 서버 문제 아님.
- 30번: Redis가 죽으면 503이 73초 뒤에 온다. 관리자 페이지는 응답을 받아야 다음 요청을 잡으므로 그동안 갱신이 멈춘 것처럼 보인다(admin 요청 2번과 같은 내용). **서버 동작 문제**(장애 감지 지연).
- 32번의 `websocket error`: 서버가 "successfully started"를 찍은 직후(2ms) 연결이 실패한 경우다. 다시 돌리면 통과하고 8단계 변경(REST 라우트)과 관련된 흔적은 없다. **스크립트 쪽 기동 경쟁**으로 보지만 원인은 확정하지 않았다.
- 31번: totals를 frequencies에서 계산하므로 한 스냅샷 안에서는 항상 맞는다. 다만 SCAN 사이 상태가 바뀌면 스냅샷이 "한 순간"의 값은 아니다(설계상 허용).

### 후속(9단계 후보)

- Redis 장애 감지: 스냅샷의 Redis 읽기에 짧은 타임아웃(예: 1~2초)을 두거나 ioredis `commandTimeout`·`maxRetriesPerRequest`를 검토한다. 지금은 503까지 73초.
- 503 원인 구분: 컨트롤러가 모든 예외를 503으로 바꾸므로 `buildSnapshot` 버그도 "Redis 불가"로 보인다. Redis 실패만 503, 그 밖은 500 + error 로그로 나누는 것을 검토한다.
- 계약 주석: `ADMIN_HISTORY_LIMIT_*` 주석은 "[1, MAX]로 자름"인데 실제는 "0 이하·정수 아님 → 기본값 20, MAX 초과 → MAX"다(admin 요청 1번). 계약 주석을 구현에 맞춘다.
- `clampHistoryLimit`이 `Number()` 기반이라 `0x10`·`1e1`도 정수로 받는다(결과는 항상 1~100이라 해는 없음).
- 경계 정리: `ui/messages.ts`(`SubmitBlock`), `ui/dom.ts`(`ClientState`)가 store 타입을 import해서 관리자 페이지가 store 타입을 간접 참조한다(타입뿐). 공용 상수·DOM 헬퍼를 store를 모르는 파일로 옮긴다.
- tune 때 최근 접수 목록·`queueLength` 계약(6단계 요청, 8단계에서 미룸).
- itest 하네스: 서버 기동 직후 첫 연결 실패(32번)를 줄이려면 `startServer`가 포트 응답(예: `/api/admin/snapshot` 또는 socket 연결)을 확인한 뒤 반환하게 한다. 8번 `OBS_MS` 기본값 75000도 7단계 후보 그대로.

## 10단계 Docker·마무리

목표: `docker compose up` 한 번으로 server·redis·mongo를 띄우고, 기동 때 Mongo가 없어도 서버가 나중에 스스로 붙게 한다. 그다음 리포를 처음 보는 사람을 위해 정리한다. 설계 이유는 `.handoff/10-notes.md`.

이번 단계에 한해 reconnect는 `src/infra/`와 `scripts/itest`를, docker는 루트 설정 파일(`docker-compose.yml`, `package.json` scripts, `.dockerignore`)과 `.claude/CLAUDE.md` 명령 표를 수정할 수 있다.

### 공유 약속

- `GET /api/health`, 인증 없음. 응답 JSON `{ "status": "ok" | "degraded", "redis": "up" | "down", "mongo": "up" | "down" }`. 둘 다 up이면 200 + status ok, 하나라도 down이면 503 + status degraded. 각 확인의 상한은 1.5초(둘을 동시에 확인하므로 응답은 2초 안). 본문에 에러 메시지·연결 문자열을 넣지 않는다.
- compose 서비스 이름은 `redis`, `mongo`, `server`. redis·mongo 이름은 itest·loadtest가 `docker compose stop/start`로 쓰므로 바꾸지 않는다.
- compose 안의 서버 연결 주소: `REDIS_URL=redis://redis:6379`, `MONGO_URI=mongodb://mongo:27017/frequency`.
- 컨테이너 서버와 `pnpm dev` 서버를 동시에 띄우지 않는다(포트 3000 충돌, 같은 Redis db0의 `radio:*`를 기동 정리가 서로 지움).

### reconnect (서버)

- [ ] MongoModule: 첫 연결이 실패하면 같은 Connection에 `openUri`를 백오프(1s, 2s, 4s, 최대 5s, 무한)로 다시 시도. 같은 Connection이라 forFeature 모델이 그대로 산다.
- [ ] 로그: 첫 실패 warn 한 줄("retrying"), 이어지는 재시도 실패는 생략, 성공 log 한 줄(시도 횟수). 실행 중 재연결(드라이버 몫)은 바꾸지 않는다.
- [ ] `bufferTimeoutMS` = `serverSelectionTimeoutMS`(같은 env, 기본 3000): 기다리는 동안의 연산도 클라이언트 ack 5초 전에 실패.
- [ ] 종료 시 예약된 재시도 타이머 해제, 진행 중 시도 abort(기존 beforeApplicationShutdown과 맞춤).
- [ ] `src/health` 모듈: `GET /api/health` (공유 약속대로).
- [ ] itest 42(기동 때 Mongo 꺼짐 → 나중에 켬), 43(`/api/health`).
- [ ] 단위 테스트, typecheck/lint/test 통과.

### docker

- [ ] `apps/server/Dockerfile`: 멀티 스테이지(install → contracts·server build → `pnpm deploy --prod` → slim runtime), 빌드 컨텍스트는 리포 루트, `USER node`, `NODE_ENV=production`, exec 형식 CMD.
- [ ] `.dockerignore`: node_modules, dist, .git, .env*(.env.example 포함 전부), .handoff, .claude, apps/client, apps/loadtest, scripts, coverage, 로그.
- [ ] `docker-compose.yml`에 server: build, ports 3000:3000, 환경변수(공유 약속 + `ADMIN_TOKEN=${ADMIN_TOKEN:-}`), depends_on redis·mongo service_healthy, healthcheck(node fetch `/api/health`), restart unless-stopped.
- [ ] 루트 scripts: `infra:up` = `docker compose up -d redis mongo`, `stack:up` = `docker compose up -d --build`, `stack:down`, `stack:logs`.
- [ ] `.claude/CLAUDE.md` 명령 표 갱신(infra:up과 stack:up의 차이, 동시 실행 금지).
- [ ] 이미지 빌드 성공, 크기 기록.

### quiet-logs

- [ ] broadcast: claim/completeAir 실패를 한 줄로(스택·TopologyDescription 제외), 연속 실패는 첫 번째만 error, 복구 시 한 줄.
- [ ] event: tick 판정 실패 warn을 tick 단위 한 줄("n개 주파수 판정 실패: 첫 오류")로, 연속 실패 tick은 생략, 복구 한 줄.
- [ ] 주석: `radio.cleanup.ts` `PURGE_TIMEOUT_MS` 주석, `infra/redis/redis.module.ts`의 테스트 파일 이름.
- [ ] 단위 테스트, typecheck/lint/test 통과.

### 통합 확인 / compose 확인

- [ ] 42, 43, 44(회귀 1~41)
- [ ] D1 compose 기동, D2 브라우저, D3 순서 깨고 띄우기, D4 서버 재시작, D5 이미지 점검, D6 볼륨 유지

### 마무리

- [ ] README.md
- [ ] GitHub Actions CI
- [ ] ws-load-test 스킬 리포 반영
- [ ] 9단계 '후속(10단계 후보)' 중 이번에 한 것 체크, 미룬 것(tune 경로 Redis 병렬화, retryStrategy 상한)은 이유와 함께 '후속(다음)'으로

## 9단계 장애·부하

목표: "죽였다 살려도 버티는가, 많이 붙어도 버티는가"를 숫자(실패 응답 시간, 복구 시간, 유실·중복 수, p95)로 확인한다. 순서는 토대 고치기(빨리 실패, 기동 대기, tune 상태 동기화) → 장애 시나리오 → 부하 테스트. 설계 이유는 `.handoff/09-notes.md`.

이번 단계에 한해 resilience는 `apps/server/src/infra/`와 `scripts/itest`를 수정할 수 있다.

공통 토대(main):

- 계약: `StoryEvent.Snapshot`(`story:snapshot`), `StorySnapshotPayload { frequency, queueLength, recent[] }`, `STORY_RECENT_LIMIT = 3`. 서버 → tune한 그 소켓에만, ack 전에, best effort.
- `queueLength` 의미(story:submitted와 같음): 대기열(`story:queue:<freq>`)에 남은 수. 제출 시 RPUSH 결과라 방금 넣은 사연을 포함하고, 송출 중인 사연(`story:onair:<freq>`로 옮겨진 것)은 세지 않는다.
- 서버 시그니처: `StoryService.getSnapshot(frequency)`(뼈대).

### resilience

- [x] Redis 빨리 실패(maxRetriesPerRequest 1, commandTimeout 2000, connectTimeout 2000, env REDIS_COMMAND_TIMEOUT_MS)
  - `infra/redis/redis.module.ts`의 `redisClientOptions`. lazyConnect·`attachRedisErrorLogging`·기본 retryStrategy(무한 재연결, 최대 5초+jitter)는 그대로다. env 값이 양의 정수가 아니면 기본값을 쓴다(`infra/env.ts`).
  - ioredis 6.1.1 소스로 확인한 의미: `maxRetriesPerRequest: 1`은 재연결 시도 2번마다 offline·대기 큐를 `MaxRetriesPerRequestError`로 비운다(연결 거부면 수백 ms 안). `commandTimeout`은 명령을 보낸 시점부터 재고 offline 큐에서 기다린 시간도 포함하며, 만료되면 일반 `Error('Command timed out')`로 reject한다. `connectTimeout`은 TCP 연결 한 번의 제한이다.
  - lazyConnect 흐름: 첫 명령이 `connect()`를 부르고 offline 큐(status `connecting`)에서 기다렸다가 ready 뒤 전송된다. 가짜 RESP 서버로 단위 테스트했다(`redis.options.spec.ts`). 거부된 포트는 `MaxRetriesPerRequestError`(2초 안), 응답 없는 서버는 `Command timed out`.
  - 대가: Redis가 2초 이상 느리면 정상 요청도 실패한다. 이 규모에선 오래 붙잡는 것보다 빨리 실패하는 편이 낫다(결정 1).
- [x] Mongo serverSelectionTimeoutMS 3000(env MONGO_SERVER_SELECTION_TIMEOUT_MS)
  - 드라이버 옵션까지 전달되는지는 닫힌 포트를 가리키는 `MongoModule` 컴파일로 확인했다(`mongo.module.spec.ts`, 실제 Mongo에 접속하지 않음).
- [ ] 빨리 실패해도 재시도 루프(송출 스케줄러, event tick, 고아 재시도)에 간격이 있고 로그가 폭주하지 않음
  - 확인은 끝났다(아래 표). 간격은 모두 있다. 로그 양 문제 2건은 해당 모듈 몫이라 '요청:'에 적었다. 그 처리 뒤 체크한다.
- [x] 관리자: Redis 실패만 503, 그 밖은 500 + error 로그
  - 구분은 `infra/redis`의 `isRedisUnavailableError`가 한다. `MaxRetriesPerRequestError`(클래스), 그리고 클래스가 없는 일반 `Error` 중 메시지가 `Command timed out`, `Connection is closed.`인 것만 장애로 본다. `ECONNREFUSED` 같은 연결 오류는 `error` 이벤트로만 나오고 명령은 이것으로 reject되지 않는다.
  - `ReplyError`(Redis가 오류로 답함, 예: WRONGTYPE)는 연결은 살아 있다는 뜻이라 500으로 둔다. 버그가 503에 묻히지 않게 하려는 것이다.
  - 실제 ioredis 클라이언트로 각 오류를 만들어 분류를 테스트하므로 ioredis를 올려 메시지가 바뀌면 테스트가 깨진다. 503·500 본문은 Nest 기본 `{ statusCode, message }`이고 내부 메시지를 넣지 않는다.
- [x] itest startServer가 실제 연결 확인 후 반환
  - 로그를 본 뒤 소켓을 100ms 간격으로 연결해 보고 `connect`를 받으면 반환한다. 시험 소켓은 매번 닫고 tune하지 않는다. 데드라인은 로그와 연결을 합쳐 15초다. 넘거나 서버가 먼저 죽으면 SIGKILL로 죽이고 종료를 기다린 뒤, 서버 로그 마지막 20줄과 함께 throw한다.
  - 실제 서버로는 돌리지 않았다(이번 worktree는 단위 테스트만). 같은 함수를 1초 늦게 listen하는 socket.io 서버에 돌려 보니 1082ms에 연결됐고, 서버 쪽 연결은 닫혀 있었다. 데드라인 실패도 확인했다.
- [x] itest 8번 OBS_MS 기본 75000

재시도 루프 점검 (Redis/Mongo 장애 중, 이번 변경 후):

| 루프                                | 간격                                                       | 장애 중 한 주기 (전 → 후)                                             | 장애 중 로그                                                     | 판정                                                       |
| ----------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------- |
| broadcast `claim` 실패 재시도       | 실패 뒤 고정 5초(`BROADCAST_RETRY_DELAY_MS`)               | Redis 약 78초 → 5~7초, Mongo 35초 → 5~8초 (주파수마다)                | 시도마다 `error` + 스택. Mongo는 TopologyDescription까지 수십 줄 | 간격 있음. 로그 양 약 10배 → 요청                          |
| broadcast `completeAir` 실패 재시도 | 같은 5초                                                   | 위와 같음                                                             | 위와 같음                                                        | 위와 같음                                                  |
| 고아 id `pending` 재시도            | 500ms, 고아 판정 10초 안에서만(최대 약 20번)               | 장애와 무관: `claimNext`가 성공해야 나온다. 장애면 throw → 위 경로    | 없음                                                             | 문제 없음                                                  |
| `claimNext` 안의 `for (;;)`         | 없음. 버리기에 성공할 때만 다음 머리로(대기열 길이로 유한) | 장애면 throw로 빠져나감                                               | 버린 id마다 warn 1줄                                             | 문제 없음                                                  |
| event tick                          | `setInterval(EVENT_TICK_MS)`(기본 30초), 겹치면 건너뜀     | 전: 73초 동안 걸려 tick이 대부분 건너뛰어짐. 후: tick마다 2초 안 실패 | 추적 주파수마다 tick마다 warn 1줄                                | 기본값은 괜찮음. itest(500ms)에선 주파수당 초당 2줄 → 요청 |
| event 판정(onAir, 청취자 수 변경)   | 루프 아님(이벤트마다 1번)                                  | —                                                                     | 건마다 warn 1줄                                                  | 문제 없음                                                  |
| radio 기동 정리                     | 1번, 재시도 없음                                           | 10초(자체 타임아웃) → 2초 안 실패, 기동 실패(exit 1)                  | 1건                                                              | 문제 없음(주석만 낡음 → 요청)                              |
| `story.recover`(broadcast 기동)     | 1번                                                        | 2~3초 안 실패, 로그 후 기동 계속                                      | 1건                                                              | 문제 없음                                                  |
| ioredis 재연결                      | 기본 retryStrategy, 최대 5초+jitter, 무한                  | —                                                                     | `attachRedisErrorLogging`: 장애당 1줄 + 복구 1줄                 | 문제 없음                                                  |

요청:

- (broadcast) `claim`/`completeAir` 실패 로그를 장애 구간에서 줄여 주세요. 지금은 시도마다 `logger.error(msg, err)`로 스택이 찍히고, 빨리 실패하게 되면서 주기가 약 78초/35초에서 5~8초(주파수마다)로 짧아졌다. 제안: 메시지 한 줄(`name: message` 첫 줄)만 남기고, 같은 주파수의 연속 실패는 첫 번째만 error, 이후는 생략하거나 debug, 성공하면 복구 한 줄. 재시도 간격 자체(5초)는 그대로 둬도 된다.
- (event) tick 판정 실패 warn을 장애 구간에서 줄여 주세요. 추적 주파수마다 tick마다 한 줄이라, 장애·부하 테스트 설정(`EVENT_TICK_MS=500`)에서 주파수 10개면 초당 20줄이다. 제안: tick 단위로 실패를 모아 "n개 주파수 판정 실패: 첫 오류" 한 줄, 연속 실패 중에는 생략.
- (radio) `radio.cleanup.ts`의 `PURGE_TIMEOUT_MS` 주석("ioredis retries ... about a minute")은 이제 맞지 않는다. Redis가 꺼져 있으면 정리는 2초 안에 `MaxRetriesPerRequestError`로 실패한다. 10초 타임아웃은 Redis가 느린 경우의 상한으로 남겨도 된다.
- (main, C2 전에 결정) **기동할 때 Mongo가 꺼져 있으면 복구되지 않는다.** 첫 연결이 serverSelectionTimeoutMS 뒤 실패하면 mongoose는 다시 연결하지 않고(readyState 0), 그 뒤 모든 Mongo 연산이 `bufferTimeoutMS`(기본 10초) 동안 버퍼에 있다가 "buffering timed out"으로 실패한다. 닫힌 포트로 확인했다(두 번 연속 10002ms). 5초 목표를 넘고, Mongo가 살아나도 서버를 재시작해야 한다. 실행 중에 Mongo가 꺼지는 경우(C2)는 이 문제가 없다(드라이버가 재연결, 연산은 3초에 `MongoServerSelectionError`). 후보: `onConnectionCreate`에서 첫 연결 실패 시 `openUri` 재시도, `bufferTimeoutMS`를 serverSelectionTimeoutMS 이하로. infra라 이 worktree에서도 고칠 수 있지만 지시 범위(옵션 하나)를 넘는 설계라 남긴다.
- (main, C1 관찰 포인트) `commandTimeout`으로 실패한 명령은 취소되지 않는다. 이미 Redis에 보낸 명령은 나중에 실행될 수 있고, offline 큐에 있던 명령도 다음 flush(재연결 시도 2번마다) 전에 재연결되면 ready 직후 전송된다. 그래서 클라이언트는 INTERNAL을 받았는데 tune(EVAL)·submit(RPUSH)·disconnect의 leave가 복구 직후 반영될 수 있다. submit은 clientRequestId로 멱등이고 tune은 클라이언트 재tune으로 수렴하지만, C1의 "Redis 재시작 뒤 청취자 수가 실제와 맞는지"에서 이 경로를 의심해 볼 것.

### sync (서버)

- [x] 제출 성공 시 story:recent:<freq>에 LPUSH+LTRIM(최대 STORY_RECENT_LIMIT), 중복 제출은 넣지 않음, 실패해도 제출은 성공
  - 키는 `story.domain.ts`의 `storyRecentKey`(`formatFrequency`). 값은 방송하는 `story:submitted` 페이로드의 JSON 그대로.
  - `StoryQueueService.pushRecent`가 `MULTI LPUSH + LTRIM 0 (LIMIT-1)`을 한 번에 보낸다. MULTI 안의 명령 오류도 throw로 바꾼다(`execMulti`).
  - 순서: Mongo insert 성공 → recent 쓰기(await) → `submit` 반환 → gateway가 `story:submitted` 방송. recent를 방송보다 먼저 쓰므로, 방송 뒤에 room에 들어온 소켓의 스냅샷(room 입장 뒤에 읽음)에는 그 사연이 이미 있다. 둘 다 받는 소켓은 클라이언트가 storyId로 합친다. 대가는 제출 ack·방송이 Redis 왕복 한 번만큼 늦어지는 것.
  - 중복 응답(같은 clientRequestId, 동시 insert 경쟁에서 진 쪽 포함)과 insert 실패는 쓰지 않는다. 쓰기 실패는 warn 한 줄, 제출은 성공.
  - TTL과 기동 정리는 두지 않았다. 최대 3개라 크기가 고정이고, 재기동(C3) 뒤에도 최근 접수가 남아 있어야 하기 때문이다.
- [x] getSnapshot
  - `StoryQueueService.readSnapshot`이 `MULTI LLEN story:queue:<freq> + LRANGE story:recent:<freq> 0 (LIMIT-1)`을 한 번의 왕복으로 읽는다. queueLength는 대기열만 센다(송출 중인 사연 제외, story:submitted와 같은 의미).
  - 파싱(`parseRecentEntry`, 모든 필드 검사)에 실패한 항목은 건너뛴다. Redis 오류는 throw.
- [x] gateway tune: anomaly 다음, ack 전에 story:snapshot을 그 소켓에만(best effort)
  - `trySendStorySnapshot`: `getSnapshot(ack의 frequency)` → `client.emit`. 읽기·emit 실패는 warn, ack는 ok. 같은 주파수 재tune(재접속)에도 보낸다. tune 실패(검증 거절, room 이동 실패)면 읽지 않는다.
  - 소켓에 가는 순서: radio:listeners, broadcast:onAir, event:anomaly, story:snapshot, ack. `tune()` 위 주석도 갱신했다.
- [x] 단위 테스트: `story.domain.spec.ts`(키, 파싱), `story-queue.service.spec.ts`(메모리 리스트 모델로 MULTI·LIMIT 자르기), `story.service.spec.ts`(recent 쓰기 순서·중복 제외·실패해도 성공, getSnapshot), `app.gateway.spec.ts`(그 소켓에만, anomaly 다음·ack 전, 실패해도 ack ok)

요청: 없음

- (sync-client 참고) 스냅샷의 `recent` 항목과 직후의 `story:submitted`가 같은 storyId로 겹칠 수 있다(위 순서 때문에 의도된 것). storyId로 합치면 된다.

### sync-client

- [x] story:snapshot 수신 → 현재 원하는 주파수와 같을 때만 적용, recentSubmitted에 storyId로 합치고 submittedAt 최신순 STORY_RECENT_LIMIT개, queueLength 갱신
- [x] RECENT_SUBMITTED_LIMIT을 계약 상수로
- [x] 재접속 후 재tune에서도 채워지는지 테스트

메모: 다른 방 이벤트와 같은 `acceptsFrequency`(연결 중 + pendingTune 우선, 없으면 tunedFrequency)로 받는다. 합치기는 순수 함수 `mergeRecentSubmitted`(store/reduce.ts)로 story:submitted도 같이 쓴다(같은 storyId가 두 번 와도 하나). tuneAcked(ok)는 recentSubmitted·queueLength를 건드리지 않으므로 ack 전에 온 스냅샷이 유지된다. submitted가 스냅샷을 앞지르면 queueLength는 잠깐 스냅샷 값(1 작을 수 있음)이 되고 다음 이벤트가 고친다(설계대로).

### 통합 확인 결과

환경: `scripts/itest`(PORT 3999, Redis db15, Mongo `frequency_itest`, BROADCAST_DURATION_SCALE 0.05, EVENT_TIME_SCALE 0.1, EVENT_TICK_MS 500). 새 항목은 `sync.ts`(33~38), `resilience.ts`(39~40)로 나눠 `run.ts`에 등록했고, `lib.ts`의 `Client`가 `story:snapshot`도 기록한다. 개발용 db0과 Mongo `frequency` DB는 건드리지 않았다. 39·40 뒤 redis·mongo는 다시 띄웠다(healthy 확인).

| #   | 항목            | 결과 | 근거                                                                                                                                                                                                                                                                                                                                                                    |
| --- | --------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 33  | 기동 대기       | 통과 | 기동 직후 소켓 10개 동시 연결 × 5회(2~5회는 재기동) 모두 10/10, 7~11ms                                                                                                                                                                                                                                                                                                  |
| 34  | 스냅샷 기본     | 통과 | 수신 순서 `radio:listeners → broadcast:onAir → story:snapshot → ack`. recent 2개 최신순. queueLength 1 = 마지막 story:submitted 1 = Redis 대기열 1(첫 사연은 송출 중이라 onair 리스트에 있음)                                                                                                                                                                           |
| 35  | LIMIT·중복      | 통과 | 5개 제출 → 최신 3개. 가장 새/오래된 clientRequestId 재제출(duplicate:true) 뒤에도 recent 그대로                                                                                                                                                                                                                                                                         |
| 36  | 다른 주파수     | 통과 | 88.1 tune → 88.1 것 1개만. 빈 92.5 → `recent []`, queueLength 0                                                                                                                                                                                                                                                                                                         |
| 37  | 재접속          | 통과 | 끊었다 다시 연결 후 재tune → 두 번째 스냅샷이 ack 전에 오고, 끊긴 동안 들어온 사연 포함                                                                                                                                                                                                                                                                                 |
| 38  | 경쟁            | 통과 | 20회(제출 시점을 0~20ms 앞뒤로 흔듦) 빠진 접수 0. 전달 경로: 이벤트만 11, 스냅샷만 5, 둘 다 4                                                                                                                                                                                                                                                                           |
| 39  | Redis 빨리 실패 | 통과 | tune 133/2006/2005ms, submit 617/2005/2005ms 모두 INTERNAL(8단계 73초 → 최대 2.0초). 관리자 503 865~2007ms, 본문 `{"message":"Service Unavailable","statusCode":503}`. 프로세스 생존. `Redis connection error` 1줄(30초 창의 WARN/ERROR는 29줄: 실패한 요청마다 gateway error 2줄 + event tick warn). 복구: `Redis connection restored` 1줄, 시작 2.5초 뒤 첫 tune 성공 |
| 40  | Mongo 빨리 실패 | 통과 | submit 3337/3008/3005ms INTERNAL(30초 → 3초). tune 6~7ms 정상. 관리자 200 + `history {ok:false, error:'TIMEOUT'}`(1513ms). 30초 동안 WARN/ERROR 9줄이지만 MongoServerSelectionError 스택 때문에 로그 전체는 346줄. 복구 526ms 뒤 submit 성공                                                                                                                            |
| 41  | 회귀 1~31       | 통과 | 첫 실행에서 175 PASS. 8단계 32번에서 나던 기동 직후 `websocket error`(13·16b·17·18·20)가 없다. 8번은 OBS_MS 기본 75000으로 한 번에 통과                                                                                                                                                                                                                                 |

예상과 다른 점:

- 38 첫 실행은 20번 모두 "이벤트만"으로 와서 경쟁 창을 실제로 건드리지 못했다(**스크립트 문제**). 제출 시점을 0~20ms 무작위로 흔들게 고친 뒤 세 경로가 모두 나왔다.
- 41 실행 인자에 없는 항목 `21`을 넣어 "scenario threw" FAIL 1건이 찍혔다(**스크립트 실행 실수**, `run.ts`에 항목 21은 없다).
- 40: Mongo 실패 로그가 줄 수로는 적지만 오류 객체 전체(TopologyDescription)를 찍어 양이 많다(**서버 로그 형식 문제**, resilience '요청:' broadcast 항목과 같은 성격). 8번 회귀에서 completeAir 실패 재시도 간격은 약 8초(3초 실패 + 5초 대기).

### 장애 시나리오 결과

도구: `apps/loadtest`(`@frequency/loadtest`, dev 스크립트 없음). `pnpm --filter loadtest start <c1|c2|c3|c4|kill-redis|…>`로 실행하고, 결과는 콘솔 표와 `apps/loadtest/results/<시나리오>-<시각>.json`(gitignore)에 남는다. 서버는 `apps/server/dist/main.js`를 자식 프로세스로 띄우고 PORT 3999, Redis db15, Mongo `frequency_itest`만 쓴다. 비우기 전에 `CLIENT INFO`의 `db=15`와 DB 이름을 확인하고 아니면 거부한다. 기동 대기는 itest와 같다(로그 확인 + 실제 Socket.IO 연결, 15초). 컨테이너 정지는 `withStopped`가 finally에서 항상 다시 띄우고, CLI가 끝날 때 한 번 더 `docker compose start`와 응답 확인을 한다. 이벤트 이름·페이로드 타입은 contracts에서만 가져온다.

| #   | 시나리오                                                                | 판정 | 장애 중                                                                                                                                                                                                                                        | 복구 후                                                                                                                                                                                                                                            |
| --- | ----------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Redis 20초 정지(청취자 30명/3개 주파수, 셋 다 송출 중)                  | 통과 | tune INTERNAL p50 221 / max 2008ms, submit INTERNAL max 2006ms, 관리자 503 max 2009ms. 프로세스 생존. `Redis connection error` 1줄. 22초 동안 WARN/ERROR 72줄(EventService 39, AppGateway 16, BroadcastService 12, AdminController 4, Redis 1) | `Redis connection restored` 1줄. 시작 4.9초 뒤 첫 tune 성공, 6.8초 뒤 송출 재개. 관리자 청취자 31 = 실제 31(어긋남 없음)                                                                                                                           |
| C2  | Mongo 20초 정지(청취자 10명, 대기열 5개)                                | 통과 | submit INTERNAL p50 3018 / max 3359ms. tune 7~9ms 정상. 104.4 이상 현상 판정 정상(WHISPER 수신, 이력 쓰기만 경고). completeAir 실패 error 4줄(메시지 + 스택)                                                                                   | 대기열 끝까지 송출(복구 후 18.8초), 5개 모두 송출·airedAt, 유실 0, 중복 0, in-flight에 남은 id 없음. submit 정상                                                                                                                                   |
| C3  | 서버 kill -9 → 즉시 재기동(청취자 30명 자동 재접속, 송출 중 + 대기열 3) | 통과 | —                                                                                                                                                                                                                                              | 서버 준비 427ms, 30개 소켓 모두 재접속·재tune(kill 기준 p50 645 / max 1408ms). 30개 모두 story:snapshot, 99.1 10개 모두 onAir 다시 받음. 송출 중이던 사연이 되돌아가 다시 송출됨. 유실 0, 중복 송출 1건(그 in-flight 사연, at-least-once 설계대로) |
| C4  | 불안정 네트워크 60초(소켓 20개, 1~5초마다 `engine.close()`)             | 통과 | 강제 끊김 353회, 재tune 353회 모두 성공(p95 6ms)                                                                                                                                                                                               | 끝난 뒤 46ms 만에 관리자 청취자 = 실제 20(주파수별도 일치). 각 소켓의 마지막 radio:listeners = 실제. 같은 clientRequestId 재전송 353회 중 duplicate 333, 문서는 clientRequestId당 1개(중복 0)                                                      |

실패한 시나리오가 없어 Jest 재현 테스트로 옮길 항목은 없다. 관찰한 것:

- C1 복구 4.9초는 ioredis 재연결 백오프(최대 5초 + jitter) 때문으로 본다. Redis가 다시 뜬 뒤 다음 재연결 시도까지 기다린다. 줄이려면 retryStrategy 상한을 낮추면 되지만 장애 중 재연결 시도가 늘어난다(지금 값 유지 제안).
- C1에서 Redis 재시작 뒤에도 청취자 수가 맞았다. redis:7 기본 설정이 종료 때 RDB를 저장해 키가 되살아났기 때문으로 본다(dbsize 47). `commandTimeout`으로 실패한 쓰기가 나중에 반영될 수 있다는 리뷰 지적은 이번 실행에서는 어긋남으로 나타나지 않았다.
- C1 장애 22초 동안 WARN/ERROR 72줄: EventService tick 실패 warn이 가장 많다(EVENT_TICK_MS 500, 주파수 3개). resilience '요청:'의 로그 양 문제가 실제로 확인됐다.

### 후속(10단계 후보)

- 로그 양: broadcast `claim`/`completeAir` 실패를 한 줄로(스택·TopologyDescription 제외), 연속 실패는 첫 번째만 error, 복구 한 줄. event tick 실패 warn을 tick 단위로 묶기. (resilience 요청 1·2, C1·40번에서 확인) → 10단계 quiet-logs
- 기동 때 Mongo가 꺼져 있으면 Mongo가 살아나도 복구되지 않음(mongoose 첫 연결 실패 후 재시도 없음, 연산은 bufferTimeoutMS 10초). serverSelectionTimeoutMS 3초로 여유가 줄었으므로 `pnpm infra:up` 직후 `pnpm dev`에서 생길 수 있다. 첫 연결 재시도 또는 bufferTimeoutMS 조정. (resilience 요청 4) → 10단계 reconnect
- `radio.cleanup.ts`의 `PURGE_TIMEOUT_MS` 주석 갱신, `infra/redis/redis.module.ts` 주석의 테스트 파일 이름(`redis.options.spec.ts`) 고치기. → 10단계 quiet-logs
- tune 경로의 Redis 왕복이 순차 4~5회다. Redis가 EVAL 직후 멈추는 경우 최악 약 10초로 5초 ack를 넘는다. anomaly GET과 snapshot MULTI를 병렬로 읽고 emit만 순서대로 하거나, tune 알림 단계 전체에 시간 상한을 둔다. → 10단계에서 미룸(다시 부하 측정이 필요한 성능 작업), 마무리에서 '후속(다음)'으로
- C1 복구 시간(4.9초)을 줄일지: ioredis retryStrategy 상한 조정 검토. → 10단계에서 미룸, 마무리에서 '후속(다음)'으로

### 부하 테스트 결과

실행 환경: Mac mini(M1, 8코어, 16GB), macOS 26.7.3, Node v26.10.0, Docker 29.9.3(할당 메모리 약 7.7GB, 8 CPU), redis:7-alpine, mongo:8. 서버 1대(단일 프로세스), 부하 생성기도 같은 맥에서 프로세스 하나로 돈다. 서버 설정은 itest와 같다(BROADCAST_DURATION_SCALE 0.05, EVENT_TIME_SCALE 0.1, EVENT_TICK_MS 500). L3만 BROADCAST_DURATION_SCALE 1, L5만 EVENT_TIME_SCALE 1.

측정 방법: 서버에는 코드를 넣지 않았다. RSS는 `ps -o rss=`로 1초마다, 이벤트 루프 지연은 관리자 스냅샷 응답 시간으로 대신 본다. 생성기가 병목이 아닌지는 생성기 CPU(`process.cpuUsage`/경과 시간)와 생성기 이벤트 루프 지연(50ms 타이머가 늦게 울린 최대치)으로 확인한다. 생성기 CPU가 한 코어의 80%에 가까우면 소켓을 프로세스 여러 개로 나눠 만들어야 한다. 이번 실행에서는 최대 20%, 지연 최대 14ms라 생성기는 병목이 아니었다. 연결은 100개씩 나눠 연다.

| #   | 시나리오                         | 판정 | 결과                                                                                                                                                                                                                                                      |
| --- | -------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | connect-N(100 / 500 / 1000)      | 통과 | 연결 성공률 100%. 연결 p95 29 / 26 / 28ms. 동시 tune ack p50·p95·p99 34·35·35 / 151·153·154 / 312·317·318ms. 서버 RSS 최대 147 / 193 / 237MB. 관리자 스냅샷 p95 44 / 29 / 27ms. 생성기 CPU 2 / 4 / 6%                                                     |
| L2  | tune-storm(50명 × 20번)          | 통과 | tune 1000번 모두 ok, p50 13 / p95 21 / p99 23ms. 끝난 뒤 관리자 합계 50 = 소켓 수, 주파수별 수 일치, 50개 소켓의 마지막 radio:listeners 모두 실제 값. RSS 177MB                                                                                           |
| L3  | story-burst(100소켓 × 10개 동시) | 통과 | ack 성공 1000/1000, p50 285 / p95 423 / p99 431ms(전체 438ms). Mongo 문서 1000, 대기열 990 + 송출 중 10 = 1000. story:submitted 수신 10000 = 기대 10000(중복 0). RSS 198MB                                                                                |
| L4  | duplicate-story(같은 id 동시 20) | 통과 | 문서 1개, 응답 storyId 모두 같음, duplicate:true 19. ack p95 27ms                                                                                                                                                                                         |
| L5  | anomaly-fanout(100명 104.4)      | 통과 | anomalyId 1개(WHISPER, cursed-104.4)를 100개 소켓 모두 받음(중복 제거 후 소켓당 1). 원시 수신은 192건: 92개 소켓이 2번 받음(room 방송 + tune 때 활성 이상 현상 재전송, 클라이언트가 anomalyId로 거름). Mongo 이력 1건(listenerCount 54: 판정 시점 청취자) |
| L6  | find-limit(1000부터 500씩)       | 관찰 | N=1000 tune p95 308ms, **N=1500 tune p95 511ms**(p50 509, 연결 성공률 100%, RSS 298MB, 관리자 p95 21ms, 생성기 CPU 20%). 한계 지점 = **동시 tune 1500개**                                                                                                 |

L6 해석과 병목 가설(2개):

- 측정한 것은 "N개 소켓이 같은 순간에 tune할 때"의 ack 지연이다. 지연이 N에 거의 비례한다(100 → 34ms, 500 → 151, 1000 → 312, 1500 → 509, tune 하나에 약 0.33ms). 그리고 p50과 p95가 거의 같다(모든 ack가 거의 동시에 끝난다).
- 가설 1. **서버 단일 스레드의 tune당 처리 비용**(Nest 게이트웨이, ioredis 명령 4~5개 인코딩·파싱, socket.io room 이동·emit)이 약 0.33ms이고, 동시에 들어온 tune이 이벤트 루프에서 번갈아 진행되다 거의 같이 끝난다. 근거: 지연이 선형이고, 버스트가 끝난 뒤 관리자 스냅샷은 21~44ms로 바로 돌아온다(루프가 막혀 있지 않음). 생성기 CPU는 20% 이하.
- 가설 2. **tune 한 번에 Redis 왕복이 순차 4~5회**(EVAL → SCARD → GET → MULTI)이고 ioredis 연결이 하나라, 모든 tune의 단계가 한 큐에 줄을 선다. 그래서 각 tune의 마지막 단계가 다른 tune들의 앞 단계 뒤에 밀려 모두 끝에 몰린다. 근거: p50 ≈ p95 ≈ max.
- radio:listeners 방송(room 크기 × tune 수, N²에 비례)은 지연이 선형이라 지배적이지 않다고 본다.
- 확인 방법(다음 단계): 버스트 중 서버 CPU를 100ms 간격으로 재기(가설 1이면 100% 근처), tune 경로 Redis 읽기를 병렬로 바꾼 뒤 같은 N에서 다시 재기(가설 2면 지연이 줄어듦). 실제 사용자는 동시에 tune하지 않으므로 정상 상태 한계는 이보다 훨씬 높다. 이 수치는 "재기동 직후 전원이 한꺼번에 재접속하는 경우"(C3)의 상한으로 읽는다.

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

- [x] `formatFrequency` 적용 (`frequencyToKeyPart`의 `toFixed(1)` 대체)
  - `frequencyToKeyPart`를 삭제했다. 청취자 Set 키 접미사와 TUNE Lua가 저장하는 값(`ARGV[2]`)이 모두 `formatFrequency`라서, Lua가 이전 Set 키를 `접두사 .. 저장값`으로 다시 조립할 수 있다.
- [x] 기동 시 남은 `radio:*` 키 정리 (TTL 대신, 단일 인스턴스 전제)
  - `radio:socket:*`, `radio:listeners:*`에 TTL이 없어 서버가 비정상 종료되면 끊긴 소켓이 청취자 수에 남는다.
  - `radio.cleanup.ts`의 `RadioStartupCleanup`(OnApplicationBootstrap)이 두 패턴을 `SCAN MATCH … COUNT 500`으로 돌면서 비어 있지 않은 페이지마다 `UNLINK`를 한 번씩 보낸다. `KEYS`는 쓰지 않는다.
  - **전제**: 서버는 한 대이고, 기동 시점에는 접속한 소켓이 없다. Nest `init()`은 `onApplicationBootstrap`을 await한 다음에 `socketModule.acceptClients()`를 부르고, `listen()`은 `init()`이 끝난 뒤에 HTTP 포트를 연다. 그래서 이때 남아 있는 radio 키는 모두 이전 프로세스의 잔재다.
  - 종료 시에는 정리하지 않는다. 크래시나 SIGKILL 때는 종료 훅이 돌지 않으므로 어차피 기동 정리가 필요하고, 정리 경로를 하나로 둔다.
  - Redis 오류가 나거나 정리가 10초 안에 끝나지 않으면 기동을 실패시킨다(throw, exit 1). 확인해 보니 10초 정도 걸렸다. 타임아웃이 없으면 ioredis가 재시도하는 동안(약 1분) 기동이 멈춰 있는다.
  - `Test.createTestingModule().compile()`은 bootstrap 훅을 부르지 않으므로 DB 없는 테스트에는 영향이 없다.
  - 실제 확인(Redis DB 15): `radio:socket:test`, `radio:listeners:97.3`, `story:queue:97.3`을 넣고 기동했다 → "Removed 2" 로그가 찍히고 story 키는 남았다.
  - 멀티 인스턴스로 가면 이 정리가 다른 인스턴스의 살아 있는 세션까지 지운다. 인스턴스별 소켓 Set 같은 방식으로 다시 설계해야 한다.

요청: 처리됨 (main, 2026-12-10: `attachRedisErrorLogging`으로 `error` 리스너 추가)

- (infra) `RedisModule`의 ioredis 클라이언트에 `error` 리스너가 없어서 Redis가 꺼져 있으면 `[ioredis] Unhandled error event`가 반복해서 찍힌다. 리스너를 달아 Logger로 보내 주세요.

### story

- [x] `formatFrequency` 적용 (대기열 키 `story:queue:<freq>`의 `toFixed(1)` 대체)
- [x] `clientRequestId` 최대 길이 검증
  - 지금은 빈 문자열만 거절한다. contracts의 `STORY_CLIENT_REQUEST_ID_MAX_LENGTH`로 story 검증에서 확인한다.
  - trim 후 비었거나 64자를 넘으면 `VALIDATION_FAILED`. 저장·멱등 키도 trim한 값.
- [x] `nickname: null` 거절
  - story 도메인은 `null`을 닉네임 없음으로 받지만 gateway 타입 가드는 `VALIDATION_FAILED`로 거절한다. 계약(`nickname?: string`)에 맞춰 거절로 통일하고, 클라이언트는 빈 닉네임이면 필드를 생략한다.
  - 빈 문자열·공백만 있는 문자열은 계속 `null`(닉네임 없음)로 저장·방송한다.
- [x] 송출용 `takeNext` (Mongo에 없는 id는 건너뛰기)
  - story는 Redis 대기열에 먼저 넣고 Mongo에 저장한다. 그 사이 프로세스가 죽으면 문서 없는 storyId가 대기열에 남는다. 송출 시 Mongo에 없는 id는 건너뛰고 대기열에서 제거한다.
  - `StoryService.takeNext(frequency): Promise<OnAirStory | null>`. 대기열(`StoryQueueService.popFront`, LPOP) 앞에서 id를 꺼내 Mongo 문서를 찾고, 없거나 ObjectId 형식이 아니면 경고 로그 후 다음 id. 대기열이 비면 `null`. Mongo/Redis 장애는 throw.
  - `OnAirStory { storyId, frequency, nickname, content, submittedAt(ISO 8601) }`은 story 모듈 내부 타입(`index.ts`에서 export). 송출 WS 계약이 생기면 contracts로 옮긴다.
  - 아직 호출하는 곳 없음. gateway 연결은 송출 기능에서 한다.

알려진 한계 (MVP에서 허용):

- at-most-once: LPOP 뒤 반환 전에 프로세스가 죽거나 Mongo 조회가 throw하면 그 사연은 대기열에서 이미 빠져 유실된다. 필요해지면 LMOVE로 처리 중 목록에 옮긴 뒤 송출 완료 시 지우는 방식(at-least-once)을 검토한다.
- submit은 enqueue → insert 순서라, 그 사이에 `takeNext`가 같은 id를 꺼내면 문서가 아직 없어 건너뛴다. 이후 insert가 성공하면 그 사연은 저장은 됐지만 송출되지 않는다. 송출 주기가 짧아지거나 실제로 문제가 되면, 문서 없음 판정 전에 짧게 재조회하거나 insert 후 enqueue로 순서를 바꾸는 방식(이 경우 `queuePosition` 저장 방식 재설계)을 검토한다.

요청:

- (gateway, 송출 기능 때) `takeNext`는 throw로 장애를 알린다(ack 없음). 송출 루프에서 잡아 로그 후 다음 주기로 넘기면 된다. `null`은 "이 주파수에 보낼 사연 없음"이다.
- (contracts, 송출 기능 때) 송출 이벤트(예: `story:on-air`) 계약을 정의할 때 `OnAirStory` 모양을 페이로드로 옮겨 달라. 그때 story는 내부 타입을 contracts 타입으로 바꾼다.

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

요청: (main) 항목 처리됨 (2026-12-10). (radio)·(story) 항목은 각 모듈이 유지할 계약이다.

- (radio) gateway는 `RadioService`가 지금 계약을 지킨다고 가정한다. `tune`은 `{ ack, previousFrequency }`를 돌려주고(검증 실패는 `ok:false`, 인프라 장애는 throw), `leave`는 멱등이며 떠난 주파수나 `null`을 돌려준다. 바뀌면 알려 주세요. 보상과 disconnect 정리가 `leave`에 의존한다.
- (story) `StoryService.submit`의 실패 방식(검증은 `ok:false`, 장애는 throw)을 유지해 주세요. gateway는 throw를 `INTERNAL`로 바꾼다.
- (main) 위쪽 `## gateway` 섹션의 room 규칙 문구(`toFixed(1)`)와 "알려진 한계"(tune 겹침)는 이제 맞지 않는다. 이 하위 섹션 밖이라 수정하지 않았으니 병합할 때 정리해 주세요.

## 5단계 송출

사연 송출(`broadcast:onAir` / `broadcast:ended`)을 story와 broadcast 두 worktree로 나눠 병렬로 만든다. 계약은 `packages/contracts/src/broadcast.ts`.

> **규칙: 각 세션은 아래 자기 하위 섹션만 수정한다.** 체크 표시와 하위 항목 추가도 자기 하위 섹션 안에서만 한다.
> 범위 밖 파일(다른 모듈, `packages/contracts`, `app.module.ts`, `src/infra/`)의 변경이 필요하면 직접 고치지 말고 자기 하위 섹션의 '요청:'에 적는다.
> **이번 단계에 한해 gateway의 송출 연결(`gateway/app.gateway.ts`, `app.gateway.spec.ts`)은 broadcast 하위 섹션이 소유한다.** story 세션은 gateway를 건드리지 않는다.

설계 (확정):

- 전달 보장은 at-least-once. 송출할 사연은 `LMOVE`로 `story:queue:<freq>` 머리에서 `story:onair:<freq>`(처리 중 목록)로 옮긴다. 송출이 끝나면 Mongo에 `airedAt`을 기록한 **뒤** 처리 중 목록에서 지운다. 그 사이에 죽어도 `airedAt`이 남아 있으므로 재송출을 건너뛸 수 있다.
- 기동 시 처리 중 목록에 남은 id는 대기열 맨 앞으로 되돌린다(`recover`).
- 고아 id(대기열에는 있는데 Mongo 문서가 없음):
  - ObjectId 생성 시각이 10초 이내면 제출이 아직 저장 중인 것으로 본다. 대기열 맨 앞으로 되돌리고 `pending`으로 알린다(잠시 뒤 재시도).
  - 10초가 넘었으면 크래시 잔재로 보고 경고 로그 후 버린다.
  - ObjectId 형식이 아니면 버린다. `airedAt`이 이미 있는 문서도 경고 후 버린다.
- broadcast 모듈이 스케줄러를 맡는다. 주파수마다 한 번에 한 사연을 송출하고, 끝나면 다음 사연을 꺼낸다.
  - 시작 계기는 새 사연 제출, tune으로 들어옴, 기동 복구 세 가지다.
  - 그 주파수 청취자가 0명이면 시작하지 않는다(사연은 대기열에 남는다).
- "송출 중" 상태와 타이머는 메모리에 둔다(**단일 인스턴스 전제**).
- broadcast는 Socket.IO를 모른다. gateway가 `subscribe`로 이벤트를 받아 room에 방송한다.

main이 깐 공통 토대 (2026-12-11):

- `StoryService`: `takeNext`를 지우고 `claimNext` / `completeAir` / `recover` 시그니처를 추가했다(몸통은 `not implemented`). `ClaimResult`는 `story.domain.ts`에 두고 `story/index.ts`에서 export한다. `OnAirStory`는 이제 `@frequency/contracts`의 타입을 쓴다.
- `apps/server/src/broadcast/`: `BroadcastModule`(StoryModule·RadioModule import), `BroadcastService`(`kick`, `getCurrent`, `subscribe`, 라이프사이클 훅), `BroadcastListener`, `broadcast.domain.ts`(`airDurationMs`, `pickVoiceId`) 시그니처.
  - `kick`은 구현 전까지만 `not implemented`를 throw한다.
  - 두 라이프사이클 훅은 빈 몸통이다. main 기동과 `AppModule` 테스트가 깨지지 않게 하려는 것이다.
- `AppModule`과 `GatewayModule`이 `BroadcastModule`을 import한다. `AppGateway`에는 아직 주입하지 않았다.
- `.env.example`에 `BROADCAST_DURATION_SCALE=1`을 추가했다.

### story

담당: `apps/server/src/story/`: `StoryService.claimNext` / `completeAir` / `recover`

- [x] Story 스키마에 `airedAt: Date | null` 추가 (기본 `null`)
- [x] 처리 중 목록 키 `story:onair:<freq>`는 `story.domain.ts`의 함수로만 만든다 (`formatFrequency` 사용)
  - `storyOnAirKey`, SCAN 패턴 `STORY_ONAIR_KEY_PATTERN`, 역변환 `frequencyFromOnAirKey`(다시 `storyOnAirKey`로 만들어 같은 키일 때만 인정)
- [x] `claimNext`: `LMOVE story:queue:<freq> story:onair:<freq> LEFT RIGHT` 다음에 Mongo를 조회한다
  - 문서 있음 + `airedAt` 없음 → `{ kind: 'story', story, queueLength }`
  - 10초 이내 고아 → 대기열 맨 앞으로 되돌리고 `{ kind: 'pending', retryAfterMs }` (`retryAfterMs`는 고정 500ms)
  - 10초 넘은 고아, ObjectId 형식 아님, `airedAt` 있음 → 경고 로그 후 처리 중 목록에서 지우고 다음 머리로 넘어간다
  - 대기열이 비었으면 `{ kind: 'empty' }`
  - 고아 판정(ObjectId 시각 vs 현재 시각)은 순수 함수로 만든다 (`classifyOrphan(storyId, now)`)
  - Mongo/Redis 장애는 throw한다. 그때 LMOVE된 id는 처리 중 목록에 남고, 다음 `recover`가 되돌린다
- [x] `completeAir`: `airedAt` 기록 → 처리 중 목록에서 `LREM` → `{ queueLength }` (문서가 없어도 `LREM`은 한다)
- [x] `recover`: `story:onair:*`를 SCAN해서 각 id를 대기열 맨 앞으로 되돌린다(원래 순서 유지). 대기열이 비어 있지 않은 주파수 목록을 반환한다
  - 반환 대상은 처리 중 목록이 있던 주파수 중 되돌린 뒤 대기열 길이가 0보다 큰 것. 처리 중 목록 없이 대기열만 남은 주파수는 반환하지 않는다(그 주파수는 tune 때의 `kick`으로 시작된다)
- [x] `StoryQueueService.popFront`(LPOP) 정리: 송출 경로에서 더 쓰지 않으면 지운다 (지웠다)
- [x] 단위 테스트: Redis mock + Mongo model mock (`story.service.spec.ts`, `story.domain.spec.ts`, `story-queue.service.spec.ts`)
- [x] 통합 확인 (실제 Redis, mock으로는 증명되지 않음). 2026-12-11, 실제 서버 + Redis db15 + Mongo `frequency_itest`, `BROADCAST_DURATION_SCALE=0.05`
  - `LMOVE` 빈 목록에서 nil → `claimHead`가 `null`을 돌려주는지: 송출이 끝난 뒤 `empty`로 끝나 추가 onAir나 에러가 없었다. 그다음 제출은 15ms 만에 송출됐다(상태가 idle로 돌아감)
  - `returnToQueueHead`의 Lua 스크립트: 고아 id가 pending으로 약 9초 동안 되돌려지는 동안 대기열과 처리 중 목록을 합쳐 그 id는 항상 1개였다(175번 샘플링)
  - `restoreInFlight`: 처리 중 `[a, b, c]` + 대기열 `[x]` → 기동 후 대기열 `[a, b, c, x]`. tune하면 a, b, c, x 순서로 송출된다
  - `story:onair:*` SCAN이 여러 페이지에 걸쳐도 키를 모두 찾는지: 더미 키 2000개와 onair 키 6개(SCAN COUNT 500 기준 5페이지)를 넣고 기동했다. 6개 키 모두 "recover: returned 2"가 찍혔고 각 대기열로 순서대로 옮겨졌다

요청: 없음

### broadcast

담당: `apps/server/src/broadcast/`, 그리고 이번 단계의 송출 연결이 들어가는 `apps/server/src/gateway/app.gateway.ts`

- [x] 순수 함수 구현과 테스트 (`broadcast.domain.spec.ts`)
  - `airDurationMs`: 기본 8초 + 글자당 80ms, 최대 45초를 적용한 뒤 `scale`을 곱한다
  - `pickVoiceId`: storyId로 결정되는 `0` 이상 `BROADCAST_VOICE_COUNT` 미만 정수
  - `BROADCAST_DURATION_SCALE` 파싱: 없거나 양수가 아니면 기본 1
  - `airDurationMs`는 정수 ms로 반올림한다(`setTimeout`·`durationMs`에 그대로 쓰도록). `pickVoiceId`는 FNV-1a 32비트 해시 % `BROADCAST_VOICE_COUNT`
- [x] 스케줄러 (`BroadcastService`)
  - 주파수별 송출 상태와 타이머를 메모리에 둔다 (단일 인스턴스 전제를 주석에 적는다)
  - `kick`: 송출 중이 아니고 청취자(`RadioService.getListeners`)가 1명 이상이면 `claimNext`를 부른다. 0명이면 시작하지 않는다
  - `story` → `onAir` 알림 → `durationMs` 뒤 `completeAir` → `onEnded` 알림 → 다음 사연 시도
  - `pending` → `retryAfterMs` 뒤 재시도. `empty` → 송출 없음 상태로 둔다
  - 장애(throw)는 로그 후 5초 뒤 재시도. `kick`은 호출자에게 throw하지 않는다
  - 송출 중에 청취자가 0명이 돼도 이번 사연은 끝까지 송출한다
  - 같은 주파수에 `kick`이 겹쳐도 `claimNext`는 한 번만 진행한다
  - `onApplicationBootstrap`: `story.recover()` 후 각 주파수에 `kick`. `onModuleDestroy`: 모든 타이머 정리
  - 상태는 `formatFrequency` 키의 Map: 키 없음(idle) / `claiming` / `onAir` / `completing` / `retrying`. idle이 아니면 `kick`을 무시한다
  - `completeAir`가 실패하면 다음 사연을 꺼내지 않고 5초 뒤 같은 사연의 `completeAir`를 재시도한다(그동안 `getCurrent`는 null). 처리 중 목록에 id가 쌓이지 않게 하려는 것
  - `recover` 실패는 로그만 남기고 기동을 계속한다. destroy 후에는 `kick`을 무시하고, 진행 중이던 비동기 작업도 타이머를 새로 만들지 않는다
  - 리스너 호출은 하나씩 try/catch로 감싼다(하나가 throw해도 나머지와 스케줄러는 계속)
- [x] gateway 연결 (`app.gateway.ts`)
  - 새 사연 제출에 성공하면(`submitted`가 있을 때) `kick`
  - tune 성공 후 `kick`. 송출 중이면 그 소켓에만 `broadcast:onAir`(`getCurrent` 페이로드)를 보낸다
  - `subscribe`로 `onAir`/`onEnded`를 받아 해당 주파수 room에 방송한다 (`frequencyRoom`)
  - 구독은 `onModuleInit`, 해제는 `onModuleDestroy`. 추가 동작(kick, onAir 단독 전송)은 ack를 바꾸지 않고 실패해도 warn 로그만 남긴다
- [x] 테스트: 가짜 타이머(`jest.useFakeTimers`)로 스케줄러를 검증하고(StoryService·RadioService mock), gateway 연결은 `app.gateway.spec.ts`에 추가한다

요청:

- [x] (story) `completeAir`는 주석대로 같은 id로 여러 번 불려도 안전해야 한다(broadcast는 실패 시 5초 간격으로 같은 id를 재시도한다). 실제로 `airedAt` 기록은 됐는데 `LREM`에서 실패한 경우에도 재호출이 성공해야 한다.
  - 완료: story 구현이 이미 충족한다. `updateOne({ _id, airedAt: null })`이라 두 번째 호출은 아무것도 바꾸지 않고, `LREM`은 일치하는 문서가 없어도 실행된다(`story.service.ts`의 `completeAir`, 단위 테스트 "still removes the id ... when no document matched"). 통합 확인에서도 Mongo 장애 중 같은 id의 재시도가 Mongo 복구 뒤 성공하고 다음 사연으로 넘어갔다.

### 통합 확인 결과 (2026-12-11)

실제 서버(`node apps/server/dist/main.js`, PORT 3999)에 Redis db15, Mongo `frequency_itest`, `BROADCAST_DURATION_SCALE=0.05`로 확인했다. 확인 스크립트는 `scripts/itest/`에 두고 커밋하지 않는다. 10개 항목(기본 송출, 순차·FIFO, 중간 입장, 청취자 0명, `kill -9` 복구, 복구 순서, 고아 id, Mongo 장애, SCAN 여러 페이지, 회귀)이 모두 기대대로 동작했다. 예상과 다른 점은 아래와 같다.

- Mongo 장애 중 `completeAir` 실패 로그 간격은 5초가 아니라 **약 35초**(측정값 35007ms)였다. 송출이 끝나고 첫 실패까지 30.0초가 걸렸다. 에러는 `MongoServerSelectionError`이고, 드라이버 기본 `serverSelectionTimeoutMS` 30초에 `BROADCAST_RETRY_DELAY_MS` 5초가 더해진 값이다. 기다리는 동안 다음 사연이 나가지 않았고 `story:onair:97.3` 길이는 1로 유지됐다. Mongo가 다시 뜨면 대기 중이던 시도가 약 0.6초 만에 성공해 `ended`가 나가고 다음 사연으로 넘어갔다.
- 고아 id의 `pending` 재시도에는 로그가 없다(`broadcast.service.ts`의 `claim` 중 `case 'pending'`). 약 9.2초 동안 로그 없이 재시도하다가 `dropping story ...: no document after 10000 ms` 경고 한 줄만 남는다. 9.2초는 ObjectId 시각이 초 단위라 생긴 오차로, 설계상 9~10초 범위다.
- 송출 중에 모든 청취자가 다른 주파수로 옮기면 그 사연의 `broadcast:ended`를 받는 소켓이 없다(97.3 room이 비어 있음). 처리는 정상이다(`airedAt` 기록, 처리 중 목록 비움). 다만 클라이언트는 주파수를 바꿀 때 송출 화면을 스스로 정리해야 한다.

### 후속(9단계 후보)

- `claimNext`가 LMOVE 뒤 장애로 throw하면 그 id는 재기동 전까지 처리 중 목록에 머문다(유실은 아님). 후보: `claimNext`를 시작할 때 그 주파수의 처리 중 목록을 먼저 되돌린다.
- Mongo 장애 감지와 재시도 주기: 서버 선택 타임아웃(기본 30초) 때문에 실패가 늦게 드러나고, 재시도 간격이 사실상 35초가 된다. 후보: `serverSelectionTimeoutMS`를 줄이거나, 재시도 간격을 이 타임아웃까지 포함해 다시 정의한다.
- Mongo 장애 중 `story:submit`: 코드상 `findOne`이 같은 30초를 기다린 뒤 `INTERNAL`을 돌려줄 것으로 보인다(이번에 확인하지 않음, 추측). 클라이언트 ack 타임아웃과 맞는지, 그 사이 같은 clientRequestId 재전송이 멱등하게 처리되는지 확인이 필요하다.
- 장애 로그: `completeAir` 실패 한 번마다 `MongoServerSelectionError`의 스택과 `TopologyDescription` 전체(수십 줄)가 찍힌다. Redis처럼 메시지 한 줄로 줄이거나, 장애 구간에서는 한 번만 남기는 방식을 검토한다.
- `pending` 재시도 관찰성: 로그가 없어서 고아 id 때문에 그 주파수가 최대 10초 멈춘 것을 로그로 알 수 없다. 첫 `pending`에만 debug 또는 log를 남기는 방안이 있다.
