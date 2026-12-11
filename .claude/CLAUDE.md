# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 클로드 코드 지침

- 답변과 설명은 한국어로. 코드·식별자·코드 주석은 영어.
- 커밋 메시지: Claude가 만드는 커밋은 영어, 사람이 직접 하는 커밋은 한국어 가능. 둘 다 Conventional Commits 접두어(type(scope):)는 유지.
- 큰 변경 전에는 계획을 먼저 보여주고, 범위를 넘는 리팩터링은 하지 마.
- 테스트 없이 "완료"라고 하지 마. 돌린 명령과 결과를 같이 보여줘.
- 비밀값(.env, 토큰)은 읽거나 출력하지 마. 환경변수 키는 `.env.example`을 참고.

## 명령어

루트에서 실행 (pnpm 12, 패키지는 `--filter`로 지정):

서버는 기동 시 Redis가 필요하다(radio 키 정리). `pnpm dev` 전에 `pnpm infra:up`.

클라이언트 개발도 서버가 떠 있어야 한다: `pnpm infra:up` → `pnpm dev`. Vite 개발 서버가 `/socket.io`를 서버(`SERVER_URL`, 기본 `http://localhost:3000`)로 프록시하므로 클라이언트는 `io()`를 주소 없이(같은 출처) 부른다.

```bash
pnpm install
pnpm infra:up            # docker compose: redis(6379), mongo(27017)
pnpm infra:down
pnpm build               # 전 패키지 빌드 (contracts → server/client)
pnpm typecheck           # 전 패키지 tsc --noEmit
pnpm lint                # eslint . (루트 eslint.config.mjs 하나로 전체 검사)
pnpm lint:fix
pnpm format              # prettier --write . (format:check는 검사만)
pnpm exec eslint apps/server/src/main.ts # 파일 단위 린트
pnpm dev                 # apps/*만 병렬 실행 (server: nest --watch, client: vite :5173)
pnpm --filter @frequency/contracts dev   # contracts 수정 사항을 dist에 계속 반영
pnpm --filter @frequency/server <script> # 특정 패키지 스크립트만 실행
pnpm test                # test 스크립트가 있는 전 패키지 테스트 (server: Jest, client: Vitest)
pnpm --filter @frequency/server test radio   # 경로 패턴으로 일부만 (`--` 없이 인자 전달)
pnpm --filter @frequency/client test         # 클라이언트 테스트만 (vitest run)
```

검증은 `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format:check`로 한다.

테스트는 server(Jest)와 client(Vitest) 두 곳에 있다.

server: Jest 30 + `@swc/jest`, 설정은 `apps/server/package.json`의 `jest` 블록, 파일은 `src/**/*.spec.ts`. NestJS 12 패키지가 ESM 전용이라 Jest를 `node --experimental-vm-modules`로 띄운다(test 스크립트에 들어 있음, `jest`를 직접 실행하면 ESM 로드 에러). `@frequency/contracts`는 `moduleNameMapper`로 **src**를 직접 보므로 테스트에는 contracts 빌드가 필요 없다. Redis 클라이언트(`src/infra/redis`, `REDIS_CLIENT`)는 `lazyConnect`라 명령을 보내기 전에는 연결하지 않는다. 그래서 DB 없이 모듈을 compile하는 테스트가 돈다.

client: Vitest, 설정은 별도 파일 없이 `apps/client/vite.config.ts`의 `test` 블록(`environment: 'node'`, `src/**/*.spec.ts`). 새 설정 파일을 만들지 않는 이유는 tsconfig `include`·ESLint `projectService` 문제를 피하기 위해서다. 테스트는 Node 환경이므로 DOM에 의존하지 않는 store 계층을 대상으로 한다. server와 달리 `@frequency/contracts`를 `dist`로 읽으므로 contracts가 빌드되어 있어야 한다.

ESLint는 typescript-eslint의 `recommendedTypeChecked`를 `projectService`로 돌린다. 그래서 각 패키지 tsconfig의 `include`에 들어 있지 않은 TS 파일은 파싱 에러가 난다. 새 설정 파일(`*.config.ts` 등)을 만들면 해당 tsconfig `include`에 추가할 것. 포맷 규칙은 Prettier가 맡고 ESLint 쪽 포맷 규칙은 `eslint-config-prettier`로 꺼져 있다.

## 구조

- `packages/contracts` (`@frequency/contracts`): server와 client가 공유하는 타입·상수. `type: module`인 ESM 패키지이며, `exports`가 소스가 아니라 **`dist`를 가리킨다**. 그래서 server나 client가 이 패키지를 보려면 먼저 빌드해야 한다 (`pnpm build`, 또는 contracts를 `dev`로 watch).
- `apps/server` (`@frequency/server`): NestJS 12, CommonJS 출력 (`module: nodenext`). ESM인 contracts는 Node의 `require(esm)`으로 로드된다. 진입점은 `src/main.ts`이고 `PORT` 기본값은 3000이다. Redis는 `src/infra/redis`(`REDIS_CLIENT`), MongoDB는 `src/infra/mongo`(`MongoModule`, `MongooseModule.forRootAsync`, `MONGO_URI`)로 연결하고, Mongo를 쓰는 모듈(story, event)이 각자 import한다.
- `apps/client` (`@frequency/client`): Vite + TS 바닐라 구성, 프레임워크 없음. Socket.IO는 `socket.io-client`. 구조는 `src/store`(상태·소켓, DOM·window 사용 금지) / `src/ui`(DOM 렌더러, store만 구독) / `src/audio`(소리) / `src/main.ts`(배선).
  - `admin.html` + `src/admin/` = 관리자 페이지(REST `/api/admin/snapshot` 폴링, store·소켓 안 씀). Vite 개발 서버는 `/api`도 서버로 프록시한다.
- 공통 TS 설정은 `tsconfig.base.json`이고, 각 패키지가 이를 `extends`해서 module 방식을 따로 정한다.

## 범위 (현재 단계: MVP)

- 지금은 핵심 4기능 MVP 단계. 나중에 실제 유저용으로 확장할 계획이지만, 현 단계에서는 아래 범위 밖 기능을 만들지 말고 제안만 할 것.
- 확장을 고려해 설계는 열어 두되(모듈 분리, 계약 우선), 구현은 MVP 범위만.
- 만드는 것: 주파수 접속/변경, 사연 제출→대기열→송출, 주파수 기반 이상 현상, 관리자 화면.
- 만들지 않는 것: 채팅, 추리 시스템, 세계관 DB.
- Kafka, gRPC는 아직 도입하지 않는다. 필요해 보이면 이유를 적어 제안만 한다.

## 아키텍처 규칙

- 서버 모듈: radio(주파수/방송), story(사연/대기열), event(이상 현상), admin(모니터링), gateway(Socket.IO).
- 모듈 간 계약은 packages/contracts에만 정의한다(DTO, WS 이벤트 이름·페이로드). 다른 모듈 내부 파일을 직접 import하지 않는다.
- WS 이벤트 이름은 domain:action 형식(radio:tune, story:submitted, event:anomaly).
- 상태의 진실은 서버. 이상 현상 발생 판정은 반드시 서버에서 한다.
- 휘발성 상태(접속, 주파수별 세션, 락)는 Redis, 영속 데이터(사연, 이력)는 MongoDB.
- 도메인 로직은 순수 함수로, IO는 NestJS 서비스에 둔다.
- 사연 제출은 clientRequestId로 멱등 처리.
- 클라이언트는 store(WS·상태)와 renderer(화면)를 분리한다. renderer는 소켓을 직접 다루지 않는다.

## 버전 제약

- TypeScript는 루트 devDependency에서 `^6`으로 고정했다. TS 7.0에는 Nest CLI가 쓰는 컴파일러 API가 없어서 `nest build`가 실패한다. TS 7.1 이상과 Nest CLI 지원을 확인하기 전에는 올리지 말 것.
- TS6에서는 `baseUrl`이 deprecated 에러로 처리된다. tsconfig에는 `rootDir`을 명시하고, Node 타입이 필요하면 `types: ["node"]`를 넣는다.
