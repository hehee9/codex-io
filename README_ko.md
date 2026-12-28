# Codex IO

[English](README.md) | **한국어**

Windows에서 Codex로 데스크톱 앱과 로그인된 Chrome을 제어하는 로컬 MCP 서버입니다. 필요한 도구만 골라 설치하거나 둘 다 사용하실 수 있습니다.

## Codex 내장 도구와 속도 비교

OpenAI의 언어 모델 전체를 조사해 Google Sheets에 정리하는 과제를 GPT-6.3 Astra Medium에게 시켰을 때, 각 도구별로 아래와 같은 시간이 소요됩니다.

| Codex 내장 도구 | Codex IO | 소요 시간 |
| --- | --- | ---: |
| Chrome: 15분 20초 | Chrome IO: 5분 32초 | **-64%** |
| Computer Use: 37분 37초 | Computer IO: 8분 23초 | **-78%** |

Codex 내장 Computer Use 및 Chrome 확장 프로그램과 Skydive에서 영감을 받아 제작되었습니다.

| 도구 | 할 수 있는 일 |
| --- | --- |
| [Computer IO](computer-io/docs/입출력.md) | Windows 앱의 버튼과 입력란을 찾아 키보드와 마우스로 조작하고 화면 변화를 확인합니다. |
| [Chrome IO](chrome-io/README.md) | 보고 있는 탭과 마우스 포인터를 그대로 둔 채 백그라운드 탭에서 자료를 조사하거나 웹 문서를 편집합니다. |

## 어떻게 시간을 줄이나요?

두 도구는 모델이 다시 판단해야 하는 지점까지 **클릭하고, 화면이 바뀔 때까지 기다리고, 결과를 확인하는 과정**을 한 번의 호출로 처리할 수 있습니다. 예를 들어 사이트에서 검색해 일치하는 문서를 열고 원하는 문단의 본문을 확인하는 데 도구 호출 한 번이면 됩니다.

- **Computer IO**는 Windows가 제공하는 버튼 이름과 활성화 상태를 직접 읽습니다. 그림으로만 표시되는 버튼도 지정한 위치의 색이 바뀌는 순간을 감지할 수 있습니다. 같은 창을 반복해서 확인할 때는 캡처 세션을 재사용하고, GPU에서 필요한 픽셀만 읽거나 바뀐 영역만 잘라 모델에 보냅니다.
- **Chrome IO**는 백그라운드 탭에서 클릭할 때도 화면 갱신을 유지해 버튼이 안정될 때까지 기다리는 시간을 줄였습니다. 페이지 전체가 로드되기 전이라도 필요한 본문이 뜨는 대로 읽을 수 있고, 여러 주소를 한꺼번에 넘기면 최대 4개 탭에서 동시에 읽을 수 있습니다.

개발 중 같은 PC에서 호출 방식별로 3회씩 실행해 비교한 중앙값입니다.

| 테스트 작업 | 단계별 호출 | 한 번에 실행 | 한 번에 실행 + 백그라운드 탭 갱신 최적화 |
| --- | ---: | ---: | ---: |
| Chrome에서 버튼을 순서대로 눌러 4단계 완료 | 16.66초 | 8.11초 | **3.06초** |
| Windows에서 클릭 후 0.75초 뒤에 나타나는 결과 확인 | 2.92초 | **0.82초** | 해당 없음 |

## 시작하기

Windows x64 환경에 Node.js 22.14 이상, Codex CLI, PowerShell 7을 준비하세요. Computer IO로 화면을 캡처하려면 Windows 10 버전 2004(빌드 19041) 이상이 필요합니다. Chrome IO를 사용하려면 Chrome 137 이상이 필요합니다.

GitHub **Releases**에서 `codex-io-windows-x64.zip`을 내려받으세요. ZIP 파일 속성에 **차단 해제**가 표시되면 먼저 체크한 뒤, 계속 사용할 폴더에 압축을 풉니다. `README.md`가 있는 폴더에서 PowerShell 7을 열고 필요한 도구만 등록하면 됩니다. 두 도구가 함께 사용하는 `io-live` 폴더는 그대로 두세요.

### Computer IO

```powershell
codex mcp add computer_io -- node (Resolve-Path .\computer-io\dist\server.js).Path
```

등록을 마친 뒤 Codex 새 대화에서 "computer_io로 열려 있는 창 목록을 보여줘"라고 요청해 보세요. 키보드와 마우스 입력은 실제 창에 전달됩니다. 조작 표시가 떠 있을 때 **Esc**를 누르면 실행 중인 작업을 중단할 수 있습니다.

### Chrome IO

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\chrome-io\install.ps1 -SkipBuild
```

설치와 제거 명령에 포함된 `RemoteSigned`는 해당 PowerShell 프로세스에만 적용되며, 조직의 실행 정책이 우선할 수 있습니다.

1. Chrome에서 `chrome://extensions`를 열고 **개발자 모드**를 켜세요.
2. **압축해제된 확장 프로그램을 로드합니다**를 눌러 `chrome-io\extension` 폴더를 선택하세요.
3. [설치 안내](chrome-io/README.md#설치와-업데이트)에 따라 Codex에서 종료 훅을 검토한 뒤, 새 대화에서 “chrome_io로 열려 있는 탭 제목을 보여 줘”라고 요청해 보세요.

### 플러그인으로 호출하기 (선택)

도구 이름을 직접 입력하는 대신 Codex에서 `@Computer IO`나 `@Chrome IO`로 호출하려면 MCP 서버를 등록한 뒤 해당 플러그인도 추가하세요.

```powershell
codex plugin marketplace add .\computer-io\codex
codex plugin add computer-io@computer-io-local

codex plugin marketplace add .\chrome-io\codex
codex plugin add chrome-io@chrome-io-local
```

### 열린 Chrome 탭 멘션하기 (선택)

**일반 실행:** Chrome IO를 설치한 뒤 Codex 데스크톱 앱의 입력창에서 `@`를 입력하고 **MCP 서버** 목록의 **Chrome IO Tabs**를 선택하세요. 최근 탭 3개가 표시됩니다. 제목이나 주소의 일부를 입력하면 열려 있는 전체 탭에서 검색할 수 있습니다. 이 방식에는 별도 실행기나 플러그인이 필요하지 않습니다.

**바로 검색:** `@` 뒤에 곧바로 제목이나 주소를 입력하려면 Chrome IO 플러그인을 추가하세요. Codex 데스크톱 앱을 완전히 종료한 뒤 배포용 ZIP을 푼 폴더에서 다음 명령으로 실행합니다.

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CodexIO.ps1 -ChromeIOTabs
```

이 옵션을 사용하면 `@` 목록에서 앱과 에이전트 사이에 **Chrome IO**가 표시됩니다. 검색어를 입력하면 일치하는 탭이 다른 검색 결과 아래에 나옵니다. 해당 실행에서만 Codex의 로컬 디버깅 포트를 열고 화면 변화 즉시 반영 기능도 함께 켭니다.

<details>
<summary>소스에서 직접 빌드하기</summary>

Git으로 저장소 전체를 복제한 뒤 루트 폴더에서 PowerShell 7을 여세요. npm과 사용할 도구의 빌드 환경을 준비하고 아래 명령을 실행하면 됩니다.

**Computer IO:** Visual Studio 2022 또는 Build Tools의 **C++를 사용한 데스크톱 개발**에서 MSVC x64/x86 빌드 도구와 Windows SDK를 설치하세요.

```powershell
npm.cmd --prefix .\computer-io ci
npm.cmd --prefix .\computer-io run build
```

**Chrome IO:** Go 1.25.5 이상이 필요합니다.

```powershell
npm.cmd --prefix .\chrome-io ci
npm.cmd --prefix .\chrome-io run build
```

빌드가 끝나면 저장소 루트에서 위의 도구별 등록 절차를 따르세요. 두 도구를 모두 빌드했다면 `.\package-release.ps1`로 실시간 실행기(`Start-CodexIO.ps1`)까지 포함한 배포용 ZIP을 만들 수 있습니다.

</details>

## 화면 변화 즉시 반영 (선택)

Codex가 화면 관찰을 시작하면 두 도구는 바뀐 화면을 현재 또는 다음 도구 호출이 성공할 때 결과에 담아 보냅니다.

모델이 추론하는 도중에도 새 화면을 받아 곧바로 판단을 다시 시작하게 하려면, Codex 데스크톱 앱을 완전히 종료한 뒤 배포용 ZIP을 푼 폴더에서 아래 명령을 실행하세요.

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CodexIO.ps1
```

이 모드는 해당 실행에만 적용되며, 진행 중인 도구 작업은 취소하지 않고 새 화면을 전달합니다.

## 제거

Computer IO는 `codex mcp remove computer_io`로 등록을 해제합니다. Chrome IO는 Chrome에서 확장 프로그램을 삭제한 뒤, `README.md`가 있는 폴더에서 다음 명령을 실행하세요.

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\chrome-io\uninstall.ps1
```

선택 사항으로 추가한 플러그인은 Codex에서 별도로 제거합니다.

## 연락처

gyugyum@gmail.com

## 라이선스

[Apache License 2.0](LICENSE) | [제3자 소프트웨어 고지](THIRD_PARTY_NOTICES.md)
