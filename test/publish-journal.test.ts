import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import publishJournal from "../extensions/publish-journal/index.ts";
import {
	buildEntry, checkCopyText, ineligibleReason, isCalendarDate, loadConfig, localDate, maxSummary, maxTitle, parseJournalData,
	refreshEntries, selectJournal, sortEntries, withLock, type Entry, type JournalData,
} from "../extensions/publish-journal/journal.ts";
import { renderPage } from "../extensions/publish-journal/page.ts";
import {
	checkPage, discoverProviders, registerProvider, type JournalProvider, type PageState, type ProviderCall, type Visibility,
} from "../extensions/publish-journal/provider.ts";
import registerRadius, {
	downloadFile, maxFileBytes, parseRadiusPageId, radiusArtifact, radiusDownload, radiusJournalVersion, readLocalFile, readUtf8Body,
} from "../extensions/publish-journal/radius.ts";

const renderedAt = Date.parse("2026-12-20T00:00:00Z");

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
	return renderPage({ title: "johnlin's daily worklog", entries, ...overrides }, renderedAt);
}

async function workspace(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "publish-journal-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

function useTimeZone(t: TestContext, zone: string) {
	const original = process.env.TZ;
	process.env.TZ = zone;
	t.after(() => {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
	});
}

// Page rendering

test("page groups by entry date, sorts each day newest first, and escapes links and text", () => {
	const html = render([
		entry("old", { date: "2026-12-13", title: "Previous day", createdAt: "2026-12-14T23:00:00Z" }),
		entry("early", { title: "Earlier today", createdAt: "2026-12-14T09:15:00+08:00" }),
		entry("new", {
			title: "New <script>alert('x')</script>", summary: `<img src=x onerror="alert(1)"> & details.`,
			url: "https://example.test/page?q='a'&tag=b",
		}),
		entry("unsafe", { title: "Do not render", url: "javascript:alert(1)" }),
	]);
	assert.ok(html.indexOf("New &lt;script&gt;") < html.indexOf("Earlier today"));
	assert.ok(html.indexOf("Earlier today") < html.indexOf("Previous day"));
	assert.deepEqual([...html.matchAll(/<time datetime="([^"]+)">/g)].map((match) => match[1]), ["2026-12-14", "2026-12-13"]);
	assert.match(html, /<p id="total" aria-live="polite">3 entries on 2 days<\/p>/);
	assert.match(html, /href="https:\/\/example\.test\/page\?q=&#39;a&#39;&amp;tag=b" target="_blank" rel="noopener noreferrer"/);
	assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; &amp; details\./);
	assert.doesNotMatch(html, /<script>alert|<img src=x|javascript:|Do not render/);
	const empty = render([]);
	assert.match(empty, /<p id="empty">No entries yet\.<\/p>/);
	assert.match(empty, /<p id="total" aria-live="polite">0 entries<\/p>/);
	assert.match(render([entry("only")]), /aria-live="polite">1 entry on 1 day<\/p>/);
});

test("page title comes from the data and links only a matching author name", () => {
	const author = { authorName: "johnlin", authorUrl: "https://example.test/~john?a=1&b=2" };
	const html = render([], author);
	assert.match(html, /<html lang="zh-Hant">/);
	assert.match(html, /<title>johnlin&#39;s daily worklog<\/title>/);
	assert.match(html, /<h1><a class="author" href="https:\/\/example\.test\/~john\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">johnlin<\/a>&#39;s daily worklog<\/h1>/);
	assert.match(render([], { ...author, title: "Team <notes>" }), /<h1>Team &lt;notes&gt;<\/h1>/);
	assert.match(render([]), /<h1>johnlin&#39;s daily worklog<\/h1>/);
	assert.doesNotMatch(render([], { ...author, authorUrl: "javascript:alert(1)" }), /<a\b/);
});

test("page loads only the Google Fonts stylesheet and sends no referrer", () => {
	const html = render([]);
	const stylesheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)];
	assert.equal(stylesheets.length, 1);
	const url = new URL(stylesheets[0][1].replaceAll("&amp;", "&"));
	assert.equal(url.origin + url.pathname, "https://fonts.googleapis.com/css2");
	assert.deepEqual(url.searchParams.getAll("family"), ["JetBrains Mono:wght@400;500", "Montserrat:wght@400;500;600", "Noto Sans TC:wght@400;500;600"]);
	assert.doesNotMatch(html, /@font-face|@import|\.woff2|<script\b[^>]*\bsrc=/);
	assert.match(html, /<meta name="referrer" content="no-referrer">/);
});

test("date labels are ordinal and do not depend on the local time zone", (t) => {
	const dates = [
		["31", "31st"], ["23", "23rd"], ["22", "22nd"], ["21", "21st"], ["15", "15th"], ["13", "13th"],
		["12", "12th"], ["11", "11th"], ["04", "4th"], ["03", "3rd"], ["02", "2nd"], ["01", "1st"],
	];
	const entries = dates.map(([day]) => entry(day, { date: `2026-12-${day}` }));
	const html = render(entries);
	assert.deepEqual([...html.matchAll(/<time datetime="([^"]+)">([^<]+)<\/time>/g)].map((match) => match.slice(1)),
		dates.map(([day, label]) => [`2026-12-${day}`, `Dec ${label}`]));
	assert.match(html, /<time datetime="2026-12-15">Dec 15th<\/time><\/h2>\s*<p class="day-meta">Tue · 2026<\/p>/);
	for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
		useTimeZone(t, zone);
		assert.equal(render(entries), html);
	}
});

test("expiry is shown from 14 days before the deadline, with a UTC date when scripts are off", () => {
	const html = render([
		entry("soon", { expiresAt: "2027-01-02T01:00:00+01:00" }), entry("gone", { expiresAt: "2026-12-19T13:00:00Z" }),
		entry("later", { expiresAt: "2027-01-03T00:00:01Z" }), entry("never"),
	]);
	const badges = [...html.matchAll(/<h3>([^<]+)<\/h3>\s*<time class="([^"]+)" datetime="([^"]+)"( hidden)?>([^<]+)</g)];
	assert.deepEqual(badges.map((match) => match.slice(1)), [
		["soon", "entry-expiry", "2027-01-02T00:00:00.000Z", undefined, "Expires Jan 2, 2027 (UTC)"],
		["gone", "entry-expiry expired", "2026-12-19T13:00:00.000Z", undefined, "Expired Dec 19, 2026 (UTC)"],
		["later", "entry-expiry", "2027-01-03T00:00:01.000Z", " hidden", "Expires Jan 3, 2027 (UTC)"],
	]);
	assert.match(html, /<h3>never<\/h3>\s*<\/div>/);
});

// Runs the page's own script against the few DOM features it uses, filled from the rendered markup.
function runPageScript(html: string, now: number) {
	const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_match, name: string) =>
		({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[name]!);
	const element = (properties: Record<string, unknown> = {}) => {
		const listeners = new Map<string, (event: unknown) => void>();
		return {
			textContent: "", hidden: false, value: "", ...properties,
			addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener); },
			dispatch: (type: string, event: unknown = {}) => listeners.get(type)?.(event),
		};
	};
	const expiries: ReturnType<typeof element>[] = [];
	const scrolledTo: string[] = [];
	const days = html.split('<section class="day">').slice(1).map((section) => {
		const [, dateTime, label] = section.match(/<time datetime="([^"]+)">([^<]+)</)!;
		const entries = section.split('<li class="entry">').slice(1).map((row) => {
			const nodes: Record<string, unknown> = {
				h3: element({ textContent: unescape(row.match(/<h3>([^<]*)</)![1]) }),
				".summary": element({ textContent: unescape(row.match(/class="summary">([^<]*)</)![1]) }),
			};
			const expiry = row.match(/class="entry-expiry[^"]*" datetime="([^"]+)"/);
			if (expiry) expiries.push(element({ dateTime: expiry[1] }));
			return Object.assign(element(), { title: nodes.h3 as ReturnType<typeof element>, querySelector: (selector: string) => nodes[selector] });
		});
		const time = element({ dateTime, textContent: label });
		const day = Object.assign(element(), {
			entries, dateTime, querySelector: () => time, querySelectorAll: () => entries, scrollIntoView: () => { scrolledTo.push(dateTime); },
		});
		return day;
	});
	const keycap = element({ textContent: "/" });
	const region = element({ hidden: true, querySelector: () => keycap });
	const document = Object.assign(element(), {
		activeElement: undefined as unknown,
		getElementById: (id: string) => ({ search, total, empty, wall, tip })[id],
		querySelectorAll: (selector: string) => selector === ".day" ? days : expiries,
	});
	const search = Object.assign(element({ closest: () => region }), {
		focus: () => { document.activeElement = search; }, blur: () => { document.activeElement = undefined; }, select: () => {},
	});
	const total = element();
	const empty = element({ hidden: true });
	const wall = element({ hidden: true, innerHTML: "" });
	const tip = element({ hidden: true, style: {} });
	const cell = (date: string) => ({ target: { dataset: { date }, getAttribute: () => "0" } });
	const script = html.match(/<script>\n([\s\S]*?)<\/script>/)![1];
	let tick = () => {};
	const clock = { now };
	class PageDate extends Date { static now() { return clock.now; } }
	runInNewContext(script, { document, Date: PageDate, setInterval: (callback: () => void) => { tick = callback; } });
	return {
		days, empty, expiries, keycap, region, scrolledTo, search, total, tip, wall, document,
		point: (type: string, date: string) => { wall.dispatch(type, cell(date)); },
		cells: () => [...(wall.innerHTML as string).matchAll(/<rect class="level-(\d)" data-date="([^"]+)" x="(\d+)" y="(\d+)"/g)]
			.map(([, level, date, x, y]) => ({ level: Number(level), date, x: Number(x), y: Number(y) })),
		wait: (ms: number) => { clock.now += ms; tick(); },
		filter: (query: string) => { search.value = query; search.dispatch("input"); },
		press: (key: string, overrides: Record<string, unknown> = {}) => {
			let prevented = false;
			document.dispatch("keydown", { key, target: {}, preventDefault: () => { prevented = true; }, ...overrides });
			return prevented;
		},
		visible: () => days.flatMap((day) => day.hidden ? [] : day.entries.filter((item) => !item.hidden))
			.map((item) => item.title.textContent),
	};
}

test("page script filters over the date, title and summary together and updates every count", () => {
	const page = runPageScript(render([
		entry("html", { title: "Caching & HTML", summary: "How versions are cached." }),
		entry("notes", { title: "Meeting notes", summary: "快取設計決策。" }),
		entry("basics", { title: "Caching basics", date: "2026-12-03", summary: "An introduction." }),
	]), renderedAt);
	assert.equal(page.region.hidden, false);
	const search = (query: string) => { page.filter(query); return page.visible(); };
	assert.deepEqual(search("  CACHING "), ["Caching & HTML", "Caching basics"]);
	assert.equal(page.total.textContent, "2 / 3 entries on 2 days");
	assert.equal(page.keycap.textContent, "Esc");
	assert.deepEqual(search("& html how versions"), ["Caching & HTML"]);
	assert.equal(page.days[1].hidden, true);
	assert.deepEqual(search("快取設計"), ["Meeting notes"]);
	assert.equal(page.total.textContent, "1 / 3 entries on 1 day");
	assert.deepEqual(search("dec 3rd, 2026"), ["Caching basics"]);
	assert.deepEqual(search("2026-12-14"), ["Caching & HTML", "Meeting notes"]);
	assert.deepEqual(search("no such entry"), []);
	assert.equal(page.empty.hidden, false);
	assert.match(page.empty.textContent, /^No matching entries/);
	assert.deepEqual(search(""), ["Caching & HTML", "Meeting notes", "Caching basics"]);
	assert.equal(page.total.textContent, "3 entries on 2 days");
	assert.equal(page.empty.hidden, true);
});

test("page script shortcuts focus and clear the filter without interrupting typing or composition", () => {
	const page = runPageScript(render([entry("one"), entry("two")]), renderedAt);
	assert.equal(page.press("/", { target: { closest: () => ({}) } }), false);
	assert.equal(page.press("/", { ctrlKey: true }), false);
	assert.equal(page.document.activeElement, undefined);
	assert.equal(page.press("/"), true);
	assert.equal(page.document.activeElement, page.search);
	page.filter("two");
	assert.equal(page.press("Escape", { isComposing: true }), false);
	assert.deepEqual(page.visible(), ["two"]);
	assert.equal(page.press("Escape"), true);
	assert.deepEqual(page.visible(), ["one", "two"]);
	assert.equal(page.document.activeElement, undefined);
});

test("page script reveals each expiry in its last 14 days, counts it down and marks it expired", () => {
	const page = runPageScript(render([
		entry("later", { expiresAt: "2027-01-03T01:00:00Z" }), entry("days", { expiresAt: "2026-12-22T01:00:00Z" }),
		entry("hours", { expiresAt: "2026-12-20T01:00:00Z" }), entry("past", { expiresAt: "2026-12-19T00:00:00Z" }), entry("none"),
	]), renderedAt);
	const labels = () => page.expiries.map((expiry) => expiry.hidden ? "" : expiry.textContent);
	const classes = () => page.expiries.map((expiry) => (expiry as { className?: string }).className);
	assert.deepEqual(labels(), ["", "3d left", "<1d left", "Expired"]);
	assert.deepEqual(classes(), ["entry-expiry", "entry-expiry", "entry-expiry", "entry-expiry expired"]);
	page.wait(2 * 3_600_000);
	assert.deepEqual(labels(), ["14d left", "2d left", "Expired", "Expired"]);
	assert.equal(classes()[2], "entry-expiry expired");
});

test("activity wall covers 14 calendar weeks up to the reader's own day, with a level per number of entries", (t) => {
	const entries = [["2026-12-20", 1], ["2026-12-19", 2], ["2026-12-14", 3], ["2026-09-20", 5], ["2026-09-19", 1], ["2026-12-21", 1]] as const;
	const html = render(entries.flatMap(([date, size]) => Array.from({ length: size }, (_, index) => entry(`${date}-${index}`, { date }))));
	useTimeZone(t, "UTC");
	const page = runPageScript(html, renderedAt);
	const cells = page.cells();
	// December 20, 2026 is a Sunday, so the last week has one day.
	assert.equal(cells.length, 13 * 7 + 1);
	assert.deepEqual([cells[0].date, cells.at(-1)!.date], ["2026-09-20", "2026-12-20"]);
	assert.deepEqual(cells.filter(({ level }) => level).map(({ date, level }) => [date, level]),
		[["2026-09-20", 4], ["2026-12-14", 3], ["2026-12-19", 2], ["2026-12-20", 1]]);
	assert.deepEqual(cells.at(-1), { level: 1, date: "2026-12-20", x: 13 * 14, y: 0 });
	assert.deepEqual(cells.at(-2), { level: 2, date: "2026-12-19", x: 12 * 14, y: 6 * 14 });
	assert.equal(page.wall.hidden, false);
	assert.match(page.wall.innerHTML as string, /<svg role="img" aria-label="Entries per day over the last 14 weeks"/);

	useTimeZone(t, "Pacific/Pago_Pago");
	assert.equal(runPageScript(html, renderedAt).cells().at(-1)!.date, "2026-12-19");
});

test("activity wall names the day under the pointer and jumps to it, even while it is filtered out", () => {
	const page = runPageScript(render([entry("one"), entry("two"), entry("other", { date: "2026-12-10" })]), renderedAt);
	page.point("pointerover", "2026-12-14");
	assert.equal(page.tip.hidden, false);
	assert.equal(page.tip.textContent, "Dec 14 · 2 entries");
	page.point("pointerover", "2026-12-13");
	assert.equal(page.tip.textContent, "Dec 13 · 0 entries");
	page.wall.dispatch("pointerleave");
	assert.equal(page.tip.hidden, true);
	page.point("click", "2026-12-13");
	assert.deepEqual(page.scrolledTo, []);
	page.filter("other");
	page.point("click", "2026-12-10");
	assert.deepEqual(page.visible(), ["other"]);
	page.point("click", "2026-12-14");
	assert.deepEqual(page.scrolledTo, ["2026-12-10", "2026-12-14"]);
	assert.deepEqual(page.visible(), ["one", "two", "other"]);
	assert.equal(page.search.value, "");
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
	const html = renderPage(data, renderedAt);
	assert.deepEqual(parseJournalData(html), JSON.parse(JSON.stringify(data)));
	assert.equal(html.match(/<\/script>/g)?.length, 2);
	assert.equal(renderPage(parseJournalData(html), renderedAt), html);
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

test("the README starter page and config are accepted", async (t) => {
	const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
	const section = readme.split("### Publish Journal")[1].split("\n### ")[0];
	const starter = section.match(/```html\n([\s\S]*?)```/)![1];
	assert.deepEqual(parseJournalData(starter).entries, []);
	const path = join(await workspace(t), "publish-journal.json");
	await writeFile(path, section.match(/```json\n([\s\S]*?)```/)![1]);
	assert.equal(loadConfig(path).default, "radius");
});

test("journal copy must be a bounded single line without control characters", () => {
	checkCopyText("title", "快取設計 & <HTML>", maxTitle);
	checkCopyText("title", "x".repeat(maxTitle), maxTitle);
	checkCopyText("summary", "x".repeat(maxSummary), maxSummary);
	for (const invalid of ["", " ", " padded", "line\nbreak", "unsafe\u202econtrol", "a\u2028b", "x".repeat(maxTitle + 1)]) {
		assert.throws(() => checkCopyText("title", invalid, maxTitle), /^Error: title must be a single line of 1-100 characters/);
	}
});

test("calendar dates must exist, and timestamps map to the local date", (t) => {
	assert.ok(isCalendarDate("2028-02-29"));
	for (const invalid of ["2026-02-29", "2026-13-01", "2026-12-1", "2026-12-32", "", "2026-12-14T00:00:00Z", undefined]) {
		assert.equal(isCalendarDate(invalid), false);
	}
	const time = Date.parse("2026-12-14T20:00:00Z");
	useTimeZone(t, "Asia/Taipei");
	assert.equal(localDate(time), "2026-12-15");
	useTimeZone(t, "America/Los_Angeles");
	assert.equal(localDate(time), "2026-12-14");
});

test("entry dates follow the newest update, never move backwards, and yield to an explicit date", (t) => {
	useTimeZone(t, "Asia/Taipei");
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

test("same-day entries sort by their newest timestamp, and unknown times go last", () => {
	const sorted = sortEntries([
		entry("unknown", { createdAt: undefined }), entry("created", { createdAt: "2026-12-14T10:00:00Z" }),
		entry("updated", { createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-14T19:00:00+08:00" }),
		entry("previous-day", { date: "2026-12-13", createdAt: "2026-12-14T23:00:00Z" }),
	]);
	assert.deepEqual(sorted.map(({ title }) => title), ["updated", "created", "unknown", "previous-day"]);
});

// Audience, config, lock and discovery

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
	assert.match(ineligibleReason(pageState("journal", { visibility: "private", owner: undefined }),
		pageState("page", { visibility: "private", owner: undefined }))!, /owner/);
	assert.match(ineligibleReason(pageState("journal"), pageState("journal"))!, /list itself/);
});

test("config requires a configured default and complete journals that are not wider than their publications", async (t) => {
	const path = join(await workspace(t), "publish-journal.json");
	const journal = { journalId: "journal", journalVisibility: "organization", publishVisibility: "organization" };
	const load = async (value: unknown) => {
		await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
		return loadConfig(path);
	};
	assert.throws(() => loadConfig(path), /Create .*publish-journal\.json first/);
	const config = { default: "radius", journals: { radius: journal, other: { ...journal, publishVisibility: "public" } } };
	assert.deepEqual(await load(config), config);
	await assert.rejects(load("{"), /not valid JSON/);
	await assert.rejects(load({ journals: config.journals }), /requires "default" and "journals"/);
	await assert.rejects(load({ ...config, default: "missing" }), /default journal "missing".*no entry/);
	await assert.rejects(load({ ...config, default: "toString" }), /no entry/);
	await assert.rejects(load({ default: "../radius", journals: { "../radius": journal } }), /requires a provider name/);
	for (const field of ["journalId", "journalVisibility", "publishVisibility"]) {
		await assert.rejects(load({ default: "radius", journals: { radius: { ...journal, [field]: undefined } } }), /requires a provider name/);
	}
	for (const [journalVisibility, publishVisibility] of [["public", "private"], ["public", "organization"], ["organization", "private"]]) {
		await assert.rejects(load({ default: "radius", journals: { radius: { ...journal, journalVisibility, publishVisibility } } }),
			/publishVisibility.*narrower than journalVisibility/);
	}
});

test("the selected provider must be configured, installed, compatible, and support the configured visibilities", () => {
	const events = createEventBus();
	const service = new MemoryService();
	registerProvider(events, service.provider);
	registerProvider(events, { ...service.provider, name: "newer", apiVersion: 2 as 1 });
	const providers = discoverProviders(events);
	const journal = { journalId: "journal", journalVisibility: "organization", publishVisibility: "organization" } as const;
	const config = { default: "memory", journals: { memory: journal, absent: journal, newer: journal } };
	assert.equal(selectJournal(config, undefined, providers).provider, service.provider);
	assert.throws(() => selectJournal(config, "other", providers), /No journal is configured for "other"/);
	assert.throws(() => selectJournal(config, "absent", providers), /not loaded\. Install its extension/);
	assert.throws(() => selectJournal(config, "newer", providers), /not compatible/);
	const unsupported = { default: "memory", journals: { memory: { ...journal, publishVisibility: "public" } } } as const;
	assert.throws(() => selectJournal(unsupported, undefined, providers), /does not support public/);
});

test("page metadata from a provider is checked before use", () => {
	const page = pageState("one", { updatedAt: "2026-12-15T12:00:00Z", expiresAt: "2027-01-01T00:00:00Z" });
	assert.equal(checkPage(page, "one"), page);
	assert.throws(() => checkPage(page, "other"), /invalid page metadata/);
	for (const invalid of [
		{ url: "javascript:alert(1)" }, { url: "https://user:secret@example.test/" }, { visibility: "unlisted" as Visibility }, { owner: "" },
		{ createdAt: "2026-12-14" }, { updatedAt: page.createdAt }, { expiresAt: "soon" }, { version: 1.5 },
	]) assert.throws(() => checkPage({ ...page, ...invalid }, "one"), /invalid page metadata/);
});

test("the lock blocks concurrent updates of one provider, names its path, and is released after a failure", async (t) => {
	const directory = join(await workspace(t), "publish-journal");
	await withLock(directory, "memory", async () => {
		await assert.rejects(withLock(directory, "memory", async () => assert.fail("entered locked journal")),
			(error: Error) => error.message.includes(join(directory, "memory.lock")));
		assert.equal(await withLock(directory, "other", async () => "independent"), "independent");
	});
	await assert.rejects(withLock(directory, "memory", async () => { throw new Error("work failed"); }), /work failed/);
	assert.equal(await withLock(directory, "memory", async () => "free"), "free");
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

type Tool = {
	name: string; executionMode?: string; promptSnippet?: string; promptGuidelines?: string[];
	reachesTools: (input: Record<string, unknown>) => readonly string[];
	execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
};

async function session(t: TestContext, entries: Entry[] = [], visibility: Visibility = "organization") {
	const directory = await workspace(t);
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = directory;
	t.after(() => {
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
	});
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
		directory, service, tools,
		publish: (params: Record<string, unknown> = {}, signal?: AbortSignal) =>
			run("journal_publish", { file_path: "post.md", title: "Post", summary: "A post.", ...params }, signal),
		add: (page: string, params: Record<string, unknown> = {}) => run("journal_add", { page, title: "Added", summary: "An addition.", ...params }),
		journal: () => service.pages.get("journal")!,
		listed: () => parseJournalData(service.pages.get("journal")!.html).entries,
		titles: () => parseJournalData(service.pages.get("journal")!.html).entries.map(({ title }) => title),
	};
}

test("both tools run sequentially, reach only the selected provider, and are for explicit requests", async (t) => {
	const { tools, directory } = await session(t);
	assert.deepEqual([...tools.keys()], ["journal_publish", "journal_add"]);
	for (const tool of tools.values()) {
		assert.equal(tool.executionMode, "sequential");
		assert.ok(tool.promptSnippet);
		assert.ok(tool.promptGuidelines?.length);
		assert.deepEqual(tool.reachesTools({}), ["mcp__memory"]);
		assert.deepEqual(tool.reachesTools({ provider: "radius" }), []);
	}
	assert.match(tools.get("journal_publish")!.promptGuidelines![0], /only when the user asks/);
	await rm(join(directory, "publish-journal.json"));
	assert.deepEqual(tools.get("journal_add")!.reachesTools({}), []);
});

test("publishing uploads the file, lists it, and keeps the rest of the journal", async (t) => {
	const { publish, service, listed, journal } = await session(t, [entry("existing", { date: "2026-12-01" })]);
	service.add("existing", { expiresAt: "2030-01-01T00:00:00Z" });
	const text = await publish({ date: "2026-12-24" });
	assert.equal(service.pages.get("upload-1")!.html, "# Post\n");
	assert.deepEqual(listed(), [
		entry("upload-1", { date: "2026-12-24", title: "Post", summary: "A post." }),
		entry("existing", { date: "2026-12-01", expiresAt: "2030-01-01T00:00:00Z" }),
	]);
	assert.equal(journal().page.version, 2);
	assert.match(text, /Page ID: upload-1\nURL: https:\/\/example\.test\/p\/upload-1\nJournal: listed under 2026-12-24/);
});

test("publishing without the journal needs no summary and does not touch or lock the journal", async (t) => {
	const { publish, service, journal, directory } = await session(t);
	await mkdir(join(directory, "publish-journal", "memory.lock"), { recursive: true });
	assert.match(await publish({ add_to_journal: false, summary: undefined, visibility: "private" }), /private visibility[\s\S]*not updated/);
	assert.equal(service.uploads, 1);
	assert.equal(journal().page.version, 1);
	await assert.rejects(publish(), /locked at .*memory\.lock/);
	assert.equal(service.uploads, 1);
});

test("invalid requests, audiences and journals are refused before anything is uploaded", async (t) => {
	const { publish, service, directory, journal } = await session(t);
	await writeFile(join(directory, "data.json"), "{}");
	await mkdir(join(directory, "folder.md"));
	for (const [params, message] of [
		[{ title: "two\nlines" }, /title must be/], [{ summary: undefined }, /summary must be/], [{ date: "2026-02-30" }, /real calendar date/],
		[{ visibility: "public" }, /does not support public/], [{ visibility: "private" }, /Nothing was published.*cannot be listed/],
		[{ provider: "radius" }, /No journal is configured/], [{ file_path: "data.json" }, /only these files: \.md/],
		[{ file_path: "folder.md" }, /not a regular file/], [{ file_path: "missing.md" }, /ENOENT/],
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
	assert.equal(service.uploads, 4);
	assert.match(await add("upload-4"), /Added "Added"/);
	assert.deepEqual(titles(), ["Added"]);
	assert.equal(service.uploads, 4);

	service.provider.publishPage = async () => { throw new Error("Connection lost."); };
	await assert.rejects(publish(), /may have reached the service.*Connection lost/);
});

test("adding refreshes the same page by ID or URL instead of duplicating it", async (t) => {
	const { add, service, listed } = await session(t, [entry("one"), entry("two")]);
	service.add("one", { version: 1 });
	service.add("two");
	assert.match(await add("one", { title: "First" }), /Refreshed "First"/);
	assert.deepEqual(listed().map(({ title, date }) => [title, date]), [["First", "2026-12-14"], ["two", "2026-12-14"]]);
	service.revise("one", { version: 2, updatedAt: "2026-12-18T12:00:00Z" });
	await add("https://example.test/p/one", { title: "Second" });
	assert.deepEqual(listed().map(({ title, date }) => [title, date]), [["Second", "2026-12-18"], ["two", "2026-12-14"]]);
});

test("adding refuses missing, ineligible, unknown and self references without writing", async (t) => {
	const { add, service, journal } = await session(t);
	service.add("secret", { visibility: "private" });
	await assert.rejects(add("missing"), /does not exist/);
	await assert.rejects(add("secret"), /cannot be listed/);
	await assert.rejects(add("journal"), /list itself/);
	await assert.rejects(add("https://elsewhere.test/p/one"), /Not a page ID/);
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

test("re-reading keeps the order of many entries", async () => {
	const service = new MemoryService();
	const entries = Array.from({ length: 20 }, (_, index) => entry(`page-${index}`));
	for (const { title } of entries) if (title !== "page-9") service.add(title);
	const { kept, removed } = await refreshEntries(entries, pageState("journal"), service.provider, {} as ProviderCall);
	assert.deepEqual(kept, entries.filter(({ title }) => title !== "page-9"));
	assert.deepEqual(removed, [entries[9]]);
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
	assert.deepEqual(read({ expires_at: "2027-03-29T13:00:00", created_by: " ", latest_version: "3" }).page,
		{ id: "posted", url: artifact.url, visibility: "organization", createdAt: artifact.created_at });
	// Radius sets updated_at a moment after created_at on the first version, which is not a revision.
	const updated_at = "2026-12-14T12:00:02Z";
	assert.deepEqual(read({ updated_at }).page, { ...page, updatedAt: updated_at });
	assert.deepEqual(read({ updated_at, latest_version: 1 }).page, { ...page, version: 1 });
	assert.deepEqual(read({ updated_at: artifact.created_at }).page, page);
	for (const invalid of [{ visibility: "unknown" }, { created_at: "2026-12-14T12:00:00" }, { url: "data:text/html,x" }, { id: "a/b" }]) {
		assert.equal(read(invalid).page, undefined);
	}
	assert.equal(read({ visibility: "unknown" }).url, artifact.url);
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
		"www.example.test", "https://elsewhere.test/artifact/posted", "http://example.test/artifact/posted",
		"https://example.test/posted", `${url}/index.html`, `${url}?foo=bar`, `${url}#`, `${url}/`,
		"https://name:secret@example.test/artifact/posted", "https://example.test/./artifact/posted", "https://example.test/artifact/%70osted",
	]) assert.throws(() => parseRadiusPageId(invalid, journal), /canonical Radius page URL/);
});

test("the Radius journal is only the root index.html of a confirmed numeric version", () => {
	const html = { path: "index.html", content_type: "text/html; charset=utf-8", stored_bytes: 3_000_000 };
	const manifest = { ok: true, artifact_id: "journal", version: 3, files: [{ path: "other.css", content_type: "text/css", stored_bytes: 1 }, html] };
	assert.equal(radiusJournalVersion(mcpOutcome(manifest), "journal"), 3);
	for (const [outcome, id, message] of [
		[mcpOutcome(manifest), "other", /version and file manifest/],
		[mcpOutcome({ ...manifest, version: "3" }), "journal", /version and file manifest/],
		[mcpOutcome(manifest, true), "journal", /version and file manifest/],
		[mcpOutcome({ ...manifest, files: [{ ...html, path: "sub/index.html" }] }), "journal", /root index\.html/],
		[mcpOutcome({ ...manifest, files: [html, html] }), "journal", /unsupported type/],
		[mcpOutcome({ ...manifest, files: [{ ...html, stored_bytes: maxFileBytes + 1 }] }), "journal", /4 MiB/],
		[mcpOutcome({ ...manifest, files: [{ ...html, content_type: "application/json" }] }), "journal", /unsupported type/],
	] as const) assert.throws(() => radiusJournalVersion(outcome, id), message);
});

const transfer = { url: "https://storage.example.test/object?signature=fixture", method: "GET", headers: { "x-fixture": "signed" } };

test("a Radius download is accepted only when its method, HTTPS URL, and headers are safe", () => {
	const download = radiusDownload(mcpOutcome(transfer));
	assert.equal(download?.url, transfer.url);
	assert.equal(download?.headers.get("x-fixture"), "signed");
	for (const broken of [
		{ ...transfer, url: "http://storage.example.test/object" }, { ...transfer, url: "https://user:secret@storage.example.test/" },
		{ ...transfer, url: `${transfer.url}#part` }, { ...transfer, method: "PUT" }, { ...transfer, headers: { "x-fixture": "a\nb" } },
	]) assert.equal(radiusDownload(mcpOutcome(broken)), undefined);
	assert.equal(radiusDownload(mcpOutcome(transfer, true)), undefined);
});

test("bounded UTF-8 decoding handles split characters and rejects oversized, invalid, or failed transfers", async () => {
	const body = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
	const text = new TextEncoder().encode("a—b");
	assert.equal(await readUtf8Body(body(text.subarray(0, 2), text.subarray(2))), "a—b");
	await assert.rejects(readUtf8Body(body(new Uint8Array(maxFileBytes), Uint8Array.of(0))), /4 MiB/);
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xff))), /not valid UTF-8/);
	await assert.rejects(readUtf8Body(body(Uint8Array.of(0xe2))), /not valid UTF-8/);
	const failed = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error("fixture credential")) });
	await assert.rejects(readUtf8Body(failed), { message: "The Radius file transfer was interrupted." });
});

test("downloads send the signed headers and refuse redirects and incomplete responses without leaking the URL", async (t) => {
	const server = createServer((request, response) => {
		if (request.url === "/redirect?signature=secret") response.writeHead(302, { location: "/file" }).end();
		else if (request.url === "/partial?signature=secret") response.writeHead(206).end("part");
		else response.end(`signed: ${request.headers["x-fixture"]}`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const download = (path: string) => downloadFile({
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, method: "GET", headers: new Headers({ "x-fixture": "yes" }),
	});
	assert.equal(await download("/file"), "signed: yes");
	await assert.rejects(download("/redirect?signature=secret"), { message: "The Radius file transfer failed, timed out, or attempted to redirect." });
	await assert.rejects(download("/partial?signature=secret"), { message: "Radius did not return the complete file." });
});

test("local files must be nonempty UTF-8 HTML or Markdown within the size limit", async (t) => {
	const directory = await workspace(t);
	const file = async (name: string, content: string | Uint8Array) => {
		await writeFile(join(directory, name), content);
		return readLocalFile(join(directory, name));
	};
	assert.deepEqual(await file("post.MD", "# 快取"), { content_type: "text/markdown", content: "# 快取" });
	assert.deepEqual(await file("post.htm", "<p>"), { content_type: "text/html", content: "<p>" });
	await assert.rejects(file("post.txt", "text"), /only HTML and Markdown/);
	await assert.rejects(file("empty.md", " \n"), /nonempty/);
	await assert.rejects(file("binary.md", Uint8Array.of(0xff)), { name: "TypeError" });
	assert.equal((await file("limit.md", "x".repeat(maxFileBytes))).content.length, maxFileBytes);
	await assert.rejects(file("large.md", "x".repeat(maxFileBytes + 1)), /4 MiB/);
	await mkdir(join(directory, "folder.md"));
	await assert.rejects(readLocalFile(join(directory, "folder.md")), /regular file|EISDIR/);
});

// Stores one journal artifact behind the response shapes that the validation tests above cover, and applies
// the extension's tool_result hook to nested results the way Pi does.
function radiusSession(t: TestContext) {
	const events = createEventBus();
	const hooks: ((event: unknown) => { content?: unknown; isError?: boolean } | undefined)[] = [];
	registerRadius({ events, on: (_name: string, hook: typeof hooks[number]) => hooks.push(hook) } as never);
	const provider = discoverProviders(events).get("radius")!;
	const journal: Record<string, unknown> & { latest_version: number } = { ...artifact, id: "journal", url: "https://example.test/artifact/journal" };
	const versions = new Map([[3, "<p>current</p>"]]);
	const notes: string[] = [];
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
		if (name === "artifacts_versions_publish") {
			versions.set(++journal.latest_version, args.content);
			notes.push(args.note);
		}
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
	return { provider, journal, versions, notes, visibleResults, call: { ctx, toolCallId: "call" } as unknown as ProviderCall };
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
	await assert.rejects(provider.readJournal("deleted", call), /journal deleted does not exist/);
	await assert.rejects(provider.readPage("flaky", call), /did not return usable metadata for artifact flaky/);
	await assert.rejects(provider.readPage("journal", { ...call, ctx: { tools: [] } } as unknown as ProviderCall), /Check \/mcp/);
});

test("the Radius journal is replaced only while it still matches the state that was read", async (t) => {
	const { provider, journal, versions, notes, call } = radiusSession(t);
	const { page: base } = await provider.readJournal("journal", call);
	const replace = (html = "<p>next</p>") => provider.replaceJournal({ base, html, changeSummary: "Add a page" }, call);
	await assert.rejects(replace("x".repeat(maxFileBytes + 1)), /4 MiB/);
	for (const change of [{ latest_version: 4 }, { visibility: "public" }, { created_by: "someone-else" }]) {
		const original = { ...journal };
		Object.assign(journal, change);
		await assert.rejects(replace(), /changed after it was read\. Nothing was written/);
		Object.assign(journal, original);
	}
	assert.equal(versions.size, 1);
	await replace();
	assert.equal((await provider.readJournal("journal", call)).html, "<p>next</p>");
	assert.deepEqual(notes, ["Add a page"]);
	await assert.rejects(replace(), /changed after it was read/);
});
