import { dataScriptId, sortEntries, type Entry, type JournalData } from "./journal.ts";
import { safeUrl } from "./provider.ts";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as const;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => entities[char as keyof typeof entities]);
const count = (size: number, one = "entry", many = "entries") => `${size} ${size === 1 ? one : many}`;
const dayMs = 86_400_000;
/** Services can expire every page after a fixed time, so a deadline is worth attention only when it is close. */
const expiryNoticeDays = 14;
const dateLabel = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const expiryLabel = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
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

function entryExpiry(expiresAt: string | undefined, now: number) {
	if (!expiresAt) return "";
	const date = new Date(expiresAt);
	const remaining = date.getTime() - now;
	const expired = remaining <= 0;
	return `<time class="entry-expiry${expired ? " expired" : ""}" datetime="${date.toISOString()}"${
		remaining > expiryNoticeDays * dayMs ? " hidden" : ""}>${expired ? "Expired" : "Expires"} ${expiryLabel.format(date)} (UTC)</time>`;
}

export function renderPage(journal: JournalData, now = Date.now()): string {
	const entries = sortEntries(journal.entries.filter((entry) => safeUrl(entry.url)));
	const days = new Map<string, Entry[]>();
	for (const entry of entries) {
		if (!days.has(entry.date)) days.set(entry.date, []);
		days.get(entry.date)!.push(entry);
	}
	const sections = [...days].map(([day, dayEntries]) => {
		const date = new Date(day);
		const label = dateLabel.formatToParts(date)
			.map(({ type, value }) => type === "day" ? ordinalDay(Number(value)) : value).join("");
		const rows = dayEntries.map((entry) => `
				<li class="entry">
					<a class="entry-link" href="${escapeHtml(entry.url)}" ${newTab}>
						<div class="entry-heading">
							<h3>${escapeHtml(entry.title)}</h3>${entryExpiry(entry.expiresAt, now)}
						</div>
						<p class="summary">${escapeHtml(entry.summary)}</p>
					</a>
				</li>`).join("");
		return `<section class="day">
			<div class="day-heading">
				<h2><time datetime="${escapeHtml(day)}">${escapeHtml(label)}</time></h2>
				<p class="day-meta">${weekday.format(date)} · ${date.getUTCFullYear()}</p>
			</div>
			<ul class="entries" role="list">${rows}
			</ul>
		</section>`;
	}).join("\n");
	const total = count(entries.length) + (days.size ? ` on ${count(days.size, "day", "days")}` : "");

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
	--bg: #F9F9F7;
	--text-primary: #1C1C1C;
	--text-summary: #4A4A4A;
	--text-muted: #66686B;
	--accent: #3F6B4E;
	--level-0: #ECECEA;
	--level-1: #DAE5DC;
	--level-2: #BBD0C0;
	--level-3: #92B29A;
	--level-4: #688E74;
	--worklog-font: Avenir, Montserrat, Corbel, 'URW Gothic', source-sans-pro, "Noto Sans TC", sans-serif;
	--worklog-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;
}
*, *::before, *::after { box-sizing: border-box; }
body {
	margin: 0; padding: 56px 48px 64px; background: var(--bg); color: var(--text-primary); font-family: var(--worklog-font);
	-webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
}
.column { max-width: 880px; margin: 0 auto; display: flex; flex-direction: column; gap: 64px; }
h1, h2, h3, p, ul { margin: 0; padding: 0; }
a { color: inherit; text-decoration: none; }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 2px; }
.top, .day { display: grid; grid-template-columns: 200px minmax(0, 1fr); column-gap: 40px; }
.top { grid-template-areas: "wall header" "wall total"; min-height: 95px; }
.header { grid-area: header; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px 16px; align-self: start; }
h1 { font-size: 16px; font-weight: 600; line-height: 22px; letter-spacing: -0.015em; }
#total, .day-meta, .entry-expiry, kbd, #tip { font: 12px/18px var(--worklog-mono); color: var(--text-muted); }
#total { grid-area: total; align-self: end; }
.wall-area { grid-area: wall; position: relative; }
#wall { width: 193px; height: 95px; }
#wall svg { display: block; overflow: visible; }
.level-0 { fill: var(--level-0); }
.level-1 { fill: var(--level-1); }
.level-2 { fill: var(--level-2); }
.level-3 { fill: var(--level-3); }
.level-4 { fill: var(--level-4); }
rect:not(.level-0) { cursor: pointer; }
#tip {
	position: absolute; top: 103px; z-index: 1; padding: 4px 10px; border-radius: 6px; background: var(--text-primary); color: var(--bg);
	white-space: nowrap; pointer-events: none;
}
.search-box { position: relative; display: flex; align-items: center; gap: 8px; cursor: text; }
.search-box svg { flex: none; color: var(--text-muted); }
.search-box::after { content: ""; position: absolute; inset: auto 0 -7px; height: 1px; background: var(--accent); opacity: 0; }
.search-box:focus-within::after, .search-box:has(input:not(:placeholder-shown))::after { opacity: 1; }
.search-box:focus-within svg { color: var(--accent); }
input {
	width: 34px; padding: 0; border: 0; border-radius: 0; outline: 0; background: transparent; color: var(--text-primary);
	font: 13px/18px var(--worklog-font); appearance: none; transition: width 140ms ease;
}
input:focus, input:not(:placeholder-shown) { width: 210px; }
input::placeholder { color: var(--text-muted); opacity: 1; }
input::-webkit-search-cancel-button { display: none; }
main { display: flex; flex-direction: column; gap: 56px; }
.day { scroll-margin-top: 32px; }
.day-heading { display: flex; flex-direction: column; gap: 4px; }
h2 { font-size: 24px; font-weight: 600; line-height: 30px; letter-spacing: -0.02em; }
.day:first-child h2 { color: var(--accent); }
.entries { list-style: none; display: flex; flex-direction: column; gap: 24px; padding-top: 3px; }
.entry-link { display: flex; flex-direction: column; gap: 4px; }
.entry-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 10px; }
h3 { font-size: 16px; font-weight: 600; line-height: 24px; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.summary { font-size: 14px; line-height: 22px; color: var(--text-summary); overflow-wrap: anywhere; }
.entry-expiry { color: var(--accent); }
.entry-expiry.expired, .entry-heading:has(.expired) h3 { color: var(--text-muted); }
#empty { color: var(--text-muted); font-size: 14px; line-height: 22px; }
@media (hover: hover) {
	.author:hover, .entry-link:hover h3 { color: var(--accent); text-decoration: underline 1px; text-underline-offset: 4px; }
	rect:hover { stroke: var(--text-primary); stroke-width: 1.5px; }
}
@media (hover: none) {
	#wall { pointer-events: none; }
}
@media (prefers-reduced-motion: no-preference) {
	html { scroll-behavior: smooth; }
}
@media (prefers-reduced-motion: reduce) {
	input { transition: none; }
}
[hidden] { display: none !important; }
@media (max-width: 760px) {
	body { padding: 28px 20px 40px; }
	.column, main { gap: 44px; }
	.top { grid-template-columns: auto minmax(0, 1fr); grid-template-areas: "header header" "wall total"; gap: 28px 24px; min-height: 0; }
	#total { justify-self: end; max-width: 14ch; text-align: right; text-wrap: balance; }
	kbd { display: none; }
	input:focus, input:not(:placeholder-shown) { width: 120px; }
	.day { display: flex; flex-direction: column; gap: 18px; }
	.day-heading { flex-direction: row; align-items: baseline; gap: 10px; }
	h2 { font-size: 22px; line-height: 28px; }
	.entries { gap: 22px; padding-top: 0; }
}
</style>
</head>
<body>
<div class="column">
	<header class="top">
		<div class="wall-area">
			<div id="wall" hidden></div>
			<div id="tip" hidden></div>
		</div>
		<div class="header">
			<h1>${renderTitle(journal)}</h1>
			<div class="search" role="search" hidden>
				<label class="search-box">
					<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.8"/><path d="M10.9 10.9 14 14" stroke-linecap="round"/></svg>
					<input type="search" id="search" placeholder="Filter" aria-label="Filter worklog" autocomplete="off" aria-keyshortcuts="/ Escape">
					<kbd aria-hidden="true">/</kbd>
				</label>
			</div>
		</div>
		<p id="total" aria-live="polite">${total}</p>
	</header>
	<main>
${sections}
		<p id="empty"${entries.length ? " hidden" : ""}>No entries yet.</p>
	</main>
</div>
<script id="${dataScriptId}" type="application/json">
${embedJson({ ...journal, entries })}
</script>
<script>
const dayMs = ${dayMs};
const expiries = [...document.querySelectorAll('.entry-expiry')]
	.map(expiry => ({ expiry, deadline: Date.parse(expiry.dateTime) }));
if (expiries.length) {
	const updateExpiries = () => {
		const now = Date.now();
		for (const { expiry, deadline } of expiries) {
			const remaining = deadline - now;
			expiry.hidden = remaining > ${expiryNoticeDays} * dayMs;
			expiry.className = remaining > 0 ? 'entry-expiry' : 'entry-expiry expired';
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
	const { textContent, dateTime } = day.querySelector('time');
	return {
		day, dateTime,
		entries: [...day.querySelectorAll('.entry')].map(entry => ({
			entry, text: [textContent + ', ' + dateTime.slice(0, 4), dateTime, entry.querySelector('h3').textContent,
				entry.querySelector('.summary').textContent].join(' ').toLowerCase(),
		})),
	};
});
const size = days.reduce((sum, day) => sum + day.entries.length, 0);
const count = (size, one = 'entry', many = 'entries') => size + ' ' + (size === 1 ? one : many);

function applyFilter() {
	const query = search.value.trim().toLowerCase();
	let visible = 0;
	let visibleDays = 0;
	for (const { day, entries } of days) {
		let matches = 0;
		for (const { entry, text } of entries) {
			entry.hidden = !text.includes(query);
			if (!entry.hidden) matches++;
		}
		day.hidden = matches === 0;
		visible += matches;
		if (matches) visibleDays++;
	}
	total.textContent = (query ? visible + ' / ' : '') + count(size) + (size ? ' on ' + count(visibleDays, 'day', 'days') : '');
	keycap.textContent = query ? 'Esc' : '/';
	empty.hidden = visible > 0;
	empty.textContent = query ? 'No matching entries. Press Esc to clear the filter.' : 'No entries yet.';
}
function clearFilter() {
	search.value = '';
	applyFilter();
}
searchRegion.hidden = false;
search.addEventListener('input', applyFilter);
document.addEventListener('keydown', event => {
	if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
	if (event.key === 'Escape' && (document.activeElement === search || search.value)) {
		event.preventDefault();
		clearFilter();
		search.blur();
	} else if (event.key === '/' &&
		!event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
		event.preventDefault();
		search.focus();
		search.select();
	}
});

// The wall is drawn here rather than when the page is published, so that it always ends on the reader's current day.
const wall = document.getElementById('wall');
const tip = document.getElementById('tip');
const daysByDate = new Map(days.map(day => [day.dateTime, day]));
const weeks = 14;
const cellStep = 14;
const now = new Date(Date.now());
const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
const firstDay = today - (new Date(today).getUTCDay() + (weeks - 1) * 7) * dayMs;
let cells = '';
for (let index = 0; firstDay + index * dayMs <= today; index++) {
	const date = new Date(firstDay + index * dayMs).toISOString().slice(0, 10);
	const level = Math.min(4, daysByDate.get(date)?.entries.length ?? 0);
	cells += '<rect class="level-' + level + '" data-date="' + date + '" x="' + Math.floor(index / 7) * cellStep +
		'" y="' + index % 7 * cellStep + '" width="11" height="11" rx="2"/>';
}
wall.innerHTML = '<svg role="img" aria-label="Entries per day over the last ' + weeks + ' weeks" width="193" height="95">' + cells + '</svg>';
wall.hidden = false;
wall.addEventListener('pointerover', event => {
	const { date } = event.target.dataset;
	tip.hidden = !date;
	if (!date) return;
	tip.textContent = new Date(date).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }) +
		' · ' + count(daysByDate.get(date)?.entries.length ?? 0);
	tip.style.left = event.target.getAttribute('x') + 'px';
});
wall.addEventListener('pointerleave', () => { tip.hidden = true; });
wall.addEventListener('click', event => {
	const target = daysByDate.get(event.target.dataset.date);
	if (!target) return;
	if (target.day.hidden) clearFilter();
	target.day.scrollIntoView();
});
</script>
</body>
</html>\n`;
}
