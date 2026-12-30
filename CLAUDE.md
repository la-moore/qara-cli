# CLAUDE.md

`qara`: a program that links AI agents on the user's computer (Claude Code, Codex) to Qara CAD open in the browser. A bridge on `127.0.0.1`, an MCP server over stdio, the chat, a background service, updates. The editor is a separate repository, `qara-cad`, expected next to this one.

Read [docs/architecture.md](docs/architecture.md) before changing anything. Update it when a subsystem changes.

```bash
npm run dev -- --code <code>   # the bridge and the chat from the sources, for the dev server of the editor
npm test
npm run typecheck
npm run sync                   # takes src/shared/ from ../qara-cad
npm run build                  # one file for this computer; needs Bun 1.5.0
```

- `src/shared/` is a copy. Never edit it here: change `qara-cad/src/agent/` and sync.
- The sources run in Node 22.18+ as they are: only erasable TypeScript (no parameter properties, no enums), imports with `.ts`, nothing of `Bun`.
- The agent of the chat gets no terminal, no files and none of the user's MCP servers. Settings of agents change only after a yes.
- Tests never touch the real `~/.qara`, the start with the system or the settings of agents.
- Code and comments are in English. Specs and plans in `docs/superpowers/` are in Russian.
- Commit messages are in the style `fix:` / `feat(chat):`.
