import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	loadConfig, loadRegistry, prepareJournalRevision, radiusArtifact, reusableJournalEntry, sameArtifactMetadata, saveRegistry,
	upsertEntry, verifyJournal, verifyLatestSourceVersion, verifySourceArtifact, withJournalLock,
	type Artifact, type ContentType, type JournalConfig,
} from "./journal.ts";
import {
	downloadSource, generateJournalCopy, maxSourceBytes, parseAddTarget, radiusDownload, radiusSourceFile, verifyCanonicalTarget,
} from "./source.ts";

const createArtifact = "mcp__radius__artifacts_create";
const readArtifact = "mcp__radius__artifacts_read";
const readVersion = "mcp__radius__artifacts_versions_read";
const getDownload = "mcp__radius__artifacts_files_download";
const publishRevision = "mcp__radius__artifacts_versions_publish";
const requestTool = "radius_journal_request";
const publishUsage = "Usage: /radius_publish <path> (.html, .htm, .md, .markdown; enter the path without shell quotes)";
const addUsage = "Usage: /radius_journal_add <Radius artifact ID or canonical Radius URL>";

type Source = { title: string; content_type: ContentType; content: string };
type Operation = { kind: "publish"; source: Source } | { kind: "add"; target: string };
type Request = { id: string; directory: string; config: JournalConfig; operation: Operation };
type DownloadSlot = { transfer?: NonNullable<ReturnType<typeof radiusDownload>> };

async function readSource(cwd: string, path: string): Promise<Source> {
	if (!path || /[\r\n\0]/.test(path)) throw new Error(publishUsage);
	const extension = extname(path).toLowerCase();
	let content_type: ContentType;
	if (extension === ".html" || extension === ".htm") content_type = "text/html";
	else if (extension === ".md" || extension === ".markdown") content_type = "text/markdown";
	else throw new Error(publishUsage);

	const file = await open(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("Publish requires a regular file.");
		if (stat.size > maxSourceBytes) throw new Error("The local file exceeds the 4 MiB source limit.");
		const bytes = Buffer.alloc(maxSourceBytes + 1);
		let size = 0;
		while (size < bytes.length) {
			const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
			if (!bytesRead) break;
			size += bytesRead;
		}
		if (size > maxSourceBytes) throw new Error("The local file exceeds the 4 MiB source limit.");
		const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
		if (!content.trim()) throw new Error("Publish requires a nonempty UTF-8 file.");
		return { title: basename(path).slice(0, -extension.length), content_type, content };
	} finally {
		await file.close();
	}
}

function reply(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError, terminate: true };
}

function message(error: unknown) {
	return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

export default function (pi: ExtensionAPI) {
	let pending: Request | undefined;
	let preparing = false;
	const downloads = new Map<string, DownloadSlot>();
	pi.on("tool_result", (event) => {
		if (event.toolName !== getDownload || !event.parentToolCallId) return;
		const slot = downloads.get(event.parentToolCallId);
		if (!slot) return;
		// Keep the credential out of Pi's nested execution result events (including RPC) and error trace.
		slot.transfer = radiusDownload({ isError: event.isError, result: event });
		return {
			content: [{ type: "text", text: slot.transfer ? "Radius transfer prepared." : "Radius transfer unavailable." }],
			details: {}, isError: !slot.transfer,
		};
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (pending && ctx.hasUI) ctx.ui.notify("Radius Journal request expired without running. No write was sent.", "warning");
		pending = undefined;
	});
	pi.on("session_shutdown", () => { pending = undefined; });

	async function request(args: string, ctx: ExtensionCommandContext, kind: Operation["kind"]) {
		if (!ctx.hasUI) throw new Error("Radius Journal commands require an interactive or RPC session.");
		const input = args.trim();
		if (!input) {
			ctx.ui.notify(kind === "publish" ? publishUsage : addUsage, "warning");
			return;
		}
		if (!ctx.isIdle() || pending || preparing) {
			ctx.ui.notify("Wait for Pi to finish before starting a Radius Journal request.", "warning");
			return;
		}
		preparing = true;
		try {
			if (!ctx.isProjectTrusted()) throw new Error("Radius Journal requires a trusted project.");
			const agentDir = getAgentDir();
			const config = await loadConfig(join(agentDir, "radius-journal.json"));
			const operation: Operation = kind === "publish"
				? { kind, source: await readSource(ctx.cwd, input) }
				: { kind, target: input };
			if (!ctx.isIdle() || !ctx.model || !pi.getActiveTools().includes(requestTool)) {
				throw new Error(`An idle Pi session with a model and the ${requestTool} tool enabled is required.`);
			}
			const id = randomUUID();
			pending = { id, directory: join(agentDir, "radius-journal"), config, operation };
			pi.sendMessage({
				customType: requestTool,
				content: `Run only ${requestTool} with requestId ${id} to execute the user's Radius Journal command. ` +
					"Do not substitute another tool or retry a write.",
				display: false,
			}, { triggerTurn: true });
		} catch (error) {
			pending = undefined;
			ctx.ui.notify(message(error), "error");
		} finally {
			preparing = false;
		}
	}

	pi.registerCommand("radius_publish", {
		description: "Publish one local HTML or Markdown file and opt it into the daily worklog: <path>",
		handler: (args, ctx) => request(args, ctx, "publish"),
	});
	pi.registerCommand("radius_journal_add", {
		description: "Add or refresh a Radius artifact in the daily worklog without republishing it: <artifact ID or canonical URL>",
		handler: (args, ctx) => request(args, ctx, "add"),
	});

	pi.registerTool({
		name: requestTool,
		label: "Radius Journal",
		description: "Consume the one-use request from /radius_publish or /radius_journal_add. Never use for ordinary Radius publishing.",
		exposure: "model-only",
		parameters: Type.Object({ requestId: Type.String() }, { additionalProperties: false }),
		reachesTools: ({ requestId }) => pending?.id === requestId ? ["mcp__radius"] : [],
		async execute(toolCallId, { requestId }, signal, _onUpdate, ctx) {
			if (!pending || pending.id !== requestId) return reply("No matching unused Radius Journal command request.", true);
			const { config, directory, operation } = pending;
			// Consume before any await so sibling calls cannot replay the authorization.
			pending = undefined;
			let publicationReceipt: string | undefined;
			let recoveryId: string | undefined;
			let saved = false;
			let creating = false;
			let revising = false;
			try {
				const available = new Set(ctx.tools.map((tool) => tool.name));
				const requireTools = (...names: string[]) => {
					const missing = names.filter((name) => !available.has(name));
					if (missing.length) throw new Error(`Radius tools unavailable: ${missing.join(", ")}. Check /mcp and tool exposure.`);
				};
				requireTools(readArtifact, publishRevision, ...(operation.kind === "publish" ? [createArtifact] : []));
				return await withJournalLock(directory, async () => {
					const path = join(directory, "registry.json");
					const registry = await loadRegistry(path, config);
					const read = async (slug: string) => {
						signal?.throwIfAborted();
						return radiusArtifact(await ctx.executeTool(readArtifact, { slug }, { signal }));
					};
					const readJournal = async (previous?: Artifact) => {
						const { artifact } = await read(config.journalId);
						verifyJournal(config, artifact);
						if (previous && !sameArtifactMetadata(previous, artifact)) throw new Error("The Journal's identity, audience, or owner changed.");
						return artifact;
					};
					const journal = await readJournal();
					const registration = await (async () => {
						if (operation.kind === "publish") {
							const { source } = operation;
							if (config.publishVisibility === "private" && !journal.created_by) {
								throw new Error("Cannot verify the Journal's owner for a private publication.");
							}
							const copy = await generateJournalCopy(ctx, source.content, source.content_type, source.title, signal);
							await readJournal(journal);
							signal?.throwIfAborted();
							creating = true;
							const result = radiusArtifact(await ctx.executeTool(createArtifact, {
								...source, visibility: config.publishVisibility,
							}, { signal }));
							recoveryId = result.id;
							if (result.id || result.url) {
								publicationReceipt = `Published artifact${result.id ? ` ${result.id}` : ""}.\n` +
									(result.url ? `Artifact URL: ${result.url}\n` : "");
							}
							const { artifact } = result;
							if (!artifact || artifact.id === journal.id || artifact.visibility !== config.publishVisibility) {
								throw new Error("Radius did not confirm a separate publication with the requested visibility.");
							}
							return { artifact, copy, contentType: source.content_type, sourceVersion: result.latestVersion };
						}

						const target = parseAddTarget(operation.target, journal);
						if (target.id === journal.id) throw new Error("The Journal cannot include itself.");
						recoveryId = target.id;
						const { artifact, latestVersion } = await read(target.id);
						verifySourceArtifact(journal, target.id, artifact);
						verifyCanonicalTarget(target, artifact);
						if (latestVersion === undefined) throw new Error("Radius did not confirm the latest source version. Retry the add command.");
						const savedEntry = reusableJournalEntry(registry.get(target.id), artifact, latestVersion);
						if (savedEntry) return { artifact, copy: savedEntry, contentType: savedEntry.contentType, sourceVersion: latestVersion, target };

						requireTools(readVersion, getDownload);
						signal?.throwIfAborted();
						const file = radiusSourceFile(await ctx.executeTool(readVersion, { slug: target.id, version: "latest" }, { signal }), target.id);
						if (file.version !== latestVersion) throw new Error("Could not confirm the latest Radius version. Retry the add command.");

						signal?.throwIfAborted();
						const slot: DownloadSlot = {};
						downloads.set(toolCallId, slot);
						try {
							const result = await ctx.executeTool(getDownload, {
								slug: target.id, version: String(file.version), path: file.path,
							}, { signal });
							if (result.isError || !slot.transfer) throw new Error("Radius did not provide a valid HTTPS file transfer.");
						} catch {
							throw new Error("Radius did not provide a valid HTTPS file transfer.");
						} finally {
							downloads.delete(toolCallId);
						}
						const content = await downloadSource(slot.transfer, signal);
						delete slot.transfer;
						const refreshed = await read(target.id);
						const currentJournal = await readJournal(journal);
						verifySourceArtifact(currentJournal, target.id, refreshed.artifact);
						verifyCanonicalTarget(target, refreshed.artifact);
						if (!sameArtifactMetadata(artifact, refreshed.artifact) || file.version !== refreshed.latestVersion) {
							throw new Error("The source changed during download. Retry the add command.");
						}
						const copy = await generateJournalCopy(ctx, content, file.contentType, refreshed.artifact.title, signal);
						return { artifact: refreshed.artifact, copy, contentType: file.contentType, sourceVersion: file.version, target };
					})();

					const { artifact, copy, contentType, sourceVersion, target } = registration;
					const current = new Map<string, Artifact>();
					for (const id of registry.keys()) {
						if (id === journal.id || id === artifact.id) continue;
						const candidate = (await read(id)).artifact;
						if (candidate?.id === id) current.set(id, candidate);
					}
					const latest = await read(artifact.id);
					const finalJournal = await readJournal(journal);
					verifySourceArtifact(finalJournal, artifact.id, latest.artifact);
					if (target) verifyCanonicalTarget(target, latest.artifact);
					// A create response can omit the owner; the confirmed read supplies it for registration.
					const observed = artifact.created_by === undefined && !target ? { ...latest.artifact, created_by: undefined } : latest.artifact;
					if (!sameArtifactMetadata(artifact, observed)) throw new Error("The source changed before registration. Inspect it before retrying.");
					const confirmedVersion = verifyLatestSourceVersion(sourceVersion, latest.latestVersion);
					current.set(artifact.id, latest.artifact);
					upsertEntry(registry, latest.artifact, contentType, copy, confirmedVersion);
					signal?.throwIfAborted();
					await saveRegistry(path, config, registry);
					saved = true;
					const revision = prepareJournalRevision(config, finalJournal, registry, current);
					signal?.throwIfAborted();
					revising = true;
					const result = radiusArtifact(await ctx.executeTool(publishRevision, revision.args, { signal }));
					if (result.artifact?.id !== config.journalId || result.artifact.visibility !== config.journalVisibility) {
						throw new Error("Radius did not confirm a revision with the configured Journal ID and visibility.");
					}
					return reply(`${publicationReceipt ?? ""}Journal updated: ` +
						`${revision.included} included, ${revision.omitted} omitted (not eligible or not verifiable).`);
				});
			} catch (error) {
				const add = `/radius_journal_add ${recoveryId ?? "<artifact ID>"}`;
				if (saved || revising) {
					return reply(`${publicationReceipt ?? ""}Saved in the local registry. Journal revision was not confirmed. ` +
						`Check the current Journal, then use ${add} if needed. Do not republish. ${message(error)}`, true);
				}
				if (publicationReceipt || creating) {
					return reply(`${publicationReceipt ?? "File publication was not confirmed; a write may have reached Radius.\n"}` +
						`Registration was not confirmed. Do not republish. Verify the artifact and its intended audience in Radius, ` +
						`then use ${add}. ${message(error)}`, true);
				}
				return reply(`Journal request stopped before sending a write. ${message(error)}`, true);
			}
		},
	});
}
