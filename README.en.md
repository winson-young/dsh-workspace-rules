<div align="center">

<img src="https://raw.githubusercontent.com/winson-young/dsh-workspace-rules/main/icon.svg" width="88" height="88" alt="dsh-workspace-rules">

# dsh-workspace-rules

Manage rules by project in DeepSeek Harness and load them automatically in new sessions.

[简体中文](<README.md>) | English

[![npm version](https://img.shields.io/npm/v/dsh-workspace-rules?style=flat-square&label=npm&color=cb3837)](https://www.npmjs.com/package/dsh-workspace-rules)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](<LICENSE>)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

</div>

[Install and update](#install-and-update) · [Hide and restore rules](#hide-and-restore-rules) · [Manage rules](#manage-rules) · [Review suggested rules](#review-suggested-rules) · [Limitations and compatibility](#limitations-and-compatibility) · [Changelog](<CHANGELOG.md>)

## Install and update

### DSH Desktop

- **Install** from **Plugins → Plugin Market** by searching for `dsh-workspace-rules`. You can also enter the package name in **Plugins → Add plugin**.
- **Update** from the **Installed** page of the desktop plugin marketplace. Find `dsh-workspace-rules`, click its **Update** button when a newer version is available, and follow the on-screen prompts. If the market opens the desktop app’s plugin management page, finish the update there.

### CLI-managed profiles

```bash
dsh plugin --profile web add dsh-workspace-rules
```

Replace `web` with the target profile and restart DSH when prompted. The desktop app manages the `desktop` profile, so install and update its plugins in the app.

<details>
<summary>Install from GitHub or link local source</summary>

```bash
dsh plugin --profile web add github:winson-young/dsh-workspace-rules
dsh plugin --profile web add link:D:/Projects/dsh-workspace-rules
```

The GitHub source may be ahead of the npm release. For local development, `link:` links your working directory. `file:` installs a copy, so later source changes require reinstalling.

</details>

## Hide and restore rules

Open **Settings → Workspace rules**, select a workspace, and look for the individual fields in the **Rule content** card. If the top-right button says **Edit Markdown directly**, the rule editor is already active.

1. **Pause a rule** by checking **Hide** next to it, then clicking **Save**. New sessions will skip the rule from that file. Use **Hide** to pause it. The **×** button deletes the row.
2. **Restore a rule** in the same workspace and write mode by unchecking **Hide** and clicking **Save**. New sessions will load it again.

Hidden rules remain visible in the rule editor. The plugin stores them in the local DSH data directory, separately for each workspace and write target. With **Sync to project** on, hiding and saving also removes the rule from the shared `CLAUDE.md`. When your team pulls that change, the rule is removed from their shared file too. A session already in progress may keep following the rules it previously loaded.

![Workspace rule editor with example rules and the Hide checkbox](<docs/screenshots/rules-editor.png>)

*The rule editor screenshot shows example rules.*

## Manage rules

In **Settings → Workspace rules**, select a project and a write target, enter one rule per field, and click **Save**. Press <kbd>Enter</kbd> to add a rule below the current one. Use **↑ / ↓** to reorder and **×** to delete. Empty rows are skipped on save.

| Who uses the rules | Setting | File |
| --- | --- | --- |
| This machine | Leave **Sync to project** off (default) | `CLAUDE.local.md` |
| Your team | Turn **Sync to project** on and commit the rule file | `CLAUDE.md` |

Headings, prose, and code blocks stay in the Markdown file. Use **Edit Markdown directly** to change them. When the file contains a complex structure such as nested lists, group headings, or indented continuation lines, the panel explains why and opens the text editor automatically. Hide and restore rules from the rule editor.

## Review suggested rules

Say “remember this as a project rule” in a session and the assistant can send the convention to **Rules awaiting confirmation**. With **Collect rules automatically** on, the assistant can also submit candidates on its own. This setting is off by default and applies to all projects.

- **Add** puts a candidate in the rule editor. Click **Save** to write it to the rule file. If the text editor is open, switch back to the rule editor first.
- **Dismiss** removes one candidate. **Dismiss all** clears the list after confirmation.

Each workspace retains up to 8 candidates, newest first. Candidates are stored under `$DSH_HOME/workspace-rules/pending/`.

![Review queue with example suggestions and Add and Dismiss actions](<docs/screenshots/pending-review.png>)

*The review queue screenshot shows example rules.*

## Limitations and compatibility

- **DSH loads the rules.** Its built-in loader reads instruction files along the directory chain. It can load both `CLAUDE.local.md` and `CLAUDE.md` from the same directory. The panel edits them separately. Diagnostics report whether `AGENTS.md` and `AGENTS.local.md` exist. Sessions in the same workspace share the rules. Use lint or CI for requirements that need enforcement.
- **Git checks run on save.** In a Git repository, the plugin attempts to add `CLAUDE.local.md` to the local `.git/info/exclude` when saving local rules. If Git already tracks the file, the plugin refuses to save it. Outside a Git repository, the panel warns and allows the save. In shared mode, the panel warns when Git ignores `CLAUDE.md`.
- **Load diagnostics and backups.** The panel can compare the rules loaded by a session with the file on disk and show the instruction load chain and Git ignore status. Previous content is backed up to `$DSH_HOME/backups/workspace-rules/` before overwrite.
- **Supported versions.** DSH `>=0.2.1-rc.5 <0.3.0-0`, plus all `0.3.0` prereleases and the stable `0.3.0` release. Plugin interfaces were previously verified on `0.2.1-rc.5` and `0.2.2-rc.1`. Link installation and Web configuration checks passed on `0.3.0-alpha.1`, `0.3.0-rc.1`, and `0.3.0-rc.2`. The plugin requires Node.js `>= 20` and needs no build step or additional runtime dependencies.

## License

[MIT](<LICENSE>)
