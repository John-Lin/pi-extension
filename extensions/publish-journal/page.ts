import { dataScriptId, sortEntries, type Entry, type JournalData } from "./journal.ts";
import { safeUrl } from "./provider.ts";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as const;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char as keyof typeof entities]);
const count = (size: number, one = "entry", many = "entries") => `${size} ${size === 1 ? one : many}`;
const dateLabel = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" });

function ordinalDay(day: number): string {
	const suffix = day >= 11 && day <= 13 ? "th" : (["th", "st", "nd", "rd"][day % 10] ?? "th");
	return `${day}${suffix}`;
}

/** JSON escapes keep the data readable by JSON.parse without letting it close or alter its script element. */
function embedJson(data: JournalData) {
	return JSON.stringify(data, null, 2).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const newTab = 'target="_blank" rel="noopener noreferrer"';

function renderTitle({ title, authorName, authorUrl }: JournalData) {
	if (!authorName || !safeUrl(authorUrl) || !title.startsWith(authorName)) return escapeHtml(title);
	return `<a class="author" href="${escapeHtml(authorUrl)}" ${newTab}>${escapeHtml(authorName)}</a>` +
		escapeHtml(title.slice(authorName.length));
}

function entryExpiryBadge(expiresAt: string | undefined, now: number) {
	if (!expiresAt) return "";
	const date = new Date(expiresAt);
	const label = `${date.getTime() <= now ? "Expired" : "Expires"} ${dateLabel.format(date)} (UTC)`;
	return `<time class="entry-expiry" datetime="${date.toISOString()}" title="${label}">${label}</time>`;
}

export function renderPage(journal: JournalData, now = Date.now()): string {
	const entries = sortEntries(journal.entries.filter((entry) => safeUrl(entry.url)));
	const days = new Map<string, Entry[]>();
	for (const entry of entries) {
		if (!days.has(entry.date)) days.set(entry.date, []);
		days.get(entry.date)!.push(entry);
	}
	const sections = [...days].map(([day, dayEntries], index) => {
		const latest = index === 0;
		const date = new Date(day);
		const label = dateLabel.formatToParts(date)
			.map(({ type, value }) => type === "day" ? ordinalDay(Number(value)) : value).join("");
		const rows = dayEntries.map((entry) => `
				<li class="entry">
					<a class="entry-link" href="${escapeHtml(entry.url)}" ${newTab}>
						<span class="rail-lane" aria-hidden="true">
							<span class="bullet-ring"><span class="bullet-dot"></span></span>
							<span class="guide-line"></span>
						</span>
						<div class="entry-body">
							<div class="entry-title-row">
								<div class="entry-heading">
									<h3>${escapeHtml(entry.title)}</h3>${entryExpiryBadge(entry.expiresAt, now)}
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
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(journal.title)}</title>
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
	--bullet-ring-past: #EBE7DD;
	--bullet-dot-past: #6B746E;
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
.author { color: inherit; text-decoration: underline #C4D6CC 1.5px; text-underline-offset: 3px; }
.author:hover { color: var(--accent); text-decoration-color: var(--accent); }
#total, .day-meta, footer { font: 12px/18px var(--worklog-mono); color: var(--text-muted); }
#total { padding-left: 4px; white-space: nowrap; }
.search { width: 256px; max-width: 100%; }
.search-box {
	display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 34px;
	padding: 0 10px 0 11px; border: 1px solid var(--search-border); border-radius: 8px; background: var(--search-bg);
	transition: border-color 140ms ease, background-color 140ms ease;
}
.search-box:focus-within { border-color: var(--accent); background: #F4F1E9; }
.search-box:has(:focus-visible), .entry-link:focus-visible, .author:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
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
.day ~ .day .bullet-ring { background: var(--bullet-ring-past); }
.day ~ .day .bullet-dot { background: var(--bullet-dot-past); }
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
footer {
	display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px;
	padding-top: 16px; border-top: 1px solid var(--footer-border);
}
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
				<h1>${renderTitle(journal)}</h1><span id="total" aria-live="polite">· ${count(entries.length)}</span>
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
			<p id="empty"${entries.length ? " hidden" : ""}>No entries yet.</p>
		</main>
	</div>
	<footer>
		<span>Daily worklog</span>
		<span>Newest first · ${count(days.size, "day", "days")}</span>
	</footer>
</div>
<script id="${dataScriptId}" type="application/json">
${embedJson({ ...journal, entries })}
</script>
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
		day, dateCount: day.querySelector('.day-count'),
		entries: [...day.querySelectorAll('.entry')].map(entry => ({
			entry, text: [date.textContent, date.dateTime, entry.querySelector('h3').textContent,
				entry.querySelector('.entry-summary-text').textContent].join(' ').toLowerCase(),
		})),
	};
});
const size = days.reduce((sum, day) => sum + day.entries.length, 0);
const count = size => size + (size === 1 ? ' entry' : ' entries');

function applyFilter() {
	const query = search.value.trim().toLowerCase();
	let visible = 0;
	for (const { day, dateCount, entries } of days) {
		let matches = 0;
		for (const { entry, text } of entries) {
			entry.hidden = !text.includes(query);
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
