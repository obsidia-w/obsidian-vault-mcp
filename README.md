# Obsidian Multi-Vault MCP

A local TypeScript MCP server for searching and safely managing Markdown notes in an explicit allowlist of Obsidian vaults. It supports stdio for local clients and optional authenticated Streamable HTTP.

## Recommended companion: official Obsidian Connector

**We recommend installing the official Obsidian Connector alongside this MCP server.** 공식 옵시디언 커넥터를 설치해 이 MCP와 함께 사용하는 것을 권장합니다. Install the **Obsidian** plugin from your agent’s directory using [Obsidian’s installation guide](https://obsidian.md/help/connectors). It is optional: installing either component does not install or configure the other.

The [official skills](https://github.com/obsidianmd/obsidian-skills/blob/main/plugins/obsidian/README.md) teach the agent Obsidian Markdown, Bases, and JSON Canvas. This independent MCP server supplies scoped vault tools and protected writes. Use the skills for format guidance; route vault operations through the MCP rather than granting a second, unrestricted write path. The CLI skill needs a running Obsidian app with its CLI enabled; the local Markdown MCP does not.

**Available on the connector integration branch (not a tagged release):** `recall_context` returns up to three current excerpts from one opted-in vault and its approved folders. `export_context_canvas` writes one new `.canvas`, only when requested, under a configured output folder. Both tools use local stdio, not HTTP. Canvas export currently requires Linux; compatibility with the Obsidian desktop app has not been tested. [Setup and design (한국어)](docs/connector-integration.ko.md).

## Features

- Search one vault or search across selected/all allowlisted vaults.
- Read notes, list notes and folders, and find backlinks.
- Create, append, edit sections, rename notes, update tags, link notes, and manage daily notes.
- Require explicit vault IDs when multiple vaults are configured.
- Enforce per-vault read-only settings, safe relative paths, revision checks, backups, and no-delete behavior.
- Provide a workflow skill for context-based links when an agent saves a note.

## Requirements

- Node.js 22.13 or newer (Node 24 tested).
- An MCP client configured to start a local stdio server, or a secured HTTP deployment.

## Quick start

```sh
npm ci
npm test
cp config/vaults.config.example.json config/vaults.local.json
```

Edit `config/vaults.local.json` with absolute paths to the vaults you intend to allow. Keep `readOnly: true` until you deliberately enable writes for a vault. Set `VAULTS_CONFIG` in your MCP client's server environment to the absolute path of this JSON file.

```json
{
  "mcpServers": {
    "obsidian-vault": {
      "command": "node",
      "args": ["/absolute/path/to/obsidian-vault-mcp/dist/index.js"],
      "env": {
        "VAULTS_CONFIG": "/absolute/path/to/obsidian-vault-mcp/config/vaults.local.json"
      }
    }
  }
}
```

See `docs/` and `examples/` for tool reference, transport and recovery details. Start with `list_vaults`, then pass the selected vault ID to vault-specific tools.

## Context-based note links

When an agent handles a save request, the included workflow searches the target vault, reads relevant candidate notes, and adds a small set of grounded wiki links with explanations. It avoids weak matches and duplicate links. This is an agent workflow, not a background file watcher. The agent does not automatically edit every counterpart note; Obsidian backlinks expose incoming links.

Install `skills/obsidian-multi-vault/SKILL.md` in the agent's skill directory and configure it for the session. For Hermes, add `obsidian-multi-vault` to `skills.auto_load` in the active profile.

## Weekly maintenance

Version 1.4.0 checks filesystem modification metadata before reading any note body. The first scan establishes a metadata-only baseline; only subsequently new or changed notes enter the review queue. Weekly candidate discovery uses titles/paths, avoiding full-vault content and backlink scans. At most three relevant candidate bodies may be read to validate relationships. Schedule the bounded workflow in one agent, such as Codex or Hermes. The helper does not create a schedule by itself. See [weekly review and token budget](docs/weekly-review.md) for the note structure, setup, state handling, limits, and agent instructions.

## Privacy

The repository intentionally excludes `config/vaults.local.json`, `.env`, credentials, user-specific Hermes profiles, and personal vault notes. Each user creates a local allowlist from the example file. Search and note contents remain on the machine running the server unless the connected model/client receives the requested tool result.

## Managed note format

Version 1.5.0 adds `add_related_note`: preserve user body and YAML, append only to a marked related-notes block, and require current evidence and hashes from both notes. Typo expansions may be recorded privately by the weekly helper without changing the original spelling. See [format and correction workflow](docs/note-format.md). Semantic indexing and an Obsidian sidebar are not included in this version.

## Indexed weekly review (v1.6.0)

The dedicated `dist/review-index.js` server adds local SQLite FTS5 body search, durable relationship feedback, and enforced per-run capabilities. It exposes no generic writes or feedback changes in weekly mode. Unchanged note files are not reread. Initial indexing is local-only and preserves old pending work when a legacy state is supplied. See [setup, limits, privacy, migration and feedback](docs/indexed-review.md). This supersedes the title-only weekly workflow; the old helper remains available for compatibility, not as the scheduled path.

## Hermes integration (v1.6.1)

See [Hermes setup and shared review state](docs/hermes-setup.md) and the [two-server configuration example](examples/hermes-config.yaml). This patch documents profile reloads and separates ordinary editing from bounded weekly review.
