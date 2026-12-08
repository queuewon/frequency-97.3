---
name: module-contract
description: 새 모듈이나 WS 이벤트를 추가하기 전에 packages/contracts에 DTO·이벤트 타입을 먼저 설계할 때 사용
---

# module-contract

대상 기능: $ARGUMENTS

1. 기능이 어느 모듈(radio/story/event/admin/gateway)에 속하는지 정한다.
2. packages/contracts/src 에 필요한 타입만 추가한다: WS 이벤트 이름(domain:action) 상수와 페이로드 타입, REST DTO, 에러 코드. 도메인별 파일로 나누고 index.ts에서 re-export 한다.
3. 이벤트마다 "누가 보내고 누가 받는지, 서버 상태의 어떤 변화인지"를 주석 한 줄로 적는다.
4. 구현 코드는 쓰지 않는다. contracts 외 파일은 건드리지 않는다.
5. pnpm --filter @frequency/contracts build 와 pnpm typecheck 를 통과시킨다.
6. 마지막에 이 계약 기준 병렬 작업 목록(모듈별 1개)과 설계 이유 2~3줄을 출력한다.
