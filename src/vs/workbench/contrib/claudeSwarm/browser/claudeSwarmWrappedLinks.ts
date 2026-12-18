/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';

/**
 * Cmd+click a path or a URL in an agent's terminal — including the ones VS Code gives up on.
 * Hold Option as well (Cmd+Option+click) to show the file in Finder rather than open it.
 *
 * Claude Code lays its TUI out to the terminal width and ends every visual row with a real
 * newline. xterm therefore does not mark those rows as wrapped. A break can either hide one real
 * space or split a word, so resolving a path means reconstructing the breaks around the click.
 * Filesystem checks at directory separators discard impossible reconstructions before they grow.
 */

/** Row decoration Claude Code prints before content. List markers stay in the content. */
const ROW_PREFIX = /^[\s│┃|╎┆>❯⏺●○⎿└├┌─]*/;
/** Trailing punctuation that ends a sentence rather than a name. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"`…]+$/;
/** Opening wrappers Claude Code prints before a path — "(…)", quotes, brackets. Never part of a name. */
const LEADING_PUNCTUATION = /^[([{<'"`]+/;
/** Characters that can sit inside an unspaced path token. */
const PATH_CHAR = /[A-Za-z0-9._~/-]/;
/** A web address. URLs never contain literal spaces, so this one match is the whole link. */
const URL_PATTERN = /\b(?:https?|file):\/\/[^\s'"`<>|(){}[\]]+/g;
/** Bidi controls a terminal puts around Arabic runs. They are never part of a name. */
const BIDI_MARKS = /[‎‏؜‪-‮⁦-⁩]/g;
/** A numbered or bulleted list item. A bare marker can instead be a wrapped filename fragment. */
const ITEM_START = /^(?:\d{1,3}[.)]|[-*+•‣◦])\s/;
/** How far around the click one wrapped line is followed. Long output with no blank lines would
 *  otherwise spend the whole filesystem budget on rows nowhere near the click. */
const ROWS_ABOVE = 30;
const ROWS_BELOW = 25;
/** The filesystem budget for one click, including directory-prefix checks. */
const MAX_EXISTS = 1000;

export function stripBidiMarks(text: string): string {
	return text.replace(BIDI_MARKS, '');
}

/** The URL under `offset`, if the click landed on one. */
export function urlAt(text: string, offset: number): string | undefined {
	const at = Math.max(0, Math.min(offset, text.length));
	const clean = stripBidiMarks(text);
	const cleanAt = stripBidiMarks(text.slice(0, at)).length;
	URL_PATTERN.lastIndex = 0;
	for (let match = URL_PATTERN.exec(clean); match; match = URL_PATTERN.exec(clean)) {
		const start = match.index;
		const end = start + match[0].length;
		if (cleanAt >= start && cleanAt < end) {
			return match[0].replace(TRAILING_PUNCTUATION, '');
		}
	}
	return undefined;
}

/**
 * The "/abs/path" where an absolute path is glued onto the characters before it — wrapped prose
 * ("scratchpad(/abs/path)"), an arrow or label ("see→/abs/path"), any non-path character.
 */
function absoluteTailOf(text: string): string | undefined {
	for (let i = 1; i < text.length; i++) {
		if (text[i] === '/' && !PATH_CHAR.test(text[i - 1])) {
			return text.slice(i);
		}
	}
	return undefined;
}

/**
 * The paths that could be under the click, longest first. This single-row helper is also used to
 * decide whether VS Code already owns a complete, unspaced link. Wrapped paths are resolved by the
 * filesystem-guided search below rather than by multiplying all of their possible row joins.
 */
export function pathCandidatesAt(text: string, offset: number): string[] {
	const at = Math.max(0, Math.min(offset, text.length));
	const clean = stripBidiMarks(text);
	const cleanAt = stripBidiMarks(text.slice(0, at)).length;

	// Walk back from the clicked word until a word contains a separator. Later words can be part of
	// the same filename, so every ending is offered and the caller lets the disk choose.
	let start = clean.lastIndexOf(' ', Math.max(0, cleanAt - 1)) + 1;
	while (start > 0) {
		const nextSpace = clean.indexOf(' ', start);
		const word = clean.slice(start, nextSpace < 0 ? clean.length : nextSpace);
		if (word.includes('/')) {
			break;
		}
		const previous = clean.lastIndexOf(' ', start - 2);
		if (previous < 0) {
			start = 0;
			break;
		}
		start = previous + 1;
	}
	const tail = clean.slice(start).replace(/\s+$/, '');
	if (!tail.includes('/')) {
		return [];
	}

	const candidates: string[] = [];
	const push = (value: string) => {
		const trimmed = value.replace(TRAILING_PUNCTUATION, '').trim();
		if (trimmed.includes('/') && !candidates.includes(trimmed)) {
			candidates.push(trimmed);
		}
	};
	const add = (candidate: string) => {
		const base = candidate.replace(TRAILING_PUNCTUATION, '').trim();
		if (start + base.length < cleanAt) {
			return;
		}
		const abs = absoluteTailOf(base);
		if (abs) {
			push(abs);
		}
		push(base.replace(LEADING_PUNCTUATION, ''));
	};

	const words = tail.split(' ');
	for (let count = words.length; count > 0; count--) {
		add(words.slice(0, count).join(' '));
	}
	return candidates;
}

interface Row {
	readonly bufferRow: number;
	readonly prefix: number;
	readonly text: string;
}

interface Stitched {
	readonly text: string;
	/** Offset in `text` where the clicked row's content begins. */
	readonly clickedStart: number;
}

export interface WrappedLinkContext {
	/** Absolute path an agent's relative paths resolve against. */
	cwd(): string | undefined;
	home(): URI;
	exists(resource: URI): Promise<boolean>;
	open(resource: URI): void;
	/** Show the file in Finder instead of opening it. */
	reveal(resource: URI): void;
}

/** Content of one row with its decoration prefix measured, or undefined when the row is blank. */
function readRow(buffer: any, bufferRow: number): Row | undefined {
	const line = buffer.getLine(bufferRow);
	if (!line) {
		return undefined;
	}
	const raw = (line.translateToString(true) as string).replace(/\s+$/, '');
	if (!raw) {
		return undefined;
	}
	const prefix = ROW_PREFIX.exec(raw)?.[0].length ?? 0;
	return { bufferRow, prefix, text: raw.slice(prefix) };
}

/**
 * The clicked logical block. List markers bound list items; blank rows bound other blocks. A path
 * can follow a long paragraph or span many rows, so the window around the click is generous.
 */
function wrapRun(buffer: any, clickedRow: number): Row[] {
	const clicked = readRow(buffer, clickedRow);
	if (!clicked) {
		return [];
	}
	const isItemStart = (r: Row | undefined): boolean => !!r && ITEM_START.test(r.text);
	let start = clickedRow;
	while (start > Math.max(0, clickedRow - ROWS_ABOVE) && !isItemStart(readRow(buffer, start))) {
		const previous = readRow(buffer, start - 1);
		if (!previous) {
			break;
		}
		start--;
	}
	let end = clickedRow;
	while (end < Math.min(buffer.length - 1, clickedRow + ROWS_BELOW)) {
		const next = readRow(buffer, end + 1);
		if (!next || isItemStart(next)) {
			break;
		}
		end++;
	}
	const rows: Row[] = [];
	for (let row = start; row <= end; row++) {
		const read = readRow(buffer, row);
		if (read) {
			rows.push(read);
		}
	}
	return rows;
}

/** Join rows with `separator` and note where the clicked row's content lands. */
export function stitch(rows: readonly Row[], clickedRow: number, separator: string): Stitched {
	let text = '';
	let clickedStart = 0;
	for (const row of rows) {
		if (text.length > 0) {
			text += separator;
		}
		if (row.bufferRow === clickedRow) {
			clickedStart = text.length;
		}
		text += row.text;
	}
	return { text, clickedStart };
}

/**
 * Every spelling of one candidate worth trying on disk: as printed, without a line suffix, with
 * terminal typography converted back to ASCII, and percent-decoded. The original always comes
 * first, so a real filename ending in `:3` wins over the file named by stripping that suffix.
 */
function variantsOf(candidate: string): string[] {
	const variants = [candidate];
	const withoutLine = candidate.replace(/:\d+(?::\d+)?$/, '');
	if (withoutLine !== candidate) {
		variants.push(withoutLine);
	}
	for (const base of [...variants]) {
		const ascii = base
			.replace(/[‐-―−]/g, '-')
			.replace(/[‘’]/g, '\'')
			.replace(/[“”]/g, '"');
		if (ascii !== base && !variants.includes(ascii)) {
			variants.push(ascii);
		}
	}
	for (const base of [...variants]) {
		if (base.includes('%')) {
			try {
				const decoded = decodeURIComponent(base);
				if (decoded !== base && !variants.includes(decoded)) {
					variants.push(decoded);
				}
			} catch { /* not percent-encoded after all */ }
		}
	}
	return variants;
}

/** Resolve dot segments explicitly so equivalent paths have one spelling for filesystem checks. */
function normalizePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split('/')) {
		if (!part || part === '.') {
			continue;
		}
		if (part === '..') {
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return `/${parts.join('/')}`;
}

/** A path can be relative to the workspace or to Claude's project-memory folder for that workspace. */
function resolveCandidates(candidate: string, context: WrappedLinkContext): URI[] {
	if (!candidate) {
		return [];
	}
	const home = context.home().path.replace(/\/$/, '');
	if (candidate.startsWith('~')) {
		return [URI.file(normalizePath(`${home}${candidate.slice(1)}`))];
	}
	if (candidate.startsWith('/')) {
		return [URI.file(normalizePath(candidate))];
	}
	const cwd = context.cwd();
	if (!cwd) {
		return [];
	}
	const rel = candidate.replace(/^\.\//, '');
	const base = cwd.replace(/\/$/, '');
	const slashed = base.replace(/\//g, '-');
	const dotted = slashed.replace(/\./g, '-');
	const projects = `${home}/.claude/projects`;
	const roots = [`${base}/${rel}`, `${projects}/${slashed}/${rel}`];
	if (dotted !== slashed) {
		roots.push(`${projects}/${dotted}/${rel}`);
	}
	return roots.map((r) => URI.file(normalizePath(r)));
}

/**
 * Open (or reveal) one already-isolated link — a URL or a path — resolving a path against the same
 * roots a terminal click uses. For use where the link text is already known (the Read-chat reader),
 * so it needs no row stitching. Returns true when it opened or revealed something.
 */
export async function resolveLink(token: string, context: WrappedLinkContext, toFinder: boolean): Promise<boolean> {
	const raw = stripBidiMarks(token).trim();
	const clean = raw.replace(TRAILING_PUNCTUATION, '');
	if (!clean) {
		return false;
	}
	if (/^(?:https?|file):\/\//i.test(clean)) {
		try {
			const resource = URI.parse(clean);
			if (toFinder) {
				if (resource.scheme === 'file') { context.reveal(resource); return true; }
				return false;
			}
			context.open(resource);
			return true;
		} catch {
			return false;
		}
	}
	for (const ending of endingVariants(raw)) {
		for (const variant of variantsOf(ending)) {
			for (const resource of resolveCandidates(variant.replace(LEADING_PUNCTUATION, ''), context)) {
				if (await context.exists(resource)) {
					if (toFinder) { context.reveal(resource); } else { context.open(resource); }
					return true;
				}
			}
		}
	}
	return false;
}

interface Point {
	readonly row: number;
	readonly column: number;
}

interface PathMatch {
	readonly resource: URI;
	readonly start: Point;
	readonly end: Point;
}

interface SearchState {
	readonly text: string;
	/** Text through this offset has had every directory prefix checked. */
	readonly checked: number;
	/** A later slash failed; earlier endings remain usable, but this state cannot grow. */
	readonly stoppedAt?: number;
}

function comparePoints(a: Point, b: Point): number {
	return a.row - b.row || a.column - b.column;
}

/** Is `point` inside the half-open span? */
function pointInSpan(point: Point, start: Point, end: Point): boolean {
	return comparePoints(point, start) >= 0 && comparePoints(point, end) < 0;
}

/** Keep a real punctuation ending first, then offer the sentence-punctuation interpretation. */
function endingVariants(text: string): string[] {
	const raw = text.replace(/\s+$/, '');
	const clean = raw.replace(TRAILING_PUNCTUATION, '');
	return clean === raw ? [raw] : [raw, clean];
}

/**
 * Find the longest existing path spanning the clicked cell. Directory prefixes prune impossible
 * joins as soon as a slash is reached. Matches are retained while longer endings are explored, so
 * an existing parent directory is never opened merely because it was encountered before its file.
 */
async function findPathAt(
	rows: readonly Row[],
	clickedRow: number,
	clickedColumn: number,
	context: WrappedLinkContext,
): Promise<PathMatch | undefined> {
	const textRows = rows.map(row => stripBidiMarks(row.text));
	const clickedAt = rows.findIndex(row => row.bufferRow === clickedRow);
	if (clickedAt < 0) {
		return undefined;
	}
	const click: Point = { row: clickedAt, column: clickedColumn };
	const cache = new Map<string, Promise<boolean>>();
	let calls = 0;
	let exhausted = false;
	let best: PathMatch | undefined;

	const exists = (resource: URI): Promise<boolean> => {
		const key = `${resource.scheme}:${resource.path}`;
		const old = cache.get(key);
		if (old) {
			return old;
		}
		if (calls >= MAX_EXISTS) {
			exhausted = true;
			return Promise.resolve(false);
		}
		calls++;
		const result = Promise.resolve(context.exists(resource)).catch(() => false);
		cache.set(key, result);
		return result;
	};

	/** The first disk spelling that exists, in variant-preference order. */
	const existingResource = async (candidate: string): Promise<URI | undefined> => {
		for (const variant of variantsOf(candidate)) {
			const path = /^file:\/\/\//i.test(variant) ? variant.slice(7) : variant;
			for (const resource of resolveCandidates(path, context)) {
				if (await exists(resource)) {
					return resource;
				}
			}
		}
		return undefined;
	};

	/** Stop before a neighbouring absolute path instead of letting its slashes prune this search. */
	const fragmentAt = (row: number, start: Point): string => {
		const offset = row === start.row ? start.column : 0;
		const fragment = textRows[row].slice(offset);
			const nextPath = /\s+(?:file:\/\/|~?\/)/i.exec(fragment);
		if (nextPath) {
			return fragment.slice(0, nextPath.index);
		}
		return fragment;
	};

	/** Add text and reject the branch when a newly completed directory prefix does not exist. */
	const extend = async (state: SearchState, addition: string): Promise<SearchState | undefined> => {
		const text = state.text + addition;
		let checked = state.checked;
		for (let i = checked; i < text.length; i++) {
			if (text[i] !== '/') {
				continue;
			}
			if ((i === 0 && text.startsWith('/')) || (/^file:\/\//i.test(text) && i <= 7)) {
				checked = i + 1;
				continue;
			}
			if (!await existingResource(text.slice(0, i))) {
				return { text, checked, stoppedAt: i };
			}
			checked = i + 1;
			if (exhausted) {
				return undefined;
			}
		}
		return { text, checked };
	};

	/** The existing file before a second relative path, if this candidate mixes two neighbours. */
	const neighbourPrefix = (candidate: string): string | undefined => {
		const spaces = /\s+/g;
		for (let match = spaces.exec(candidate); match; match = spaces.exec(candidate)) {
			const prefix = candidate.slice(0, match.index);
			if (candidate.slice(match.index).includes('/')
				&& /\.[A-Za-z][\w]*(?::\d+(?::\d+)?)?$/.test(prefix)) {
				return prefix;
			}
		}
		return undefined;
	};

	const consider = async (raw: string, start: Point, rawEnd: Point): Promise<void> => {
		for (const candidate of endingVariants(raw)) {
			if (!candidate.includes('/') || candidate.includes('…')) {
				continue;
			}
			const end = { row: rawEnd.row, column: Math.max(0, rawEnd.column - (raw.length - candidate.length)) };
			if (!pointInSpan(click, start, end) || (best && comparePoints(end, best.end) <= 0)) {
				continue;
			}
			const prefix = neighbourPrefix(candidate);
			// Do not use a boundary alone: dotted directories with spaces are valid. An independently
			// existing prefix makes this combined spelling look like two neighbouring links instead.
			if (prefix && await existingResource(prefix)) {
				continue;
			}
			const resource = await existingResource(candidate);
			if (resource) {
				best = { resource, start, end };
			}
		}
	};

	/** Check this state, then all longer continuations. Word endings are tried latest-first. */
	const visit = async (row: number, state: SearchState, start: Point): Promise<void> => {
		if (exhausted) {
			return;
		}
		const fragment = fragmentAt(row, start);
		const baseLength = state.text.length - fragment.length;
		const endings = new Set<number>([fragment.length]);
		for (let i = 1; i < fragment.length; i++) {
			if (/\s/.test(fragment[i])) {
				endings.add(i);
			}
		}
		const ordered = [...endings].sort((a, b) => b - a);
		for (const ending of ordered) {
			const length = baseLength + ending;
			if (state.stoppedAt === undefined || length <= state.stoppedAt) {
				await consider(state.text.slice(0, length), start, { row, column: (row === start.row ? start.column : 0) + ending });
			}
			if (exhausted) {
				return;
			}
		}

		if (state.stoppedAt !== undefined || row + 1 >= textRows.length) {
			return;
		}
		// Both are plausible at every boundary. This is a pruned search, not a materialized set of
		// combinations: bad directory spellings stop immediately and successful shorter paths remain
		// only as fallbacks while longer endings are still being examined.
		for (const separator of [' ', '']) {
			const next = await extend(state, separator + fragmentAt(row + 1, start));
			if (next) {
				await visit(row + 1, next, start);
			}
			if (exhausted) {
				return;
			}
		}
	};

	const starts = new Map<string, Point>();
	const addStart = (row: number, column: number) => {
		if (row > click.row || (row === click.row && column > click.column) || column >= textRows[row].length) {
			return;
		}
		starts.set(`${row}:${column}`, { row, column });
	};

	// Absolute, home, and local-file URL starts are unambiguous and are searched before relative
	// word starts. A slash at the start of a continuation row is retained as a fallback start.
	for (let row = 0; row <= click.row; row++) {
		const text = textRows[row];
		for (let i = 0; i < text.length; i++) {
			if (text.slice(i, i + 7).toLowerCase() === 'file://' && text[i + 7] === '/') {
				addStart(row, i);
			}
			if (text[i] === '/' && (i === 0 || !PATH_CHAR.test(text[i - 1]))) {
				addStart(row, i);
			}
			if (text[i] === '~' && text[i + 1] === '/' && (i === 0 || !PATH_CHAR.test(text[i - 1]))) {
				addStart(row, i);
			}
		}
	}
	const anchored = [...starts.values()].sort(comparePoints);
	for (const start of anchored) {
		const initial = await extend({ text: '', checked: 0 }, fragmentAt(start.row, start));
		if (initial) {
			await visit(start.row, initial, start);
		}
		if (exhausted) {
			break;
		}
	}
	if (best) {
		return best;
	}

	// A relative path can itself contain spaces before its first slash. Trying word starts is cheap
	// for prose: the first completed parent prefix rejects each false start. No filename is assumed.
	starts.clear();
	for (let row = 0; row <= click.row; row++) {
		const text = textRows[row];
		for (let i = 0; i < text.length; i++) {
			if (/\s/.test(text[i]) || (i > 0 && !/[\s([{<'"`]/.test(text[i - 1]))) {
				continue;
			}
			addStart(row, i);
		}
	}
	const relative = [...starts.values()].sort(comparePoints);
	for (const start of relative) {
		const initial = await extend({ text: '', checked: 0 }, fragmentAt(start.row, start));
		if (initial) {
			await visit(start.row, initial, start);
		}
		if (best || exhausted) {
			break;
		}
	}
	return best;
}

/** Reconstruct a space-free HTTP(S) URL, including a scheme or path split at any row boundary. */
function webUrlAt(rows: readonly Row[], clickedRow: number, clickedColumn: number): string | undefined {
	const texts = rows.map(row => stripBidiMarks(row.text));
	const clickedAt = rows.findIndex(row => row.bufferRow === clickedRow);
	if (clickedAt < 0) {
		return undefined;
	}
	let clickedStart = 0;
	for (let i = 0; i < clickedAt; i++) {
		clickedStart += texts[i].length;
	}
	const text = texts.join('');
	const offset = clickedStart + clickedColumn;
	const rowStarts: number[] = [];
	let rowStart = 0;
	for (const row of texts) {
		rowStarts.push(rowStart);
		rowStart += row.length;
	}
	const pattern = /https?:\/\/[^\s'"`<>|(){}[\]]+/g;
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		const start = match.index;
		let end = start + match[0].length;
		for (let row = 1; row < texts.length; row++) {
			// A URL contains no spaces. On a continuation row that also contains prose, prefer the
			// word-wrap interpretation rather than gluing that prose onto the address.
			if (rowStarts[row] > start && rowStarts[row] < end && /\s/.test(texts[row])) {
				const token = /^[^\s'"`<>|(){}[\]]+/.exec(texts[row])?.[0] ?? '';
				const before = text.slice(start, rowStarts[row]);
				const completeHost = /^https?:\/\/[^/]+\.[A-Za-z]{2,}(?:\/\S*)?$/.test(before);
				// Keep a URL token beside prose, but do not turn an already-complete host plus a plain
				// word into a different hostname ("example.com" + "and").
				end = rowStarts[row] + (completeHost && !/[./?#:=_%~-]/.test(token) ? 0 : token.length);
			}
		}
		if (offset >= start && offset < end) {
			return text.slice(start, end).replace(TRAILING_PUNCTUATION, '');
		}
	}
	return undefined;
}

/** A display-shortened path belongs to VS Code, which still has the unabridged terminal text. */
function shortenedPathAt(rows: readonly Row[], clickedRow: number, clickedColumn: number): boolean {
	const texts = rows.map(row => stripBidiMarks(row.text));
	const clickedAt = rows.findIndex(row => row.bufferRow === clickedRow);
	if (clickedAt < 0) {
		return false;
	}
	for (const separator of ['', ' ']) {
		let clickedStart = 0;
		for (let i = 0; i < clickedAt; i++) {
			clickedStart += texts[i].length + (i > 0 ? separator.length : 0);
		}
		const text = texts.join(separator);
		if (pathCandidatesAt(text, clickedStart + clickedColumn)
			.some(path => path.includes('…'))) {
			return true;
		}
	}
	return false;
}

/** Are there any path-shaped rows to claim, without doing filesystem work before preventDefault? */
function hasPathShape(rows: readonly Row[], clickedRow: number, clickedColumn: number): boolean {
	const clickedAt = rows.findIndex(row => row.bufferRow === clickedRow);
	if (clickedAt < 0) {
		return false;
	}
	for (let row = 0; row <= clickedAt; row++) {
		const text = stripBidiMarks(rows[row].text);
		for (let i = 0; i < text.length; i++) {
			if (row === clickedAt && i > clickedColumn) {
				break;
			}
			if (text[i] === '/' || (text[i] === '~' && text[i + 1] === '/')) {
				return true;
			}
		}
	}
	// Relative paths have no absolute anchor, but their clicked row or an earlier row must contain
	// a slash. Keeping this check separate prevents prose-only clicks from being swallowed.
	return rows.slice(0, clickedAt + 1).some(row => stripBidiMarks(row.text).includes('/'));
}

/**
 * Handle Cmd+click on the terminal of one agent card. Returns a disposable that removes the
 * listeners. `instance` is the terminal instance; only its xterm buffer and geometry are read.
 */
export function attachWrappedPathLinks(mount: HTMLElement, instance: any, context: WrappedLinkContext): IDisposable {
	let handledAt = 0;

	const onMouseUp = (event: MouseEvent) => {
		if (event.button !== 0 || (!event.metaKey && !event.ctrlKey)) {
			return;
		}
		const xterm = instance?.xterm?.raw;
		const element: HTMLElement | undefined = xterm?.element;
		if (!xterm || !element) {
			return;
		}
		const screen = (element.querySelector('.xterm-screen') as HTMLElement | null) ?? element;
		const rect = screen.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) {
			return;
		}

		const cellWidth = rect.width / xterm.cols;
		const cellHeight = rect.height / xterm.rows;
		const column = Math.floor((event.clientX - rect.left) / cellWidth);
		const viewportRow = Math.floor((event.clientY - rect.top) / cellHeight);
		if (column < 0 || column >= xterm.cols || viewportRow < 0 || viewportRow >= xterm.rows) {
			return;
		}

		const buffer = xterm.buffer.active;
		const clickedRow = buffer.viewportY + viewportRow;
		const clicked = readRow(buffer, clickedRow);
		if (!clicked) {
			return;
		}
		const rawInRow = Math.max(0, column - clicked.prefix);
		const cleanInRow = stripBidiMarks(clicked.text.slice(0, rawInRow)).length;
		// A closing bidi control occupies a cell after the name but is not a visible character.
		const inRow = Math.max(0, cleanInRow - (/^[‬⁩]$/.test(clicked.text[rawInRow] ?? '') ? 1 : 0));
		const toFinder = event.altKey;
		const runRows = wrapRun(buffer, clickedRow);
		const rows = runRows.length ? runRows : [clicked];
		const rowPaths = pathCandidatesAt(clicked.text, rawInRow);
		const filenameEnd = /\.[A-Za-z][\w]*(?::\d+(?::\d+)?)?$/;
		const cleanRow = stripBidiMarks(clicked.text);
		let anchor = -1;
		for (let i = 0; i <= inRow; i++) {
			if (cleanRow[i] === '/' && (i === 0 || !PATH_CHAR.test(cleanRow[i - 1]))) {
				anchor = i;
				break;
			}
			if (cleanRow[i] === '~' && cleanRow[i + 1] === '/') {
				anchor = i;
				break;
			}
		}
		const beforeClick = cleanRow.slice(anchor < 0 ? 0 : anchor, inRow);
		const spacedBeforeClick = beforeClick.includes(' ') && (anchor >= 0 || cleanRow.includes('/'));
		const rowWithoutDecoration = cleanRow.replace(ITEM_START, '').trim()
			.replace(LEADING_PUNCTUATION, '').replace(TRAILING_PUNCTUATION, '');
		const spacedFile = spacedBeforeClick || rowPaths.some(path => path.includes(' ')
			&& (filenameEnd.test(path) || path === rowWithoutDecoration));

		// VS Code keeps complete, one-row, unspaced normal links (including shortened paths and web
		// URLs). Option is always ours because VS Code has no reveal-in-Finder gesture. Spaced names
		// are ours even with :line or :line:column, since VS Code stops at their first space.
		const completeOnRow = rows.length === 1 && !spacedFile
			&& (urlAt(clicked.text, rawInRow) !== undefined || rowPaths.length > 0);
		if (completeOnRow && !toFinder) {
			return;
		}

		const web = webUrlAt(rows, clickedRow, inRow);
		if (!web && (shortenedPathAt(rows, clickedRow, inRow) || !hasPathShape(rows, clickedRow, inRow))) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		handledAt = Date.now();

		void (async () => {
			if (web) {
				try {
					const resource = URI.parse(web);
					if (!toFinder) {
						context.open(resource);
					}
				} catch (e) {
					console.warn('[ClaudeSwarm] could not open the address under the pointer:', web, e);
				}
				return;
			}
			const match = await findPathAt(rows, clickedRow, inRow, context);
			if (!match) {
				return;
			}
			if (toFinder) {
				context.reveal(match.resource);
			} else {
				context.open(match.resource);
			}
		})();
	};

	// The click that follows a handled mouse-up would still reach xterm; swallow just that one.
	const onClick = (event: MouseEvent) => {
		if (Date.now() - handledAt < 500) {
			event.preventDefault();
			event.stopPropagation();
		}
	};

	mount.addEventListener('mouseup', onMouseUp, true);
	mount.addEventListener('click', onClick, true);
	return {
		dispose: () => {
			mount.removeEventListener('mouseup', onMouseUp, true);
			mount.removeEventListener('click', onClick, true);
		},
	};
}
