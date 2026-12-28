# Codex IO

**English** | [한국어](README_ko.md)

Local MCP servers for controlling Windows desktop apps and your signed-in Chrome browser from Codex. Install only the tool you need, or use both together.

## Speed vs. Codex's Built-in Tools

Here's how long each tool took when GPT-6.3 Astra Medium was asked to research all of OpenAI's language models and compile the results in Google Sheets.

| Codex built-in tool | Codex IO | Change in time |
| --- | --- | ---: |
| Chrome: 15m 20s | Chrome IO: 5m 32s | **-64%** |
| Computer Use: 37m 37s | Computer IO: 8m 23s | **-78%** |

Inspired by Codex's built-in Computer Use and Chrome extension, as well as Skydive.

| Tool | What it does |
| --- | --- |
| [Computer IO](computer-io/docs/입출력.md) | Finds buttons and input fields in Windows apps, controls them with keyboard and mouse, and checks screen changes. |
| [Chrome IO](chrome-io/README.md) | Researches pages or edits web documents in background tabs while leaving your active tab and mouse pointer untouched. |

## How It Saves Time

Both tools can **click, wait for the screen to change, and check the result in one call** until the model needs to make another decision. For example, a single call can search a site, open the matching document, and verify the relevant passage.

- **Computer IO** reads button names and enabled states directly from Windows. For buttons rendered only as graphics, it can detect the moment a pixel changes color at a specified position. When checking the same window repeatedly, it reuses the capture session and reads only the needed pixels from the GPU or sends only the changed region to the model.
- **Chrome IO** keeps background tabs rendering during clicks so it spends less time waiting for buttons to stop moving. It can read a passage as soon as it appears, without waiting for the whole page to load. Give it a list of URLs and it can read up to four tabs at once.

These development tests compare call strategies. Times are medians from 3 runs per approach on the same PC:

| Test task | Step-by-step calls | Single-call execution | Single-call + background tab refresh optimization |
| --- | ---: | ---: | ---: |
| Click buttons in sequence to complete 4 steps in Chrome | 16.66s | 8.11s | **3.06s** |
| Verify a result appearing 0.75s after clicking in Windows | 2.92s | **0.82s** | N/A |

## Getting Started

On Windows x64, you need Node.js 22.14 or later, Codex CLI, and PowerShell 7. Screen capture in Computer IO requires Windows 10 version 2004 (build 19041) or later. Chrome IO requires Chrome 137 or later.

Download `codex-io-windows-x64.zip` from GitHub **Releases**. If **Unblock** appears in the ZIP file's Properties, check it before extracting, then extract the archive to a folder you plan to keep. Open PowerShell 7 in the folder containing `README.md` and register only the tools you need. Keep the shared `io-live` folder intact.

### Computer IO

```powershell
codex mcp add computer_io -- node (Resolve-Path .\computer-io\dist\server.js).Path
```

After registering, start a new Codex conversation and ask: "Use computer_io to show the list of open windows." Keyboard and mouse input is sent to the real window. Press **Esc** while the control indicator is visible to stop the running task.

### Chrome IO

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\chrome-io\install.ps1 -SkipBuild
```

`RemoteSigned` in the install and uninstall commands applies only to that PowerShell process, and your organization's execution policy may take precedence.

1. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
2. Click **Load unpacked** and select the `chrome-io\extension` folder.
3. In Codex settings (**Hooks**) or the CLI (`/hooks`), review and trust the `Stop`, `Interrupt`, and `SubagentStop` hooks linked to `chrome_io.turn_ended` (see the [Chrome IO setup guide (Korean)](chrome-io/README.md#설치와-업데이트) for update and optional file-upload permission details). Restart Codex if the tool does not appear, then ask in a new conversation: "Use chrome_io to show the titles of open tabs."

### Calling via Plugins (Optional)

To invoke `@Computer IO` or `@Chrome IO` in Codex instead of typing tool names directly, register the MCP server first and then add the corresponding plugin.

```powershell
codex plugin marketplace add .\computer-io\codex
codex plugin add computer-io@computer-io-local

codex plugin marketplace add .\chrome-io\codex
codex plugin add chrome-io@chrome-io-local
```

### Mention an Open Chrome Tab (Optional)

**Standard launch:** After installing Chrome IO, type `@` in Codex Desktop and select **Chrome IO Tabs** under **MCP servers**. Pick one of the three most recent tabs or type part of a title or URL to search all open tabs. No separate launcher or plugin is required.

**Direct search:** To type a title or URL immediately after `@`, add the Chrome IO plugin and quit Codex Desktop completely. From the extracted release folder, start Codex with:

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CodexIO.ps1 -ChromeIOTabs
```

The **Chrome IO** section appears between Apps and Agents in the `@` menu. Once you type a query, matching tabs appear below other results. This option opens a local Codex debugging port and enables immediate screen updates for this launch only.

<details>
<summary>Build from source</summary>

Clone the full repository with Git and open PowerShell 7 in the repository root. Set up npm and the build environment for the tools you want to build, then run the matching commands below.

**Computer IO:** Install the MSVC x64/x86 build tools and Windows SDK from **Desktop development with C++** in Visual Studio 2022 or Build Tools.

```powershell
npm.cmd --prefix .\computer-io ci
npm.cmd --prefix .\computer-io run build
```

**Chrome IO:** Requires Go 1.25.5 or later.

```powershell
npm.cmd --prefix .\chrome-io ci
npm.cmd --prefix .\chrome-io run build
```

Once the build finishes, follow the per-tool registration steps above from the repository root. If you built both tools, you can run `.\package-release.ps1` to create the release ZIP including the live launcher (`Start-CodexIO.ps1`).

</details>

## Immediate Screen Updates (Optional)

When Codex starts observing the screen, both tools include the updated screen in the result of the current or next successful tool call.

To let Codex interrupt its reasoning and resume with the updated screen, quit the Codex desktop app completely. Then run this command from the folder where you extracted the release ZIP:

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CodexIO.ps1
```

This mode applies only to that launch and delivers updated screens without cancelling running tool operations.

## Uninstall

Unregister Computer IO with `codex mcp remove computer_io`. For Chrome IO, remove the extension in Chrome and run the following command from the folder containing `README.md`:

```powershell
pwsh -NoProfile -ExecutionPolicy RemoteSigned -File .\chrome-io\uninstall.ps1
```

Remove any optional plugins separately in Codex.

## Contact

gyugyum@gmail.com

## License

[Apache License 2.0](LICENSE) | [Third-party notices](THIRD_PARTY_NOTICES.md)
