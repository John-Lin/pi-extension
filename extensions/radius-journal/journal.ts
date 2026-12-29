import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const audience = { private: 0, organization: 1, public: 2 } as const;
export type Visibility = keyof typeof audience;
export type ContentType = "text/html" | "text/markdown";
export type JournalConfig = { journalId: string; journalVisibility: Visibility; publishVisibility: Visibility };
export type Artifact = {
	id: string;
	title: string | null;
	url: string;
	created_at: string;
	visibility: Visibility;
	created_by?: string;
	canPublishRevision?: boolean;
	expiresAt?: string;
};
export type JournalCopy = { journalTitle: string; summary: string };
export type Entry = Omit<Artifact, "canPublishRevision" | "expiresAt"> & JournalCopy & { contentType: ContentType; sourceVersion: number };
type JournalCard = Pick<Entry, "id" | "url" | "created_at" | "journalTitle" | "summary"> & Pick<Artifact, "expiresAt">;
export type RadiusOutcome = { isError: boolean; result: { structuredContent?: unknown } };

export const maxJournalTitle = 100;
export const maxJournalSummary = 300;

export function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function isVisibility(value: unknown): value is Visibility {
	return typeof value === "string" && Object.hasOwn(audience, value);
}

function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !/[\s/?#\\\x00-\x1f\x7f]/.test(value);
}

function safeUrl(value: unknown): value is string {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return false;
	try {
		const url = new URL(value);
		return !url.username && !url.password;
	} catch {
		return false;
	}
}

function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value));
}

function parseArtifact(value: unknown): Artifact | undefined {
	const data = record(value);
	if (!data) return undefined;
	const { id, title, url, created_at, visibility, created_by, expires_at } = data;
	if (!isId(id) || (title !== null && typeof title !== "string") || !safeUrl(url) || !isVisibility(visibility) ||
		!isTimestamp(created_at)) return undefined;
	const canPublishRevision = record(data.capabilities)?.publish_revision;
	return {
		id, title, url, created_at, visibility,
		...(typeof created_by === "string" && created_by.trim() ? { created_by } : {}),
		...(typeof canPublishRevision === "boolean" ? { canPublishRevision } : {}),
		...(isTimestamp(expires_at) ? { expiresAt: expires_at } : {}),
	};
}

export function radiusPayload(outcome: RadiusOutcome) {
	// Pi stores the complete MCP CallToolResult as structuredContent, not just the server's payload.
	const mcp = record(outcome.result.structuredContent);
	if (outcome.isError || mcp?.isError === true) return undefined;
	return record(mcp?.structuredContent);
}

export function radiusVersion(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function radiusArtifact(outcome: RadiusOutcome) {
	const body = radiusPayload(outcome);
	if (body?.ok !== true) return {};
	const raw = record(body.artifact);
	return {
		id: isId(raw?.id) ? raw.id : undefined,
		url: safeUrl(raw?.url) ? raw.url : undefined,
		artifact: parseArtifact(raw),
		latestVersion: radiusVersion(raw?.latest_version),
	};
}

function copyText(value: unknown, max: number): value is string {
	return typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= max &&
		!/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value);
}

export function validateJournalCopy(value: unknown): JournalCopy {
	const data = record(value);
	if (!copyText(data?.journalTitle, maxJournalTitle) || !copyText(data.summary, maxJournalSummary)) {
		throw new Error("Journal copy requires a single-line journalTitle (1–100 characters) and summary (1–300 characters).");
	}
	return { journalTitle: data.journalTitle, summary: data.summary };
}

const genericTitle = /^(?:untitled(?:document|file|page|presentation)?|notitle|index|home(?:page)?|default|main|readme|document|file|page|output)\d*$/i;
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

export function usableOriginalTitle(title: string | null): string | undefined {
	const candidate = title?.trim();
	if (!copyText(candidate, maxJournalTitle)) return undefined;
	const stem = candidate.replace(/\.(?:html?|md|markdown)$/i, "").replace(/[^\p{L}\p{N}]/gu, "");
	if (!/\p{L}/u.test(stem) || genericTitle.test(stem)) return undefined;
	return candidate;
}

export function parseGeneratedCopy(text: string, originalTitle: string | null): JournalCopy {
	let data: Record<string, unknown> | undefined;
	try {
		if (text.length > 4096) throw new Error();
		data = record(JSON.parse(text));
	} catch {
		throw new Error("The selected model did not return valid Journal copy JSON.");
	}
	const title = usableOriginalTitle(originalTitle);
	if (Object.keys(data ?? {}).length !== (title ? 1 : 2)) {
		throw new Error(`The selected model must return only ${title ? "summary" : "journalTitle and summary"}.`);
	}
	const copy = validateJournalCopy(title ? { journalTitle: title, summary: data?.summary } : data);
	if ([...sentences.segment(copy.summary)].length !== 1) throw new Error("The Journal summary must be one sentence.");
	return copy;
}

export async function loadConfig(path: string): Promise<JournalConfig> {
	let data;
	try {
		data = record(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if (errorCode(error) === "ENOENT") throw new Error(`Set up ${path} first; see radius-journal.md.`);
		throw error;
	}
	if (!isId(data?.journalId) || !isVisibility(data.journalVisibility) || !isVisibility(data.publishVisibility)) {
		throw new Error("Journal configuration requires journalId, journalVisibility and publishVisibility.");
	}
	if (audience[data.publishVisibility] < audience[data.journalVisibility]) {
		throw new Error("publishVisibility must not be narrower than journalVisibility.");
	}
	return { journalId: data.journalId, journalVisibility: data.journalVisibility, publishVisibility: data.publishVisibility };
}

function errorCode(error: unknown) {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

export async function withJournalLock<T>(directory: string, work: () => Promise<T>): Promise<T> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const lock = join(directory, "sync.lock");
	try {
		await mkdir(lock, { mode: 0o700 });
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			throw new Error(`Journal is locked at ${lock}. If a Pi process crashed, see radius-journal.md.`);
		}
		throw error;
	}
	try {
		return await work();
	} finally {
		await rmdir(lock);
	}
}

export async function loadRegistry(path: string, config: JournalConfig): Promise<Map<string, Entry>> {
	let data;
	try {
		data = record(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return new Map();
		throw error;
	}
	const entries = record(data?.entries);
	if (data?.journalId !== config.journalId || data.journalVisibility !== config.journalVisibility || !entries) {
		throw new Error("Registry does not match the configured Journal ID and visibility, or is invalid.");
	}
	const registry = new Map<string, Entry>();
	for (const [id, value] of Object.entries(entries)) {
		const artifact = parseArtifact(value);
		const data = record(value);
		const contentType = data?.contentType;
		try {
			if (!artifact || artifact.id !== id || (contentType !== "text/html" && contentType !== "text/markdown")) throw new Error();
			upsertEntry(registry, artifact, contentType, validateJournalCopy(value), requireEntrySourceVersion(data?.sourceVersion));
		} catch {
			throw new Error(`Invalid registry entry for ${JSON.stringify(id)}. The registry requires journalTitle and summary ` +
				"and a positive safe-integer sourceVersion; see radius-journal.md.");
		}
	}
	return registry;
}

function requireEntrySourceVersion(value: unknown): number {
	const version = radiusVersion(value);
	if (version === undefined) throw new Error("Registry entry requires a positive safe-integer sourceVersion.");
	return version;
}

export function upsertEntry(
	registry: Map<string, Entry>, artifact: Artifact, contentType: ContentType, copy: JournalCopy, sourceVersion: number,
): Entry {
	const { id, title, url, visibility, created_by } = artifact;
	const entry = {
		id, title, url, visibility, created_at: registry.get(id)?.created_at ?? artifact.created_at,
		...(created_by === undefined ? {} : { created_by }),
		contentType, sourceVersion: requireEntrySourceVersion(sourceVersion), ...validateJournalCopy(copy),
	};
	registry.set(id, entry);
	return entry;
}

export async function saveRegistry(path: string, config: JournalConfig, entries: ReadonlyMap<string, Entry>) {
	for (const entry of entries.values()) {
		validateJournalCopy(entry);
		requireEntrySourceVersion(entry.sourceVersion);
	}
	const temporary = `${path}.${randomUUID()}.tmp`;
	const data = { journalId: config.journalId, journalVisibility: config.journalVisibility, entries: Object.fromEntries(entries) };
	try {
		await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export function verifyJournal(config: JournalConfig, journal: Artifact | undefined): asserts journal is Artifact {
	if (!journal || journal.id !== config.journalId || journal.visibility !== config.journalVisibility) {
		throw new Error("Cannot verify the configured Journal ID and its live visibility. No Journal revision was sent.");
	}
	if (journal.canPublishRevision === false) throw new Error("Radius does not allow this credential to revise the Journal.");
}

function fitsJournal(journal: Artifact, artifact: Artifact) {
	return artifact.id !== journal.id && audience[artifact.visibility] >= audience[journal.visibility];
}

export function verifySourceArtifact(journal: Artifact, id: string, artifact: Artifact | undefined): asserts artifact is Artifact {
	if (!artifact || artifact.id !== id || !fitsJournal(journal, artifact)) {
		throw new Error("Cannot verify an eligible source artifact. It must not be the Journal or have a narrower audience.");
	}
	if (artifact.visibility === "private" && (!journal.created_by || artifact.created_by !== journal.created_by)) {
		throw new Error("A private source requires a verified owner matching the Journal owner.");
	}
}

export function sameArtifactMetadata(before: Artifact, after: Artifact) {
	return before.id === after.id && before.visibility === after.visibility && before.created_by === after.created_by &&
		Date.parse(before.created_at) === Date.parse(after.created_at);
}

export function reusableJournalEntry(entry: Entry | undefined, live: Artifact, latestVersion: number | undefined) {
	// Cached copy is only safe for the same artifact, audience, and owner at the confirmed version.
	if (entry && radiusVersion(latestVersion) !== undefined && entry.sourceVersion === latestVersion &&
		sameArtifactMetadata(entry, live)) return entry;
}

export function verifyLatestSourceVersion(sourceVersion: number | undefined, latestVersion: number | undefined): number {
	const confirmed = radiusVersion(latestVersion);
	if (confirmed === undefined || sourceVersion !== confirmed) {
		throw new Error("Radius did not confirm that the source version used for Journal copy is still latest. Inspect it before retrying.");
	}
	return confirmed;
}

export function prepareJournalRevision(
	config: JournalConfig,
	journal: Artifact | undefined,
	registry: ReadonlyMap<string, Entry>,
	current: ReadonlyMap<string, Artifact>,
) {
	verifyJournal(config, journal);
	const included: JournalCard[] = [];
	for (const [id, entry] of registry) {
		const live = current.get(id);
		if (entry.id !== id || live?.id !== id || !safeUrl(entry.url) ||
			!fitsJournal(journal, entry) || !fitsJournal(journal, live)) continue;
		// If either observation was private, require owner continuity before disclosing cached copy.
		if ((entry.visibility === "private" || live.visibility === "private") &&
			(!journal.created_by || journal.created_by !== live.created_by || journal.created_by !== entry.created_by)) continue;
		// Use live expiry rather than registration metadata because Radius can refresh it independently.
		included.push({ ...entry, expiresAt: live.expiresAt });
	}
	return {
		included: included.length,
		omitted: registry.size - included.length,
		args: { slug: journal.id, content_type: "text/html" as const, content: renderJournal(included) },
	};
}

const siteTitle = "johnlin's daily worklog";
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as const;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char as keyof typeof entities]);
const count = (size: number) => `${size} ${size === 1 ? "entry" : "entries"}`;
const dateLabel = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" });

function ordinalDay(day: number): string {
	const suffix = day >= 11 && day <= 13 ? "th" : (["th", "st", "nd", "rd"][day % 10] ?? "th");
	return `${day}${suffix}`;
}

function entryExpiryBadge(expiresAt: string | undefined) {
	if (!isTimestamp(expiresAt)) return "";
	const date = new Date(expiresAt);
	const label = `Expires ${dateLabel.format(date)} (UTC)`;
	return `<time class="entry-expiry" datetime="${date.toISOString()}" title="${label}">${label}</time>`;
}

export function renderJournal(entries: readonly JournalCard[]): string {
	const sorted = entries.filter((entry) => safeUrl(entry.url))
		.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id));
	const days = new Map<string, JournalCard[]>();
	for (const entry of sorted) {
		const day = new Date(entry.created_at).toISOString().slice(0, 10);
		if (!days.has(day)) days.set(day, []);
		days.get(day)!.push(entry);
	}
	const sections = [...days].map(([day, dayEntries], index) => {
		const latest = index === 0;
		const date = new Date(day);
		const label = dateLabel.formatToParts(date)
			.map(({ type, value }) => type === "day" ? ordinalDay(Number(value)) : value).join("");
		const rows = dayEntries.map((entry) => `
				<li class="entry">
					<a class="entry-link" href="${escapeHtml(entry.url)}">
						<span class="rail-lane" aria-hidden="true">
							<span class="bullet-ring"><span class="bullet-dot"></span></span>
							<span class="guide-line"></span>
						</span>
						<div class="entry-body">
							<div class="entry-title-row">
								<div class="entry-heading">
									<h3>${escapeHtml(entry.journalTitle)}</h3>${entryExpiryBadge(entry.expiresAt)}
								</div>
								<span class="arrow-slot" aria-hidden="true">
									<svg class="arrow" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="M4.5 11.5L11.5 4.5M11.5 4.5H6M11.5 4.5V10" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
								</span>
							</div>
							<ul class="summary" role="list">
								<li><span class="sub-bullet-slot" aria-hidden="true"><span class="sub-bullet-dot"></span></span><span class="entry-summary-text">${escapeHtml(entry.summary)}</span></li>
							</ul>
						</div>
					</a>
				</li>`).join("");
		return `<section class="day">
			<div class="day-heading">
				<div class="day-title-group">
					<h2><time datetime="${escapeHtml(day)}">${escapeHtml(label)}</time></h2>${latest ? '\n\t\t\t\t\t<span class="latest">Latest</span>' : ""}
				</div>
				<p class="day-meta">${weekday.format(date)} <span aria-hidden="true">·</span> <span class="day-count">${count(dayEntries.length)}</span></p>
			</div>
			<ul class="entries" role="list">${rows}
			</ul>
		</section>`;
	}).join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${siteTitle}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500&amp;family=Montserrat:wght@400;500;600&amp;family=Noto+Sans+TC:wght@400;500;600&amp;display=swap">
<style>
:root {
	color-scheme: light;
	--bg: #F8F6F1;
	--row-hover-bg: #F2EFE7;
	--row-hover-border: #E5DFD2;
	--search-bg: #F0ECE3;
	--search-border: #DFD9CB;
	--keycap-border: #D9D2C4;
	--header-border: #E5DFD3;
	--footer-border: #EAE5DA;
	--rail-line: #DDD6C8;
	--text-primary: #1E2420;
	--text-summary: #4E5852;
	--text-muted: #6B756F;
	--text-keycap: #5C6560;
	--accent: #2E6B52;
	--accent-dark: #245742;
	--accent-soft: #E2EDE7;
	--brand-bg: #E3EEE8;
	--arrow-rest: #9BA39E;
	--worklog-font: Avenir, Montserrat, Corbel, 'URW Gothic', source-sans-pro, "Noto Sans TC", sans-serif;
	--worklog-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
}
*, *::before, *::after { box-sizing: border-box; }
body {
	margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center;
	padding: 44px 48px 36px; background: var(--bg); color: var(--text-primary); font-family: var(--worklog-font);
	-webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
}
.column { width: 100%; max-width: 760px; flex: 1 0 auto; display: flex; flex-direction: column; justify-content: space-between; gap: 48px; }
.journal-top { display: flex; flex-direction: column; gap: 34px; }
.top {
	display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px;
	padding-bottom: 18px; border-bottom: 1px solid var(--header-border);
}
.brand { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.mark { display: grid; place-items: center; flex: none; width: 24px; height: 24px; border-radius: 6px; background: var(--brand-bg); }
h1, h2, h3 { margin: 0; }
h1 { font-size: 16px; font-weight: 600; line-height: 22px; letter-spacing: -0.015em; }
#total, .day-meta, footer { font: 12px/18px var(--worklog-mono); color: var(--text-muted); }
#total { padding-left: 4px; white-space: nowrap; }
.search { width: 256px; max-width: 100%; }
.search-box {
	display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 34px;
	padding: 0 10px 0 11px; border: 1px solid var(--search-border); border-radius: 8px; background: var(--search-bg);
	transition: border-color 140ms ease, background-color 140ms ease;
}
.search-box:focus-within { border-color: var(--accent); background: #F4F1E9; }
.search-box:has(:focus-visible), .entry-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.search-input-wrap { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
.search svg { flex: none; color: var(--text-muted); }
input { width: 100%; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--text-primary); font: 13px/18px var(--worklog-font); }
input::placeholder { color: var(--text-muted); opacity: 1; }
kbd {
	flex: none; padding: 1px 6px; border: 1px solid var(--keycap-border); border-radius: 4px; background: var(--bg);
	font: 500 11px/16px var(--worklog-mono); color: var(--text-keycap); user-select: none;
}
main, .day, .entries { display: flex; flex-direction: column; }
main { gap: 36px; }
.day { gap: 12px; }
.day-heading { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; padding-left: 2px; }
.day-title-group { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; }
h2 { font-size: 24px; font-weight: 600; line-height: 30px; letter-spacing: -0.02em; }
.day-meta { margin: 0; white-space: nowrap; }
.latest { padding: 2px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-dark); font: 500 11px/16px var(--worklog-mono); }
.entries, .summary { list-style: none; margin: 0; padding: 0; }
.entries { gap: 6px; }
.entry-link {
	display: flex; gap: 12px; padding: 8px 11px 8px 7px; border: 1px solid transparent; border-radius: 8px;
	text-decoration: none; color: inherit; transition: background-color 140ms ease, border-color 140ms ease;
}
.rail-lane { display: flex; flex-direction: column; align-items: center; flex: none; width: 20px; gap: 4px; padding-top: 4px; }
.bullet-ring { display: grid; place-items: center; flex: none; width: 16px; height: 16px; border-radius: 50%; background: var(--accent-soft); }
.bullet-dot, .sub-bullet-dot { border-radius: 50%; }
.bullet-dot { width: 6px; height: 6px; background: var(--accent); }
.guide-line { flex: 1 1 0%; width: 1.5px; min-height: 12px; border-radius: 1px; background: var(--rail-line); }
.entry-body { flex: 1 1 0%; min-width: 0; display: flex; flex-direction: column; gap: 5px; padding-bottom: 2px; }
.entry-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.entry-heading { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; gap: 3px 8px; }
.entry-expiry {
	padding: 1px 6px; border: 1px solid var(--search-border); border-radius: 4px;
	color: var(--text-keycap); font: 11px/16px var(--worklog-mono);
}
h3 { font-size: 16px; font-weight: 600; line-height: 24px; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.arrow-slot, .sub-bullet-slot { display: grid; place-items: center; flex: none; }
.arrow-slot { width: 18px; height: 24px; }
.arrow { color: var(--arrow-rest); transition: color 140ms ease, transform 140ms ease; }
.summary li { display: flex; align-items: flex-start; gap: 9px; padding-left: 2px; }
.sub-bullet-slot { width: 10px; height: 22px; }
.sub-bullet-dot { width: 4px; height: 4px; background: #B4ADA0; }
.entry-summary-text { font-size: 14px; line-height: 22px; color: var(--text-summary); overflow-wrap: anywhere; }
@media (hover: hover) {
	.entry-link:hover { background: var(--row-hover-bg); border-color: var(--row-hover-border); }
	.entry-link:hover .arrow { color: var(--accent); transform: translate(1px, -1px); }
}
@media (prefers-reduced-motion: reduce) {
	.search-box, .entry-link, .arrow { transition: none; }
}
#empty {
	margin: 0; padding: 28px 16px; border: 1px solid var(--row-hover-border); border-radius: 8px;
	background: var(--row-hover-bg); color: var(--text-summary); font-size: 14px; line-height: 22px; text-align: center;
}
footer { padding-top: 16px; border-top: 1px solid var(--footer-border); }
[hidden] { display: none !important; }
@media (max-width: 640px) {
	body { padding: 24px 18px 28px; }
	.search { width: 100%; }
	h2 { font-size: 22px; line-height: 28px; }
}
</style>
</head>
<body>
<div class="column">
	<div class="journal-top">
		<header class="top">
			<div class="brand">
				<span class="mark" aria-hidden="true">
					<svg width="14" height="14" viewBox="0 0 14 14">
						<circle cx="4" cy="4" r="2.2" fill="var(--accent)"/>
						<path d="M4 7v5.5" stroke="var(--accent)" stroke-width="1.3" stroke-linecap="round"/>
						<path d="M4 9.5h3.5" stroke="#6E8F80" stroke-width="1.2" stroke-linecap="round"/>
						<circle cx="9.5" cy="9.5" r="1.7" fill="#6E8F80"/>
					</svg>
				</span>
				<h1>${siteTitle}</h1><span id="total" aria-live="polite">· ${count(sorted.length)}</span>
			</div>
			<div class="search" role="search" hidden>
				<label class="search-box">
					<span class="search-input-wrap">
						<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.8"/><path d="M10.9 10.9 14 14" stroke-linecap="round"/></svg>
						<input type="search" id="search" placeholder="Filter worklog…" aria-label="Filter worklog" autocomplete="off" aria-keyshortcuts="/ Escape">
					</span>
					<kbd aria-hidden="true">/</kbd>
				</label>
			</div>
		</header>
		<main>
${sections}
			<p id="empty"${sorted.length ? " hidden" : ""}>No entries yet.</p>
		</main>
	</div>
	<footer>Daily worklog</footer>
</div>
<script>
const expiries = [...document.querySelectorAll('.entry-expiry')]
	.map(expiry => ({ expiry, deadline: Date.parse(expiry.dateTime) }));
if (expiries.length) {
	const dayMs = 86400000;
	const updateExpiries = () => {
		const now = Date.now();
		for (const { expiry, deadline } of expiries) {
			const remaining = deadline - now;
			expiry.textContent = remaining <= 0 ? 'Expired' :
				(remaining < dayMs ? '<1' : Math.ceil(remaining / dayMs)) + 'd left';
		}
	};
	updateExpiries();
	setInterval(updateExpiries, 60000);
}

const search = document.getElementById('search');
const searchRegion = search.closest('.search');
const keycap = searchRegion.querySelector('kbd');
const total = document.getElementById('total');
const empty = document.getElementById('empty');
const days = [...document.querySelectorAll('.day')].map(day => {
	const date = day.querySelector('time');
	return {
		day, dateCount: day.querySelector('.day-count'), dateText: date.textContent.toLowerCase(), isoDate: date.dateTime,
		entries: [...day.querySelectorAll('.entry')].map(entry => ({
			entry, copy: [entry.querySelector('h3'), entry.querySelector('.entry-summary-text')]
				.map(node => node.textContent.toLowerCase()),
		})),
	};
});
const size = days.reduce((sum, day) => sum + day.entries.length, 0);
const count = size => size + (size === 1 ? ' entry' : ' entries');

function applyFilter() {
	const query = search.value.trim().toLowerCase();
	let visible = 0;
	for (const { day, dateCount, dateText, isoDate, entries } of days) {
		const dateMatches = dateText.includes(query) || isoDate.includes(query);
		let matches = 0;
		for (const { entry, copy } of entries) {
			entry.hidden = !dateMatches && !copy.some(text => text.includes(query));
			if (!entry.hidden) matches++;
		}
		day.hidden = matches === 0;
		dateCount.textContent = count(matches);
		visible += matches;
	}
	total.textContent = '· ' + (query ? visible + ' / ' : '') + count(size);
	keycap.textContent = query ? 'Esc' : '/';
	empty.hidden = visible > 0;
	empty.textContent = query ? 'No matching entries. Press Esc to clear the filter.' : 'No entries yet.';
}
searchRegion.hidden = false;
search.addEventListener('input', applyFilter);
document.addEventListener('keydown', event => {
	if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
	if (event.key === 'Escape' && (document.activeElement === search || search.value)) {
		event.preventDefault();
		search.value = '';
		applyFilter();
		search.blur();
	} else if (event.key === '/' &&
		!event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
		event.preventDefault();
		search.focus();
		search.select();
	}
});
</script>
</body>
</html>\n`;
}
