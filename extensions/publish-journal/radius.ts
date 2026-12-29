import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	isId, isTimestamp, isVersion, isVisibility, record, registerProvider, safeUrl,
	type JournalProvider, type PageState, type ProviderCall,
} from "./provider.ts";

const createArtifact = "mcp__radius__artifacts_create";
const readArtifact = "mcp__radius__artifacts_read";
const readVersion = "mcp__radius__artifacts_versions_read";
const getDownload = "mcp__radius__artifacts_files_download";
const publishRevision = "mcp__radius__artifacts_versions_publish";
const journalFile = "index.html";
const contentTypes: Record<string, string> = {
	".html": "text/html", ".htm": "text/html", ".md": "text/markdown", ".markdown": "text/markdown",
};
export const maxFileBytes = 4 * 1024 * 1024;

export type RadiusOutcome = { isError: boolean; result: { content?: unknown; structuredContent?: unknown } };
type Download = { url: string; method: "GET"; headers: Headers };
type DownloadSlot = { transfer?: Download };

function radiusPayload(outcome: RadiusOutcome) {
	// Pi stores the complete MCP CallToolResult as structuredContent, not just the server's payload.
	const mcp = record(outcome.result.structuredContent);
	if (outcome.isError || mcp?.isError === true) return undefined;
	return record(mcp?.structuredContent);
}

/** Radius answers this for an artifact that does not exist or that the account cannot see. */
function isNotFound({ isError, result }: RadiusOutcome) {
	return isError && Array.isArray(result.content) && result.content.length === 1 &&
		record(result.content[0])?.text === 'HTTP 404: {"ok":false,"error":"not_found"}';
}

function parsePage(artifact: Record<string, unknown> | undefined): PageState | undefined {
	const { id, url, visibility, created_by, created_at, updated_at, expires_at, latest_version } = artifact ?? {};
	if (!isId(id) || !safeUrl(url) || !isVisibility(visibility) || !isTimestamp(created_at)) return undefined;
	// The first version's updated_at is slightly later than created_at, but nothing was revised.
	const revised = isVersion(latest_version) && latest_version > 1 && isTimestamp(updated_at) &&
		Date.parse(updated_at) > Date.parse(created_at);
	return {
		id, url, visibility, createdAt: created_at,
		...(revised ? { updatedAt: updated_at as string } : {}),
		...(typeof created_by === "string" && created_by.trim() ? { owner: created_by } : {}),
		...(isTimestamp(expires_at) ? { expiresAt: expires_at } : {}),
		...(isVersion(latest_version) ? { version: latest_version } : {}),
	};
}

/** The ID and URL are reported separately because a write can succeed even if its other metadata is unusable. */
export function radiusArtifact(outcome: RadiusOutcome) {
	const body = radiusPayload(outcome);
	if (body?.ok !== true) return {};
	const artifact = record(body.artifact);
	return {
		id: isId(artifact?.id) ? artifact.id : undefined,
		url: safeUrl(artifact?.url) ? artifact.url : undefined,
		page: parsePage(artifact),
		canPublishRevision: record(artifact?.capabilities)?.publish_revision,
	};
}

function httpsUrl(value: unknown): URL | undefined {
	return safeUrl(value) && /^https:/i.test(value) ? new URL(value) : undefined;
}

export function parseRadiusPageId(target: string, journal: PageState): string {
	const artifactId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
	if (artifactId.test(target)) return target;
	const url = httpsUrl(target);
	const journalUrl = httpsUrl(journal.url);
	// The journal establishes the trusted origin and the canonical artifact route.
	const suffix = `/${journal.id}`;
	if (url && journalUrl && url.origin === journalUrl.origin && journalUrl.pathname.endsWith(suffix) &&
		url.href === target && !/[?#]/.test(target)) {
		const prefix = journalUrl.pathname.slice(0, -suffix.length) + "/";
		const id = url.pathname.slice(prefix.length);
		if (url.pathname.startsWith(prefix) && artifactId.test(id)) return id;
	}
	throw new Error("Use a Radius artifact ID or its canonical Radius page URL on the journal's origin.");
}

/** Returns the version whose root index.html can be downloaded. */
export function radiusJournalVersion(outcome: RadiusOutcome, id: string): number {
	const body = radiusPayload(outcome);
	if (body?.ok !== true || body.artifact_id !== id || !isVersion(body.version) || !Array.isArray(body.files)) {
		throw new Error("Radius did not confirm an artifact version and file manifest.");
	}
	const matches = body.files.map(record).filter((file) => file?.path === journalFile);
	if (!matches.length) throw new Error(`Unsupported Radius journal: expected a root ${journalFile}.`);
	const file = matches[0];
	if (matches.length !== 1 || typeof file?.content_type !== "string" ||
		file.content_type.split(";", 1)[0].trim().toLowerCase() !== "text/html" ||
		typeof file.stored_bytes !== "number" || !Number.isSafeInteger(file.stored_bytes) || file.stored_bytes <= 0) {
		throw new Error("The Radius journal file has an unsupported type or invalid metadata.");
	}
	if (file.stored_bytes > maxFileBytes) throw new Error("The Radius journal file exceeds the 4 MiB limit.");
	return body.version;
}

export function radiusDownload(outcome: RadiusOutcome): Download | undefined {
	const body = radiusPayload(outcome);
	const url = httpsUrl(body?.url);
	const headers = record(body?.headers);
	if (!url || url.hash || body?.method !== "GET" || !headers) return undefined;
	try {
		const values = new Headers();
		for (const [key, value] of Object.entries(headers)) {
			if (typeof value !== "string") return undefined;
			values.set(key, value);
		}
		return { url: url.href, method: body.method, headers: values };
	} catch {
		return undefined;
	}
}

export async function readUtf8Body(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const decode = (value?: Uint8Array) => {
		try {
			return decoder.decode(value, { stream: value !== undefined });
		} catch {
			throw new Error("The Radius journal file is not valid UTF-8.");
		}
	};
	let size = 0;
	let text = "";
	try {
		for (;;) {
			const { value, done } = await reader.read().catch(() => { throw new Error("The Radius file transfer was interrupted."); });
			if (done) return text + decode();
			size += value.byteLength;
			if (size > maxFileBytes) throw new Error("The Radius journal file exceeds the 4 MiB limit.");
			text += decode(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export async function downloadFile(download: Download, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(30_000);
	let response: Response;
	try {
		response = await fetch(download.url, {
			method: download.method, headers: download.headers, redirect: "error", cache: "no-store",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch {
		// Fetch errors can contain the signed URL.
		throw new Error("The Radius file transfer failed, timed out, or attempted to redirect.");
	}
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel().catch(() => {});
		throw new Error("Radius did not return the complete file.");
	}
	return readUtf8Body(response.body);
}

export async function readLocalFile(path: string) {
	const content_type = contentTypes[extname(path).toLowerCase()];
	if (!content_type) throw new Error("Radius accepts only HTML and Markdown files.");
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await file.stat()).isFile()) throw new Error("Publish requires a regular file.");
		const bytes = Buffer.alloc(maxFileBytes + 1);
		let size = 0;
		while (size < bytes.length) {
			const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
			if (!bytesRead) break;
			size += bytesRead;
		}
		if (size > maxFileBytes) throw new Error("The local file exceeds the 4 MiB limit.");
		const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
		if (!content.trim()) throw new Error("Publish requires a nonempty UTF-8 file.");
		return { content_type, content };
	} finally {
		await file.close();
	}
}

function callRadius(name: string, args: Record<string, unknown>, { ctx, signal }: ProviderCall) {
	if (!ctx.tools.some((tool) => tool.name === name)) {
		throw new Error(`The Radius tool ${name} is unavailable. Check /mcp and tool exposure.`);
	}
	signal?.throwIfAborted();
	return ctx.executeTool(name, args, { signal });
}

async function readLivePage(id: string, call: ProviderCall) {
	const outcome = await callRadius(readArtifact, { slug: id }, call);
	if (isNotFound(outcome)) return undefined;
	const { page, canPublishRevision } = radiusArtifact(outcome);
	if (page?.id !== id) throw new Error(`Radius did not return usable metadata for artifact ${id}.`);
	return { page, canPublishRevision };
}

async function readLiveJournal(id: string, call: ProviderCall) {
	const live = await readLivePage(id, call);
	if (!live) throw new Error(`The Radius journal ${id} does not exist or this account cannot see it.`);
	return live;
}

export default function registerRadius(pi: ExtensionAPI) {
	const downloads = new Map<string, DownloadSlot>();
	pi.on("tool_result", (event) => {
		if (event.toolName !== getDownload || !event.parentToolCallId) return;
		const slot = downloads.get(event.parentToolCallId);
		if (!slot) return;
		// Keep the credential out of Pi's nested execution result events (including RPC) and error trace.
		// Replacing the content also makes Pi drop the structured content that carries it.
		slot.transfer = radiusDownload({ isError: event.isError, result: event });
		return {
			content: [{ type: "text", text: slot.transfer ? "Radius transfer prepared." : "Radius transfer unavailable." }],
			details: {}, isError: !slot.transfer,
		};
	});

	async function requestDownload(id: string, version: number, call: ProviderCall): Promise<Download> {
		const slot: DownloadSlot = {};
		downloads.set(call.toolCallId, slot);
		try {
			const result = await callRadius(getDownload, { slug: id, version: String(version), path: journalFile }, call);
			if (result.isError || !slot.transfer) throw new Error("Radius did not provide a valid HTTPS file transfer.");
			return slot.transfer;
		} finally {
			downloads.delete(call.toolCallId);
		}
	}

	const provider: JournalProvider = {
		apiVersion: 1,
		name: "radius",
		toolNamespace: "mcp__radius",
		fileExtensions: Object.keys(contentTypes),
		visibilities: ["private", "organization", "public"],
		parsePageId: parseRadiusPageId,

		async readPage(id, call) {
			return (await readLivePage(id, call))?.page;
		},

		async readJournal(id, call) {
			const { page, canPublishRevision } = await readLiveJournal(id, call);
			if (canPublishRevision === false) throw new Error("Radius does not allow this credential to revise the journal.");
			const version = radiusJournalVersion(await callRadius(readVersion, { slug: id, version: "latest" }, call), id);
			if (page.version !== version) throw new Error("Could not confirm the journal's latest Radius version. Try again.");
			return { page, html: await downloadFile(await requestDownload(id, version, call), call.signal) };
		},

		async publishPage({ path, title, visibility }, call) {
			const file = await readLocalFile(path);
			const { id, url } = radiusArtifact(await callRadius(createArtifact, { title, ...file, visibility }, call));
			if (!id || !url) throw new Error(`Radius did not confirm the new artifact's ID and URL.${id ? ` Artifact ID: ${id}.` : ""}`);
			return { id, url };
		},

		async replaceJournal({ base, html, changeSummary }, call) {
			if (Buffer.byteLength(html) > maxFileBytes) throw new Error("The journal would exceed the 4 MiB limit. Nothing was written.");
			const { page } = await readLiveJournal(base.id, call);
			if (base.version === undefined || page.version !== base.version || page.visibility !== base.visibility || page.owner !== base.owner) {
				throw new Error("The journal changed after it was read. Nothing was written.");
			}
			const revision = await callRadius(publishRevision, {
				slug: base.id, content_type: "text/html", content: html, note: changeSummary,
			}, call);
			const revised = radiusArtifact(revision).page;
			if (revised?.id !== base.id || revised.visibility !== base.visibility) {
				throw new Error("Radius did not confirm a revision with the journal's ID and visibility.");
			}
		},
	};
	registerProvider(pi.events, provider);
}
