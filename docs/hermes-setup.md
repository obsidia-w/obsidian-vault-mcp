# Hermes 연결 — v1.6.1

일반 편집용 `obsidian-vault`와 제한된 검토용 `obsidian-weekly`를 별도 stdio MCP로 등록합니다. MCP 서버 패키지의 버전이며 Hermes 자체를 업그레이드하는 작업은 아닙니다.

## 설치

1. Node.js 22.13 이상 및 SQLite FTS5가 있는 환경에서 `npm ci`, `npm run build`를 실행합니다.
2. 사용 중인 Hermes 프로필의 config.yaml에 [설정 예시](../examples/hermes-config.yaml)의 두 항목을 병합합니다. 다른 서버나 기존 도구 필터를 덮어쓰지 않습니다.
3. 실행 파일, 프로젝트, 허용 Vault 설정과 비공개 DB 경로를 실제 환경의 절대 경로로 지정합니다. 주간 서버에는 관리자 모드를 지정하지 않습니다.
4. 프로젝트의 `skills/obsidian-multi-vault/SKILL.md`를 해당 Hermes 프로필의 skills 폴더에 설치합니다.
5. 기존 대화에서는 `/reload-mcp`와 `/reload-skills`로 설정과 지침을 다시 읽거나 새 Hermes 세션을 시작합니다. 파일 변경만으로 실행 중인 모든 세션에 반영됐다고 보장하지 않습니다.

프로필 이름이 local일 때 연결 확인 명령:

```sh
hermes -p local mcp test obsidian-vault
hermes -p local mcp test obsidian-weekly
```

이 명령은 연결과 도구 목록을 확인합니다. 실제 동작은 Hermes에서 일반 서버의 `list_vaults`, 주간 서버의 `review_info`를 호출해 추가 확인합니다. 버전은 MCP 초기화 응답에서 확인할 수 있습니다.

## 호출 예시

- “obsidian-vault MCP로 사용 가능한 Vault를 보여줘.”
- “내 Vault에 이 내용을 저장하고 실제 근거가 있는 관련 노트를 연결해줘.”
- “obsidian-weekly의 review_info를 호출해서 연결 상태를 확인해줘.”
- “주간 전용 MCP로 변경 노트 연결 점검을 실행해줘. 기존 검토 기록과 한도를 지켜줘.”

일반 저장 작업과 주간 검토는 다른 절차입니다. 주간 검토는 [색인 검토 설명서](indexed-review.md)의 도구와 한도만 사용하며, 거절된 작업을 일반 편집 도구로 우회하지 않습니다. 원문 오타는 바꾸지 않고 `review_search`의 correction 필드로 검색용 보정 이력을 남깁니다.

## Codex와 함께 사용할 때

같은 Mac의 같은 Vault를 검토한다면 두 에이전트에 같은 REVIEW_VAULT_ID와 REVIEW_DATA_DIR을 지정합니다. 실행 권한, 사용량과 관계 상태를 공유하므로 각 에이전트에 별도 예산이 생기지 않습니다. 동시에 같은 소스를 검토하는 것을 권장하지 않습니다. 충돌하면 완료 처리하지 말고 최신 상태를 확인합니다.

기존 Codex 주간 예약이 있다면 Hermes 예약을 중복 생성하지 않습니다. MCP 등록만으로 Hermes의 정기 실행이 시작되는 것은 아닙니다. 테스트에 review_info만 사용하면 검토 예산을 배정하거나 소비하지 않습니다.

원격 Hermes는 Mac의 경로에 직접 접근할 수 없습니다. 해당 호스트에서 접근 가능한 Vault와 런타임을 별도로 준비해야 합니다. 주간 전용 서버는 stdio 방식이며 이 예시가 원격 연결을 자동 구성하지 않습니다. 개인 프로필 설정, 실제 Vault, 색인 DB, 인용 기록은 Git 게시 대상이 아닙니다.
