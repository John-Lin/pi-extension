import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	loadConfig, loadRegistry, parseGeneratedCopy, prepareJournalRevision, radiusArtifact, renderJournal, reusableJournalEntry,
	saveRegistry, upsertEntry, verifyLatestSourceVersion, verifySourceArtifact, withJournalLock, type Entry, type JournalConfig,
} from "../extensions/radius-journal/journal.ts";
import {
	maxPromptChars, maxSourceBytes, parseAddTarget, radiusDownload, radiusSourceFile, readUtf8Body, sourceExcerpt, verifyCanonicalTarget,
} from "../extensions/radius-journal/source.ts";

const config: JournalConfig = { journalId: "journal", journalVisibility: "organization", publishVisibility: "organization" };

function entry(id: string, overrides: Partial<Entry> = {}): Entry {
	return {
		id, title: id, url: `https://example.test/${id}`, created_at: "2026-12-14T12:00:00Z",
		visibility: "organization", created_by: "owner", contentType: "text/markdown", sourceVersion: 1,
		journalTitle: id, summary: "A short Journal summary.", ...overrides,
	};
}

function byId(...entries: Entry[]) {
	return new Map(entries.map((entry) => [entry.id, entry]));
}

async function workspace(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "radius-journal-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

test("render sorts by first-publication instant, groups in UTC, and escapes links and text", () => {
	const html = renderJournal([
		entry("old", { created_at: "2026-12-14T00:15:00+01:00", journalTitle: "Previous UTC day" }),
		entry("early", { created_at: "2026-12-14T00:15:00Z", journalTitle: "Earlier today" }),
		entry("new", {
			title: "Original filename", journalTitle: `New <script>alert('x')</script>`,
			summary: `<img src=x onerror="alert(1)"> & details.`, url: `https://example.test/page?q=\"a\"&tag=b`,
		}),
		entry("unsafe", { journalTitle: "Do not render", url: "javascript:alert(1)" }),
	]);
	assert.ok(html.indexOf("New &lt;script&gt;") < html.indexOf("Earlier today"));
	assert.ok(html.indexOf("Earlier today") < html.indexOf("Previous UTC day"));
	assert.deepEqual([...html.matchAll(/<time datetime="([^"]+)">/g)].map((match) => match[1]), ["2026-12-14", "2026-12-13"]);
	assert.match(html, /<span id="total" aria-live="polite">· 3 entries<\/span>/);
	assert.deepEqual([...html.matchAll(/<span class="day-count">([^<]+)<\/span>/g)].map((match) => match[1]),
		["2 entries", "1 entry"]);
	assert.equal(html.match(/>Latest<\/span>/g)?.length, 1);
	assert.match(html, /<time datetime="2026-12-14">[^<]+<\/time><\/h2>\s*<span class="latest">Latest<\/span>/);
	assert.match(html, /href="https:\/\/example\.test\/page\?q=&quot;a&quot;&amp;tag=b"/);
	assert.match(html, /&lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt;/);
	assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; details\./);
	assert.doesNotMatch(html, /<script>alert|<img src=x|javascript:|Do not render|Original filename/);
	const empty = renderJournal([]);
	assert.match(empty, /<p id="empty">No entries yet\.<\/p>/);
	assert.doesNotMatch(empty, />Latest<\/span>/);
});

test("render shows the daily worklog title and a single footer label", () => {
	const html = renderJournal([]);
	assert.match(html, /<title>johnlin's daily worklog<\/title>/);
	assert.match(html, /<h1>johnlin's daily worklog<\/h1>/);
	assert.match(html, /<footer>Daily worklog<\/footer>/);
	assert.doesNotMatch(html, /<a\b|dropweb/i);
});

test("render applies the reference font stack and loads only its Google Fonts stylesheet", () => {
	const html = renderJournal([]);
	assert.match(html, /--worklog-font: Avenir, Montserrat, Corbel, 'URW Gothic', source-sans-pro, "Noto Sans TC", sans-serif;/);
	assert.match(html, /body \{[^}]*font-family: var\(--worklog-font\);/);
	assert.match(html, /input \{[^}]*font: 13px\/18px var\(--worklog-font\);/);
	assert.match(html, /kbd \{[^}]*font: 500 11px\/16px var\(--worklog-mono\);/);
	const stylesheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)];
	assert.equal(stylesheets.length, 1);
	const url = new URL(stylesheets[0][1].replaceAll("&amp;", "&"));
	assert.equal(url.origin + url.pathname, "https://fonts.googleapis.com/css2");
	assert.deepEqual(url.searchParams.getAll("family"), ["JetBrains Mono:wght@400;500", "Montserrat:wght@400;500;600", "Noto Sans TC:wght@400;500;600"]);
	assert.equal(url.searchParams.get("display"), "swap");
	assert.doesNotMatch(html, /@font-face|@import|\.woff2|<script\b[^>]*\bsrc=/);
	assert.match(html, /<meta name="referrer" content="no-referrer">/);
});

test("render labels UTC date groups with English ordinals and keeps weekday and count", () => {
	const dates = [
		["31", "31st"], ["23", "23rd"], ["22", "22nd"], ["21", "21st"], ["15", "15th"], ["13", "13th"],
		["12", "12th"], ["11", "11th"], ["04", "4th"], ["03", "3rd"], ["02", "2nd"], ["01", "1st"],
	];
	const html = renderJournal(dates.map(([day]) => entry(day, { created_at: `2026-12-${day}T12:00:00Z` })));
	assert.deepEqual([...html.matchAll(/<time datetime="([^"]+)">([^<]+)<\/time>/g)].map((match) => match.slice(1)),
		dates.map(([day, label]) => [`2026-12-${day}`, `Dec ${label}, 2026`]));
	assert.match(html, /<time datetime="2026-12-15">Dec 15th, 2026<\/time><\/h2>\s*<\/div>\s*<p class="day-meta">Tue <span aria-hidden="true">·<\/span> <span class="day-count">1 entry<\/span><\/p>/);
});

test("render keeps linked titles and summaries without a format or time line", () => {
	const worklogEntries = [
		entry("deck", { contentType: "text/html", journalTitle: "Design deck", summary: "The latest design notes." }),
		entry("notes", { contentType: "text/markdown", journalTitle: "Meeting notes", summary: "Decisions from the meeting." }),
	];
	const html = renderJournal(worklogEntries);
	assert.match(html, /<ul class="entries" role="list">/);
	const entries = [...html.matchAll(/<li class="entry">\s*<a class="entry-link" href="([^"]+)">([\s\S]*?)<\/a>\s*<\/li>/g)];
	assert.deepEqual(entries.map(([, url, body]) => [
		url,
		body.match(/<h3>([^<]+)<\/h3>/)?.[1],
		body.match(/<ul class="summary" role="list">\s*<li>.*<span class="entry-summary-text">([^<]+)<\/span><\/li>\s*<\/ul>/)?.[1],
	]), worklogEntries.map(({ url, journalTitle, summary }) => [url, journalTitle, summary]));
	assert.doesNotMatch(entries.map(([, , body]) => body).join(""), /<time\b|\b(?:html|markdown)\b|12:00/i);
	assert.match(html, /<input type="search" id="search"[^>]+aria-label="Filter worklog"[^>]+aria-keyshortcuts="\/ Escape">/);
});

test("revision includes only registered artifacts eligible at publication and at sync", () => {
	const journal = entry(config.journalId);
	const include = entry("included");
	const originallyPrivate = entry("originally-private", { visibility: "private" });
	const nowPrivate = entry("now-private");
	const unavailable = entry("unavailable");
	const wrongId = entry("wrong-id");
	const current = byId(journal, include, { ...originallyPrivate, visibility: "public" },
		{ ...nowPrivate, visibility: "private" }, entry("ordinary-publish"));
	current.set(wrongId.id, entry("different-artifact"));
	const revision = prepareJournalRevision(config, journal,
		byId(journal, include, originallyPrivate, nowPrivate, unavailable, wrongId), current);
	assert.equal(revision.included, 1);
	assert.equal(revision.omitted, 5);
	assert.match(revision.args.content, /https:\/\/example\.test\/included/);
	assert.doesNotMatch(revision.args.content, /originally-private|now-private|unavailable|ordinary-publish|wrong-id|example\.test\/journal/);
	assert.throws(() => prepareJournalRevision(config, { ...journal, visibility: "public" }, byId(), byId()), /live visibility/);
	assert.throws(() => prepareJournalRevision(config, entry("different-journal"), byId(), byId()), /Journal ID/);
	assert.throws(() => prepareJournalRevision(config, undefined, byId(), byId()), /live visibility/);
});

test("a public Journal excludes organization metadata even if it can read that artifact", () => {
	const publicConfig = { ...config, journalVisibility: "public" as const };
	const journal = entry(config.journalId, { visibility: "public" });
	const published = entry("public-post", { visibility: "public" });
	const internal = entry("internal-post");
	const registry = byId(published, internal);
	const revision = prepareJournalRevision(publicConfig, journal, registry, registry);
	assert.equal(revision.included, 1);
	assert.match(revision.args.content, /example\.test\/public-post/);
	assert.doesNotMatch(revision.args.content, /internal-post/);
});

test("private entry requires the same verified owner on opt-in, live entry and private Journal", () => {
	const privateConfig = { ...config, journalVisibility: "private" as const };
	const journal = entry(config.journalId, { visibility: "private" });
	const own = entry("own", { visibility: "private" });
	const other = entry("other", { visibility: "private", created_by: "someone-else" });
	const missingOwner = entry("missing-owner", { visibility: "private", created_by: undefined });
	const changedOwner = entry("changed-owner", { visibility: "private" });
	const revision = prepareJournalRevision(privateConfig, journal, byId(own, other, missingOwner, changedOwner),
		byId(own, other, missingOwner, { ...changedOwner, created_by: "someone-else" }));
	assert.equal(revision.included, 1);
	assert.doesNotMatch(revision.args.content, /example\.test\/(other|missing-owner|changed-owner)/);
});

test("a private entry with unverified copy is omitted rather than rendered without a summary", () => {
	const privateConfig = { ...config, journalVisibility: "private" as const };
	const journal = entry(config.journalId, { visibility: "private" });
	const posted = entry("posted", {
		visibility: "private", created_by: undefined, title: "Cached title",
		journalTitle: "Generated title", summary: "Generated summary.",
	});
	const live = { ...posted, created_by: "owner", title: "Verified title", url: "https://example.test/live" };
	const registry = byId(posted);
	const revision = prepareJournalRevision(privateConfig, journal, registry, byId(live));
	assert.equal(revision.included, 0);
	assert.doesNotMatch(revision.args.content, /Cached title|Verified title|Generated|example\.test\/(posted|live)/);

	upsertEntry(registry, live, posted.contentType, posted, posted.sourceVersion);
	const refreshed = prepareJournalRevision(privateConfig, journal, registry, byId(live));
	assert.equal(refreshed.included, 1);
	assert.match(refreshed.args.content, /<h3>Generated title<\/h3>/);
	assert.match(refreshed.args.content, /<ul class="summary" role="list">\s*<li>.*<span class="entry-summary-text">Generated summary\.<\/span><\/li>\s*<\/ul>/);
	assert.match(refreshed.args.content, /https:\/\/example\.test\/live/);
});

test("reads Pi's nested MCP result and rejects errors, unknown visibility, and invalid metadata", () => {
	const artifact = entry("published");
	const outcome = (value: unknown, isError = false, mcpError = false) => ({
		isError, result: { structuredContent: { isError: mcpError, structuredContent: { ok: true, artifact: value } } },
	});
	assert.equal(radiusArtifact(outcome(artifact)).artifact?.url, artifact.url);
	assert.deepEqual(radiusArtifact(outcome(artifact, true)), {});
	assert.deepEqual(radiusArtifact(outcome(artifact, false, true)), {});
	assert.deepEqual(radiusArtifact({ isError: false, result: { structuredContent: { ok: false, artifact } } }), {});
	assert.equal(radiusArtifact(outcome({ ...artifact, visibility: "unknown" })).artifact, undefined);
	assert.equal(radiusArtifact(outcome({ ...artifact, created_at: "2026-12-14T12:00:00" })).artifact, undefined);
	assert.equal(radiusArtifact(outcome({ ...artifact, url: "data:text/html,x" })).artifact, undefined);
	assert.equal(radiusArtifact(outcome({ ...artifact, url: null })).id, artifact.id);
});

test("each eligible card uses its own live Radius expiry without exposing unavailable dates", () => {
	const journal = entry(config.journalId);
	const first = entry("first");
	const second = entry("second");
	const unknown = entry("unknown");
	const restricted = entry("restricted");
	const live = (artifact: Entry, expires_at: string) => {
		const outcome = {
			isError: false,
			result: { structuredContent: { structuredContent: { ok: true, artifact: { ...artifact, expires_at } } } },
		};
		return radiusArtifact(outcome).artifact!;
	};
	const html = prepareJournalRevision(config, live(journal, "2040-01-01T12:00:00Z"), byId(first, second, unknown, restricted), new Map([
		[first.id, live(first, "2027-01-02T01:00:00+01:00")],
		[second.id, live(second, "2027-03-29T13:00:00Z")],
		[unknown.id, live(unknown, "2027-03-29T13:00:00")],
		[restricted.id, live({ ...restricted, visibility: "private" }, "2040-01-02T12:00:00Z")],
	])).args.content;
	const badges = [...html.matchAll(/<h3>([^<]+)<\/h3>\s*<time class="entry-expiry" datetime="([^"]+)"/g)];
	assert.deepEqual(badges.map(([, title, expiry]) => [title, expiry]), [
		["first", "2027-01-02T00:00:00.000Z"],
		["second", "2027-03-29T13:00:00.000Z"],
	]);
	assert.match(html, /<h3>unknown<\/h3>/);
	assert.doesNotMatch(html, /2040-01-0[12]|<h3>restricted<\/h3>|<time id="expiry"/);
});

test("retains the exact safe URL of a confirmed publication even if registration metadata is incomplete", () => {
	const url = "https://example.test/posted?ref=exact";
	const outcome = (artifact: unknown, ok = true) => ({
		isError: false, result: { structuredContent: { structuredContent: { ok, artifact } } },
	});
	const artifact = entry("posted", { url });
	assert.equal(radiusArtifact(outcome(artifact)).url, url);
	const incomplete = radiusArtifact(outcome({ id: artifact.id, url, visibility: "unknown" }));
	assert.equal(incomplete.url, url);
	assert.equal(incomplete.artifact, undefined);
	assert.equal(radiusArtifact(outcome({ ...artifact, url: "javascript:alert(1)" })).url, undefined);
	assert.equal(radiusArtifact(outcome(artifact, false)).url, undefined);
});

test("add accepts a bare ID or the exact canonical page URL, not other origins, paths, or URL credentials", () => {
	const journal = entry(config.journalId, { url: "https://example.test/artifact/journal" });
	const url = "https://example.test/artifact/posted";
	assert.deepEqual(parseAddTarget("posted", journal), { id: "posted" });
	const target = parseAddTarget(url, journal);
	assert.deepEqual(target, { id: "posted", url });
	verifyCanonicalTarget(target, entry("posted", { url }));
	assert.throws(() => verifyCanonicalTarget(target, entry("posted")), /verified canonical/);
	for (const invalid of [
		"www.example.test", "https://elsewhere.test/artifact/posted", "http://example.test/artifact/posted",
		"https://example.test/posted", `${url}/index.html`, `${url}?foo=bar`, `${url}#`, `${url}/`,
		"https://name:secret@example.test/artifact/posted", "https://example.test/./artifact/posted",
		"https://example.test/artifact/%70osted",
	]) assert.throws(() => parseAddTarget(invalid, journal), /canonical Radius page URL/);
});

test("adding a source needs confirmed identity, eligible visibility, and a matching owner when private", () => {
	const journal = entry(config.journalId, { visibility: "private" });
	const target = entry("target", { visibility: "private" });
	verifySourceArtifact(journal, target.id, target);
	assert.throws(() => verifySourceArtifact(journal, target.id, entry("not-target")), /eligible/);
	assert.throws(() => verifySourceArtifact(journal, journal.id, journal), /eligible/);
	assert.throws(() => verifySourceArtifact({ ...journal, visibility: "organization" }, target.id, target), /narrower/);
	assert.throws(() => verifySourceArtifact(journal, target.id, { ...target, created_by: undefined }), /verified owner/);
	assert.throws(() => verifySourceArtifact(journal, target.id, { ...target, created_by: "different" }), /verified owner/);
	assert.throws(() => verifySourceArtifact({ ...journal, created_by: undefined }, target.id, target), /verified owner/);
});

const mcpOutcome = (structuredContent: unknown, isError = false) => ({
	isError: false, result: { structuredContent: { structuredContent, isError } },
});

test("reuses both saved fields only for the confirmed version and unchanged source identity, audience and owner", () => {
	const saved = entry("posted", { sourceVersion: 2, journalTitle: "Saved title", summary: "Saved summary." });
	const live = { ...saved, title: "Edited original title" };
	const readSource = (latest_version: unknown) => radiusArtifact(mcpOutcome({ ok: true, artifact: { ...live, latest_version } }));
	const { artifact, latestVersion } = readSource(2);
	assert.ok(artifact);
	assert.equal(reusableJournalEntry(saved, artifact, latestVersion), saved);
	assert.equal(reusableJournalEntry(undefined, artifact, latestVersion), undefined);
	for (const version of [undefined, "2", 0, 1, 3]) {
		assert.equal(reusableJournalEntry(saved, artifact, readSource(version).latestVersion), undefined);
	}
	for (const changed of [
		{ id: "other" }, { visibility: "public" as const }, { created_by: "another-owner" },
		{ created_by: undefined }, { created_at: "2026-12-15T12:00:00Z" },
	]) assert.equal(reusableJournalEntry(saved, { ...artifact, ...changed }, latestVersion), undefined);
});

test("registration requires the source version used for copy to still be latest", () => {
	assert.equal(verifyLatestSourceVersion(2, 2), 2);
	for (const [expected, latest] of [[1, 2], [undefined, 1], [1, undefined], [undefined, undefined], [0, 0], [1.5, 1.5]]) {
		assert.throws(() => verifyLatestSourceVersion(expected, latest), /still latest/);
	}
});

test("downloads only the supported root document from a confirmed numeric version", () => {
	const html = { path: "index.html", content_type: "text/html; charset=utf-8", stored_bytes: 3_000_000 };
	const md = { path: "index.md", content_type: "text/markdown", stored_bytes: 500 };
	const manifest = { ok: true, artifact_id: "slides", version: 3, files: [md, html] };
	assert.equal(radiusArtifact(mcpOutcome({ ok: true, artifact: { ...entry("slides"), latest_version: 3 } })).latestVersion, 3);
	assert.deepEqual(radiusSourceFile(mcpOutcome(manifest), "slides"), { version: 3, path: "index.html", contentType: "text/html" });
	assert.deepEqual(radiusSourceFile(mcpOutcome({ ...manifest, files: [md] }), "slides"),
		{ version: 3, path: "index.md", contentType: "text/markdown" });
	assert.throws(() => radiusSourceFile(mcpOutcome(manifest), "other"), /version and file manifest/);
	assert.throws(() => radiusSourceFile(mcpOutcome({ ...manifest, version: "3" }), "slides"), /version and file manifest/);
	assert.throws(() => radiusSourceFile(mcpOutcome(manifest, true), "slides"), /version and file manifest/);
	assert.throws(() => radiusSourceFile(mcpOutcome({ ...manifest, files: [{ ...html, path: "slides/index.html" }] }), "slides"), /root index/);
	assert.throws(() => radiusSourceFile(mcpOutcome({ ...manifest, files: [{ ...html, stored_bytes: maxSourceBytes + 1 }] }), "slides"), /4 MiB/);
	assert.throws(() => radiusSourceFile(mcpOutcome({ ...manifest, files: [{ ...html, content_type: "application/json" }] }), "slides"), /unsupported type/);
});

test("accepts the documented download payload only when its method, HTTPS URL, and headers are safe", () => {
	const transfer = { url: "https://storage.example.test/object?signature=fixture", method: "GET", headers: { "x-fixture": "signed" } };
	const download = radiusDownload(mcpOutcome(transfer));
	assert.equal(download?.url, transfer.url);
	assert.equal(download?.method, transfer.method);
	assert.equal(download?.headers.get("x-fixture"), "signed");
	for (const broken of [
		{ ...transfer, url: "http://storage.example.test/object" }, { ...transfer, url: "https://user:secret@storage.example.test/" },
		{ ...transfer, method: "PUT" }, { ...transfer, headers: { "x-fixture": "a\nb" } },
	]) assert.equal(radiusDownload(mcpOutcome(broken)), undefined);
	assert.equal(radiusDownload(mcpOutcome(transfer, true)), undefined);
});

test("bounded UTF-8 decoding handles streamed characters and rejects oversized, invalid, or failed transfers", async () => {
	const body = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
	const text = new TextEncoder().encode("a—b");
	assert.equal(await readUtf8Body(body(text.subarray(0, 2), text.subarray(2))), "a—b");
	await assert.rejects(readUtf8Body(body(new Uint8Array(maxSourceBytes), Uint8Array.of(0))), /4 MiB/);
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xff))), /not valid UTF-8/);
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xe2))), /not valid UTF-8/);
	const failed = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error("fixture credential")) });
	await assert.rejects(readUtf8Body(failed), { message: "Radius source transfer was interrupted." });
});

test("a three-megabyte HTML slide deck keeps all 15 image labels before truncating the model excerpt", () => {
	const slides = Array.from({ length: 15 }, (_, i) => `<img src="data:image/webp;base64,${"A".repeat(200_000)}" ` +
		`data-note='contains > and alt="not the label"' alt="Code Mode &mdash; ${String(i + 1).padStart(2, "0")}">`);
	const html = `<style>not a label</style><!-- not a label --><script>not a label</script>${slides.join("")}<p>Conclusion &amp; context</p>`;
	assert.ok(Buffer.byteLength(html) > 3_000_000 && Buffer.byteLength(html) < maxSourceBytes);
	const excerpt = sourceExcerpt(html, "text/html");
	assert.equal(excerpt, Array.from({ length: 15 }, (_, i) => `Code Mode — ${String(i + 1).padStart(2, "0")}`).join(" ") + " Conclusion & context");
	assert.equal(sourceExcerpt(`<img alt='label'>${"x".repeat(maxPromptChars)}`, "text/html").length, maxPromptChars);
	assert.equal(sourceExcerpt("# Markdown\n\nExample", "text/markdown"), "# Markdown\n\nExample");
	assert.throws(() => sourceExcerpt('<img src="data:image/webp;base64,AAAA"><script>no text</script>', "text/html"), /no HTML text/);
});

test("validates both generated fields without leaking model output on failure", () => {
	const copy = { journalTitle: "A standalone title", summary: "A short summary of the source." };
	assert.deepEqual(parseGeneratedCopy(JSON.stringify(copy), null), copy);
	for (const invalid of [
		{ summary: copy.summary }, { journalTitle: copy.journalTitle }, { ...copy, summary: "" },
		{ ...copy, journalTitle: "x".repeat(101) }, { ...copy, summary: "x".repeat(301) },
		{ ...copy, journalTitle: "line\nbreak" }, { ...copy, summary: "unsafe\u202econtrol" }, { ...copy, more: "extra" },
	]) assert.throws(() => parseGeneratedCopy(JSON.stringify(invalid), null), /Journal copy|journalTitle and summary/);
	assert.throws(() => parseGeneratedCopy("not JSON; fixture secret", null), { message: "The selected model did not return valid Journal copy JSON." });
});

test("uses a usable original title and otherwise requires a generated title", () => {
	const copy = { journalTitle: "Caching in Practice", summary: "The guide explains how to cache versioned documents." };
	for (const title of ["  Caching & HTML  ", "my-writeup", "快取設計"]) {
		assert.deepEqual(parseGeneratedCopy(JSON.stringify({ summary: copy.summary }), title), { ...copy, journalTitle: title.trim() });
	}
	for (const title of [null, "", " \t ", "Untitled", "Untitled Document 2.md", "Untitled Presentation", "index", "INDEX.HTML",
		"README.md", "file_01", "---.md", "123.html", " --- ", "Broken\nTitle", "Unsafe\u202eTitle", "x".repeat(101)]) {
		assert.deepEqual(parseGeneratedCopy(JSON.stringify(copy), title), copy);
		assert.throws(() => parseGeneratedCopy(JSON.stringify({ summary: copy.summary }), title), /journalTitle and summary/);
	}
});

test("new model copy requires one sentence without splitting decimals or Chinese statements incorrectly", () => {
	for (const summary of ["It explains the 1.10 release.", "這篇文章說明版本快取。", "The guide documents caching (e.g. cache keys)."]) {
		assert.deepEqual(parseGeneratedCopy(JSON.stringify({ summary }), "Versioned Documents"), { journalTitle: "Versioned Documents", summary });
	}
	for (const summary of ["The guide introduces caching. It also compares storage.", "這篇文章說明版本快取。也比較不同策略。"]) {
		assert.throws(() => parseGeneratedCopy(JSON.stringify({ summary }), "Versioned Documents"), /one sentence/);
	}
});

test("upsert refreshes generated copy and metadata by artifact ID but keeps the first publication time", async (t) => {
	const path = join(await workspace(t), "registry.json");
	const first = entry("posted");
	const registry = byId(first, entry("unrelated"));
	const current = entry("posted", { title: "Original metadata", created_at: "2026-12-15T12:00:00Z", contentType: "text/html" });
	const copy = { journalTitle: "Generated title", summary: "Refreshed copy." };
	const updated = upsertEntry(registry, current, current.contentType, copy, 2);
	assert.equal(updated.sourceVersion, 2);
	await saveRegistry(path, config, registry);
	const reloaded = await loadRegistry(path, config);
	assert.deepEqual([...reloaded.keys()], ["posted", "unrelated"]);
	assert.deepEqual(reloaded.get(first.id), { ...updated, ...copy, created_at: first.created_at });
	assert.equal(updated.title, current.title);
	assert.equal(updated.contentType, current.contentType);
});

test("registry requires a positive safe-integer sourceVersion on load, upsert and save", async (t) => {
	const path = join(await workspace(t), "registry.json");
	const posted = entry("posted");
	const registry = byId(posted);
	for (const value of [undefined, null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
		const invalid = { ...posted, sourceVersion: value as number };
		const invalidJson = JSON.stringify({ ...config, entries: { posted: invalid } });
		await writeFile(path, invalidJson);
		await assert.rejects(loadRegistry(path, config), /sourceVersion/);
		assert.throws(() => upsertEntry(registry, posted, posted.contentType, posted, invalid.sourceVersion), /sourceVersion/);
		assert.equal(registry.get(posted.id), posted);
		await assert.rejects(saveRegistry(path, config, byId(invalid)), /sourceVersion/);
		assert.equal(await readFile(path, "utf8"), invalidJson);
	}
});

test("registry validates both copy fields on load and save", async (t) => {
	const path = join(await workspace(t), "registry.json");
	for (const invalid of [entry("posted", { journalTitle: undefined }), entry("posted", { summary: "\n" })]) {
		const legacy = JSON.stringify({ ...config, entries: { posted: invalid } });
		await writeFile(path, legacy);
		await assert.rejects(loadRegistry(path, config), /registry requires journalTitle and summary/);
		await assert.rejects(saveRegistry(path, config, byId(invalid)), /Journal copy requires/);
		assert.equal(await readFile(path, "utf8"), legacy);
	}
});

test("retry after a failed local operation reloads saved membership and prepares only a revision", async (t) => {
	const directory = await workspace(t);
	const path = join(directory, "registry.json");
	const published = entry("posted");
	const journal = entry(config.journalId);

	// Abort real local work after persistence by attempting a Journal revision with unverified metadata.
	await assert.rejects(withJournalLock(directory, async () => {
		const registry = await loadRegistry(path, config);
		assert.equal(registry.size, 0);
		registry.set(published.id, published);
		await saveRegistry(path, config, registry);
		prepareJournalRevision(config, undefined, registry, byId(published));
	}), /live visibility/);

	const file = await readFile(path, "utf8");
	const revision = await withJournalLock(directory, async () => {
		const registry = await loadRegistry(path, config);
		const savedEntry = reusableJournalEntry(registry.get(published.id), published, published.sourceVersion);
		assert.deepEqual(savedEntry, published);
		return prepareJournalRevision(config, journal, registry, byId(published));
	});
	assert.deepEqual(Object.keys(revision.args).sort(), ["content", "content_type", "slug"]);
	assert.equal(revision.args.slug, config.journalId);
	assert.match(revision.args.content, /https:\/\/example\.test\/posted/);
	assert.equal(await readFile(path, "utf8"), file);
	await assert.rejects(loadRegistry(path, { ...config, journalVisibility: "public" }), /does not match/);
	await assert.rejects(loadRegistry(path, { ...config, journalId: "different-index" }), /does not match/);
});

test("registry rejects corrupt JSON and locks out concurrent requests without overwriting", async (t) => {
	const directory = await workspace(t);
	const path = join(directory, "registry.json");
	await writeFile(path, "corrupt JSON");
	await assert.rejects(loadRegistry(path, config), SyntaxError);
	assert.equal(await readFile(path, "utf8"), "corrupt JSON");
	await withJournalLock(directory, async () => {
		await assert.rejects(withJournalLock(directory, async () => assert.fail("entered locked registry")), /Journal is locked/);
	});
});

test("configuration requires an explicit existing target and both explicit visibility values", async (t) => {
	const directory = await workspace(t);
	const path = join(directory, "radius-journal.json");
	await assert.rejects(loadConfig(path), /Set up/);
	await writeFile(path, JSON.stringify({ journalId: "journal", journalVisibility: "private" }));
	await assert.rejects(loadConfig(path), /publishVisibility/);
	await writeFile(path, JSON.stringify(config));
	assert.deepEqual(await loadConfig(path), config);
});

test("configuration rejects narrower publication visibility before a request can be queued", async (t) => {
	const directory = await workspace(t);
	const path = join(directory, "radius-journal.json");
	for (const [journalVisibility, publishVisibility] of [
		["public", "private"], ["public", "organization"], ["organization", "private"],
	]) {
		await writeFile(path, JSON.stringify({ ...config, journalVisibility, publishVisibility }));
		await assert.rejects(loadConfig(path), /publishVisibility.*narrower than journalVisibility/);
	}
	for (const [journalVisibility, publishVisibility] of [
		["private", "private"], ["private", "organization"], ["private", "public"],
		["organization", "organization"], ["organization", "public"], ["public", "public"],
	]) {
		const allowed = { ...config, journalVisibility, publishVisibility };
		await writeFile(path, JSON.stringify(allowed));
		assert.deepEqual(await loadConfig(path), allowed);
	}
});
