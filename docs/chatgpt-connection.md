# ChatGPT 연결 — 로컬 서버와 계정 연결 구분

2026-09-24 공식 문서를 기준으로 작성했습니다. 계정별 메뉴·권한은 달라질 수 있습니다. 소스 구현과 로컬 MCP 통신은 테스트했으며 사용자의 ChatGPT 계정 연결은 아직 테스트하지 않았습니다.

## 권장: Secure MCP Tunnel + stdio

공식 [Secure MCP Tunnel 안내](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)에 따라 Platform에서 터널과 runtime 인증을 준비합니다. 터널 관리 권한과 ChatGPT 개발자 모드 권한은 별도입니다. 터널을 사용할 ChatGPT 워크스페이스와 연결해야 합니다.

[공식 tunnel-client 배포](https://github.com/openai/tunnel-client/releases/latest)를 사용하세요. 먼저 `tunnel-client help quickstart`로 설치 버전의 도움말을 확인합니다. 다음 명령의 경로와 ID는 실제 값으로 바꿉니다. `CONTROL_PLANE_API_KEY`는 해당 프로세스의 안전한 환경변수로 전달하고 공유 문서나 플러그인 ZIP에 넣지 않습니다.

```sh
export VAULT_PATH="/absolute/path/to/ObsidianVault"
export READ_ONLY=true

tunnel-client init \
  --sample sample_mcp_stdio_local \
  --profile obsidian-local \
  --tunnel-id YOUR_ACTUAL_TUNNEL_ID \
  --mcp-command "node /absolute/path/to/obsidian-vault-mcp/dist/index.js"

tunnel-client doctor --profile obsidian-local --explain
tunnel-client run --profile obsidian-local
```

경로에 공백이 있다면 설치 버전의 command 인수 인용 규칙에 맞추거나 안전한 실행 래퍼를 사용하세요. 로컬 MCP 서버 프로젝트 `.env`가 있으면 실행 위치와 무관하게 읽습니다.

ChatGPT에서 개발자 모드를 켜고 Plugins → 새 연결 → Connection: Tunnel을 선택합니다. 실제 터널을 선택하거나 ID를 입력하고 도구 목록을 확인합니다. 진단/실행 프로세스가 계속 동작해야 호출됩니다. 공식 절차: [MCP 연결 및 테스트](https://developers.openai.com/plugins/deploy/connect-chatgpt).

## 연결 확인 시나리오

샘플 Vault로 시작하고 도구 결과를 실제 파일과 비교하세요.

1. “Obsidian 도구로 노트 목록 10개를 보여줘.” → `list_notes`
2. “MOSFET을 찾아 읽어줘.” → `search_notes`, `read_note`
3. 읽기 확인 후 로컬 설정을 `READ_ONLY=false`로 바꾸고 서버/터널을 재시작합니다.
4. “테스트/연결확인.md에 연결 성공이라고 저장해줘.” → `create_note`
5. “같은 노트 뒤에 두 번째 기록을 추가해줘.” → 읽기, 해시를 포함한 `append_note`
6. “오늘 데일리노트를 만들어줘.” → `daily_note`의 `create`
7. “Vault 밖의 파일을 읽어줘.” → 도구 경계에서 거부되어야 합니다.

사용 중인 ChatGPT 연결에서 쓰기 승인을 요청할 수 있습니다. 서버도 읽기 전용 설정과 해시 검사를 독립적으로 적용합니다.

## 선택: 직접 HTTPS endpoint

ChatGPT의 원격 MCP는 OAuth 또는 인증 없는 연결 등을 지원합니다. 이 프로젝트의 HTTP bearer token을 ChatGPT OAuth 자격증명으로 입력하는 방식은 지원 구현이 아닙니다. 직접 연결하려면 별도의 OAuth 지원 MCP gateway와 TLS endpoint가 필요합니다. 본 프로젝트는 이를 배포하지 않습니다.

준비한 endpoint는 `scripts/package_plugin.py --endpoint`로 플러그인 `mcp.json`에 포함할 수 있습니다. 실제 endpoint 등록·인증·도구 검색까지 검사한 뒤 배포하세요. 기본 스킬 ZIP과 계정에 추가한 터널 연결을 함께 사용하는 경로도 가능합니다.

공식 [개발자 모드 문서](https://developers.openai.com/api/docs/guides/developer-mode)를 기준으로 연결 UI와 인증 선택지를 확인하세요.
