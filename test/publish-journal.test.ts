import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import publishJournal from "../extensions/publish-journal/index.ts";
import {
	buildEntry, ineligibleReason, parseJournalData, withLock, type Entry, type JournalData,
} from "../extensions/publish-journal/journal.ts";
import { renderPage } from "../extensions/publish-journal/page.ts";
import {
	discoverProviders, registerProvider, type JournalProvider, type PageState, type ProviderCall, type Visibility,
} from "../extensions/publish-journal/provider.ts";
import registerRadius, {
	downloadFile, parseRadiusPageId, radiusArtifact, radiusDownload, readUtf8Body,
} from "../extensions/publish-journal/radius.ts";

function entry(id: string, overrides: Partial<Entry> = {}): Entry {
	return {
		date: "2026-12-14", title: id, url: `https://example.test/p/${id}`, summary: `About ${id}.`,
		createdAt: "2026-12-14T12:00:00Z", ...overrides,
	};
}

function pageState(id: string, overrides: Partial<PageState> = {}): PageState {
	return {
		id, url: `https://example.test/p/${id}`, visibility: "organization", owner: "owner", createdAt: "2026-12-14T12:00:00Z",
		version: 1, ...overrides,
	};
}

function render(entries: Entry[], overrides: Partial<JournalData> = {}) {
	return renderPage({ title: "johnlin's daily worklog", entries, ...overrides });
}

async function workspace(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "publish-journal-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

function setEnv(t: TestContext, name: string, value: string) {
	const original = process.env[name];
	process.env[name] = value;
	t.after(() => {
		if (original === undefined) delete process.env[name];
		else process.env[name] = original;
	});
}

// Page rendering

test("page escapes all text and links only safe URLs", () => {
	const author = { authorName: "johnlin", authorUrl: "https://example.test/~john?a=1&b=2" };
	const html = render([
		entry("new", {
			title: "New <script>alert('x')</script>", summary: `<img src=x onerror="alert(1)"> & details.`,
			url: "https://example.test/page?q='a'&tag=b",
		}),
		entry("unsafe", { title: "Do not render", url: "javascript:alert(1)" }),
	], author);
	assert.match(html, /New &lt;script&gt;/);
	assert.match(html, /href="https:\/\/example\.test\/page\?q=&#39;a&#39;&amp;tag=b"/);
	assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; details\./);
	assert.doesNotMatch(html, /<script>alert|<img src=x|javascript:|Do not render/);
	assert.match(html, /<a [^>]*href="https:\/\/example\.test\/~john\?a=1&amp;b=2"[^>]*>johnlin<\/a>/);
	assert.doesNotMatch(render([], { ...author, authorUrl: "javascript:alert(1)" }), /<a\b/);
	assert.doesNotMatch(render([], { title: "Team <notes>" }), /<notes>/);
});

// Journal data

test("embedded data survives a render round trip and cannot close its script element", () => {
	const data: JournalData = {
		title: "johnlin's </script><script>alert(1)</script>", authorName: "johnlin", authorUrl: "https://example.test/?a=1&b=2",
		entries: [
			entry("new", {
				title: "</script> & <!-- 快取", updatedAt: "2026-12-15T12:00:00Z", expiresAt: "2027-01-01T00:00:00Z",
			}),
			entry("old", { date: "2026-12-01", createdAt: undefined }),
		],
	};
	const html = renderPage(data);
	assert.deepEqual(parseJournalData(html), JSON.parse(JSON.stringify(data)));
	assert.equal(html.match(/<\/script>/g)?.length, 2);
	const json = html.match(/type="application\/json">([\s\S]*?)<\/script>/)![1];
	assert.doesNotMatch(json, /[<>&]/);
});

test("a page without exactly one valid data block is refused", () => {
	const block = (value: unknown) =>
		`<script id="publish-journal-data" type="application/json">${typeof value === "string" ? value : JSON.stringify(value)}</script>`;
	const valid = { title: "Journal", entries: [entry("one")] };
	assert.equal(parseJournalData(block(valid)).entries.length, 1);
	assert.throws(() => parseJournalData("<h1>An ordinary page</h1>"), /not a journal/);
	assert.throws(() => parseJournalData(block(valid) + block(valid)), /exactly one/);
	assert.throws(() => parseJournalData(block("{ broken")), /not valid JSON/);
	for (const invalid of [[], { entries: [] }, { title: " ", entries: [] }, { title: "Journal" }, { ...valid, authorUrl: "javascript:x" }]) {
		assert.throws(() => parseJournalData(block(invalid)), /invalid title, author or entry list/);
	}
	for (const invalid of [
		{ date: "2026-02-30" }, { title: "" }, { url: "javascript:alert(1)" }, { url: "https://user:secret@example.test/" }, { summary: 1 },
		{ createdAt: "2026-12-14T12:00:00" }, { updatedAt: "yesterday" }, { expiresAt: 5 },
	]) {
		assert.throws(() => parseJournalData(block({ ...valid, entries: [entry("ok"), { ...entry("bad"), ...invalid }] })), /Entry 2 .* invalid/);
	}
});

test("entry dates follow the newest update, never move backwards, and yield to an explicit date", (t) => {
	setEnv(t, "TZ", "Asia/Taipei");
	const copy = { title: "New title", summary: "New summary." };
	const page = pageState("one", { version: undefined });
	const updated = { ...page, updatedAt: "2026-12-17T20:00:00Z" };
	assert.equal(buildEntry(undefined, page, copy).date, "2026-12-14");
	assert.equal(buildEntry(undefined, updated, copy).date, "2026-12-18");
	assert.equal(buildEntry(undefined, updated, copy, "2026-01-02").date, "2026-01-02");

	const listed = entry("one");
	const refreshed = buildEntry(listed, updated, copy);
	assert.deepEqual(refreshed, { ...listed, ...copy, date: "2026-12-18", updatedAt: updated.updatedAt });
	assert.equal(buildEntry(refreshed, updated, copy).date, "2026-12-18");
	// An earlier explicit date stays until the page is updated again.
	assert.equal(buildEntry({ ...refreshed, date: "2026-12-01" }, updated, copy).date, "2026-12-01");
	assert.equal(buildEntry({ ...listed, date: "2026-12-30" }, updated, copy).date, "2026-12-30");
	assert.equal(buildEntry({ ...listed, date: "2026-12-30" }, updated, copy, "2026-12-02").date, "2026-12-02");
	// An entry without timestamps cannot make an unchanged page look newer.
	assert.equal(buildEntry({ ...listed, date: "2026-12-01", createdAt: undefined }, page, copy).date, "2026-12-01");
});

// Audience and lock

test("a listed page must be at least as wide as the journal, and private pages need the journal's owner", () => {
	const reason = (journal: Visibility, page: Visibility, overrides: Partial<PageState> = {}) =>
		ineligibleReason(pageState("journal", { visibility: journal }), pageState("page", { visibility: page, ...overrides }));
	for (const [journal, page] of [
		["private", "private"], ["private", "organization"], ["private", "public"],
		["organization", "organization"], ["organization", "public"], ["public", "public"],
	] as const) assert.equal(reason(journal, page), undefined);
	for (const [journal, page] of [["organization", "private"], ["public", "private"], ["public", "organization"]] as const) {
		assert.match(reason(journal, page)!, /cannot be listed/);
	}
	assert.equal(reason("private", "public", { owner: undefined }), undefined);
	assert.match(reason("private", "private", { owner: "someone-else" })!, /owner/);
	assert.match(reason("private", "private", { owner: undefined })!, /owner/);
});

test("the lock is held until an update finishes, so another session cannot update the journal meanwhile", async (t) => {
	const directory = await workspace(t);
	await withLock(directory, "memory", async () => {
		// Gives a lock that is released too early the time to disappear.
		await delay(20);
		await assert.rejects(withLock(directory, "memory", async () => assert.fail("entered locked journal")), /memory\.lock/);
	});
});

// Core flow against a service that really stores pages

class MemoryService {
	pages = new Map<string, { page: PageState; html: string }>();
	unreadable = new Set<string>();
	uploads = 0;
	onUpload = (_page: PageState) => {};

	provider: JournalProvider = {
		apiVersion: 1, name: "memory", toolNamespace: "mcp__memory", fileExtensions: [".md"], visibilities: ["private", "organization"],
		parsePageId: (target) => {
			const id = target.match(/^(?:https:\/\/example\.test\/p\/)?([\w-]+)$/)?.[1];
			if (!id) throw new Error("Not a page ID or URL.");
			return id;
		},
		readPage: async (id) => {
			if (this.unreadable.has(id)) throw new Error("Service unavailable.");
			return this.pages.get(id)?.page;
		},
		readJournal: async (id) => {
			const stored = this.pages.get(id);
			if (!stored) throw new Error("No such journal.");
			return { ...stored };
		},
		publishPage: async ({ path, visibility }) => {
			const html = await readFile(path, "utf8");
			const page = pageState(`upload-${++this.uploads}`, { visibility });
			this.pages.set(page.id, { page, html });
			this.onUpload(page);
			return { id: page.id, url: page.url };
		},
		replaceJournal: async ({ base, html }) => {
			const { page } = this.pages.get(base.id)!;
			if (page.version !== base.version) throw new Error("The journal changed.");
			this.pages.set(base.id, { page: { ...page, version: page.version! + 1 }, html });
		},
	};

	add(id: string, overrides: Partial<PageState> = {}) {
		this.pages.set(id, { page: pageState(id, overrides), html: "" });
	}

	revise(id: string, overrides: Partial<PageState>) {
		const stored = this.pages.get(id)!;
		this.pages.set(id, { ...stored, page: { ...stored.page, ...overrides } });
	}
}

type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> };

async function session(t: TestContext, entries: Entry[] = [], visibility: Visibility = "organization") {
	const directory = await workspace(t);
	setEnv(t, "PI_CODING_AGENT_DIR", directory);
	await writeFile(join(directory, "publish-journal.json"), JSON.stringify({
		default: "memory", journals: { memory: { journalId: "journal", journalVisibility: visibility, publishVisibility: visibility } },
	}));
	await writeFile(join(directory, "post.md"), "# Post\n");

	const service = new MemoryService();
	service.pages.set("journal", { page: pageState("journal", { visibility }), html: render(entries) });
	const events = createEventBus();
	const tools = new Map<string, Tool>();
	publishJournal({ events, on: () => {}, registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	registerProvider(events, service.provider);
	const run = async (name: string, params: Record<string, unknown>, signal?: AbortSignal) => {
		const result = await tools.get(name)!.execute("call", params, signal, undefined, { cwd: directory });
		return result.content[0].text;
	};
	return {
		directory, service,
		publish: (params: Record<string, unknown> = {}, signal?: AbortSignal) =>
			run("journal_publish", { file_path: "post.md", title: "Post", summary: "A post.", ...params }, signal),
		add: (page: string, params: Record<string, unknown> = {}) => run("journal_add", { page, title: "Added", summary: "An addition.", ...params }),
		journal: () => service.pages.get("journal")!,
		listed: () => parseJournalData(service.pages.get("journal")!.html).entries,
		titles: () => parseJournalData(service.pages.get("journal")!.html).entries.map(({ title }) => title),
	};
}

test("publishing uploads the file, lists it, and keeps the rest of the journal", async (t) => {
	const { publish, service, journal } = await session(t);
	const existing = entry("existing", { date: "2026-12-01" });
	const heading = { title: "johnlin's worklog", authorName: "johnlin", authorUrl: "https://example.test/~john" };
	journal().html = render([existing], heading);
	service.add("existing", { expiresAt: "2030-01-01T00:00:00Z" });
	await publish({ date: "2026-12-24" });
	assert.equal(service.pages.get("upload-1")!.html, "# Post\n");
	assert.deepEqual(parseJournalData(journal().html), {
		...heading,
		entries: [entry("upload-1", { date: "2026-12-24", title: "Post", summary: "A post." }), { ...existing, expiresAt: "2030-01-01T00:00:00Z" }],
	});
});

test("a page can be published unlisted while the journal is locked, but not listed", async (t) => {
	const { publish, service, journal, directory } = await session(t);
	await mkdir(join(directory, "publish-journal", "memory.lock"), { recursive: true });
	await publish({ add_to_journal: false, visibility: "private" });
	assert.equal(service.pages.get("upload-1")!.page.visibility, "private");
	assert.equal(journal().page.version, 1);
	await assert.rejects(publish(), /locked at .*memory\.lock/);
	assert.equal(service.uploads, 1);
});

test("invalid requests, audiences and journals are refused before anything is uploaded", async (t) => {
	const { publish, service, directory, journal } = await session(t);
	await writeFile(join(directory, "data.json"), "{}");
	for (const [params, message] of [
		[{ title: "two\nlines" }, /title must be/], [{ summary: undefined }, /summary must be/], [{ date: "2026-02-30" }, /real calendar date/],
		[{ visibility: "public" }, /does not support public/], [{ visibility: "private" }, /Nothing was published.*cannot be listed/],
		[{ provider: "radius" }, /No journal is configured/], [{ file_path: "data.json" }, /only these files: \.md/],
	] as const) await assert.rejects(publish(params), message);
	const { html } = journal();
	service.revise("journal", { visibility: "private" });
	await assert.rejects(publish(), /private visibility, but the config expects organization/);
	service.pages.set("journal", { page: pageState("journal"), html: "<h1>Someone's page</h1>" });
	await assert.rejects(publish(), /not a journal/);
	assert.equal(journal().html, "<h1>Someone's page</h1>");
	service.pages.set("journal", { page: pageState("journal"), html });
	await assert.rejects(publish({}, AbortSignal.abort()), { name: "AbortError" });
	assert.equal(service.uploads, 0);
	assert.equal(journal().page.version, 1);
});

test("a private journal without a known owner refuses a private publication before uploading", async (t) => {
	const { publish, service } = await session(t, [], "private");
	service.revise("journal", { owner: undefined });
	await assert.rejects(publish(), /Nothing was published.*owner/);
	assert.equal(service.uploads, 0);
});

test("a failure after the upload reports the page and how to recover, and journal_add completes it", async (t) => {
	const { publish, add, service, titles, journal } = await session(t);
	const recovery = /Published page upload-\d at https:\/\/example\.test\/p\/upload-\d,.*Do not publish it again.*journal_add/;
	const fails = async (onUpload: (page: PageState) => void, cause: RegExp) => {
		const { page: { version }, html } = journal();
		service.onUpload = onUpload;
		await assert.rejects(publish(), (error: Error) => recovery.test(error.message) && cause.test(error.message));
		assert.equal(journal().html, html);
		service.revise("journal", { version });
	};
	await fails(({ id }) => service.unreadable.add(id), /Service unavailable/);
	await fails(({ id }) => service.pages.delete(id), /does not exist/);
	await fails(({ id }) => service.revise(id, { visibility: "private" }), /private instead of the requested organization/);
	await fails(() => service.revise("journal", { version: 9 }), /not confirmed.*The journal changed/);
	await add("upload-4");
	assert.deepEqual(titles(), ["Added"]);
	assert.equal(service.uploads, 4);

	service.provider.publishPage = async () => { throw new Error("Connection lost."); };
	await assert.rejects(publish(), /may have reached the service.*Connection lost/);
});

test("adding refreshes the same page by ID or URL instead of duplicating it", async (t) => {
	const { add, service, listed } = await session(t, [entry("one"), entry("two")]);
	service.add("one", { version: 1 });
	service.add("two");
	await add("one", { title: "First" });
	assert.deepEqual(listed().map(({ title, date }) => [title, date]), [["First", "2026-12-14"], ["two", "2026-12-14"]]);
	service.revise("one", { version: 2, updatedAt: "2026-12-18T12:00:00Z" });
	await add("https://example.test/p/one", { title: "Second" });
	assert.deepEqual(listed().map(({ title, date }) => [title, date]), [["Second", "2026-12-18"], ["two", "2026-12-14"]]);
});

test("adding refuses missing, ineligible, unknown and self references and invalid metadata without writing", async (t) => {
	const { add, service, journal } = await session(t);
	service.add("secret", { visibility: "private" });
	await assert.rejects(add("missing"), /does not exist/);
	await assert.rejects(add("secret"), /cannot be listed/);
	await assert.rejects(add("journal"), /list itself/);
	await assert.rejects(add("https://elsewhere.test/p/one"), /Not a page ID/);
	for (const invalid of [
		{ id: "other" }, { url: "javascript:alert(1)" }, { url: "https://user:secret@example.test/" }, { visibility: "unlisted" as Visibility },
		{ createdAt: "2026-12-14" }, { updatedAt: "yesterday" }, { expiresAt: "soon" },
	]) {
		service.add("odd", invalid);
		await assert.rejects(add("odd"), /invalid page metadata/);
	}
	assert.equal(journal().page.version, 1);
});

test("an update keeps, refreshes or removes each listed page according to its live state", async (t) => {
	const past = "2020-01-01T00:00:00Z";
	const { add, service, listed } = await session(t, [
		entry("live", { expiresAt: past }), entry("permanent", { expiresAt: "2040-01-01T00:00:00Z" }),
		entry("expired-gone", { expiresAt: past }), entry("expired-unreadable", { expiresAt: past }),
		entry("deleted", { expiresAt: "2040-01-01T00:00:00Z" }), entry("deleted-permanent"), entry("restricted"),
	]);
	service.add("live", { expiresAt: "2041-01-01T00:00:00Z", version: 7 });
	service.add("permanent");
	service.unreadable.add("expired-unreadable");
	service.add("restricted", { visibility: "private" });
	service.add("new", { createdAt: "2026-12-16T12:00:00Z" });
	const text = await add("new", { title: "New" });
	assert.deepEqual(listed().map(({ title, expiresAt }) => [title, expiresAt]), [
		["New", undefined], ["live", "2041-01-01T00:00:00Z"], ["permanent", undefined], ["expired-gone", past], ["expired-unreadable", past],
	]);
	assert.match(text, /Removed from the journal[^\n]*: "deleted", "deleted-permanent", "restricted"$/);
});

test("an unreadable listed page stops the update by name before anything is written or published", async (t) => {
	const { add, publish, service, journal } = await session(t, [entry("fine"), entry("flaky")]);
	for (const id of ["fine", "flaky", "new"]) service.add(id);
	service.unreadable.add("flaky");
	await assert.rejects(add("new"), /"flaky" \(https:\/\/example\.test\/p\/flaky\).*not changed.*Service unavailable/);
	await assert.rejects(publish(), /"flaky"/);
	assert.equal(service.uploads, 0);
	assert.equal(journal().page.version, 1);

	const foreign = await session(t, [entry("foreign", { url: "https://elsewhere.test/" })]);
	foreign.service.add("new");
	await assert.rejects(foreign.add("new"), /"foreign" \(https:\/\/elsewhere\.test\/\).*Not a page ID/);
	assert.equal(foreign.journal().page.version, 1);
});

test("an update keeps every other entry of a long journal", async (t) => {
	const ids = Array.from({ length: 20 }, (_, index) => `page-${index}`);
	const { add, service, titles } = await session(t, ids.map((id) => entry(id)));
	const live = ids.filter((id) => id !== "page-9");
	for (const id of [...live, "new"]) service.add(id);
	assert.match(await add("new"), /Removed from the journal[^\n]*: "page-9"$/);
	assert.deepEqual(titles(), ["Added", ...live]);
});

// Radius provider

const mcpOutcome = (structuredContent: unknown, isError = false) => ({
	isError: false, result: { structuredContent: { structuredContent, isError } },
});
const artifact = {
	id: "posted", title: "Posted", url: "https://example.test/artifact/posted", visibility: "organization", created_by: "owner",
	created_at: "2026-12-14T12:00:00Z", latest_version: 3,
};

test("Radius artifacts are read from Pi's nested MCP result, and errors or invalid metadata are rejected", () => {
	const read = (overrides: Record<string, unknown> = {}) => radiusArtifact(mcpOutcome({ ok: true, artifact: { ...artifact, ...overrides } }));
	const page = {
		id: "posted", url: artifact.url, visibility: "organization", owner: "owner", createdAt: artifact.created_at, version: 3,
	};
	assert.deepEqual(read().page, page);
	assert.deepEqual(read({ expires_at: "2027-01-02T01:00:00+01:00" }).page, { ...page, expiresAt: "2027-01-02T01:00:00+01:00" });
	assert.equal(read({ created_by: " " }).page!.owner, undefined);
	// Radius sets updated_at a moment after created_at on the first version, which is not a revision.
	const updated_at = "2026-12-14T12:00:02Z";
	assert.deepEqual(read({ updated_at }).page, { ...page, updatedAt: updated_at });
	assert.deepEqual(read({ updated_at, latest_version: 1 }).page, { ...page, version: 1 });
	assert.deepEqual(read({ updated_at: artifact.created_at }).page, page);
	const unusable = read({ visibility: "unknown" });
	assert.equal(unusable.page, undefined);
	assert.equal(unusable.url, artifact.url);
	assert.equal(read({ url: null }).id, "posted");
	assert.deepEqual(radiusArtifact({ ...mcpOutcome({ ok: true, artifact }), isError: true }), {});
	assert.deepEqual(radiusArtifact(mcpOutcome({ ok: true, artifact }, true)), {});
	assert.deepEqual(radiusArtifact(mcpOutcome({ ok: false, artifact })), {});
});

test("Radius targets are a bare ID or the exact canonical page URL", () => {
	const journal = pageState("journal", { url: "https://example.test/artifact/journal" });
	const url = "https://example.test/artifact/posted";
	assert.equal(parseRadiusPageId("posted", journal), "posted");
	assert.equal(parseRadiusPageId(url, journal), "posted");
	for (const invalid of [
		"https://elsewhere.test/artifact/posted", "http://example.test/artifact/posted", "https://example.test/posted", `${url}?foo=bar`,
		"https://name:secret@example.test/artifact/posted",
	]) assert.throws(() => parseRadiusPageId(invalid, journal), /canonical Radius page URL/);
});

const transfer = { url: "https://storage.example.test/object?signature=fixture", method: "GET", headers: { "x-fixture": "signed" } };

test("a Radius download that could expose its credential is refused", () => {
	for (const unsafe of [{ ...transfer, url: "http://storage.example.test/object" }, { ...transfer, headers: { "x-fixture": "a\nb" } }]) {
		assert.equal(radiusDownload(mcpOutcome(unsafe)), undefined);
	}
});

test("the journal is decoded without corrupting it, and an invalid or interrupted transfer is refused", async () => {
	const body = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
	const text = new TextEncoder().encode("a—b");
	assert.equal(await readUtf8Body(body(text.subarray(0, 2), text.subarray(2))), "a—b");
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xff))), /not valid UTF-8/);
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xe2))), /not valid UTF-8/);
	const failed = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error("fixture credential")) });
	await assert.rejects(readUtf8Body(failed), { message: "The Radius file transfer was interrupted." });
});

test("downloads refuse redirects and incomplete responses without leaking the URL", async (t) => {
	const server = createServer((request, response) => {
		if (request.url === "/redirect?signature=secret") response.writeHead(302, { location: "/file" }).end();
		else if (request.url === "/partial?signature=secret") response.writeHead(206).end("part");
		else response.end("file");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const download = (path: string) => downloadFile({
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, method: "GET", headers: new Headers(),
	});
	assert.equal(await download("/file"), "file");
	await assert.rejects(download("/redirect?signature=secret"), { message: "The Radius file transfer failed, timed out, or attempted to redirect." });
	await assert.rejects(download("/partial?signature=secret"), { message: "Radius did not return the complete file." });
});

// Stores one journal artifact and applies the extension's tool_result hook to nested results the way Pi does.
function radiusSession(t: TestContext) {
	const events = createEventBus();
	const hooks: ((event: unknown) => { content?: unknown; isError?: boolean } | undefined)[] = [];
	registerRadius({ events, on: (_name: string, hook: typeof hooks[number]) => hooks.push(hook) } as never);
	const provider = discoverProviders(events).get("radius")!;
	const journal: Record<string, unknown> & { latest_version: number } = { ...artifact, id: "journal", url: "https://example.test/artifact/journal" };
	const versions = new Map([[3, "<p>current</p>"]]);
	const visibleResults: unknown[] = [];
	const respond = (name: string, args: Record<string, string>) => {
		// Recorded from Radius for an artifact that does not exist.
		if (args.slug === "deleted") {
			return { isError: true, result: { content: [{ type: "text", text: 'HTTP 404: {"ok":false,"error":"not_found"}' }] } };
		}
		if (args.slug !== "journal") return { isError: true, result: { content: [{ type: "text", text: "HTTP 503: unavailable" }] } };
		if (name === "artifacts_versions_read") {
			const file = { path: "index.html", content_type: "text/html", stored_bytes: Buffer.byteLength(versions.get(journal.latest_version)!) };
			return mcpOutcome({ ok: true, artifact_id: "journal", version: journal.latest_version, files: [file] });
		}
		if (name === "artifacts_files_download") return mcpOutcome({ ...transfer, url: `${transfer.url}&version=${args.version}` });
		if (name === "artifacts_versions_publish") versions.set(++journal.latest_version, args.content);
		return mcpOutcome({ ok: true, artifact: { ...journal } });
	};
	const names = ["artifacts_read", "artifacts_versions_read", "artifacts_files_download", "artifacts_versions_publish"];
	const ctx = {
		tools: names.map((name) => ({ name: `mcp__radius__${name}` })),
		async executeTool(toolName: string, args: Record<string, string>) {
			const { isError, result } = respond(toolName.replace("mcp__radius__", ""), args);
			const patch = hooks[0]({ toolName, parentToolCallId: "call", isError, ...result });
			const outcome = patch ? { isError: patch.isError, result: { content: patch.content } } : { isError, result };
			visibleResults.push(outcome);
			return outcome;
		},
	};
	t.mock.method(globalThis, "fetch", async (url: string) =>
		new Response(versions.get(Number(new URL(url).searchParams.get("version")))));
	return { provider, journal, versions, visibleResults, call: { ctx, toolCallId: "call" } as unknown as ProviderCall };
}

test("the Radius journal is read at its latest version without exposing the signed download", async (t) => {
	const { provider, journal, visibleResults, call } = radiusSession(t);
	const { page, html } = await provider.readJournal("journal", call);
	assert.equal(page.version, 3);
	assert.equal(html, "<p>current</p>");
	assert.equal(visibleResults.length, 3);
	assert.doesNotMatch(JSON.stringify(visibleResults), /signature|x-fixture/);
	journal.capabilities = { publish_revision: false };
	await assert.rejects(provider.readJournal("journal", call), /does not allow this credential/);
	assert.equal(await provider.readPage("deleted", call), undefined);
	await assert.rejects(provider.readPage("flaky", call), /did not return usable metadata for artifact flaky/);
});

test("the Radius journal is replaced only while it still matches the state that was read", async (t) => {
	const { provider, journal, versions, call } = radiusSession(t);
	const { page: base } = await provider.readJournal("journal", call);
	const replace = () => provider.replaceJournal({ base, html: "<p>next</p>", changeSummary: "Add a page" }, call);
	for (const change of [{ latest_version: 4 }, { visibility: "public" }, { created_by: "someone-else" }]) {
		const original = { ...journal };
		Object.assign(journal, change);
		await assert.rejects(replace(), /changed after it was read\. Nothing was written/);
		Object.assign(journal, original);
	}
	assert.equal(versions.size, 1);
	await replace();
	assert.equal((await provider.readJournal("journal", call)).html, "<p>next</p>");
});
