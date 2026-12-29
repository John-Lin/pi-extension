# pi-extension

Personal extensions for pi.

## Structure

```text
extensions/
  notify.ts
  tps.ts
  btw/
    index.ts
    panel.ts
  plan-mode/
    index.ts
    utils.ts
    README.md
  radius-journal/
    index.ts
    journal.ts
    source.ts
skills/
  gemini-maps-search/
    SKILL.md
    search.mjs
    gemini-interactions.mjs
    fixtures/
  gemini-transcribe/
    SKILL.md
    transcribe.mjs
    google.mjs
    gemini-interactions.mjs
  gemini-video-understanding/
    SKILL.md
    analyze.mjs
    google.mjs
    gemini-interactions.mjs
  gemini-web-search/
    SKILL.md
    search.mjs
    gemini-interactions.mjs
    fixtures/
  native-web-search/
    SKILL.md
    search.mjs
  openai-web-search/
    SKILL.md
    search.mjs
    fixtures/
```

Pi auto-discovers top-level extension files and directory entrypoints like `extensions/btw/index.ts`. Skills under `skills/` are registered through the `pi` manifest in `package.json`.

`/btw` now runs as a bottom overlay inside pi, so it no longer depends on Ghostty or AppleScript.

## Usage

### Completion notifications

`extensions/notify.ts` sends a terminal notification and plays the local completion
sound only after Pi's `agent_settled` event. Notifications require TUI mode and TTY
stdout; RPC, JSON, print mode, and redirected stdout remain silent. Sound uses
`afplay` on macOS or `paplay` with the freedesktop sound theme on Linux.

### Radius Journal

From a trusted project, use `/radius_publish path/to/post.md` to publish a Markdown
or HTML file and add it to an existing Radius Journal. Use
`/radius_journal_add <artifact ID or canonical URL>` to add or refresh an existing
artifact without republishing it. Both commands require the Radius MCP connection.
The selected model may receive excerpts from the source to generate the Journal
summary. Ordinary Radius publishes do not update the Journal.

To load only this extension globally, add the absolute path to
`extensions/radius-journal/index.ts` to the `extensions` array in your Pi agent
directory's `settings.json` and restart Pi or run `/reload`. If you used a
project-local copy, disable its entrypoint to avoid duplicate commands.

Create `radius-journal.json` in the Pi agent directory (default
`~/.pi/agent`), using the ID and actual visibility of your existing Journal:

```json
{
  "journalId": "REPLACE_WITH_EXISTING_ARTIFACT_ID",
  "journalVisibility": "private",
  "publishVisibility": "private"
}
```

The registry lives alongside that configuration at `radius-journal/registry.json`.
If moving from a project-local installation, move the existing configuration and
registry together before running either command. Keep them out of version control.

When Radius reports a custom Journal lifetime, the worklog header shows a small
expiry countdown. It estimates the deadline from the new revision's publish time
and lifetime, and updates in the browser without a network request. The badge is
omitted when the Journal follows the organization's default lifetime. Publishing a
new revision refreshes expiry; changing the lifetime separately in Radius does not
rewrite an already published badge.

### Standalone Gemini skills

Each Gemini skill is an independent distribution unit. Copy its entire directory
to another agent; Node.js and `GEMINI_API_KEY` are sufficient, without Pi or sibling
skills. Helper copies are intentionally kept inside each skill so distribution
never requires a shared runtime directory.

### Quick testing

Load a single extension without installing the package:

```bash
pi -e ./extensions/notify.ts
pi -e ./extensions/btw/index.ts
pi -e ./extensions/plan-mode/index.ts
```

### Development install

Install the local checkout while developing extensions:

```bash
# Global install from the local checkout
pi install /path/to/pi-extension

# Project-local install from the local checkout
pi install -l /path/to/pi-extension
```

After changing an extension, restart pi or run `/reload` in an existing session.

### Git install

Install this repository from GitHub:

```bash
# Global install
pi install git:github.com/John-Lin/pi-extension

# Project-local install
pi install -l git:github.com/John-Lin/pi-extension
```

### Updating an installed copy

If you installed the local checkout, update the files in this repository and then restart pi or run `/reload`.
You do not need to run `pi install` again unless the install source changes.

If you installed from GitHub, pull the latest version with:

```bash
# Global install update
pi update git:github.com/John-Lin/pi-extension

# Project-local install update
pi update -l git:github.com/John-Lin/pi-extension
```

After installation, pi loads extensions from `extensions/` using the `pi` manifest in `package.json`.

## License

Original work in this repository is licensed under MIT. See `LICENSE`.

Adapted third-party code and license copies are documented in `ATTRIBUTION.md` and `third_party/licenses/`.
