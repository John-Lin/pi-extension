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
  publish-journal/
    index.ts
    journal.ts
    page.ts
    provider.ts
    radius.ts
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

### Publish Journal

Ask Pi in plain language to publish a page, or to list a page that is already
published. The agent writes the title and summary and calls one of two tools:

- `journal_publish` uploads a local file as a new page and lists it in your
  journal. It can also publish without listing the page.
- `journal_add` lists an existing page, or refreshes its entry after a revision.

Each hosting service is a provider. Radius is included and requires the Radius
MCP connection; it accepts `.html`, `.htm`, `.md` and `.markdown` files up to
4 MiB. Other extensions can add providers.

To load only this extension globally, add the absolute path to
`extensions/publish-journal/index.ts` to the `extensions` array in your Pi agent
directory's `settings.json` and restart Pi or run `/reload`.

#### Setup

1. Publish this starter page as `index.html` on the service. Set your own title.
   With `authorName` and `authorUrl`, a title that starts with the name links it.

   ```html
   <!doctype html>
   <title>My daily worklog</title>
   <script id="publish-journal-data" type="application/json">
   { "title": "My daily worklog", "entries": [] }
   </script>
   ```

2. Create `publish-journal.json` in the Pi agent directory (default
   `~/.pi/agent`) with the journal's ID and actual visibility:

   ```json
   {
     "default": "radius",
     "journals": {
       "radius": {
         "journalId": "REPLACE_WITH_EXISTING_ARTIFACT_ID",
         "journalVisibility": "private",
         "publishVisibility": "private"
       }
     }
   }
   ```

   Visibilities are `private`, `organization` and `public`. `publishVisibility` is
   the default for new pages and must not be narrower than `journalVisibility`.

#### How the journal is updated

The JSON inside the journal page is the only store. A page without valid data is
refused, never overwritten. Avoid editing the page elsewhere during an update.

- **Audience:** a listed page must be at least as widely readable as the journal.
  A private page must also have the same known owner as the journal.
- **Dates:** an entry uses the local date of the page's latest creation or update.
  Refreshing moves it only when the page has a newer update. If the service reports
  only a version, a higher version counts as updated now. A date you ask for wins.
- **Existing entries:** every update reads all listed pages again. Pages that are
  confirmed missing or no longer eligible are removed and reported. Pages that have
  expired stay and are marked `Expired`. If any other page cannot be read, nothing
  is published or written, and the error names the page.
- **Expiry:** a badge counts down when the service reports an expiry. Without
  JavaScript it shows the UTC date.

How Radius reports a deleted artifact has not been verified, so the Radius provider
treats it as a failed read. Such an entry blocks updates until its last known expiry
has passed. To unblock it sooner, remove the entry from the journal's JSON by hand
and publish that as a new revision of the journal.

If an error says that the page was already published, do not publish it again. Fix
the cause and ask Pi to add the page by the ID in the error.

#### Locked journal

While updating, Pi holds the directory `publish-journal/<provider>.lock` in the
agent directory. A crash can leave it behind. Remove it only when no Pi session is
running `journal_publish` or `journal_add`; if one may have crashed halfway, check
the journal and the service for a page that was published but not listed first.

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

Each card shows a small expiry countdown when Radius reports that source
artifact's expiry at the time the Journal is rebuilt. The countdown updates in
the browser without network requests; without JavaScript it shows the UTC expiry
date. If a source is republished or its retention changes outside the Journal,
the next Journal update picks up the new deadline.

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
