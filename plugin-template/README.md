# Obsidian Vault Assistant

버전 1.2.0. 저장할 때 문맥 기반으로 기존 노트에 연결하는 Multi-Vault 워크플로 플러그인 패키지입니다.

저장 요청은 기본적으로 같은 Vault의 후보 검색 → 본문 확인 → 관련 링크 최대 5개와 연결 이유 작성 → 저장 → 백링크 검증을 포함합니다. 관계가 약하면 링크를 만들지 않습니다. 기존 노트들을 역방향으로 수정하지 않아도 백링크로 새 노트를 찾을 수 있습니다. 원문 그대로 저장하거나 링크 없이 저장하라는 요청은 우선합니다.

이 절차는 AI에게 저장을 요청할 때 실행됩니다. Obsidian 앱에서 직접 편집한 파일을 감시하지 않으며, 모델이 후보의 관계를 판단하므로 완전성이나 정확성을 보장하는 강제 저장 훅은 아닙니다. 읽기 전용 Vault에서는 저장 없이 초안을 제시합니다.

기본 ZIP에는 `plugin.json`과 `skills/obsidian-vault-workflow/SKILL.md`가 있습니다.
**MCP 연결은 별도입니다.** 이 ZIP을 등록하는 것만으로 사용자 컴퓨터의 Vault에 접근하거나 서버가 배포되지는 않습니다. 먼저 동봉 프로젝트의 README에 따라 허용할 Vault를 `vaults.local.json`에 등록하고 로컬 MCP를 연결하세요. 여러 Vault를 쓸 때는 `list_vaults`로 목록을 확인하고 각 작업에 Vault ID를 명시합니다.

실제 인증된 HTTPS MCP endpoint가 준비되면 프로젝트의 `scripts/package_plugin.py --endpoint ...`로 `mcp.json`이 포함된 ZIP을 생성할 수 있습니다. 예시 주소나 토큰은 기본 패키지에 넣지 않았습니다. 터널 식별자를 HTTPS URL로 바꾸어 넣으면 안 됩니다. 계정별 터널 연결은 ChatGPT에서 별도로 구성하세요.

Plugin Creator에 업로드할 수 있는 소스 형식입니다. 플러그인 등록과 MCP 연결은 서로 별개이며, 등록된 플러그인에서도 로컬 서버 또는 인증된 원격 MCP 연결을 따로 구성해야 합니다.
