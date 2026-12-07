# web.session.carry — 노트북 tweb 쿠키를 workspace tweb으로 옮기기

상태: 구현됨 (`design/session-carry` 브랜치). grant(§2.4) 포함. 계약: harness `docs/design/session-surfaces.md` §4.7.
작성: 2026-12-04.

## 1. 결론

- `tweb session carry <ws> <domain…>`을 만든다.
  - 노트북 엔진이 허용 도메인의 쿠키만 읽는다.
  - 노트북 tweb이 `warren ssh <ws> -- tweb __session-import`를 띄운다.
  - 노트북 tweb은 쿠키를 그 프로세스의 stdin으로만 쓴다.
  - workspace tweb 엔진이 쿠키를 **세션 쿠키로** 넣는다.
- 운반마다 노트북 pane에 확인 띠를 띄운다. 사람이 `y`를 눌러야 운반한다.
  - 이유: workspace agent는 `tweb-laptop eval`로 노트북 페이지의 HttpOnly 쿠키를 읽지 못한다. 운반은 HttpOnly 쿠키까지 꺼낸다. 확인 없이 열면 workspace agent의 권한이 커진다.
- 넣는 곳은 **workspace의 tweb pane뿐**이다. warren sidecar 브라우저에는 넣지 않는다.
  - 이유: warren 설계(`workspace-browser.md` Security)가 "sidecar에는 사람의 로그인을 복사하지 않는다"고 정했다. 이 결정을 바꾸는 일은 platform-tools 몫이다.
- transport는 `tweb watch`와 같다. `warren ssh --no-companions <ws> -- "tweb __<relay>"`에 JSON 줄을 stdin/stdout으로 주고받는다. Link(§4.1)가 생기면 둘 다 Link stream으로 옮긴다.
- 평문 쿠키 저장은 별도 PR로 고친다. Electron fuse `EnableCookieEncryption`을 켜고 macOS Keychain 키를 쓴다(§6).

## 2. 흐름

```
노트북                                                     workspace
tweb session carry default .airbusan.com
  1. config에서 default의 허용 도메인을 읽는다
  2. 기본 거부 목록(SSO)과 대조한다
  3. 노트북 pane에 확인 띠: "carry .airbusan.com (12 cookies) → default? y/n"
  4. 엔진이 session.cookies.get으로 해당 도메인만 읽는다
  5. warren ssh --no-companions default -- "tweb __session-import --pane %N"
       └─ stdin: {"cookies":[…]} 한 줄 ─────────────────▶ 6. 엔진이 session.cookies.set
                                                           (expirationDate 제거)
       ◀─ stdout: {"imported":12,"domains":[…]} ─────────── 7. 값 없이 개수만 답한다
  8. 노트북·workspace 양쪽이 감사 기록을 남긴다
```

### 2.1 시작하는 쪽

1. **사람이 노트북에서:** `tweb session carry <ws> <domain…> [--pane %N]`. 같은 pane에 확인 띠가 뜬다.
2. **workspace agent가:** `tweb-laptop session carry <domain…>`.
   - `tweb-laptop`은 warren이 쓴 shim이다. broker(`~/.warren/tweb/laptop.sock`)를 거쳐 노트북 pane의 agent socket으로 요청을 보낸다.
   - 노트북 엔진은 확인 띠를 띄운다. 사람이 `y`를 누르면 1번과 같은 경로로 운반한다.
   - agent는 `{carried: 12}`만 받는다. 값은 agent에게 돌아가지 않는다.
   - 시간 안에 답하지 않으면 거부한다(아래 표: 30초 또는 60초). 오류 문구는 "the person did not confirm the carry"이다.

**사람의 상태에 따라 갈린다.** agent가 요청하면 엔진은 먼저 `python3 ~/.claude/hooks/presence.py --pane %N --json`을 실행한다(harness#10). `human` 값 세 가지를 모두 따로 다룬다(§4.2 escalation 표).

| `human` | 동작 | 시간 제한 |
|---|---|---|
| `present` | 확인 띠를 띄운다 | 30초 |
| `reachable` | 확인 띠를 띄우고, 그 window를 알려 주는 배너를 울린다. 배너는 `notify.py`의 `banner(title, message, pane)`를 쓴다. 배너를 누르면 `cc-focus`가 pane으로 옮겨 준다 | 60초 (window를 옮길 시간) |
| `absent` | 띠 없이 바로 거부한다: "the person is not at the laptop" | — |

- `reachable`은 사람이 노트북 앞에 있지만 tweb pane이 앞에 없다는 뜻이다. 다른 window에 있거나 pane이 분리된 tmux 세션에 있는 경우(why: "clients are attached to other tmux sessions")다. 배너가 pane의 위치를 알려 주므로 두 경우 모두 같은 규칙을 쓴다.
- 배너는 알리기만 한다. 답은 여전히 확인 띠에서만 받는다. 그래서 "tty 키만 답이 된다"는 규칙(§2.2)이 유지된다.
- handoff 큐 항목(§4.5)은 나중에 붙인다.
- 사람이 노트북에서 직접 실행한 carry는 이 검사를 하지 않는다.

`tweb-laptop`은 `TWEB_AGENT_REMOTE=1`을 붙인다. 지금 tweb은 이 값을 읽지 않는다. carry는 이 값이 있으면 요청한 workspace 이름을 확인 띠에 함께 보인다.

### 2.2 확인 띠는 사람의 키만 받는다

노트북 agent도 pane에 입력을 넣을 수 있다. 경로는 tweb agent socket(`press`·`type`·`act`)과 `tmux send-keys` 두 가지다.

1. 띠가 떠 있는 동안 엔진은 agent socket으로 온 입력 method를 모두 거부한다. 오류 문구는 "a carry is waiting for the person's answer"이다. `tweb watch`의 lease 거부(`refusesAgentInput`)와 같은 자리에서 막는다.
2. 띠는 pane frontend가 tty에서 읽은 키만 답으로 받는다. agent socket의 `press y`는 답이 되지 않는다.
3. `tmux send-keys`는 tty로 들어오므로 사람의 키와 구별하지 못한다. 남는 위험으로 문서에 적는다.
   - 줄이는 방법: 답을 `y` 한 글자가 아니라 띠에 표시한 무작위 두 글자로 받는다. agent가 `capture-pane`으로 띠를 읽으면 여전히 뚫리므로 완화일 뿐이다.

### 2.3 쿠키 형식

stdin 한 줄의 JSON이다. 필드는 CDP `Network.CookieParam`과 Electron `cookies.set`이 공통으로 받는 것만 쓴다: `url, name, value, domain, path, secure, httpOnly, sameSite`.

- `expirationDate`는 보내지 않는다. 그래서 workspace에서는 세션 쿠키가 된다.
  - 이유: workspace Linux에는 keyring이 없다. Chromium은 고정 키로만 암호화하므로(basic store) 영구 쿠키는 사실상 평문으로 디스크에 남는다. 세션 쿠키는 엔진이 끝나면 사라진다.
  - 결과: workspace 엔진이 재시작되면 다시 운반해야 한다. 규칙 3(쓰기 직전에 운반)과 맞는다.
- `partitionKey`가 있는 쿠키(CHIPS)는 첫 버전에서 건너뛴다. 개수는 응답의 `skipped`에 넣는다.

### 2.4 기간 한정 허가 (grant)

carry마다 사람에게 묻는 방식은 혼자 일하는 agent를 막는다. 확인 띠는 30초만 기다리고, 사람은 다른 window에 있을 수 있다. 2026-12-07 에어부산 실측에서도 첫 시도가 안내보다 띠가 먼저 떠서 시간 초과로 끝났다. grant는 사람이 한 번 준 답을 정해진 시간 동안 다시 쓴다.

1. agent가 `--grant <기간>`을 붙여 요청한다. 기간은 `90s`·`30m`·`12h`처럼 쓰고, 최대 12시간이다.
2. 확인 띠가 grant를 함께 묻는다: "type kq to allow this and the next 12h of carries".
3. 사람이 코드를 입력하면, 노트북 엔진이 grant를 만든다. grant는 workspace 하나와 도메인 목록으로 이루어진다.
4. grant가 살아 있는 동안 같은 workspace로 가는 carry는 띠 없이 운반한다. 요청한 도메인이 모두 grant의 도메인 안에 있어야 한다.
5. grant가 끝나거나 사람이 `tweb session revoke`를 실행하면, 다음 carry부터 다시 묻는다.

| 규칙 | 이유 |
|---|---|
| grant는 노트북 엔진의 메모리에만 둔다 | 파일로 두면, 사용자 권한으로 도는 아무 프로세스나 grant를 쓰거나 늘릴 수 있다. 메모리는 엔진과 함께 사라진다. workspace 쪽 쿠키가 엔진과 함께 사라지는 것과 같다. 엔진을 재시작하면 다시 묻는다 |
| grant는 확인 띠로만 만든다 | 띠는 pane tty의 키만 받는다(§2.2). agent socket의 `type`은 띠에 닿지 않는다 |
| 도메인은 부분집합만 허용한다 | `.airbusan.com` grant가 다른 사이트를 덧붙인 요청까지 덮으면, agent가 요청 문구만 바꿔 범위를 넓힐 수 있다 |
| 최대 12시간이다. CLI와 엔진이 따로 검사한다 | 하루 일과를 넘기면 다시 묻는다. 엔진 검사는 CLI를 거치지 않은 요청에도 걸린다 |
| `allow_sso`로 연 sign-in 도메인에는 grant를 만들지도 쓰지도 않는다 | 회사 계정 쿠키다. `__carry-plan`이 `sso` 목록을 돌려주고, 엔진은 grant 요청을 거부한다 |
| grant로 운반할 때 presence 검사를 건너뛴다 | presence 검사는 아무도 못 보는 띠를 띄우지 않으려고 있다. 띠가 없으면 판단할 것이 없다 |
| grant로 운반해도 감사 기록과 flash를 남긴다 | 감사 기록에 `allowedBy: "grant"`와 `grantExpiresAt`을 남긴다. grant를 만든 carry에는 `granted`(초)를 남기고, revoke도 기록한다 |
| 같은 workspace·도메인의 grant는 새로 만들면 교체한다 | 목록과 만료 시각이 사람이 마지막으로 고른 값을 보인다. grant를 쓰는 carry는 grant를 늘리지 않는다. 살아 있는 grant가 덮는 요청에 `--grant`를 붙여도 띠 없이 기존 grant로 운반하고 연장하지 않는다. 연장하려면 `revoke` 뒤에 다시 요청한다 |

남는 위험: grant가 살아 있는 동안에는 workspace agent가 허용 도메인의 쿠키를 사람 확인 없이 다시 받는다. 범위는 config의 허용 목록 안이고, 시간은 grant 안이다.

## 3. 규칙과 구현

| §4.7 규칙 | 구현 |
|---|---|
| 1. 프로필 통째 복사 금지, 허용 도메인만 | 엔진이 자기 프로세스 안에서 `cookies.get({})`로 저장소를 읽고 허용 도메인 쿠키만 고른다. 고른 쿠키만 엔진 밖으로 나간다. 파일은 읽지 않는다. (`cookies.get({domain})`은 하위 host의 host-only 쿠키를 빠뜨렸다. e2e에서 확인) |
| 2. stdin·Link로만 | 값은 엔진 → CLI(로컬 unix socket, 0600) → `warren ssh` 자식의 stdin으로만 간다. CLI는 값을 stdout·stderr·로그에 쓰지 않는다. 원격 `__session-import`는 개수만 출력한다. |
| 3. 쓰기 직전에 | 미리 동기화하는 데몬은 만들지 않는다. 명령 한 번이 운반 한 번이다. 세션 쿠키라서 오래 남지 않는다. |
| 4. 기록, 값은 기록 안 함 | 노트북 `~/.local/state/tweb/carry.log`와 workspace의 같은 경로에 JSON 줄을 쓴다: `{at, ws, pane, domains, count, skipped, by: "person"\|"agent-request", confirmed}` |

### 3.1 허용 목록 (custom)

§6 표의 "워크스페이스별 쿠키 운반 허용 도메인"이다. tweb config에 둔다.

```toml
# ~/.config/tweb/config.toml
[carry.workspaces.default]
domains = [".airbusan.com", ".samsungfire.com"]
```

- `.example.com`은 `example.com`과 모든 하위 도메인에 맞는다. `example.com`은 그 host에만 맞는다.
- 목록에 없는 도메인은 거부한다. 오류에 config 경로와 키를 적는다.
- `tweb config set`은 `carry.*` 키 쓰기를 거부한다. 사람이 파일을 직접 편집한다.
- harness#13의 `protected_file_guard.py`가 agent의 이 파일 쓰기를 막는다. 다만 실행 중에 만든 경로는 hook을 지나가므로, tweb 쪽 거부를 함께 둔다.

### 3.2 기본 거부 목록

허용 목록에 있어도 거부한다. 회사 SSO는 다른 IP에서 쓰면 세션 탈취로 보고 로그아웃시킬 수 있다(§4.7 표, [추정]).

- `google.com`, `.google.com`, `.googleusercontent.com`, `.youtube.com` (Google 계정 쿠키가 여기에 있다)
- `.okta.com`, `.oktapreview.com`, `.okta-emea.com`
- `login.microsoftonline.com`, `.live.com`
- `.slack.com` (회사 워크스페이스 세션)

거부 문구는 대신 쓸 capability를 말한다: "use `WARREN_SHARE_TWEB` (drive the laptop browser) or a handoff".

예외는 config에서 사람이 도메인마다 연다: `allow_sso = [".google.com"]`. Google 쿠키는 사용자가 이 줄을 쓰기 전까지 옮기지 않는다.

## 4. 실패와 메시지

| 상황 | 결과 |
|---|---|
| workspace tweb이 carry를 모른다 | "the tweb on <ws> does not know `__session-import`; update it" (watch와 같은 방식) |
| workspace에 tweb pane이 없다 | "open a tweb pane on <ws> first" — 운반은 쓰기 직전에 하므로 pane이 있어야 한다 |
| pane이 여럿이고 `--pane`이 없다 | 목록을 보이고 거부한다 |
| 노트북 엔진이 Chrome 엔진이다 | Chrome 엔진은 CDP `Storage.getCookies`로 같은 일을 한다. 첫 버전은 Electron 엔진만 하고 Chrome 엔진은 거부한다 |
| 해당 도메인 쿠키가 0개 | 운반하지 않고 "no cookies for <domain> on this laptop: sign in here first"라고 답한다 |
| 확인 거부·시간 초과 | 운반하지 않는다. 감사 기록에 `confirmed:false`를 남긴다 |
| agent 요청인데 사람이 `reachable`이다 | 띠와 배너를 함께 띄우고 60초 기다린다 |
| agent 요청인데 사람이 `absent`이다 | 띠 없이 바로 거부한다: "the person is not at the laptop" |

## 5. 범위 나누기

| 누가 | 무엇을 |
|---|---|
| tweb (이 문서) | 노트북 읽기, 확인 띠, transport, workspace tweb에 넣기, 감사 기록, 쿠키 암호화(§6) |
| harness | 허용 목록 파일 보호 hook(harness#13, 리뷰 중). Presence 판정(`presence.py`, harness#10). handoff 큐 항목(§4.5)은 나중에 |
| platform-tools (warren) | sidecar에 넣을지 결정. 지금 설계는 금지한다. 바꾼다면 sidecar 쪽 import를 만들고, stdin 형식(§2.3)을 그대로 받으면 된다. `warren browser cookies push`는 main에 없다 |

## 6. 평문 쿠키 저장 (별도 PR)

실측(japan 세션): tweb 프로필 쿠키 1,930개 중 1,922개가 `value` 칸에 평문이다.

원인: tweb은 패키징하지 않은 Electron을 쓴다. Electron fuse `EnableCookieEncryption`의 기본값은 꺼짐이다. tweb은 이미 같은 방법으로 7번 fuse(`GrantFileProtocolExtraPrivileges`)를 끈다(`crates/tweb-pane/src/engine_app.rs`).

고치는 방법:
1. `engine_app.rs`의 fuse 처리에서 `EnableCookieEncryption` 자리를 `'1'`로 바꾼다. ad-hoc 재서명은 지금처럼 한다.
2. 켜면 Chromium이 macOS Keychain의 "<앱 이름> Safe Storage" 키로 새 쿠키를 암호화한다.

확인할 것 (구현 PR에서 실측):
- `EnableCookieEncryption`의 fuse wire 위치. 기억으로는 1번이지만 확인하지 않았다. 확인된 값은 7번(`GrantFileProtocolExtraPrivileges`)뿐이다. Electron 43의 `FuseV1Options` 순서와 대조한 뒤에 바이트를 바꾼다. 틀리면 매일 쓰는 프로필에서 다른 fuse가 켜진다.
- 첫 실행 때 Keychain 접근 확인창이 뜨는지. ad-hoc 서명은 Electron 버전마다 바뀌므로 Electron을 올릴 때마다 다시 뜰 수 있다.
- 기존 평문 행을 그대로 읽는지, 언제 암호화된 행으로 다시 쓰는지 [추정: 읽기는 되고, 다시 쓰기는 쿠키가 바뀔 때]. 다시 쓰지 않으면 한 번 옮겨 쓰는 단계가 필요하다.
- 사용자가 Keychain 접근을 거부하면 모든 로그인이 풀리는지. 풀린다면 켜기 전에 doctor 검사와 안내를 넣는다.
- Linux에는 keyring이 없으므로 효과가 난독화 수준이다. 그래서 workspace에는 세션 쿠키만 넣는다(§2.3).

이 PR은 사용자의 매일 쓰는 프로필을 바꾼다. 그래서 운반 기능과 따로 낸다. 먼저 격리 프로필(`TWEB_USER_DATA_DIR`)에서 위 네 가지를 잰다.

## 7. 시험 계획 (개인 쿠키를 쓰지 않는다)

1. 격리 노트북 엔진에 가짜 쿠키를 넣는다: `cookies.set({url: "https://carry-test.example/", name: "t", value: <난수>})`. HttpOnly 하나, SameSite 하나를 섞는다.
2. workspace 격리 tmux에 이 브랜치의 Linux arm64 빌드로 pane을 띄운다(`tweb watch` 시험과 같은 rig).
3. `tweb session carry` → 확인 띠 `y` → workspace 엔진에서 `cookies.get`으로 이름·속성을 확인하고, 값은 SHA-256만 비교한다.
4. 확인한다:
   - 노트북 stdout·stderr, 로그, `ps` 인자에 값이 없다. 실행 중 `ps -o args`를 찍고 로그를 grep한다.
   - 거부 목록 도메인이 거부된다.
   - 허용 목록 밖 도메인이 거부된다.
   - 확인 거부와 시간 초과가 거부된다.
   - 띠가 떠 있는 동안 agent socket의 `press y`·`type y`가 거부되고 답이 되지 않는다.
   - `presence.py` 세 값을 각각 흉내 낸다(`TWEB_PRESENCE_CMD`로 바꿔 끼운다): `present`는 띠만, `reachable`은 띠와 배너와 60초, `absent`는 즉시 거부.
   - workspace 엔진을 재시작하면 쿠키가 사라진다.
5. 실제 계정 쿠키 시험은 사용자가 japan 세션에서 고른 사이트로만 한다. Google 쿠키는 사용자가 `allow_sso`를 쓰기 전까지 쓰지 않는다.
