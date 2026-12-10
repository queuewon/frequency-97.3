---
name: integrate-branch
description: 병렬 worktree 세션이 만든 브랜치를 main에 병합하기 전에 리뷰·통합할 때 사용
disable-model-invocation: true
---

# integrate-branch

대상 브랜치: $ARGUMENTS

1. `git log --oneline main..<branch>`와 `git diff main...<branch>`를 읽는다.
2. CLAUDE.md 아키텍처 규칙 위반을 찾는다: 다른 모듈 내부 import(index.ts 외), contracts·app.module.ts·infra 무단 수정, 클라이언트 측 판정.
3. 계약(packages/contracts)과 구현이 어긋난 곳, 이미 main에 병합된 다른 모듈과의 약속(반환값·에러 처리·키/room 이름)이 어긋난 곳을 찾는다.
4. main에서 `git merge --no-commit --no-ff <branch>`로 병합을 시뮬레이션하고 `pnpm typecheck && pnpm lint && pnpm test`를 돌린다. PLAN.md 충돌은 각 섹션을 모두 살리는 방식으로만 푼다. 그 외 충돌이나 실패가 있으면 `git merge --abort` 후 보고한다.
5. 판정: "바로 병합 가능 / 수정 필요(항목) / 설계 재검토" 중 하나. 내가 직접 이해해야 할 핵심 설계 포인트 3개를 설명한다.
6. 커밋은 하지 않는다. 내가 승인하면 그때 병합 커밋을 만든다(시뮬레이션 상태면 `git commit --no-edit`).
