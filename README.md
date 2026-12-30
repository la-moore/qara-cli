# qara

Lets an AI agent on your computer (Claude Code, Codex and other MCP clients) build and change models in Qara CAD ([qara.la-moore.ru](https://qara.la-moore.ru)) open in Chrome, Edge or Firefox.

In Qara CAD open a part, press the **AI** button at the top left and run the command shown there. It installs one file for your user, without the rights of an administrator, and starts it in the background.

- `qara status`: what runs and which agents are found.
- `qara connect`: a code to link another browser. `--reset` unlinks all.
- `qara mcp setup`: adds Qara to Claude Code and Codex for their own terminal. Other clients: the command `qara mcp` (stdio).
- `qara update`: takes the latest version now; it is also looked for once a day, and only one signed by us is taken.
- `qara uninstall`: removes everything.

The chat starts the Claude Code or Codex you have installed, with the sign-in it has. The agent gets only the tools of Qara CAD: no terminal, no files, no web, none of your other MCP servers. Codex is not offered in the chat on Windows.

The connection stays on this computer (`127.0.0.1`), only for browsers you linked. The keys are in `~/.qara`. The program sends no telemetry and writes no messages, calls or pictures to the disk.

From the sources: `npm install`, then `npm run dev -- --code <code>`. See [docs/architecture.md](docs/architecture.md).
