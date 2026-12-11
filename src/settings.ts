import {
  App,
  Notice,
  PluginSettingTab,
  requireApiVersion,
  Setting,
  type SettingDefinition,
  type SettingDefinitionItem,
} from "obsidian";

import { confirm } from "./confirm-modal";
import { validateEndpoint, type EndpointCheck } from "./endpoint";
import type { FreshnessSnapshot } from "./freshness";
import { formatDuration, noteCount, relativeTime } from "./index-status";
import type ObsearchPlugin from "./main";
import { DEFAULT_SERVER_COMMAND, type ServerProfile, type ServerState } from "./server-process";
import { TOKEN_ENV_VAR, generateToken, tokenProblem } from "./token";

export interface ObsearchSettings {
  /** MCP endpoint of a running `obsearch serve --transport http`. */
  endpoint: string;
  /** `top_k` passed to `search_vault`. */
  resultCount: number;
  /**
   * Command that runs obsearch, for the "Start server" button. A bare program
   * name is looked up on PATH and in the places uv and Homebrew install to
   * (`resolve-program.ts`), because Obsidian does not inherit your shell's PATH.
   */
  serverCommand: string;
  /**
   * Privacy profile for servers this plugin starts. `full` is the default so
   * that upgrading changes nothing; see the README for the trade-off.
   */
  profile: ServerProfile;
}

export const DEFAULT_SETTINGS: ObsearchSettings = {
  endpoint: "http://127.0.0.1:9000/mcp",
  resultCount: 10,
  serverCommand: DEFAULT_SERVER_COMMAND,
  profile: "full",
};

const ENDPOINT_DESC =
  "Where obsearch is listening. Start it with: obsearch serve --transport http";

/**
 * The endpoint's description, carrying a warning when there is one.
 *
 * A `DocumentFragment` rather than `Setting.setErrorMessage`, which is
 * `@since 1.13.0` — this keeps the compatibility floor at the 1.11.4 that
 * `app.secretStorage` already forces.
 */
function endpointDesc(check: EndpointCheck): DocumentFragment {
  const frag = createFragment();
  frag.createDiv({ text: ENDPOINT_DESC });
  if (!check.valid) {
    frag.createDiv({ cls: "mod-warning", text: check.reason ?? "Not a usable endpoint." });
  } else if (!check.loopback) {
    frag.createDiv({
      cls: "mod-warning",
      text:
        "This is not a loopback address. Every query — and the path of whichever note " +
        "you are reading, and the access token — would be sent to that host in plaintext. The Start server " +
        "button will also refuse to bind there.",
    });
  }
  return frag;
}

/**
 * Why a raw stale count is still the honest number.
 *
 * Under the `public` profile a privacy-excluded note is never indexed, so its
 * mtime stays newer than `last_indexed_at` forever and the count floors above
 * zero. No server API lists those exclusions, so the plugin cannot subtract
 * them — and a count that quietly hid them would be lying in the other
 * direction. Saying so is cheaper than guessing.
 */
const STALE_EXPLANATION =
  "Counts notes whose file changed after that time. On the 'public' profile, notes " +
  "excluded by the privacy rules are never indexed, so they stay counted here — a " +
  "number that never reaches zero after a reindex is usually that.";

/** What a rebuild will actually cost, which depends entirely on what changed. */
const REINDEX_COST =
  "Rebuilding re-reads every note, but only notes that changed since the last run are " +
  "re-embedded — so a routine rebuild takes seconds. A first run, or one after the " +
  "embedding model changed, embeds the whole vault and takes minutes. Progress is " +
  "shown here while it runs.";

/**
 * Why a note with no vectors is worth its own warning.
 *
 * This is the number that would have made the original failure obvious: a run
 * that found no embedding backend still reported its file and chunk counts and
 * read as a success, while the vector store stayed empty for weeks.
 */
function missingDesc(missing: number): string {
  return (
    `${noteCount(missing)} have no vectors, so semantic search cannot see them. ` +
    "Usually the embedding backend was down during the last rebuild — start it " +
    "and reindex."
  );
}

/**
 * How much longer the rebuild has, from the rate so far.
 *
 * Suppressed until the first note completes: an ETA derived from zero finished
 * items is a division by zero dressed up as information. Same rule, and same
 * wording, as the CLI's bar.
 */
function remainingTime(done: number, total: number, startedAt: number | null): string | null {
  if (startedAt === null || done <= 0 || done >= total) return null;
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  return formatDuration((elapsedSeconds / done) * (total - done));
}

/**
 * The determinate bar, appended to the index description while a rebuild runs.
 *
 * Built as elements rather than markup, like everything else here: the counts
 * and the phase come from the server, and `text:` is what escapes them.
 */
function appendProgress(frag: DocumentFragment, snapshot: FreshnessSnapshot): void {
  const { progress, progressStartedAt } = snapshot;
  const row = frag.createDiv({ cls: "obsearch-index-progress" });

  // Before the first poll answers, and throughout the scan, there is no
  // fraction to show — saying so beats a bar stuck at zero.
  if (!progress || progress.total <= 0) {
    row.createDiv({
      text: progress?.phase === "scanning" ? "Scanning the vault…" : "Rebuilding the index…",
    });
    return;
  }

  const done = Math.min(progress.done, progress.total);
  row.createDiv({ text: `Embedding ${done}/${progress.total} notes` });
  const track = row.createDiv({ cls: "obsearch-index-progress-track" });
  const fill = track.createDiv({ cls: "obsearch-index-progress-fill" });
  fill.setCssProps({ "--obsearch-progress": `${Math.round((done / progress.total) * 100)}%` });

  const eta = remainingTime(done, progress.total, progressStartedAt);
  if (eta) {
    row.createDiv({ cls: "obsearch-index-progress-eta", text: `~${eta} remaining` });
  }
  if (progress.error) {
    row.createDiv({ cls: "mod-warning", text: progress.error });
  }
}

/**
 * What the index looks like right now, as a description.
 *
 * A `DocumentFragment` for the same reason `endpointDesc` is one, and every
 * server-derived value goes through `text:`, which Obsidian escapes — the
 * server's output is not a channel this plugin controls.
 */
function indexDesc(snapshot: FreshnessSnapshot, running: boolean): DocumentFragment {
  const frag = createFragment();
  const { status, staleCount, reindexing, error, loaded } = snapshot;

  if (!running) {
    frag.createDiv({ text: "Start the server above to see the state of this vault's index." });
    return frag;
  }
  // Not yet answered is not a failure: the tab draws before its own fetch lands.
  if (!status && !error && !loaded) {
    frag.createDiv({ text: "Reading the index status…" });
    return frag;
  }
  if (!status) {
    frag.createDiv({ cls: "mod-warning", text: error ?? "Could not read the index status." });
    return frag;
  }

  if (status.fileCount !== null && status.chunkCount !== null) {
    frag.createDiv({ text: `${noteCount(status.fileCount)}, ${status.chunkCount} chunks` });
  }
  frag.createDiv({
    text:
      status.lastIndexedAt === null
        ? "Never indexed."
        : `Last indexed ${relativeTime(status.lastIndexedAt, Date.now())}.`,
  });

  if (staleCount > 0) {
    frag.createDiv({ text: `${noteCount(staleCount)} changed since then.` });
    frag.createDiv({ text: STALE_EXPLANATION });
  }

  if (status.missingCount !== null && status.missingCount > 0) {
    frag.createDiv({ cls: "mod-warning", text: missingDesc(status.missingCount) });
  }

  if (reindexing) {
    appendProgress(frag, snapshot);
  } else {
    frag.createDiv({ text: REINDEX_COST });
  }
  return frag;
}

/**
 * The server row's description: what state it is in, and what is answering.
 *
 * The versions are the whole point of the second line. The command is often a
 * built wheel rather than the checkout, so "Running" on its own cannot tell you
 * whether the server answering is the build you just made — which is exactly
 * the question that goes unanswered when a change appears to do nothing.
 */
function serverDesc(
  state: ServerState,
  owned: boolean,
  serverVersion: string | null,
  pluginVersion: string,
): DocumentFragment {
  const frag = createFragment();
  frag.createDiv({
    text: {
      stopped: "Not running (or not reachable at the endpoint above).",
      starting: "Starting… waiting for the server to answer.",
      running: owned
        ? "Running — started by this plugin, and stopped when Obsidian quits."
        : "Running — started outside Obsidian, so this plugin will not stop it.",
    }[state],
  });

  // Omitted rather than guessed at: a server that has not answered yet has told
  // us nothing, and "unknown" in a version field reads like a fault when it is
  // only silence. `text:` because the string is the server's, not ours.
  if (state === "running" && serverVersion) {
    frag.createDiv({ text: `plugin ${pluginVersion} · server ${serverVersion}` });
  }
  return frag;
}

const TOKEN_DESC =
  "Shared secret obsearch requires on every request. A server started from here is given " +
  "it automatically. For one you start yourself, copy it and run: " +
  `${TOKEN_ENV_VAR}=<token> obsearch serve --transport http … ` +
  "Stored outside the vault, so it does not sync with your notes.";

const DEBUG_DESC =
  "Recent activity of this plugin and the obsearch server, for bug reports. Search text " +
  "and note paths are left out; the access token is never included. Kept in memory only.";

const OBSEARCH_REPO ="https://github.com/boyscout99/obsearch";

const ABOUT_DESC =
  "Simplifind is the Obsidian front end for obsearch, a local semantic-search server that " +
  "indexes this vault and answers the searches. That is why most settings here refer to " +
  "obsearch: they configure the server Simplifind talks to, or that it starts for you.";

/** The about text with obsearch linked, for the row itself; `ABOUT_DESC` is what search indexes. */
function aboutDesc(): DocumentFragment {
  const frag = createFragment();
  frag.appendText("Simplifind is the Obsidian front end for ");
  frag.createEl("a", { text: "obsearch", href: OBSEARCH_REPO });
  frag.appendText(
    ", a local semantic-search server that indexes this vault and answers the searches. " +
      "That is why most settings here refer to obsearch: they configure the server " +
      "Simplifind talks to, or that it starts for you.",
  );
  return frag;
}

/**
 * One row of the tab, in the shape both rendering paths can use.
 *
 * `desc` is what the settings search indexes, and what a row shows unless its
 * `build` sets a live description of its own (the endpoint warning, the server
 * state, the index numbers). `build` adds the controls to a `Setting` that
 * already carries `name` and `desc`.
 */
interface Row {
  name: string;
  desc: string;
  aliases: string[];
  build: (setting: Setting) => void;
}

/** A run of rows, under a heading unless it is the first. */
interface Section {
  heading?: string;
  rows: Row[];
}

/**
 * Three settings, on purpose. Debounce interval, excerpt length and
 * open-in-new-tab behaviour are deliberately not exposed: they have one correct
 * value each and a settings page full of knobs is worse than a short one.
 *
 * The serve flags are not settings either — `--vault`, `--host` and `--port`
 * are derived from this vault and this endpoint, which is the only combination
 * that can actually work.
 *
 * Rendered two ways from the same `sections()`. On Obsidian 1.13+ the modal
 * calls `renderTab()`, which renders `getSettingDefinitions()` — and indexes it
 * for the global settings search — without ever calling `display()`. Older
 * versions only know `display()`, which builds the same rows imperatively.
 * Every row is a `render` definition rather than a declarative `control`: the
 * endpoint's confirm-on-blur and the live server and index rows have no
 * declarative form, and `display()` needs the imperative builders regardless.
 */
export class ObsearchSettingTab extends PluginSettingTab {
  /** The field a redraw is waiting on, so one blur handler is enough. */
  private deferredOn: HTMLElement | null = null;

  constructor(
    app: App,
    private plugin: ObsearchPlugin,
  ) {
    super(app, plugin);
  }

  /**
   * Called once by `addSettingTab()` for search indexing and again by every
   * `update()`. Cheap on purpose: it only builds closures, and nothing reads
   * settings or server state until a row renders.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const toDefinition = (row: Row): SettingDefinition => ({
      name: row.name,
      desc: row.desc,
      aliases: row.aliases,
      render: (setting) => row.build(setting),
    });
    return this.sections().flatMap(({ heading, rows }): SettingDefinitionItem[] =>
      heading
        ? [{ type: "group", heading, items: rows.map(toDefinition) }]
        : rows.map(toDefinition),
    );
  }

  /** The pre-1.13 path; 1.13+ renders `getSettingDefinitions()` instead. */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    for (const { heading, rows } of this.sections()) {
      if (heading) new Setting(containerEl).setName(heading).setHeading();
      for (const row of rows) {
        row.build(new Setting(containerEl).setName(row.name).setDesc(row.desc));
      }
    }
  }

  private sections(): Section[] {
    return [
      {
        rows: [
          {
            name: "Powered by obsearch",
            desc: ABOUT_DESC,
            aliases: ["about", "obsearch", "server", "how it works"],
            build: (setting) => setting.setDesc(aboutDesc()),
          },
          {
            name: "MCP endpoint",
            desc: ENDPOINT_DESC,
            aliases: ["mcp", "url", "host", "port"],
            build: (setting) => this.buildEndpoint(setting),
          },
          {
            name: "Results per search",
            desc: "How many hits to request (1–50). Each search embeds the query, so higher is slower.",
            aliases: ["top k", "hits", "count"],
            build: (setting) => this.buildResultCount(setting),
          },
        ],
      },
      {
        heading: "Server",
        rows: [
          {
            name: "obsearch command",
            desc:
              "What the start button runs. The default has uv download a compatible obsearch " +
              "release on first use, so uv is all you need installed. A bare program name is " +
              "looked up on PATH and where uv and Homebrew install to; anything else, give " +
              "the full path (`which obsearch`). A leading ~ is expanded.",
            aliases: ["path", "executable", "uvx"],
            build: (setting) => this.buildServerCommand(setting),
          },
          {
            name: "Server profile",
            desc:
              "Privacy profile for a server started from here. 'full' serves every note; " +
              "'public' applies obsearch's privacy rules. Indexes are built per profile, " +
              "so 'public' needs a public index for this vault — without one, search " +
              "silently returns nothing. Takes effect the next time the server starts.",
            aliases: ["privacy", "full", "public"],
            build: (setting) => this.buildProfile(setting),
          },
          {
            name: "Access token",
            desc: TOKEN_DESC,
            aliases: ["token", "auth", "authentication", "secret", "bearer", TOKEN_ENV_VAR],
            build: (setting) => this.buildToken(setting),
          },
          {
            name: "obsearch server",
            desc: "Start or stop the obsearch server from Obsidian.",
            aliases: ["start", "stop", "running", "version"],
            build: (setting) => this.buildServerControl(setting),
          },
        ],
      },
      {
        heading: "Index",
        rows: [
          {
            name: "Freshness",
            desc: "Index size, age and stale notes, and the button that rebuilds it.",
            aliases: ["reindex", "rebuild", "stale", "index"],
            build: (setting) => this.buildFreshness(setting),
          },
        ],
      },
      {
        heading: "Debug",
        rows: [
          {
            name: "Debug info",
            desc: DEBUG_DESC,
            aliases: ["debug", "logs", "log", "diagnostics", "bug", "copy"],
            build: (setting) => this.buildDebug(setting),
          },
        ],
      },
    ];
  }

  private buildEndpoint(setting: Setting) {
    const describe = (value: string) => setting.setDesc(endpointDesc(validateEndpoint(value)));
    describe(this.plugin.settings.endpoint);

    setting.addText((text) => {
      text
        .setPlaceholder(DEFAULT_SETTINGS.endpoint)
        .setValue(this.plugin.settings.endpoint)
        .onChange(async (value) => {
          const next = value.trim() || DEFAULT_SETTINGS.endpoint;
          const check = validateEndpoint(next);
          describe(next);
          // A loopback endpoint saves as you type, as it always has. Anything
          // invalid is not saved at all, and anything off-machine waits for the
          // blur handler below to ask first.
          if (!check.valid || !check.loopback) return;
          this.plugin.settings.endpoint = next;
          await this.plugin.saveSettings();
        });

      // Confirming on blur rather than on change: `onChange` fires per
      // keystroke, and a dialog on every character of a typed LAN address
      // would be unusable. No cleanup needed: a re-render clears the row, and
      // the input goes with it.
      text.inputEl.addEventListener("blur", () => {
        void this.commitEndpoint(text.getValue(), (value) => {
          text.setValue(value);
          describe(value);
        });
      });
    });
  }

  private buildResultCount(setting: Setting) {
    setting.addSlider((slider) =>
      slider
        .setLimits(1, 50, 1)
        .setValue(this.plugin.settings.resultCount)
        .onChange(async (value) => {
          this.plugin.settings.resultCount = value;
          await this.plugin.saveSettings();
        }),
    );
  }

  private buildServerCommand(setting: Setting) {
    setting.addText((text) =>
      text
        .setPlaceholder(DEFAULT_SETTINGS.serverCommand)
        .setValue(this.plugin.settings.serverCommand)
        .onChange(async (value) => {
          this.plugin.settings.serverCommand = value.trim() || DEFAULT_SETTINGS.serverCommand;
          await this.plugin.saveSettings();
        }),
    );
  }

  private buildProfile(setting: Setting) {
    setting.addDropdown((dropdown) =>
      dropdown
        .addOption("full", "full — every note")
        .addOption("public", "public — apply privacy rules")
        .setValue(this.plugin.settings.profile)
        .onChange(async (value) => {
          this.plugin.settings.profile = value as ServerProfile;
          await this.plugin.saveSettings();
        }),
    );
  }

  /**
   * The access token: masked, with show, copy and regenerate.
   *
   * Editable so a server started elsewhere with its own token can be matched,
   * but committed on blur rather than per keystroke — every prefix of a pasted
   * or typed token past 16 characters is "valid", and each one would otherwise
   * be written to SecretStorage and drop the session.
   */
  private buildToken(setting: Setting) {
    const describe = (problem: string | null) => {
      const frag = createFragment();
      frag.createDiv({ text: TOKEN_DESC });
      if (problem) frag.createDiv({ cls: "mod-warning", text: problem });
      setting.setDesc(frag);
    };
    describe(null);

    let input: HTMLInputElement | null = null;
    setting.addText((text) => {
      input = text.inputEl;
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "off";
      text.inputEl.spellcheck = false;
      text.setValue(this.plugin.accessToken()).onChange((value) => describe(tokenProblem(value)));
      text.inputEl.addEventListener("blur", () => {
        const typed = text.getValue().trim();
        if (typed === this.plugin.accessToken()) return;
        if (tokenProblem(typed)) {
          // Never saved: put back the token actually in use.
          text.setValue(this.plugin.accessToken());
          describe(null);
          return;
        }
        this.applyToken(typed);
      });
    });

    setting.addExtraButton((button) =>
      button
        .setIcon("eye")
        .setTooltip("Show or hide")
        .onClick(() => {
          if (input) input.type = input.type === "password" ? "text" : "password";
        }),
    );
    setting.addExtraButton((button) =>
      button
        .setIcon("copy")
        .setTooltip("Copy token")
        .onClick(() => {
          void navigator.clipboard
            .writeText(this.plugin.accessToken())
            .then(() => new Notice("obsearch access token copied."));
        }),
    );
    setting.addButton((button) =>
      button.setButtonText("Regenerate").onClick(async () => {
        const approved = await confirm(this.app, {
          title: "Regenerate the access token?",
          cta: "Regenerate",
          build: (el) => {
            el.createEl("p", {
              text:
                "Any obsearch server already running keeps the old token and will refuse " +
                "this plugin until it is restarted. Servers you start yourself need the new " +
                `${TOKEN_ENV_VAR}.`,
            });
          },
        });
        if (!approved) return;
        this.applyToken(generateToken());
        this.refresh();
      }),
    );
  }

  /** Switch to a new token, and say what it means for a server already running. */
  private applyToken(token: string) {
    this.plugin.setAccessToken(token);
    new Notice(
      this.plugin.server.getState() === "running"
        ? "obsearch access token changed. Restart the server so it uses the new token."
        : "obsearch access token changed.",
    );
  }

  /**
   * Index size, age, and the button that rebuilds it.
   *
   * Read-only apart from that one action: this adds no persisted setting, and
   * the numbers come from the snapshot rather than a fetch of their own, so
   * drawing the tab cannot loop.
   */
  private buildFreshness(setting: Setting) {
    const running = this.plugin.server.getState() === "running";
    const snapshot = this.plugin.freshness.getSnapshot();
    // Throttled and de-duplicated, so opening the tab repeatedly is one call —
    // and this is the only moment anyone would notice a reindex run elsewhere.
    if (running) void this.plugin.freshness.refresh();

    setting.setDesc(indexDesc(snapshot, running)).addButton((button) =>
      button
        .setButtonText(snapshot.reindexing ? "Reindexing…" : "Reindex now")
        .setDisabled(!running || snapshot.reindexing)
        .onClick(() => void this.plugin.reindexVault()),
    );
  }

  /**
   * Copy and clear the debug log.
   *
   * The line count is read once, as the row draws. Redrawing on every log line
   * would redraw continuously while anything polls; a count that is a few
   * lines behind costs nothing.
   */
  private buildDebug(setting: Setting) {
    const frag = createFragment();
    frag.createDiv({ text: DEBUG_DESC });
    const lines = this.plugin.log.size();
    frag.createDiv({ text: `${lines} ${lines === 1 ? "line" : "lines"} captured` });
    setting.setDesc(frag);

    setting.addButton((button) =>
      button
        .setButtonText("Copy debug info")
        .setCta()
        .onClick(() => void this.plugin.copyDebugInfo()),
    );
    setting.addButton((button) =>
      button.setButtonText("Clear").onClick(() => {
        this.plugin.log.clear();
        this.refresh();
      }),
    );
  }

  /**
   * Save a typed endpoint, confirming first when it would leave this machine.
   *
   * @param revert Called with the saved endpoint when the user declines, so the
   *   field stops showing a value that was never applied.
   */
  private async commitEndpoint(typed: string, revert: (value: string) => void): Promise<void> {
    const next = typed.trim() || DEFAULT_SETTINGS.endpoint;
    const current = this.plugin.settings.endpoint;
    if (next === current) return;

    const check = validateEndpoint(next);
    if (!check.valid) return;

    if (!check.loopback) {
      const approved = await confirm(this.app, {
        title: "Send searches to another machine?",
        cta: "Use this endpoint",
        build: (el) => {
          el.createEl("p", {
            text:
              "This endpoint is not on this machine. Every search query, and the path of " +
              "each note you open, will be sent to it in plaintext over HTTP.",
          });
          el.createEl("p").createEl("code", { text: next });
        },
      });
      if (!approved) {
        revert(current);
        return;
      }
    }

    this.plugin.settings.endpoint = next;
    await this.plugin.saveSettings();
  }

  /**
   * Redraw if the tab is on screen. Called when the server changes state, which
   * happens on a timescale the user is watching — a "Start server" button that
   * still says "Start" while the server boots is worse than no button.
   *
   * Never while a text field here has focus, though: a redraw — `display()`
   * emptying the container, or `update()` clearing and re-running every
   * `render` row — destroys the input under the cursor. A
   * server that came up, or a freshness poll that landed, can wait for the
   * field to be given up — which is what the blur handler below is for.
   */
  refresh(): void {
    if (!this.containerEl.firstChild) return;

    const editing = this.focusedField();
    if (editing) {
      if (this.deferredOn === editing) return;
      this.deferredOn = editing;
      editing.addEventListener(
        "blur",
        () => {
          this.deferredOn = null;
          this.refresh();
        },
        { once: true },
      );
      return;
    }

    this.deferredOn = null;
    // `update()` re-reads the definitions and re-renders the tab if it is the
    // open one. Before 1.13 neither it nor the definitions exist.
    if (requireApiVersion("1.13.0")) this.update();
    else this.display();
  }

  /**
   * The text field the user is typing in, when it is one of ours.
   *
   * Buttons are deliberately not included: clicking "Start server" leaves that
   * button focused, and the state change it causes is the one redraw nobody
   * would want postponed.
   */
  private focusedField(): HTMLElement | null {
    const active = this.containerEl.doc.activeElement;
    if (!(active instanceof HTMLInputElement) && !(active instanceof HTMLTextAreaElement)) {
      return null;
    }
    // `password` is the access token field, which a redraw would wipe just the same.
    if (active instanceof HTMLInputElement && active.type !== "text" && active.type !== "password") {
      return null;
    }
    return this.containerEl.contains(active) ? active : null;
  }

  /**
   * Start/stop, with the current state as its description.
   *
   * Redrawn on every state change rather than mutating the button in place:
   * "starting" can last tens of seconds, and a button that still says "Start"
   * throughout invites a second click and a second process.
   */
  private buildServerControl(setting: Setting) {
    const state = this.plugin.server.getState();
    setting.setDesc(
      serverDesc(
        state,
        this.plugin.server.isOwned(),
        this.plugin.serverVersion(),
        this.plugin.manifest.version,
      ),
    );

    if (state === "running" && this.plugin.server.isOwned()) {
      setting.addButton((button) =>
        button.setButtonText("Stop server").onClick(() => this.plugin.stopServer()),
      );
      return;
    }

    setting.addButton((button) =>
      button
        .setButtonText(state === "starting" ? "Starting…" : "Start server")
        .setCta()
        .setDisabled(state === "starting")
        .onClick(() => void this.plugin.startServer()),
    );
  }
}
