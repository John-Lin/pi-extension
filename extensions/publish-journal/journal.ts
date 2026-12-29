import { readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	isCompatibleProvider, isId, isNarrower, isProviderName, isTimestamp, isVersion, isVisibility, readPage, record, safeUrl,
	type JournalProvider, type PageState, type ProviderCall, type Visibility,
} from "./provider.ts";

export type JournalConfig = { journalId: string; journalVisibility: Visibility; publishVisibility: Visibility };
export type Config = { default: string; journals: Record<string, JournalConfig> };
export type Copy = { title: string; summary: string };
export type Entry = Copy & {
	/** Calendar date the entry is listed under, YYYY-MM-DD. */
	date: string;
	url: string;
	createdAt?: string;
	updatedAt?: string;
	expiresAt?: string;
	version?: number;
};
export type JournalData = { title: string; authorName?: string; authorUrl?: string; entries: Entry[] };

export const maxTitle = 100;
export const maxSummary = 300;
export const dataScriptId = "publish-journal-data";
const readBatch = 8;

export function errorMessage(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown) {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function checkCopyText(label: string, value: string, max: number) {
	if (value !== value.trim() || !value || value.length > max ||
		/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)) {
		throw new Error(`${label} must be a single line of 1-${max} characters without surrounding spaces or control characters.`);
	}
}

export function isCalendarDate(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

export function localDate(time: number) {
	const date = new Date(time);
	return [String(date.getFullYear()).padStart(4, "0"), ...[date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0"))]
		.join("-");
}

/** Synchronous because reachesTools needs the selected provider before the call runs. */
export function loadConfig(path: string): Config {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") throw new Error(`Create ${path} first. The publish-journal README section shows its format.`);
		throw error;
	}
	let data;
	try {
		data = record(JSON.parse(text));
	} catch {
		throw new Error(`${path} is not valid JSON.`);
	}
	const journals = record(data?.journals);
	if (typeof data?.default !== "string" || !journals) throw new Error(`${path} requires "default" and "journals".`);
	const config: Config = { default: data.default, journals: {} };
	for (const [name, value] of Object.entries(journals)) {
		const journal = record(value);
		if (!isProviderName(name) || !isId(journal?.journalId) || !isVisibility(journal.journalVisibility) ||
			!isVisibility(journal.publishVisibility)) {
			throw new Error(`The journal ${JSON.stringify(name)} in ${path} requires a provider name as its key, and journalId, ` +
				"journalVisibility and publishVisibility.");
		}
		const { journalId, journalVisibility, publishVisibility } = journal;
		if (isNarrower(publishVisibility, journalVisibility)) {
			throw new Error(`publishVisibility for ${name} must not be narrower than journalVisibility.`);
		}
		config.journals[name] = { journalId, journalVisibility, publishVisibility };
	}
	if (!Object.hasOwn(config.journals, config.default)) {
		throw new Error(`The default journal ${JSON.stringify(config.default)} in ${path} has no entry under "journals".`);
	}
	return config;
}

export function selectJournal(config: Config, name = config.default, providers: ReadonlyMap<string, JournalProvider>) {
	if (!Object.hasOwn(config.journals, name)) {
		throw new Error(`No journal is configured for ${JSON.stringify(name)}. Configured: ${Object.keys(config.journals).join(", ")}.`);
	}
	const journal = config.journals[name];
	const provider = providers.get(name);
	if (!provider) throw new Error(`The provider ${JSON.stringify(name)} is configured but not loaded. Install its extension.`);
	if (!isCompatibleProvider(provider)) {
		throw new Error(`The provider ${JSON.stringify(name)} is not compatible with this version of publish-journal. Update its extension.`);
	}
	for (const visibility of [journal.journalVisibility, journal.publishVisibility]) checkSupportedVisibility(provider, visibility);
	return { provider, journal };
}

export function checkSupportedVisibility(provider: JournalProvider, visibility: Visibility) {
	if (!provider.visibilities.includes(visibility)) {
		throw new Error(`${provider.name} does not support ${visibility} visibility. Supported: ${provider.visibilities.join(", ")}.`);
	}
}

/** One lock per provider keeps concurrent Pi sessions on this machine from replacing each other's journal update. */
export async function withLock<T>(directory: string, name: string, work: () => Promise<T>): Promise<T> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const lock = join(directory, `${name}.lock`);
	try {
		await mkdir(lock, { mode: 0o700 });
	} catch (error) {
		if (errorCode(error) === "EEXIST") {
			throw new Error(`The journal is locked at ${lock}. Another Pi session may be updating it. ` +
				"The publish-journal README section explains when it is safe to remove the lock.");
		}
		throw error;
	}
	try {
		return await work();
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}

function parseEntry(value: unknown): Entry | undefined {
	const data = record(value);
	if (!data) return undefined;
	const { date, title, url, summary, createdAt, updatedAt, expiresAt, version } = data;
	if (!isCalendarDate(date) || typeof title !== "string" || !title.trim() || !safeUrl(url) || typeof summary !== "string" ||
		(createdAt !== undefined && !isTimestamp(createdAt)) || (updatedAt !== undefined && !isTimestamp(updatedAt)) ||
		(expiresAt !== undefined && !isTimestamp(expiresAt)) || (version !== undefined && !isVersion(version))) return undefined;
	return { date, title, url, summary, ...definedOnly({ createdAt, updatedAt, expiresAt, version }) };
}

function definedOnly<T extends object>(fields: T): Partial<T> {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** The journal page is the only store, so anything unexpected must stop the update instead of being dropped. */
export function parseJournalData(html: string): JournalData {
	const scripts = [...html.matchAll(new RegExp(
		`<script\\s+id="${dataScriptId}"\\s+type="application/json"\\s*>([\\s\\S]*?)</script>`, "gi"))];
	if (scripts.length !== 1) {
		throw new Error(`The configured page is not a journal: it needs exactly one ${dataScriptId} script. It was not changed.`);
	}
	let data;
	try {
		data = record(JSON.parse(scripts[0][1]));
	} catch {
		throw new Error(`The journal's ${dataScriptId} is not valid JSON. The journal was not changed.`);
	}
	const { title, authorName, authorUrl, entries } = data ?? {};
	if (typeof title !== "string" || !title.trim() || !Array.isArray(entries) ||
		(authorName !== undefined && (typeof authorName !== "string" || !authorName)) ||
		(authorUrl !== undefined && !safeUrl(authorUrl))) {
		throw new Error(`The journal's ${dataScriptId} has an invalid title, author or entry list. The journal was not changed.`);
	}
	return {
		title, ...definedOnly({ authorName, authorUrl }),
		entries: entries.map((value, index) => {
			const entry = parseEntry(value);
			if (!entry) throw new Error(`Entry ${index + 1} in the journal's ${dataScriptId} is invalid. The journal was not changed.`);
			return entry;
		}),
	};
}

function latestTime({ createdAt, updatedAt }: Pick<Entry, "createdAt" | "updatedAt">) {
	return Math.max(createdAt ? Date.parse(createdAt) : 0, updatedAt ? Date.parse(updatedAt) : 0);
}

export function sortEntries(entries: readonly Entry[]): Entry[] {
	return [...entries].sort((a, b) => b.date.localeCompare(a.date) || latestTime(b) - latestTime(a));
}

/** Builds the entry for a live page, given the entry that already lists it, if any. */
export function buildEntry(previous: Entry | undefined, page: PageState, copy: Copy, date?: string, now = new Date()): Entry {
	const { url, createdAt, expiresAt, version = previous?.version } = page;
	// Some services report only a version, so the time of a revision is when it is first noticed.
	const revised = previous?.version !== undefined && version !== undefined && version > previous.version;
	const observed = page.updatedAt ?? (revised ? now.toISOString() : undefined);
	const updatedAt = latestTime({ updatedAt: observed }) > latestTime({ updatedAt: previous?.updatedAt }) ? observed : previous?.updatedAt;
	const time = latestTime({ createdAt, updatedAt });
	let listed = localDate(time);
	if (previous) {
		const updated = time > latestTime({ createdAt: previous.createdAt ?? createdAt, updatedAt: previous.updatedAt });
		if (!updated || listed < previous.date) listed = previous.date;
	}
	return {
		date: date ?? listed, title: copy.title, url, summary: copy.summary,
		...definedOnly({ createdAt, updatedAt, expiresAt, version }),
	};
}

/** Why a page must not be listed, or undefined when it may be. */
export function ineligibleReason(journal: PageState, page: Pick<PageState, "visibility" | "owner"> & { id?: string }) {
	if (page.id === journal.id) return "The journal cannot list itself.";
	if (isNarrower(page.visibility, journal.visibility)) {
		return `A page with ${page.visibility} visibility cannot be listed in a journal with ${journal.visibility} visibility.`;
	}
	if (page.visibility === "private" && (!page.owner || page.owner !== journal.owner)) {
		return "A private page can be listed only when its owner is known and is also the journal's owner.";
	}
}

/** Splits off the entry for one page. An entry whose URL the provider does not recognize never matches. */
export function takeEntry(entries: readonly Entry[], id: string, journal: PageState, provider: JournalProvider) {
	const matches = (entry: Entry) => {
		try {
			return provider.parsePageId(entry.url, journal) === id;
		} catch {
			return false;
		}
	};
	return { previous: entries.find(matches), others: entries.filter((entry) => !matches(entry)) };
}

async function refreshEntry(entry: Entry, journal: PageState, provider: JournalProvider, call: ProviderCall, now: number) {
	const expired = entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= now;
	let page;
	try {
		page = await readPage(provider, provider.parsePageId(entry.url, journal), call);
	} catch (error) {
		call.signal?.throwIfAborted();
		if (expired) return entry;
		throw new Error(`Could not re-read the listed page "${entry.title}" (${entry.url}), so the journal was not changed. ` +
			errorMessage(error));
	}
	if (!page) return expired ? entry : undefined;
	if (ineligibleReason(journal, page)) return undefined;
	const { expiresAt: _stored, ...kept } = entry;
	return { ...kept, ...definedOnly({ expiresAt: page.expiresAt }) };
}

/** Re-reads every listed page so that the journal never keeps showing one that was removed or restricted. */
export async function refreshEntries(
	entries: readonly Entry[], journal: PageState, provider: JournalProvider, call: ProviderCall, now = Date.now(),
) {
	const kept: Entry[] = [];
	const removed: Entry[] = [];
	for (let start = 0; start < entries.length; start += readBatch) {
		const batch = entries.slice(start, start + readBatch);
		const refreshed = await Promise.all(batch.map((entry) => refreshEntry(entry, journal, provider, call, now)));
		refreshed.forEach((entry, index) => entry ? kept.push(entry) : removed.push(batch[index]));
	}
	return { kept, removed };
}
