import type { EventBus, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const discoverChannel = "publish-journal:discover";
const audience = { private: 0, organization: 1, public: 2 } as const;
export type Visibility = keyof typeof audience;

export type ProviderCall = { ctx: ExtensionToolContext; signal?: AbortSignal; toolCallId: string };

export type PageState = {
	id: string;
	url: string;
	visibility: Visibility;
	owner?: string;
	createdAt: string;
	/** Only when strictly later than createdAt. */
	updatedAt?: string;
	expiresAt?: string;
	/** Increases with each revision. */
	version?: number;
};

export type JournalDocument = { page: PageState; html: string };
export type PublishedPage = { id: string; url: string };

export type JournalProvider = {
	apiVersion: 1;
	name: string;
	toolNamespace: string;
	fileExtensions: readonly string[];
	visibilities: readonly Visibility[];
	/** Accepts a page ID or a canonical page URL. Throws on anything else. */
	parsePageId(target: string, journal: PageState): string;
	/** Undefined only when the service positively confirms that the page does not exist. */
	readPage(id: string, call: ProviderCall): Promise<PageState | undefined>;
	/** The page state and HTML of the same version. */
	readJournal(id: string, call: ProviderCall): Promise<JournalDocument>;
	/** Returns as soon as the service confirms the upload. Never retries a write. */
	publishPage(input: { path: string; title: string; visibility: Visibility }, call: ProviderCall): Promise<PublishedPage>;
	/** Refuses, without writing, when the journal no longer matches the state that readJournal returned. */
	replaceJournal(input: { base: PageState; html: string; changeSummary: string }, call: ProviderCall): Promise<void>;
};

type DiscoverEvent = { register(provider: JournalProvider): void };

export function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

export function isVisibility(value: unknown): value is Visibility {
	return typeof value === "string" && Object.hasOwn(audience, value);
}

export function isNarrower(visibility: Visibility, than: Visibility) {
	return audience[visibility] < audience[than];
}

export function isProviderName(value: unknown): value is string {
	return typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value);
}

export function isId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !/[\s/?#\\\x00-\x1f\x7f]/.test(value);
}

export function safeUrl(value: unknown): value is string {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return false;
	try {
		const url = new URL(value);
		return !url.username && !url.password;
	} catch {
		return false;
	}
}

export function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value));
}

export function isVersion(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function registerProvider(events: EventBus, provider: JournalProvider) {
	events.on(discoverChannel, (event) => (event as DiscoverEvent).register(provider));
}

export function discoverProviders(events: EventBus): Map<string, JournalProvider> {
	const providers = new Map<string, JournalProvider>();
	events.emit(discoverChannel, {
		register: (provider) => { providers.set(provider.name, provider); },
	} satisfies DiscoverEvent);
	return providers;
}

export function isCompatibleProvider(provider: JournalProvider) {
	const methods = ["parsePageId", "readPage", "readJournal", "publishPage", "replaceJournal"] as const;
	return provider.apiVersion === 1 && isProviderName(provider.name) &&
		typeof provider.toolNamespace === "string" && provider.toolNamespace.length > 0 &&
		Array.isArray(provider.fileExtensions) && provider.fileExtensions.every((item) => /^\.[a-z0-9]+$/.test(item)) &&
		Array.isArray(provider.visibilities) && provider.visibilities.every(isVisibility) &&
		methods.every((method) => typeof provider[method] === "function");
}

export function checkPage(page: PageState, id: string): PageState {
	const { url, visibility, owner, createdAt, updatedAt, expiresAt, version } = page;
	if (page.id !== id || !safeUrl(url) || !isVisibility(visibility) || !isTimestamp(createdAt) ||
		(owner !== undefined && (typeof owner !== "string" || !owner)) ||
		(updatedAt !== undefined && (!isTimestamp(updatedAt) || Date.parse(updatedAt) <= Date.parse(createdAt))) ||
		(expiresAt !== undefined && !isTimestamp(expiresAt)) || (version !== undefined && !isVersion(version))) {
		throw new Error(`The provider returned invalid page metadata for ${id}.`);
	}
	return page;
}

export async function readPage(provider: JournalProvider, id: string, call: ProviderCall): Promise<PageState | undefined> {
	const page = await provider.readPage(id, call);
	return page && checkPage(page, id);
}
