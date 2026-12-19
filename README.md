# Folder AI History

A VS Code extension that shows prompts from Codex, OpenCode, and Cursor conversations associated with the currently open workspace folder.

## Use

1. Open a project folder in VS Code.
2. Select the **AI History** icon in the Activity Bar.
3. Browse conversations grouped by tool. Each row shows the tool, prompt count, and date; expand one to see its prompts. Select a prompt to open its full text. Use the refresh button after new conversations are added.
4. Configure sources under Settings > Extensions > Folder AI History.

The extension reads local history files and databases on your computer. It does not upload prompt content. Conversation history is filtered to the active workspace directory (including nested project paths). For a multi-root workspace it currently uses the first folder.

## Local development

```sh
npm install
npm run compile
```

Press F5 in VS Code to launch the Extension Development Host.

## Data locations

- Codex: `~/.codex/sessions/**/*.jsonl`
- OpenCode: common `storage` locations under `~/.local/share/opencode`, `~/.opencode`, and `%APPDATA%/opencode`
- Cursor: `Cursor/User/workspaceStorage/*/state.vscdb`

History storage layouts can change between app versions. Unsupported layouts are skipped without blocking the other sources.

