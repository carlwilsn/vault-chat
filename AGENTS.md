# vault-chat

Claude Code with a window around it: the box server, the Tauri laptop app, the phone app (alerts, notes) and voice. Read its constitution before changing code: /home/carlwilsn/vc/vaults/vault-chat/Constitution/Principles.md (Carl's two principles, frozen), then Practice.md beside it (how it works now, with the checklist to run before a change). This file is a code map; read the code for how things work.

## Map

- server/: the box. main.ts (boot), http.ts (routes).
  - model/: the shared nouns (settings, notes, alerts, pages, workspace, history, jobs, chats); boxOffers.ts turns each into the box:<noun> offer PluginRead/PluginAct reach.
  - engine/: engine.ts (threads and turns), prompt.ts (role prompt), claude/ (the only code that drives Claude Code: session, backend, side threads, workers).
  - mcp/: the MCP transport; tools are defined in engine/ and server/*Tool.ts (e.g. pluginOffersTool.ts = PluginRead/PluginAct).
  - context/: builder.ts (thread instructions and the per-turn prefix), projects.ts.
  - convlog/: the conversation event log. test/: vitest, context-audit snapshots in test/__snapshots__/.
- src/: the laptop frontend (React). App.tsx, boxChat.ts (feed + intents), convlog/ (the reducer every client folds), plugins/ (app parts app/<name>, placed by places.ts), agencyCoverage.ts (parity map).
- src-tauri/: the native shell (Rust). Every command the frontend invokes must be in lib.rs shell_commands!; after changing a command's signature regenerate src-tauri/shell-abi.json with `npx tsx scripts/shell-abi.ts`.
- phone/: the phone app. voice-pipeline/: voice transport (Python).
- preview/: UI harness with fakes (scenarios in preview/scenarios/). The box keeps one up (vc-preview-warm.service, `node preview/serve.mjs --standing` on :1499) that serves any worktree warm at http://localhost:1499/w-<key>/?scenario=<name>; your first frontend edit opens your tree there and the hook gives you the address. Prove a UI change with RecordUI on it: one action, a few seconds. Never start serve.mjs yourself.
- The Mockup (an app in Carl's Personal vault) is the newest main plus the changes that wait for his yes. Put one there with `~/agent-work/vault-chat/bin/mockup add <branch>`, take it out with `drop`, see them with `list`; after his yes, `mockup submit <branch> "<title>"` ships exactly what he saw. It follows main by itself. Never edit its tree or start another mockup.
- scripts/: release, core bundle (core-publish.ts, core-boot.ts), event-log tools.
- test/harness/: frontend tests (node --test). test/selftest/: the app's self-test step files.

## Test

The box runs the checks, not you. The typecheck of your tree runs beside you and its errors come back with your edits (a hook: never run tsc yourself). The ship runs the gate's six on every submit, with every test file your change reaches (the desktop, phone and server typechecks, `npm run test:harness`, `npm run test:server`, the server build and the core build + boot) and a failure comes back with its log when the box wakes you: run a whole suite only for a reason you state. Before submitting, run once the test files you changed and those that name what you changed or removed, found by grep (`npx vitest run --config server/vitest.config.ts server/test/<file>`; harness: `node --import tsx --import ./test/harness/register.mjs --test test/harness/<file>`). A pass stands until you edit code it reaches: repeat only a new test that has timing or concurrency in it, or a flake you are chasing. Batch independent reads and searches into one message of parallel tool calls.

Test instances never use the live ports 8848/8857.

## Parity gate

server/test/agencyCoverage.test.ts (with src/agencyCoverage.ts: every UI file and control names the offer action it runs or an exemption), test/harness/offerParity.test.ts (a control's data-offer names a real action) and server/test/model.test.ts (every UI action of a noun is reachable in server/model/).

## Ship

Branch agent/<name>, commit, then `~/agent-work/vault-chat/bin/submit <worktree> <name> "<title>"` (rebases on main, pushes, queues the request). A request may queue behind a running ship: the ship puts the branch on the main of its own start, and when that conflicts its error says what to run. Don't wait for ~/agent-work/vault-chat/ship-results/<name>.result yourself: the box saw the submit (a PostToolUse hook), waits for the result (a durable wake, it survives a restart) and wakes the chat that submitted when it lands, which resumes the worker that did; end your turn. The ship runs in its own systemd unit and survives it. On failure read the .log, fix, resubmit. Only the ship script promotes main: never merge or push main, never edit the installed simple-ship copy. The box builds the frontend from main as a hot core bundle and swaps its own server; .github/workflows/ship.yml builds an installer only when the native shell changes.

A UI-only change (every changed file under src/ or test/harness/, none the server or the phone imports) is accepted on the floor checks: the desktop typecheck, the harness tests that reach it, the core build and its boot check, answered by the gate's standing clone in ~20 s when it is warm. Main moves and the Ready card shows then; the server build and server tests run right after in the same ship. When they fail, the result's last line says SLOW CHECKS FAILED AFTER ACCEPTANCE: main has the change, so fix it with the next small change at once.

A trivial UI-only change (a few lines in one or two files, e.g. removing a button) is made in the chat's own turn, not by a worker and with no preview run or test run of your own: edit, commit, submit, then end the turn (the box wakes the chat with the result). The gate's floor checks are its checks; the target is under 45 s from the ask to the card.
