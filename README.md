# Flow

Flow records browser and desktop workflows, creates structured step documents and agent interfaces, and enables browser control only after pairing and an explicit owner grant. It is an application for Command Core, with Chromium and Firefox extensions.

## Components

| Component | Path | Version |
| --- | --- | --- |
| Command Core application | `crewApp/` | 2.2.0 |
| Chromium extension | `extension/` | 0.1.6 |
| Firefox extension | `extension-firefox/` | 2.1.6 |

The packaged extension copies live in `crewApp/extensions/`.

## Installation

Use Command Core 0.7.0 or newer and its supported Python environment. The MCP command in `crewApp/app.json` must resolve to the interpreter that can import `codex_crew`. On systems where the executable is named `python3` or is bundled with Command Core, configure that interpreter explicitly in the installed app. The app is disabled by default until the owner enables it.

* Chromium: open the browser extension manager, enable developer mode, and load the unpacked `extension/` directory.
* Firefox: open `about:debugging#/runtime/this-firefox` and load `extension-firefox/manifest.json` temporarily. Persistent installation requires a Mozilla signed extension.

The bridge listens on loopback only at `127.0.0.1:32146`. Approve pairing in the Flow page. Reconnection requires the existing pairing token; new pairing requests always need owner approval. Grant browser control in extension settings only when needed. Revocation stops new commands. Prefer time limited grants over permanent access.

## Platform support

The browser extensions use browser APIs on Windows, macOS and Linux. The backend resolves user data and browser installations for all three systems. Windows foreground window detection remains Windows specific. Screenshots depend on Pillow and operating system permissions; macOS screen recording permissions and Linux display server restrictions may apply. Automatic debug listener discovery is Windows specific; explicit Flow launched profiles and known debug ports are supported by the portable discovery path. This is not a standalone desktop installer.

Runtime verification on each operating system is required before a stable release. See `RELEASE_CHECKLIST.md`.

## Tests

Install Node.js 20 or newer and Python 3.10 or newer. Use a dedicated test environment. For browser UI fixtures install Playwright and its Chromium browser, using `npm ci` if a reviewed lockfile exists, otherwise `npm install --no-save playwright` and `npx playwright install chromium`. Use `FLOW_TEST_BROWSER` to select an explicit trusted browser binary if necessary.

Run `node tests/run_tests.mjs` for extension tests. Run the Python tests through the Command Core interpreter with `python crewApp/tests/run_tests.py`. No GitHub Actions are required. Live tests are separate and must use an isolated test browser profile.

## Privacy and security

Recordings, screenshots and network captures may contain sensitive information even when credential redaction is enabled. Use synthetic data for tests. Never commit runtime artifacts, tokens, credentials or personal browser profiles. Unredacted capture is owner only. Report vulnerabilities privately rather than including sensitive data in a public issue. See `SECURITY.md`.

## License

Flow is licensed under the MIT License. See LICENSE. The MIT notice for inherited code is retained in THIRD_PARTY_NOTICE-ListeriaAWS-MIT.txt.