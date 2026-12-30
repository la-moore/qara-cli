# Architecture

`qara` links an agent on this computer (Claude Code, Codex) to Qara CAD open in the browser. The page's side, the tools and what they do are in the repository of the editor, `qara-cad`, expected next to this one: `docs/architecture/agent.md` there.

agent → stdio → `qara mcp` → bridge on `127.0.0.1` → WebSocket → `AgentLink` in the page → `AgentHost` → the answer back.

## From the sources

They run in Node 22.18 or newer, without a build. Start the editor (`npm run dev` in `qara-cad`), then:

- `npm run dev -- --code <code>`: the bridge with the chat in this terminal; the window of the editor gives the same command with its code. An installed `qara` that already runs keeps the bridge: the command then only links the browser and ends.
- `claude mcp add qara -- node <path to qara-cli>/src/cli.ts mcp --site http://localhost:5173`: the MCP server for Claude Code. Another port needs another `--site`.

## Shared with the editor

`src/shared/` holds exact copies of `protocol.ts`, `tools.ts` and `AgentLink.ts` (for the tests only) from `qara-cad/src/agent/`. Never edit them here: change them there and run `npm run sync`. `tests/shared.test.ts` fails when they differ; without the editor beside, as in CI, it is skipped.

A change the other side would not understand raises `PROTOCOL`: the site updates by itself and the program does not, and the older side is asked to update. `hello` and `outdated` never change their form.

## `src/`

It knows nothing of CAD: the tab tells its tools, and `TOOLS` in `shared/tools.ts` is only the list until a tab connects. Its sources run in Node as they are, so only erasable TypeScript (no parameter properties, no enums), imports with `.ts` and nothing of `Bun`. `npm run build` makes the program for this computer with Bun 1.5.0 (`BUN` names it if it is not in `PATH`).

- `bridge.ts`: the server, one on a computer. `/tab` takes pages of trusted sites (`Origin`), `/process` takes processes of the program with the key from `~/.qara/bridge.json` and no `Origin`; `Host` must be `127.0.0.1`. An unlinked page can only send a code: one use, 5 minutes, 5 different mistakes (a window that waits repeats its own code every 2 s). The page makes the code and the installer passes it on (`offer`), or the bridge makes it. The tab the user looked at last gets the calls, so `run` and `undo` name the file they mean (`file`) and are refused when another one is open.
- `link.ts`: a process joins the bridge that runs or holds it itself; when the holder ends, another takes over. `mcp` gives it up to the service, after the calls on their way. With `visit` it only joins: the commands of a terminal.
- `state.ts`: files in `~/.qara`, read by the user only. Of linked browsers only hashes of their keys are kept.
- `mcp.ts`, `cli.ts`: the MCP server and the commands; `serve` is the service. Its log is `~/.qara/qara.log`, without codes or anything of the chat.
- `service.ts`: keeps `qara serve --service` running for this user: LaunchAgent, `systemd --user`, the `Run` key of Windows. Without systemd it runs until the restart of the computer.
- `setup.ts`, `register.ts`: `setup`, `status`, `connect`, `uninstall`. Agents are changed only by their own `mcp add` and `mcp remove`, after a yes, and an entry named `qara` that is not ours stays.
- `update.ts`: looks for a version once a day and when a newer page comes; takes only what is signed by our key, checks that it starts, and restarts when no answer is on its way. [Releases](#releases)
- `chat.ts`: the conversations, one for a tab, kept in memory while the service runs. Only the service has them; a bridge held by `mcp` answers `chatOpen` with null. A tab asks for its conversation by the id in its sessionStorage; a copy of the tab gets a new one.
- `agents.ts`: finds the agents and starts them, below. A process in the background has a short `PATH`, so the usual places are looked in too, and the paths `setup` saw are kept. `claude.ts`, `codex.ts`: the protocols of the two, over `lines.ts`.

- `shared/`: above.

## The agent of the chat

panel → `/tab` → `Chat` → the agent → `qara mcp` with `QARA_CHAT` → `/process` → `Chat` → the same tab.

**What the agent may do.** It is the program the user has installed, unchanged, with the sign-in it has. The agent gets the server `qara_chat` and nothing else; whatever it asks permission for is refused.

- Claude: `claude -p` with `stream-json` both ways. No tools of its own (`--tools ""`), `--strict-mcp-config`, no settings, hooks or plugins of the user. That is a list of what is allowed, so a new version adds nothing by itself. The token goes by the environment, because other users of the computer see the arguments.
- Codex: `codex app-server`. It has no such list. Its tools are switched off by name (`OFF`), and it runs in its own sandbox (`codexArguments`): it reads only itself and an empty folder, writes nothing, has no network. `apply_patch` stays in its list and the sandbox refuses it. The user's servers are switched off by name. Not offered on Windows, where this is not proven.
- After a new version of Codex check again what it sends to the model: point it to a local server in place of the provider, look at the tools in the request, and let that server call `apply_patch`.

## Tests

`npm test`: the bridge with the real `AgentLink` of the page, the chat with false agents (`fakeClaude.mjs`, `fakeCodex.mjs`). They never touch the real `~/.qara`, the start with the system or the settings of agents: the home folder and the start of programs are given as parameters. The installers are tested in `qara-cad`.

## Releases

The files lie in the releases of `la-moore/qara-cli`, which must be public: installers and updates take them without a sign-in. The installers, `public/install.sh` and `public/install.ps1`, are in `qara-cad`, because the site serves them. The address of the files is in `src/update.ts` (`RELEASES`) and in both installers.

Once, before the first release:

1. Make the public repository.
2. `npm run release -- --new-key`: the public key goes into `PUBLIC_KEY` in `src/update.ts`, the private one into the secret `QARA_RELEASE_KEY`. Keep a copy of it outside GitHub: without it the installed programs take no update any more.

A release: raise `version` in `package.json` and push the tag `v<version>` (`.github/workflows/release.yml`). Release it before a site with a new `PROTOCOL`. It runs on Linux, where `rcodesign` signs the programs for macOS without a certificate; try one on a Mac after a release. The programs have no signature of Apple or Microsoft.

The address of the public site is in `SITES` (`shared/protocol.ts`); if it moves, change it in the editor, sync and release the program first.
