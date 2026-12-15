# Flow requirements

This file describes the functional requirements for Flow.

## R1 Interfaces: agent CLIs from recorded flows

1. Besides a flow, its Lists and its Script, Flow builds an agent CLI for each flow, in the style of
   CLI Anything (github.com/HKUDS/CLI-Anything, Apache 2.0; conventions only, no code copied).
2. Inputs: everything that made the flow: the HAR (`network.har`, or `har-entries.jsonl` while live),
   the coalesced steps (`flow.json`) and `session.json`.
3. Output per flow under `the Flow user data directory under `interfaces/<flow_id>/``: `flowcli.py` (standard library
   only), `manifest.json` and `SKILL.md` for agents.
4. CLI conventions: one subcommand per distinct API endpoint (method, host, path template); `describe`
   prints the machine readable manifest; `steps`; a global JSON flag; a REPL when run with no arguments.
5. Safety: every command only plans its request unless the caller asks for live; anything other than
   GET or HEAD also needs confirm; credentials never come from the HAR and are never stored; a live
   call reads them from `FLOWCLI_COOKIE` or `FLOWCLI_HEADERS`. Static assets, analytics, redirects,
   preflight and page loads are left out. Recorded values are not written into the CLI.

## R2 Interfaces page

A section named Interfaces sits right under Scripts in the Flow page. It lists every generated CLI with
its command count, write count, check result and latest model validation, generates one from the
selected flow, validates, and shows each command, the CLI path and the agent skill path.

## R3 Validation, including by models

1. Deterministic: compiles, describes itself, help for every command, every recorded request replays
   through the CLI to the identical method and URL, and an unconfirmed write is refused.
2. Model: a model reads the manifest and skill, picks realistic agent tasks and the exact argv for each.
   Flow dry runs every argv itself and records the score with the model and provider. The model's own
   verdict is never the score.

## R4 Agent access

Agents use the interfaces through Flow's MCP tools: `flow_interfaces`, `flow_interface_generate`,
`flow_interface_call` (dry run unless live), `flow_interface_validate`, `flow_interface_record_validation`.

## R5 Branding

Listeria and ListeriaAWS branding is fully replaced by Flow in the extensions, the Crew app, its MCP
tools, skills and docs. Internal ids that callers depend on change only with their callers.

## R6 Providers and models

1. OpenCode CLI is a selectable provider in Flow, with OpenCode Go working.
2. Flow and Command Core model selection offer GLM 5.3 orchestration: GLM 5.3 orchestrates and
   GLM 5.3 Flash runs subagents and workers. Command Core bot chats on the OpenCode CLI get it too.
3. Provider and model changes are logged and visible in the AI Usage app.
