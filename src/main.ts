/**
 * Plugin lifecycle: settings, commands, ribbon, status bar, view registration.
 *
 * Nothing here talks to obsearch directly. The client is created at load but
 * never connects until the first search, so Obsidian's startup never waits on a
 * server that may not be running, and starting Obsidian before or after
 * `obsearch serve` makes no difference.
 *
 * The one exception is `ServerProcess`, which can *launch* that server on
 * demand — still never at load, and never without the user asking.
 */

import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf, apiVersion, setIcon } from "obsidian";

import {
  confirm,
  confirmInstallUv,
  confirmOtherPort,
  confirmSpawn as askToSpawn,
} from "./confirm-modal";
import { DebugLog, tildify } from "./debug-log";
import { isLoopbackHost } from "./endpoint";
import { IndexFreshness } from "./freshness";
import { OBSEARCH_ICON, registerObsearchIcon } from "./icon";
import { noteCount, parseIndexStatus, parseReindexReport } from "./index-status";
import { ObsearchClient } from "./mcp-client";
import { RELATED_VIEW_TYPE, RelatedView } from "./related-view";
import { SearchModal } from "./search-modal";
import { ProgramNotFound } from "./resolve-program";
import {
  PortInUse,
  ServerProcess,
  findFreePort,
  migrateServerCommand,
  serveTarget,
  type ServerState,
  withPort,
} from "./server-process";
import { DEFAULT_SETTINGS, ObsearchSettingTab, type ObsearchSettings } from "./settings";
import { TOKEN_SECRET_ID, getOrCreateToken } from "./token";
import { VaultGuard } from "./vault-identity";

/**
 * Where a spawn approval is remembered.
 *
 * Deliberately `app.saveLocalStorage` and not `data.json`: the command being
 * approved *comes from* `data.json`, so a settings file that arrived with
 * someone else's vault could otherwise ship itself pre-approved and defeat the
 * prompt entirely. Obsidian keeps this outside the vault folder, so a copied or
 * synced vault carries no approvals with it.
 */
const SPAWN_APPROVAL_KEY = "obsearch-approved-command";

/**
 * How long to wait after the last vault change before recounting stale notes.
 *
 * Longer than the related pane's 200 ms because nothing is waiting on it: the
 * count costs no HTTP, but it does walk every markdown file, and a number in the
 * status bar has no business running on every keystroke of a typed sentence.
 */
const RECOUNT_DEBOUNCE_MS = 2000;

export default class ObsearchPlugin extends Plugin {
  settings: ObsearchSettings = { ...DEFAULT_SETTINGS };
  /**
   * What this plugin and its server have been doing, for "Copy debug info".
   *
   * Mirrored to `console.debug`, so the developer console — at the Verbose
   * level — still shows everything it used to, server stderr included.
   */
  readonly log = new DebugLog(2000, Date.now, (line) => console.debug(`[simplifind] ${line}`));
  server!: ServerProcess;
  freshness!: IndexFreshness;
  private client!: ObsearchClient;
  /** The shared secret with obsearch; lives in SecretStorage, never in data.json. */
  private token = "";
  private guard!: VaultGuard;
  private settingTab!: ObsearchSettingTab;
  private statusBar: HTMLElement | null = null;
  private recountTimer: number | null = null;
  /** The server's latest stderr line while it starts — uv's download progress, on a first run. */
  private startupLine = "";
  /** Profiles already offered a first index this session, so a "not now" sticks. */
  private offeredFirstIndex = new Set<string>();
  /** The endpoint the client, guard and freshness were last built around. */
  private appliedEndpoint = "";

  async onload() {
    // Read on every write, so a replaced token is scrubbed from then on too.
    this.log.setSecrets(() => [
      [this.token, "[token]"],
      [this.vaultPath() ?? "", "<vault>"],
    ]);
    this.log.info(
      "plugin",
      `loaded ${this.manifest.version} on Obsidian ${apiVersion}, ${process.platform}/${process.arch}`,
    );
    await this.loadSettings();
    registerObsearchIcon();
    this.token = getOrCreateToken(this.app.secretStorage);
    this.client = new ObsearchClient(
      this.settings.endpoint,
      this.token,
      this.log.channel("client"),
    );
    this.appliedEndpoint = this.settings.endpoint;
    // Every vault's settings start on the same default port, and one obsearch
    // process serves one vault — so "am I talking to my own vault?" is a
    // question worth asking once per endpoint.
    this.guard = new VaultGuard(
      () => this.client.indexStatus(),
      this.app.vault.getName(),
      this.log.channel("guard"),
    );
    // `index_status` is the cheapest tool obsearch has: no embedding call, so it
    // is a fine readiness probe to poll while the server boots.
    this.server = new ServerProcess(
      () => this.client.indexStatus(),
      (state) => this.onServerStateChange(state),
      (program, args, secretEnv) => this.approveSpawn(program, args, secretEnv),
      // The server logs everything it knows about an index run to stderr. It
      // goes into the debug log, which "Copy debug info" hands over whole and
      // which mirrors to the developer console at the Verbose level.
      (line) => {
        this.log.debug("server", line);
        if (this.server.getState() !== "starting") return;
        this.startupLine = line.slice(0, 120);
        this.renderStatusBar();
      },
      undefined,
      {},
      this.log.channel("process"),
    );
    // Nothing else fetches index status: the status bar and the settings tab
    // both read this one snapshot and are told when it changes.
    this.freshness = new IndexFreshness(
      () => this.client.indexStatus(),
      () => this.client.reindexVault(),
      () => this.client.reindexProgress(),
      () => this.app.vault.getMarkdownFiles(),
      () => this.onFreshnessChange(),
      this.log.channel("index"),
    );

    this.registerView(
      RELATED_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => new RelatedView(leaf, this.client, this.guard),
    );

    this.addRibbonIcon(OBSEARCH_ICON, "Simplifind: Search vault", () => this.openSearch());

    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("obsearch-status-bar");
    this.statusBar.addEventListener("click", () => {
      if (this.server.getState() === "stopped") void this.startServer();
    });
    this.renderStatusBar();

    // Editing a note makes it stale in the index. Recounting is a walk over
    // cached metadata with no HTTP behind it, so these are cheap to listen to.
    // One call per event rather than a loop: `vault.on` is overloaded per event
    // name, and a union of names satisfies no single overload.
    this.registerEvent(this.app.vault.on("modify", () => this.scheduleRecount()));
    this.registerEvent(this.app.vault.on("create", () => this.scheduleRecount()));
    this.registerEvent(this.app.vault.on("delete", () => this.scheduleRecount()));
    this.registerEvent(this.app.vault.on("rename", () => this.scheduleRecount()));

    this.addCommand({
      id: "search-vault",
      name: "Search vault",
      callback: () => this.openSearch(),
    });

    this.addCommand({
      id: "show-related-notes",
      name: "Show related notes",
      callback: () => void this.revealRelatedView(),
    });

    this.addCommand({
      id: "start-server",
      name: "Start server",
      callback: () => void this.startServer(),
    });

    this.addCommand({
      id: "stop-server",
      name: "Stop server",
      // Hidden unless there is a server of ours to stop: stopping one we did not
      // start is not something this command can do.
      checkCallback: (checking) => {
        if (!this.server.isOwned()) return false;
        if (!checking) this.stopServer();
        return true;
      },
    });

    this.addCommand({
      id: "reindex-vault",
      name: "Reindex vault",
      // Hidden without a server to rebuild through, and while a rebuild is
      // already running — the index lock would serialise a second one anyway.
      checkCallback: (checking) => {
        if (this.server.getState() !== "running") return false;
        if (this.freshness.getSnapshot().reindexing) return false;
        if (!checking) void this.reindexVault();
        return true;
      },
    });

    this.addCommand({
      id: "copy-debug-info",
      name: "Copy debug info",
      // A command as well as the settings button, because the settings tab may
      // be the very thing that is broken.
      callback: () => void this.copyDebugInfo(),
    });

    this.settingTab = new ObsearchSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
  }

  onunload() {
    if (this.recountTimer !== null) window.clearTimeout(this.recountTimer);
    // A server we spawned is a child of Obsidian; leaving it running would
    // orphan a process holding the port, and the next start would fail to bind.
    this.server.stop();
  }

  /**
   * Approve launching this command, asking once per distinct command string.
   *
   * The approval stores the exact command it was given, so editing the setting —
   * or a synced settings file changing it underneath you — prompts again.
   */
  private async approveSpawn(
    program: string,
    args: string[],
    secretEnv: string[],
  ): Promise<boolean> {
    // The resolved program is part of the key: a bare `uvx` is looked up, so a
    // different binary turning up earlier on the search path asks again.
    const approval = `${this.settings.serverCommand}\n${program}`;
    if (this.app.loadLocalStorage(SPAWN_APPROVAL_KEY) === approval) return true;
    if (!(await askToSpawn(this.app, program, args, secretEnv))) return false;
    this.app.saveLocalStorage(SPAWN_APPROVAL_KEY, approval);
    return true;
  }

  /**
   * Launch `obsearch serve` for this vault, reporting the outcome as a Notice either way.
   *
   * @param offerPort Whether a taken port may be answered with the offer of a
   *   free one. Off for the retry that offer makes, so a port lost in the race
   *   between finding it and binding it is reported, not offered again forever.
   */
  async startServer(offerPort = true): Promise<void> {
    this.log.info("plugin", "start server requested");
    try {
      const outcome = await this.server.start(
        this.settings.serverCommand,
        this.vaultPath(),
        this.settings.endpoint,
        this.settings.profile,
        this.token,
      );
      this.log.info("plugin", `start server: ${outcome}`);
      new Notice(outcome);
      // A fresh server may be a different vault than the last verdict was about.
      this.guard.reset();
    } catch (error) {
      if (error instanceof ProgramNotFound) {
        this.log.warn("plugin", `start server: program not found: ${error.program}`);
        await this.explainMissingProgram(error.program);
        return;
      }
      if (error instanceof PortInUse && offerPort) {
        this.log.warn("plugin", `start server: port ${error.port} in use`);
        await this.offerOtherPort(error);
        return;
      }
      this.log.error("plugin", `start server failed: ${(error as Error).message}`);
      new Notice(`obsearch: ${(error as Error).message}`, 10_000);
      return;
    }
    if (this.server.getState() === "running") await this.offerFirstIndex();
  }

  /**
   * Offer a free port when the endpoint's is taken, and start there if accepted.
   *
   * The endpoint is saved like a typed one, so the client, the vault guard and
   * the index snapshot all follow it, and the next start uses it too.
   */
  private async offerOtherPort(error: PortInUse): Promise<void> {
    const port = await findFreePort(error.host, error.port);
    if (port === null) {
      new Notice(`obsearch: ${error.message}`, 10_000);
      return;
    }
    const endpoint = withPort(this.settings.endpoint, port);
    const detail = error.detail.trim();
    if (!(await confirmOtherPort(this.app, error.port, endpoint, port, detail))) {
      this.log.info("plugin", `declined moving to port ${port}`);
      new Notice(`obsearch: ${error.message}`, 10_000);
      return;
    }
    this.log.info("plugin", `endpoint moved from port ${error.port} to ${port}`);
    this.settings.endpoint = endpoint;
    await this.saveSettings();
    await this.startServer(false);
  }

  /** uv gets a guided install; any other program, a pointer to the setting. */
  private async explainMissingProgram(program: string): Promise<void> {
    const name = program.split(/[\\/]/).pop() ?? program;
    if (/^uvx?(\.exe)?$/i.test(name)) {
      if (await confirmInstallUv(this.app, program)) await this.startServer();
      return;
    }
    new Notice(
      `obsearch: couldn't find "${program}". Set the obsearch command to its full path ` +
        "(the output of `which " + program + "`).",
      10_000,
    );
  }

  /**
   * Offer to build the index when the server has none for this profile.
   *
   * obsearch serves an unindexed vault happily and returns nothing, so without
   * this a first-time user's first search came back empty with no hint why —
   * and the only fix was a terminal command.
   */
  private async offerFirstIndex(): Promise<void> {
    const profile = this.settings.profile;
    if (this.offeredFirstIndex.has(profile)) return;
    let status;
    try {
      status = parseIndexStatus(await this.client.indexStatus());
    } catch {
      return;
    }
    // Never indexed, as obsearch reports it: no build time and no files.
    if (!status || status.lastIndexedAt !== null || (status.fileCount ?? 0) > 0) return;
    this.offeredFirstIndex.add(profile);
    this.log.info("plugin", `no index for profile "${profile}", offering a first build`);
    const build = await confirm(this.app, {
      title: "Build the search index?",
      cta: "Build index",
      build: (el) => {
        el.createEl("p", {
          text:
            `This vault has no index for the "${profile}" profile yet, so searches will ` +
            "return nothing. Building it reads every note on this machine; the first " +
            "build can take a few minutes.",
        });
      },
    });
    this.log.info("plugin", `first build ${build ? "accepted" : "declined"}`);
    if (build) await this.reindexVault();
  }

  /** The access token, for the settings row that shows and copies it. */
  accessToken(): string {
    return this.token;
  }

  /**
   * Replace the access token — pasted from a server started elsewhere, or a
   * fresh one from Regenerate. The caller validates it first.
   *
   * A server this plugin is running keeps the token it was started with, so
   * after this every request to it is refused until it is restarted; the
   * settings row says so.
   */
  setAccessToken(token: string): void {
    this.token = token;
    this.log.info("plugin", `access token replaced (${token.length} chars)`);
    this.app.secretStorage.setSecret(TOKEN_SECRET_ID, token);
    this.client.setToken(token);
    // The old verdict and snapshot came through the old token.
    this.guard.reset();
    this.freshness.clear();
    if (this.server.getState() === "running") void this.freshness.refresh(true);
  }

  stopServer(): void {
    this.log.info("plugin", "stop server requested");
    this.server.stop();
    new Notice("obsearch server stopped.");
  }

  /**
   * The version the running server reported, for the settings row.
   *
   * The client is private and stays that way — the settings tab is handed the
   * one value it needs, not the transport.
   */
  serverVersion(): string | null {
    return this.client.getServerVersion();
  }

  /**
   * Rebuild the index, reporting the outcome as a Notice either way.
   *
   * The settings button shows its own state, but the command palette has no
   * visible surface at all — and this can run for minutes — so the Notices are
   * what tell a palette user anything is happening.
   */
  async reindexVault(): Promise<void> {
    new Notice("obsearch: reindexing…");
    this.log.info("plugin", "reindex requested");
    try {
      const report = parseReindexReport(await this.freshness.reindex());
      if (!report) {
        this.log.info("plugin", "reindex finished, no report");
        new Notice("obsearch: reindex finished.");
        return;
      }
      const summary =
        `obsearch: reindexed ${report.files} files (${report.chunks} chunks) — ` +
        `${report.added} new, ${report.changed} changed, ${report.removed} removed.`;
      // A rebuild that wrote no vectors used to be announced as a plain
      // success, which is how an index with nothing in it stayed invisible for
      // as long as it did. The counts are still true, so they are still shown —
      // with what went wrong, and for long enough to read.
      const problem = report.warning
        ? `Embeddings were not written: ${report.warning}.`
        : report.semantic
          ? null
          : "No vectors were written, so semantic search is unavailable — keyword search still works.";
      this.log[problem ? "warn" : "info"]("plugin", problem ? `${summary} ${problem}` : summary);
      new Notice(problem ? `${summary} ${problem}` : summary, problem ? 10_000 : undefined);
    } catch (error) {
      this.log.error("plugin", `reindex failed: ${(error as Error).name}`);
      new Notice(`obsearch: ${(error as Error).message}`, 10_000);
    }
  }

  /**
   * The text "Copy debug info" puts on the clipboard: an environment header,
   * then every captured line.
   *
   * Lives here rather than in the settings tab because the header needs state
   * nothing else is given — the client's server version, the token's presence.
   * The token itself never appears: only whether there is one, and its length.
   */
  debugReport(): string {
    const snapshot = this.freshness.getSnapshot();
    const status = snapshot.status;
    const target = serveTarget(this.settings.endpoint);
    const header: Record<string, string> = {
      "Simplifind debug info": new Date().toISOString(),
      plugin: this.manifest.version,
      obsidian: apiVersion,
      platform: `${process.platform}/${process.arch}`,
      "server state": this.server.getState(),
      "server owned": String(this.server.isOwned()),
      "server pid": String(this.server.pid() ?? "none"),
      "server version": this.client.getServerVersion() ?? "unknown",
      endpoint: this.settings.endpoint,
      "endpoint loopback": target ? String(isLoopbackHost(target.host)) : "unreadable",
      profile: this.settings.profile,
      "result count": String(this.settings.resultCount),
      "server command": tildify(this.settings.serverCommand),
      token: this.token ? `present (${this.token.length} chars)` : "missing",
      index:
        `files ${status?.fileCount ?? "?"}, chunks ${status?.chunkCount ?? "?"}, ` +
        `last indexed ${
          status?.lastIndexedAt != null
            ? new Date(status.lastIndexedAt).toISOString()
            : "never/unknown"
        }, ` +
        `stale ${snapshot.staleCount}, reindexing ${snapshot.reindexing}, ` +
        `error ${snapshot.error ?? "none"}`,
      "log lines": String(this.log.size()),
    };
    return this.log.format(header);
  }

  /** Put the debug report on the clipboard, from the settings button or the command. */
  async copyDebugInfo(): Promise<void> {
    const lines = this.log.size();
    try {
      await navigator.clipboard.writeText(this.debugReport());
      new Notice(`Debug info copied (${lines} lines).`);
    } catch (error) {
      new Notice(`Could not copy debug info: ${(error as Error).message}`);
    }
  }

  /** Absolute path of this vault, or null when it is not on a local filesystem. */
  private vaultPath(): string | null {
    const { adapter } = this.app.vault;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
  }

  private onServerStateChange(state: ServerState) {
    this.log.info("plugin", `server state → ${state}`);
    // Freshness is only knowable while there is a server to ask, and a server
    // that just came up may be serving an index built since we last looked.
    if (state === "running") void this.freshness.refresh(true);
    else this.freshness.clear();
    this.renderStatusBar();
    this.settingTab?.refresh();
  }

  private onFreshnessChange() {
    this.renderStatusBar();
    this.settingTab?.refresh();
  }

  private scheduleRecount() {
    if (this.recountTimer !== null) window.clearTimeout(this.recountTimer);
    this.recountTimer = window.setTimeout(
      () => this.freshness.recount(),
      RECOUNT_DEBOUNCE_MS,
    );
  }

  /**
   * Reads its own inputs rather than taking them as arguments: the server state
   * and the stale count have one owner each, and both change on their own
   * schedule, so every caller would otherwise have to fetch both to redraw.
   */
  private renderStatusBar() {
    const el = this.statusBar;
    if (!el) return;
    const state = this.server.getState();
    const { staleCount } = this.freshness.getSnapshot();
    el.empty();
    el.toggleClass("obsearch-status-bar-off", state === "stopped");
    setIcon(el.createSpan({ cls: "obsearch-status-bar-icon" }), OBSEARCH_ICON);
    el.createSpan({
      text: { stopped: "off", starting: "starting…", running: "on" }[state],
    });

    // Only while running, and only when there is something to say. With the
    // server off, freshness is unknown rather than zero, and a "0 stale" there
    // would be a claim the plugin cannot make.
    const stale = state === "running" && staleCount > 0;
    if (stale) {
      el.createSpan({ cls: "obsearch-status-bar-stale", text: `· ${staleCount} stale` });
    }

    if (state !== "starting") this.startupLine = "";
    const label =
      state === "stopped"
        ? "obsearch is not running — click to start it"
        : state === "starting"
          ? `obsearch server: starting — the first start downloads obsearch and can take a few minutes` +
            (this.startupLine ? ` (${this.startupLine})` : "")
          : `obsearch server: ${state}`;
    el.setAttr(
      "aria-label",
      stale
        ? `${label} — ${noteCount(staleCount)} changed since the last index`
        : label,
    );
  }

  private openSearch() {
    new SearchModal(this.app, this.client, this.settings, this.guard).open();
  }

  private async revealRelatedView() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(RELATED_VIEW_TYPE);
    const leaf = existing[0] ?? workspace.getRightLeaf(false);
    if (!leaf) return;
    if (!existing.length) await leaf.setViewState({ type: RELATED_VIEW_TYPE, active: true });
    await workspace.revealLeaf(leaf);
  }

  async loadSettings() {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (await this.loadData()) as Partial<ObsearchSettings> | null,
    );
    this.settings.serverCommand = migrateServerCommand(this.settings.serverCommand);
  }

  async saveSettings() {
    await this.saveData(this.settings);

    // Only the endpoint invalidates any of this, and every field saves through
    // here on every keystroke. Clearing unconditionally made saving the server
    // command redraw the settings tab — which empties its container, so the
    // field being typed in lost focus after each character.
    if (this.settings.endpoint === this.appliedEndpoint) return;
    this.appliedEndpoint = this.settings.endpoint;
    const target = serveTarget(this.settings.endpoint);
    this.log.info(
      "plugin",
      `endpoint changed to ${target ? `${target.host}:${target.port}` : "an unreadable URL"}`,
    );
    // Keep the live client pointed at whatever the user just typed.
    this.client.setEndpoint(this.settings.endpoint);
    // A new endpoint may be a different vault, so the cached verdict is void.
    this.guard.reset();
    // ...and a different vault is a different index.
    this.freshness.clear();
  }
}
