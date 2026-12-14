/**
 * A yes/no dialog that resolves a promise.
 *
 * Hand-rolled on the base `Modal` rather than using Obsidian's own
 * `ConfirmationModal`, which is `@since 1.13.0` — that would push this plugin's
 * `minAppVersion` past the 1.11.4 that `app.secretStorage` already requires,
 * for a dialog that is twenty lines.
 *
 * Every path resolves exactly once, including dismissal with `Esc` or a click
 * outside: a caller awaiting this must never hang, and an un-answered dialog is
 * a "no".
 */

import { App, Modal } from "obsidian";

interface ConfirmOptions {
  title: string;
  /** Fills the body. Called once, with the modal's content element. */
  build: (el: HTMLElement) => void;
  /** Label for the affirmative button. Named for the action, never "OK". */
  cta: string;
}

class ConfirmModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private options: ConfirmOptions,
    private settle: (confirmed: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText(this.options.title);
    this.options.build(contentEl);

    const buttons = contentEl.createDiv({ cls: "modal-button-container" });
    buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => {
      this.decide(false);
    });
    const run = buttons.createEl("button", {
      text: this.options.cta,
      cls: "mod-cta",
    });
    run.addEventListener("click", () => this.decide(true));
    run.focus();
  }

  onClose(): void {
    this.contentEl.empty();
    // Dismissed with Esc or a click outside: no answer means no.
    this.decide(false);
  }

  private decide(confirmed: boolean) {
    if (this.decided) return;
    this.decided = true;
    this.settle(confirmed);
    this.close();
  }
}

/** Open a confirm dialog, resolving true only if the user picks the CTA. */
export function confirm(app: App, options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmModal(app, options, resolve).open();
  });
}

/**
 * Ask before launching whatever the settings name.
 *
 * Shows the resolved program and every argument, because the point of the
 * prompt is that the command may not be the one the user chose — settings live
 * in the vault, and vaults get synced, shared and cloned.
 *
 * `secretEnv` lists variables set for the child beyond the inherited
 * environment — the access token travels that way, not on argv. Shown by name
 * with a mask so the command reads as complete; the value is never passed here.
 */
export function confirmSpawn(
  app: App,
  program: string,
  args: string[],
  secretEnv: string[] = [],
): Promise<boolean> {
  return confirm(app, {
    title: "Run this command?",
    cta: "Run",
    build: (el) => {
      el.createEl("p", {
        text:
          "obsearch is about to launch a program named by this vault's plugin settings. " +
          "Run it only if you recognise it.",
      });
      el.createEl("p", { cls: "obsearch-confirm-command" }, (p) => {
        p.createEl("strong", { text: "Program: " });
        p.createEl("code", { text: program });
      });
      if (args.length) {
        const list = el.createEl("ul", { cls: "obsearch-confirm-args" });
        for (const arg of args) {
          list.createEl("li").createEl("code", { text: arg });
        }
      }
      if (secretEnv.length) {
        el.createEl("p", { cls: "obsearch-confirm-command" }, (p) => {
          p.createEl("strong", { text: "Environment: " });
        });
        const list = el.createEl("ul", { cls: "obsearch-confirm-args" });
        for (const name of secretEnv) {
          const item = list.createEl("li");
          item.createEl("code", { text: `${name}=••••••••` });
          item.appendText(" (access token from settings, hidden)");
        }
      }
      el.createEl("p", {
        cls: "mod-warning",
        text: "Approving is remembered for this command on this machine only, and never inside the vault.",
      });
    },
  });
}

/** uv's official one-line installers, as given at docs.astral.sh/uv. */
export function uvInstallCommands(platform: NodeJS.Platform): Array<{ label: string; command: string }> {
  if (platform === "win32") {
    return [
      {
        label: "PowerShell",
        command: 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"',
      },
      { label: "winget", command: "winget install --id=astral-sh.uv -e" },
    ];
  }
  const commands = [{ label: "Terminal", command: "curl -LsSf https://astral.sh/uv/install.sh | sh" }];
  if (platform === "darwin") commands.push({ label: "Homebrew", command: "brew install uv" });
  return commands;
}

const UV_INSTALL_DOCS = "https://docs.astral.sh/uv/getting-started/installation/";

/**
 * Explain that uv is missing and how to get it; resolves true for "Retry".
 *
 * The plugin shows the installer rather than running it. Running a script
 * fetched from the internet is exactly the kind of action the spawn prompt
 * exists to keep in the user's hands, and a terminal is where they can read
 * what it does first.
 */
export function confirmInstallUv(app: App, program: string): Promise<boolean> {
  return confirm(app, {
    title: "Install uv to run obsearch",
    cta: "Retry",
    build: (el) => {
      el.createEl("p", {
        text:
          `Couldn't find "${program}". Simplifind starts obsearch through uv, which ` +
          "downloads obsearch by itself the first time — uv is the only thing to install.",
      });
      for (const { label, command } of uvInstallCommands(process.platform)) {
        const row = el.createDiv({ cls: "obsearch-install-row" });
        row.createEl("strong", { text: `${label}: ` });
        row.createEl("code", { text: command });
        const copy = row.createEl("button", { text: "Copy" });
        copy.addEventListener("click", () => {
          void navigator.clipboard.writeText(command).then(() => copy.setText("Copied"));
        });
      }
      el.createEl("p", {}, (p) => {
        p.appendText("Other ways to install it: ");
        p.createEl("a", { text: "uv installation guide", href: UV_INSTALL_DOCS });
        p.appendText(". Then press retry — there is no need to restart Obsidian.");
      });
    },
  });
}

/**
 * Offer to move the endpoint to a free port; resolves true for "Use port N".
 *
 * Asked, never done silently: the endpoint is shared with every other MCP
 * client pointed at this server, and those would break without a word if the
 * plugin quietly moved. The new endpoint is shown with a copy button so
 * updating them is one paste.
 */
export function confirmOtherPort(
  app: App,
  taken: number,
  nextEndpoint: string,
  nextPort: number,
  detail: string,
): Promise<boolean> {
  return confirm(app, {
    title: `Port ${taken} is in use`,
    cta: `Use port ${nextPort}`,
    build: (el) => {
      el.createEl("p", {
        text:
          `Another program is already listening on port ${taken}, so obsearch can't start there. ` +
          `Port ${nextPort} is free.`,
      });
      if (detail) el.createEl("p", { cls: "obsearch-confirm-command" }).createEl("code", { text: detail });
      const row = el.createDiv({ cls: "obsearch-install-row" });
      row.createEl("strong", { text: "New endpoint: " });
      row.createEl("code", { text: nextEndpoint });
      const copy = row.createEl("button", { text: "Copy" });
      copy.addEventListener("click", () => {
        void navigator.clipboard.writeText(nextEndpoint).then(() => copy.setText("Copied"));
      });
      el.createEl("p", {
        cls: "mod-warning",
        text:
          "This changes the MCP endpoint in settings. Any other MCP client configured " +
          `for port ${taken} (Claude Code, Claude Desktop, …) needs the new endpoint too.`,
      });
    },
  });
}
