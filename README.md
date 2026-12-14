<p align="center">
  <img src=".github/assets/simplifind-social-card.svg" alt="Simplifind — Simply find your Obsidian notes, by meaning, not just keywords." width="640">
</p>

<p align="center">
  <a href="https://github.com/boyscout99/simplifind/actions/workflows/ci.yml"><img src="https://github.com/boyscout99/simplifind/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/boyscout99/simplifind/releases/latest"><img src="https://img.shields.io/github/v/release/boyscout99/simplifind?color=7C3AED&labelColor=1E1B2E&label=release" alt="Latest release"></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/obsidian-1.11.4%2B%20desktop-7C3AED?labelColor=1E1B2E" alt="Obsidian 1.11.4+ desktop"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7C3AED?labelColor=1E1B2E" alt="License"></a>
  <br>
  <a href="#getting-started"><b>Getting started</b></a>
  &nbsp;·&nbsp;
  <a href="#commands"><b>Commands</b></a>
  &nbsp;·&nbsp;
  <a href="#settings"><b>Settings</b></a>
</p>

**Simplifind** brings hybrid semantic and keyword search to Obsidian.

Obsidian's built-in search only matches the exact words you type. Simplifind
finds the note you mean, even when it uses different words. It combines keyword
and vector search, follows wikilinks and shared tags, then reranks the results.
Everything runs on your machine.

The search itself is done by [obsearch](https://github.com/boyscout99/obsearch), a local server that indexes your vault. Simplifind is the Obsidian plugin that allows you to use it directly in the app.

- **Search modal.** Type a query and get ranked hits with excerpts. Press
  `Enter` to open the note *at the matched passage*, or `Cmd/Ctrl+Enter` to
  open it in a new tab.
- **Related notes pane.** A right-sidebar view that follows the active note and
  lists its tags, backlinks, outgoing links and connected notes.
- **Server control.** Start, stop and reindex the obsearch server from inside
  Obsidian, with its state shown in the status bar.

## Contents

- [Requirements](#requirements)
- [Installation](#installation)
- [Getting started](#getting-started)
- [Usage](#usage)
- [Settings](#settings)
- [Privacy and security](#privacy-and-security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Requirements

- Obsidian **1.11.4** or later, on desktop.
- **[uv](https://docs.astral.sh/uv/getting-started/installation/)**. The plugin
  runs obsearch (a Python package on PyPI) through `uvx`, which downloads and
  caches a compatible release the first time. You don't install obsearch
  yourself. If uv is missing, **Start server** shows you the one-line installer.
- If you have configured obsearch to embed with Ollama rather than its default
  local backend, Ollama must be running too.

## Installation

**Community plugins browser.** Search for *Simplifind* (once it is listed).

**Manually.** Download `simplifind-<version>.zip` from the
[latest release](https://github.com/boyscout99/simplifind/releases/latest)
and unzip it into your vault's `.obsidian/plugins/` folder. You should end up
with `.obsidian/plugins/simplifind/main.js`.

**BRAT.** Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run
*BRAT: Add a beta plugin for testing*, and enter `boyscout99/simplifind`.
BRAT installs the latest release and keeps it updated.

Then open Settings → Community plugins, turn off Restricted Mode, and enable
**Simplifind**.

## Getting started

### 1. Start the server

**From Obsidian (recommended).** Click the obsearch indicator in the status bar,
press **Start server** in Settings → Simplifind, or run
`Simplifind: Start server` from the command palette.

If uv isn't installed, the plugin tells you how to install it, then you press
**Retry**. You don't need to restart Obsidian.

The first time, the plugin asks you to confirm the exact program and arguments
it will run. It remembers your approval outside the vault (see
[Privacy and security](#privacy-and-security) for why). The status bar then
shows `off`, `starting…` or `on`.

The very first start downloads obsearch, its dependencies and an embedding
model, so it can take a few minutes. Hover the status bar to see progress. Later
starts take seconds.

### 2. Build the index (once per vault)

When the server has no index for this vault yet, the plugin offers to build one
right after it starts. Accept, and a progress bar shows in Settings →
Simplifind → **Index**. You can also run `Simplifind: Reindex vault` at any time.

### 3. Search

Click the ribbon icon or run `Simplifind: Search vault`.

It doesn't matter whether you start Obsidian or the server first. The plugin
connects on first use and reconnects by itself when the server comes back, so
you never need to reload Obsidian.

## Usage

### Commands

| Command | What it does |
|---|---|
| `Simplifind: Search vault` | Opens the search modal (also on the ribbon icon) |
| `Simplifind: Show related notes` | Opens the related notes pane in the right sidebar |
| `Simplifind: Start server` | Starts obsearch for this vault |
| `Simplifind: Stop server` | Stops a server that the plugin started (only listed while one is running) |
| `Simplifind: Reindex vault` | Rebuilds the index without restarting the server (only listed while the server is running and no rebuild is in progress) |

### Search

Searches run after you have typed at least three characters and paused for
350 ms. Every search embeds the query, so the plugin doesn't search on every
keystroke.

Each hit shows its title, score, path and excerpt. Press `Enter` to open the
note scrolled to the matched passage, or `Cmd/Ctrl+Enter` to open it in a new
tab. If the passage can't be located, the note opens at the top.

Errors, such as an unreachable server or a rejected token, appear as a row in
the result list rather than as a toast, so you can't miss them.

### Related notes

Run `Simplifind: Show related notes` to open the pane in the right sidebar. It
follows whichever note is active and shows its tags, **Backlinks**, **Outgoing
links** and **Connected** notes. Click an entry to open it (`Cmd/Ctrl`-click opens a new tab). The lookup needs no
embedding call, so it is cheap. Results are cached per note and refreshed when
that note is edited.

### Keeping the index fresh

The **Index** section in settings (Settings → Simplifind → Index → Freshness)
shows:

- the index size and when it was last built;
- how many notes have **changed since** then (also shown as `· N stale` in the
  status bar);
- how many notes have **no vectors**, meaning semantic search cannot see them.

**Reindex now** rebuilds the index in place and shows a progress bar. Only
changed notes are re-embedded, so a routine rebuild takes seconds. The first
build of a vault takes longer.

Some caveats about these numbers:

- **The changed-since count is approximate.** It compares each note's
  modification time with the time of the last build. On macOS a rename does not
  change the modification time, so renamed notes are not counted. With a remote
  endpoint, a difference between the two machines' clocks makes the count
  unreliable. On the `public` profile, notes excluded by the privacy rules are
  never indexed, so they stay counted forever.
- **The no-vectors count should be zero.** If it equals your whole vault, the
  last rebuild ran with no embedding backend reachable. Start that backend (for
  example Ollama) and reindex. If a rebuild writes no vectors, the plugin tells
  you rather than reporting success.

### Running the server yourself

You don't need this if you start the server from Obsidian. It's for running
obsearch in a terminal instead, for example a development build, or a server
shared with other MCP clients.

A server you start yourself doesn't get the plugin's access token
automatically. Copy the token from Settings → Simplifind → **Access token**,
then run:

```bash
OBSEARCH_TOKEN=<token> uvx --from 'obsearch>=0.1,<0.2' obsearch serve \
    --transport http --profile full --vault /path/to/your/vault
# → MCP endpoint: http://127.0.0.1:9000/mcp
```

Keep the server on `127.0.0.1`, which is the default. See
[Privacy and security](#privacy-and-security) for why. The plugin never stops
a server it didn't start.

### Choosing a profile

The **Server profile** setting picks what a server started from Obsidian
serves.

- **`full`** (default) serves every note. obsearch's privacy profiles exist to
  keep private notes out of a language model's context. This plugin has no model
  in the loop: it renders results locally, inside an app that already shows
  every note. Filtering here would mostly hide your own notes from you.
- **`public`** applies obsearch's privacy rules (folders, tags and a frontmatter
  flag). Choose it if you share the token with other tools and don't want them
  to see private notes.

A profile change takes effect the next time the server starts. Indexes are
built per profile, so the first time you start a `public` server, the plugin
offers to build its index.

## Settings

| Setting | Default | Notes |
|---|---|---|
| MCP endpoint | `http://127.0.0.1:9000/mcp` | Must match the running server. You'll be asked to confirm a non-loopback address before it is used |
| Results per search | `10` | Number of hits to request (1–50). Higher is slower |
| obsearch command | `uvx --from obsearch>=0.1,<0.2 obsearch` | The program **Start server** runs. It is pinned to the obsearch releases this plugin version is tested with, because the plugin parses obsearch's output. You confirm it before it first runs, and again after any change. A bare program name is looked up on `PATH` and where uv and Homebrew install; a leading `~` is expanded. Quoting is not supported, so a path can't contain spaces. A saved `uvx obsearch` from an older version is upgraded to the new default |
| Server profile | `full` | `full` serves every note. `public` applies the privacy rules |
| Access token | generated | Kept in Obsidian's secret storage, not in the vault. You can show it, copy it, paste in a server's own token (at least 16 characters), or **Regenerate** it. After regenerating, restart any running server |

Below these, the **obsearch server** row shows whether the server is running and
who started it, with a **Start server** or **Stop server** button. While it is
running, it also shows the plugin and server versions (`plugin 0.1.0 · server
0.1.x`), so you can tell which obsearch build is answering. The **Index** section
is described in [Keeping the index fresh](#keeping-the-index-fresh).

When the plugin starts a server, it builds every argument except the command
itself, so the plugin and server settings always match:

- `--vault` is this vault's folder;
- `--host` and `--port` come from the MCP endpoint;
- `--profile` comes from the setting above.

## Privacy and security

- **Network.** The plugin talks only to the MCP endpoint you configure, which
  is `http://127.0.0.1:9000/mcp` by default. It makes no other network
  requests, and it has no telemetry, accounts or analytics. When it starts a
  server through `uvx`, uv (not the plugin) downloads obsearch from PyPI on
  first use, and obsearch downloads its embedding model.
- **Access token.** On first use the plugin generates a random token. It sends
  the token as an `Authorization: Bearer` header on every request, and passes
  it to every server it starts through the `OBSEARCH_TOKEN` environment
  variable. The token never appears in the command-line arguments, so it does
  not show in the confirmation dialog or in `ps`. It is kept in Obsidian's
  secret storage, outside the vault, so it isn't synced or committed with your
  notes.
- **Loopback only.** obsearch speaks plain HTTP, so on a LAN the token and every
  note it returns would cross the network unencrypted. The plugin refuses to
  start a server on a non-loopback address.
- **Running a program.** Plugin settings live inside the vault, so a vault you
  clone or sync could contain any command. The plugin therefore shows the
  resolved program and every argument, and runs nothing until you approve.
  Approvals are stored per command string, outside the vault, so a copied vault
  never arrives pre-approved.
- **Process ownership.** Before starting a server, the plugin checks whether one
  is already answering on the port, so it never starts a second one. It only
  stops a server that it started itself: when Obsidian quits, when the plugin is
  disabled, or when you run **Stop server**. A server that ignores the polite
  stop request is killed after five seconds, so the port is always freed. It
  never starts or stops Ollama.
- **Vault contents.** Search results and related notes come from the obsearch
  server, which indexes the vault on your machine. A `full` server serves every
  note to any client that has the token. See
  [Choosing a profile](#choosing-a-profile).

## Troubleshooting

**"Can't reach obsearch at …"**
The server is not running, or the endpoint in settings does not match it.
Check the `MCP endpoint:` line the server prints on startup. Once the server is
up, search again. You don't need to reload Obsidian.

**"Install uv to run obsearch"**
The plugin couldn't find `uv` on `PATH` or in the places uv and Homebrew install
to (`~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin`, `/usr/local/bin`,
`/home/linuxbrew/.linuxbrew/bin`; on Windows, `~\.local\bin` and
`~\.cargo\bin`).
Obsidian doesn't inherit your shell's `PATH`, so it checks those places itself.
Run one of the installers the dialog shows, then press **Retry**. If you
installed uv somewhere else, set the obsearch command to the full path of
`uvx`.

**"obsearch did not answer within …s"**
A server that keeps printing output (as uv does while downloading) gets up to
ten minutes. One that goes quiet for 30 seconds is treated as failed. The last
lines of its output are included in the message. To see the whole log, enable
the Verbose level in the developer console and look for `[obsearch server]`.

**"Port … is already in use"**
Something other than obsearch is listening on the endpoint's port, such as a
stale process or a server started on a different transport. **Start server**
then offers the nearest free port: accept, and the plugin saves it as the
**MCP endpoint** and starts obsearch there. Other MCP clients (Claude Code,
Claude Desktop) configured for the old port need the new endpoint too; the
dialog has a copy button for it. Or decline, and stop the other program
instead. To see what holds the port: `netstat -ano | findstr :9000` on
Windows, `lsof -i :9000` on macOS and Linux.

**"…rejected this plugin's access token"**
The server was started with a different `OBSEARCH_TOKEN`, often one left over
from before a **Regenerate**. Either restart the server with the token from
settings, or paste the server's token into the **Access token** field.

**"Results are from the "…" vault, not "…""**
The endpoint is serving a different vault. One obsearch process serves exactly
one vault, and every vault's settings start on port `9000`. A second vault left
on the default therefore searches the first one. Give each vault its own port:
in the second vault, set the **MCP endpoint** to, say,
`http://127.0.0.1:9010/mcp`, then **Start server** there. The plugin starts that
vault's server on the new port.

Obsidian's secret storage is shared across all vaults, so the same token works
for every vault's server. Indexes are already separate per vault and per
profile.

**Search returns nothing, or nothing useful**
- Check that the vault is indexed for the profile you are serving. Run
  `Simplifind: Reindex vault` if it is not.
- Check the **no vectors** count in settings.
- If obsearch uses Ollama, check that Ollama is running (`ollama list`).

**A private note is missing from results**
That is the `public` profile doing its job. Switch **Server profile** to `full`
and restart the server.

**The plugin doesn't appear in the list**
The folder under `.obsidian/plugins/` must be named `simplifind`, matching the
`id` in `manifest.json`, and must contain `main.js`. Restart Obsidian after
adding it.

## Development

```bash
git clone https://github.com/boyscout99/simplifind.git && cd simplifind
npm install && npm run build
ln -s "$PWD" /path/to/vault/.obsidian/plugins/simplifind   # folder name must match the manifest id
```

The symlink makes the repo root the plugin folder, so a rebuild takes effect
without copying anything. esbuild bundles `src/` into `main.js` at the repo
root. `main.js` is gitignored, so you must build at least once.

| Script | What it does |
|---|---|
| `npm run dev` | esbuild in watch mode. Rebuilds `main.js` on save |
| `npm run build` | Type-checks, then builds a minified bundle |
| `npm run lint` | ESLint, including `eslint-plugin-obsidianmd` |
| `npm test` | Unit tests (vitest) |
| `OBSEARCH_LIVE=1 npm test` | Also runs the end-to-end test against a running server |
| `OBSEARCH_LIVE=1 npm run test:retrieval` | Retrieval-quality report over `tests/retrieval/retrieval-cases.yaml` |

After a rebuild, run `Reload app without saving` from the command palette. If
you are iterating on the UI, the [Hot Reload](https://github.com/pjeby/hot-reload)
plugin reloads just this plugin instead.

**Test vault.** [`tests/retrieval/test-vault`](tests/retrieval/test-vault) is a made-up vault, and
[`tests/retrieval/config`](tests/retrieval/config) holds the obsearch configs used to index it. Its
expected rankings, and the reasoning behind its contents, are in
[`tests/retrieval/expectations.md`](tests/retrieval/expectations.md).

### Project structure

| File | Responsibility |
|---|---|
| `src/main.ts` | Lifecycle: settings, commands, ribbon, status bar, views |
| `src/mcp-client.ts` | Transport only: JSON-RPC over HTTP and session handling |
| `src/parse.ts` | Parsers for obsearch's text output |
| `src/search-modal.ts` | Search UI: debounce, stale-response guard, rendering |
| `src/related-view.ts` | Sidebar UI: cache, debounce, per-path stale guard |
| `src/open-note.ts` | Finds a hit's passage in the note and opens it there |
| `src/settings.ts` | Settings model and tab |
| `src/server-process.ts` | Spawns `obsearch serve` and waits for it to answer |
| `src/resolve-program.ts` | Finds `uvx` (or any bare program) outside Obsidian's minimal `PATH` |
| `src/endpoint.ts` | Endpoint validation (loopback or not), shared by client and spawner |
| `src/token.ts` | Generating, storing and checking the access token |
| `src/vault-identity.ts` | Detects a server that is serving a different vault |
| `src/index-status.ts` | Readers for `index_status` and `reindex_vault` payloads, plus stale counts |
| `src/freshness.ts` | Index-freshness state: fetch throttling, stale recounts, reindex in flight |
| `src/confirm-modal.ts` | A yes/no dialog that resolves a promise |
| `src/icon.ts` | The plugin's SVG icon |

`parse`, `server-process`, `resolve-program`, `endpoint`, `token`,
`vault-identity`, `index-status` and `freshness` don't import `obsidian`, so vitest can test them
directly.

### Design decisions

**No MCP SDK.** The SDK's HTTP transport uses the global `fetch`. From
Obsidian's renderer, that sends `Origin: app://obsidian.md`, which obsearch's
DNS-rebinding protection rejects with a 421. obsearch also sends no CORS
headers. Obsidian's `requestUrl()` sends the request from the main process
instead, with no `Origin` header and no CORS involved. So the client is
hand-rolled JSON-RPC, and the plugin has no runtime dependencies.

**Results are parsed, not deserialised.** `search_vault` returns compact
markdown designed for an LLM's context window, not JSON. Turning on structured
output there would make it worse for agents. The plugin parses the text instead,
and tests it against fixtures captured from a live server. If obsearch's output
format changes, `npm test` fails, rather than the modal quietly showing nothing.

### Releasing

```bash
npm version patch          # or minor / major; also syncs manifest.json and versions.json
git push --follow-tags     # pushing the tag triggers the release workflow
```

Tags are the bare version (`0.1.0`, not `v0.1.0`), because Obsidian fetches
release assets from the tag that exactly matches `version` in `manifest.json`.

[`release.yml`](.github/workflows/release.yml) checks that the tag matches
`manifest.json` and `versions.json`. It then lints, tests and builds, and
attaches `main.js`, `manifest.json`, `styles.css` and `simplifind-<version>.zip`
to a GitHub release. [`ci.yml`](.github/workflows/ci.yml) runs lint, tests,
build and `npm audit` on every push and pull request. Dependabot keeps the
dependencies and the pinned actions up to date.

## License

[MIT](LICENSE) © Tommaso Praturlon
