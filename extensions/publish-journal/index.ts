import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	buildEntry, checkCopyText, checkSupportedVisibility, errorMessage, ineligibleReason, isCalendarDate, loadConfig, maxSummary,
	maxTitle, parseJournalData, refreshEntries, selectJournal, sortEntries, takeEntry, withLock,
	type Copy, type Entry, type JournalConfig, type JournalData,
} from "./journal.ts";
import { renderPage } from "./page.ts";
import {
	checkPage, discoverProviders, readPage, type JournalProvider, type PageState, type ProviderCall, type PublishedPage,
} from "./provider.ts";
import registerRadius from "./radius.ts";

type OpenJournal = { page: PageState; data: JournalData };

const titleParameter = Type.String({ description: `Specific, standalone journal title, single line, 1-${maxTitle} characters` });
const summaryDescription = `One sentence on what the reader will find, single line, 1-${maxSummary} characters`;
const providerParameter = Type.Optional(Type.String({ description: "Hosting service from the journal config. Omit for the default." }));
const dateParameter = Type.Optional(Type.String({
	description: "YYYY-MM-DD to list the page under. Set only when the user asks for a specific date.",
}));

function checkDate(date: string | undefined) {
	if (date !== undefined && !isCalendarDate(date)) throw new Error("date must be a real calendar date in YYYY-MM-DD format.");
}

async function checkFile(path: string, provider: JournalProvider) {
	if (!provider.fileExtensions.includes(extname(path).toLowerCase())) {
		throw new Error(`${provider.name} can publish only these files: ${provider.fileExtensions.join(", ")}.`);
	}
	if (!(await stat(path)).isFile()) throw new Error(`${path} is not a regular file.`);
}

async function openJournal(provider: JournalProvider, config: JournalConfig, call: ProviderCall): Promise<OpenJournal> {
	const { page, html } = await provider.readJournal(config.journalId, call);
	checkPage(page, config.journalId);
	if (page.visibility !== config.journalVisibility) {
		throw new Error(`The journal has ${page.visibility} visibility, but the config expects ${config.journalVisibility}. It was not changed.`);
	}
	return { page, data: parseJournalData(html) };
}

async function saveJournal(provider: JournalProvider, journal: OpenJournal, entries: Entry[], changeSummary: string, call: ProviderCall) {
	call.signal?.throwIfAborted();
	const html = renderPage({ ...journal.data, entries: sortEntries(entries) });
	try {
		await provider.replaceJournal({ base: journal.page, html, changeSummary }, call);
	} catch (error) {
		throw new Error(`The journal update was not confirmed. Check the journal before trying again. ${errorMessage(error)}`);
	}
}

function journalLines(journal: OpenJournal, entry: Entry, removed: readonly Entry[]) {
	return [
		`Journal: listed under ${entry.date} at ${journal.page.url}`,
		...(removed.length ? [`Removed from the journal because they are missing or no longer eligible: ${
			removed.map(({ title }) => JSON.stringify(title)).join(", ")}`] : []),
	];
}

function reply(lines: string[], details: Record<string, unknown>) {
	return { content: [{ type: "text" as const, text: lines.join("\n") }], details };
}

export default function (pi: ExtensionAPI) {
	registerRadius(pi);

	const select = (name?: string) =>
		selectJournal(loadConfig(join(getAgentDir(), "publish-journal.json")), name, discoverProviders(pi.events));
	const lockDirectory = () => join(getAgentDir(), "publish-journal");
	const reachesTools = ({ provider }: Record<string, unknown>) => {
		try {
			return [select(provider as string | undefined).provider.toolNamespace];
		} catch {
			// The call itself reports what is wrong with the config or provider.
			return [];
		}
	};

	pi.registerTool({
		name: "journal_publish",
		label: "Journal Publish",
		description: "Publish a local file as a new page on a hosting service and list it in the user's journal page.",
		promptSnippet: "Publish a local file as a page and list it in the user's journal",
		promptGuidelines: [
			"Use journal_publish only when the user asks to publish a page, and prefer it over the hosting service's own publishing tools.",
			"Write the title and summary for journal_publish and journal_add yourself, in the page's language and from its actual content.",
			"When journal_publish reports an error after the upload, never publish the file again. Follow the error's instructions.",
		],
		parameters: Type.Object({
			file_path: Type.String({ description: "Local file to publish, absolute or relative to the working directory" }),
			title: titleParameter,
			summary: Type.Optional(Type.String({ description: `${summaryDescription}. Required unless add_to_journal is false.` })),
			visibility: Type.Optional(Type.Union([Type.Literal("private"), Type.Literal("organization"), Type.Literal("public")], {
				description: "Who can read the page. Omit to use the configured default; set only when the user asks for it.",
			})),
			provider: providerParameter,
			add_to_journal: Type.Optional(Type.Boolean({ description: "Whether to list the page in the journal (default: true)" })),
			date: dateParameter,
		}, { additionalProperties: false }),
		executionMode: "sequential",
		reachesTools,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const { title, summary, add_to_journal: list = true, date } = params;
			checkCopyText("title", title, maxTitle);
			if (summary !== undefined || list) checkCopyText("summary", summary ?? "", maxSummary);
			checkDate(date);
			const { provider, journal: config } = select(params.provider);
			const visibility = params.visibility ?? config.publishVisibility;
			checkSupportedVisibility(provider, visibility);
			const path = resolve(ctx.cwd, params.file_path);
			await checkFile(path, provider);

			const call: ProviderCall = { ctx, signal, toolCallId };
			const upload: { sent: boolean; page?: PublishedPage } = { sent: false };
			const publish = async () => {
				signal?.throwIfAborted();
				upload.sent = true;
				upload.page = await provider.publishPage({ path, title, visibility }, call);
				const page = await readPage(provider, upload.page.id, call);
				if (!page) throw new Error("The service reports that the page does not exist.");
				if (page.visibility !== visibility) {
					throw new Error(`Its visibility is ${page.visibility} instead of the requested ${visibility}. Tell the user.`);
				}
				return page;
			};
			const publishedLines = (page: PageState) => [
				`Published ${JSON.stringify(title)} with ${page.visibility} visibility.`, `Page ID: ${page.id}`, `URL: ${page.url}`,
			];

			try {
				if (!list) {
					const page = await publish();
					return reply([...publishedLines(page), "Journal: not updated, as requested."], { page });
				}
				return await withLock(lockDirectory(), provider.name, async () => {
					// Everything that can fail without the new page is checked first, so that it does not leave an unlisted page.
					const journal = await openJournal(provider, config, call);
					const reason = ineligibleReason(journal.page, { visibility, owner: journal.page.owner });
					if (reason) throw new Error(`Nothing was published. ${reason}`);
					const { kept, removed } = await refreshEntries(journal.data.entries, journal.page, provider, call);

					const page = await publish();
					const changed = ineligibleReason(journal.page, page);
					if (changed) throw new Error(changed);
					const entry = buildEntry(undefined, page, { title, summary: summary! }, date);
					await saveJournal(provider, journal, [entry, ...kept], `Add ${title}`, call);
					return reply([...publishedLines(page), ...journalLines(journal, entry, removed)],
						{ page, entry, journalUrl: journal.page.url, removed });
				});
			} catch (error) {
				if (upload.page) {
					throw new Error(`Published page ${upload.page.id} at ${upload.page.url}, but a later step failed. Do not publish it again. ` +
						`${list ? `Fix the problem, then list it with journal_add and page "${upload.page.id}". ` : ""}${errorMessage(error)}`);
				}
				if (upload.sent) {
					throw new Error("The upload was not confirmed, but the write may have reached the service. Check the service before " +
						`publishing again; if the page exists, list it with journal_add. ${errorMessage(error)}`);
				}
				throw error;
			}
		},
	});

	pi.registerTool({
		name: "journal_add",
		label: "Journal Add",
		description: "List an already published page in the user's journal page, or refresh its entry after the page was revised. " +
			"Does not publish or change the page itself.",
		promptSnippet: "List or refresh an already published page in the user's journal",
		promptGuidelines: [
			"Use journal_add when the user asks to list an existing page in the journal or to refresh its entry after a revision.",
		],
		parameters: Type.Object({
			page: Type.String({ description: "Page ID or canonical page URL" }),
			title: titleParameter,
			summary: Type.String({ description: summaryDescription }),
			provider: providerParameter,
			date: dateParameter,
		}, { additionalProperties: false }),
		executionMode: "sequential",
		reachesTools,
		async execute(toolCallId, { page: target, title, summary, provider: name, date }, signal, _onUpdate, ctx) {
			const copy: Copy = { title, summary };
			checkCopyText("title", title, maxTitle);
			checkCopyText("summary", summary, maxSummary);
			checkDate(date);
			const { provider, journal: config } = select(name);
			const call: ProviderCall = { ctx, signal, toolCallId };
			return withLock(lockDirectory(), provider.name, async () => {
				const journal = await openJournal(provider, config, call);
				const id = provider.parsePageId(target, journal.page);
				const page = await readPage(provider, id, call);
				if (!page) throw new Error(`Page ${id} does not exist. The journal was not changed.`);
				const reason = ineligibleReason(journal.page, page);
				if (reason) throw new Error(`${reason} The journal was not changed.`);
				const { previous, others } = takeEntry(journal.data.entries, id, journal.page, provider);
				const { kept, removed } = await refreshEntries(others, journal.page, provider, call);
				const entry = buildEntry(previous, page, copy, date);
				await saveJournal(provider, journal, [entry, ...kept], `${previous ? "Refresh" : "Add"} ${title}`, call);
				return reply([
					`${previous ? "Refreshed" : "Added"} ${JSON.stringify(title)}: ${page.url}`, ...journalLines(journal, entry, removed),
				], { page, entry, journalUrl: journal.page.url, removed });
			});
		},
	});
}
