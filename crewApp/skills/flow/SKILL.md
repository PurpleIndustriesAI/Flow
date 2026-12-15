---
name: flow
description: Record a workflow with Flow (screenshots, events, HAR from every browser in use), read a flow's HAR or step documents, or drive a browser that has the Flow extension paired, through Flow's MCP tools.
---

# Flow

Flow runs inside Crew. Its MCP server (`flow`) is the only route agents use; never
call `127.0.0.1:32146` or `/api/apps/flow` directly.

## Record and read

1. `flow_status` first. It says whether a recording runs and which browsers the HAR
   capture is attached to. Empty `browsers` with `advice` means no browser can be
   captured yet: either the owner's browser has the paired extension (see below), or
   open one with `flow_launch_browser` (Flow profile, loopback debug port, minimized).
2. `flow_record_start {name, fidelity}`: fidelity 9 is the default (headers, redacted).
   10 adds redacted bodies. CF-11 (raw credentials) is owner-only; do not ask for it.
3. `flow_record_stop` finalizes `network.har`, events and the step list. Its reply
   gives `har_entries`, `har_browsers` and, when nothing was captured, `har_advice`.
4. `flow_list`, then `flow_har_summary {flow_id}` or `flow_build_list {flow_id, type}`
   (`standard`, `process_map`, `sipoc`, `current_vs_ideal`, `har_analysis`).

HAR entries carry `_browser` and `_transport` (`cdp`, `bidi`, `extension`). An entry
with `_incomplete` was still in flight at stop; `_synthesized` came from Navigation
Timing because the tab opened before capture attached (no headers).

## Drive a browser through the extension

1. `browser_clients`: paired extensions and which are connected. A `pending` entry is a
   pair request only the OWNER can approve, in the Flow page (Extensions card). Tell the
   owner; never try to approve it.
   A control refusal can mean access is off, expired, or invalid. The owner uses
   Flow Extension Settings to choose 3, 6, or 12 hours, or Permanent, until revoked,
   then selects Grant access. Only the owner grants, renews, or revokes access.
   Do not change extension storage or approve pairing through an agent route.
   Remembered pairing and browser command access are separate. Reconnecting does
   not renew a timed grant.
2. `browser_tool {tool: "observe"}` reads the page: text, headings, interactive elements
   with `ref`s. Refs go stale after any page change, so observe again before acting.
3. Act with `browser_tool {tool, arguments}`: `navigate {url}`, `click {ref}`,
   `type {ref, text}`, `press {key}`, `scroll`, `tab_open {url}`, `screenshot` (returns
   a PNG file path) and the rest listed in the tool description. Pass `client_id` when
   more than one browser is connected.

The extension cannot script browser-internal pages (brave://, chrome://, the web
store); navigate to an https page first. Submitting forms, purchases, messages or
anything outward-facing still needs the owner's go-ahead, the same as any other tool.

## Crew providers and updates

The popup opens Flow in Crew. Open Flow chat there to use the native Crew provider
and model controls. Keep the host admission, account, and confirmation rules.
Do not revive the retired popup provider form or copy provider credentials.

After updating extension files, the owner reloads the extension and reopens its
popup. Verify a connected client, a fresh page observation, and an authorized
harmless action through Flow tools. Passing source tests or a stored access
switch alone does not establish loaded behavior. Preserve active browser tabs.

## Execution boundaries

Navigation, new tabs, new windows, and downloads accept HTTP or HTTPS URLs without
embedded credentials. Blank new tabs and windows are supported. Do not use another
operation to reach a URL that navigation refused.

Screenshots require the requested tab to remain active before and after capture.
If it changes, the screenshot is discarded. Use a fresh page observation and keep
an uncertain action separate from a confirmed result. New windows do not take focus.

For employment work, read the project guide at
D:\projects\Expedient Employment\docs\FlowBrowserGuide.md. Browser access does not
replace the exact application approval, private sign in, or submission receipt.

## Pairing and page listener recovery

Concurrent startup and popup pairing attempts share one pending request. The
popup links directly to the Crew Flow approval page. Pairing still needs the
owner's decision and retains its existing expiry.

If an observation fails because its page listener is absent after an extension
reload, the worker can restore the shipped listener once in an allowed HTTP or
HTTPS frame, then retry the read once. It rechecks browser consent and page
restrictions. It never replays an action or retries a policy denial.

Use browser_clients diagnostics.extension_version to distinguish installed files
from the loaded worker. Confirm a real page result before claiming live recovery.
