/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { Dimension, getActiveWindow } from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IEditorOpenContext } from '../../../common/editor.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { ClaudeSwarmEditorInput } from './claudeSwarmEditorInput.js';
import { ITerminalService, ITerminalInstance } from '../../terminal/browser/terminal.js';
import { TerminalLocation } from '../../../../platform/terminal/common/terminal.js';
import { isUUID } from '../../../../base/common/uuid.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { URI } from '../../../../base/common/uri.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { attachWrappedPathLinks, resolveLink, WrappedLinkContext } from './claudeSwarmWrappedLinks.js';
import { AgentEngine, AgentLaunch, STORED_ENGINES, sessionStore, parseMelo7ySession, readMelo7yMessages, isMelo7y, melo7yArgs, melo7yRecapDoc, melo7yHandoffSeed, claudeArgs as claudeLaunchArgs, codexArgs, rovoArgs, parseRovoSession, codexSessionTitle, engineLabel, handoffPrompt, MenuItem, modelLabel, modelsFor, parseCodexSessionMeta, readMessages, showContextMenu } from './claudeSwarmEngines.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { NotchBridgeSet, NotchChatMessage, NotchCommand, NotchPayload, NotchSession } from './notchBridge.js';
import { env } from '../../../../base/common/process.js';

type AgentStatus = 'active' | 'idle' | 'needs_input' | 'error' | 'working';

interface TimelineEvent {
	time: number;
	type: 'command' | 'output' | 'error' | 'input_needed';
	text: string;
}

interface TodoItem {
	id: string;
	text: string;
	done: boolean;
}

interface LiveTerminal {
	instance: ITerminalInstance;
	card: HTMLElement;
	termMount: HTMLElement;
	nameEl: HTMLSpanElement;
	statusEl: HTMLSpanElement;
	dotEl: HTMLSpanElement;
	bellEl: HTMLSpanElement;
	badgeEl: HTMLSpanElement;
	inputBar: HTMLElement;
	observer: ResizeObserver;
	isShell: boolean;
	// Feature state
	status: AgentStatus;
	outputBuffer: string;
	unreadCount: number;
	notifyEnabled: boolean;
	autoAccept: boolean;
	effort: string; // '' = normal, 'ultracode' = send `/effort ultracode` once the agent is ready
	/** Which CLI runs in this card. */
	engine: AgentEngine;
	/** The model it was started with, when one was picked; unset = the CLI's default. */
	model?: string;
	/** Working directory this agent was started in; decides which .claude/projects
	 *  folder its transcript lands in. */
	cwd?: string;
	group: string;
	autoNamed: boolean;
	timeline: TimelineEvent[];
	dataListener: { dispose(): void } | null;
	sessionId: string; // Claude Code session ID for --resume
	/** A client (the phone) is mirroring this terminal: output is streamed to it as it arrives. */
	watching?: boolean;
	pendingOutput?: string;
	outputTimer?: ReturnType<typeof setTimeout>;
	todos: TodoItem[];
	/** Remote Control auto-reconnect loop state (runtime only, never persisted). */
	remoteReconnect?: RemoteReconnectState;
}

/** One auto-reconnect episode: triggered by a Remote Control drop, ends on success or give-up. */
interface RemoteReconnectState {
	attempts: number;
	timer: ReturnType<typeof setTimeout> | null;
	/** When the terminal last produced output — the idle clock for "not mid-turn". */
	lastOutputAt: number;
	done: boolean;
}

// Access xterm via (instance as any).xterm

interface SavedCard {
	name: string;
	isShell: boolean;
	width: string;
	height: string;
	group: string;
	notifyEnabled: boolean;
	autoAccept: boolean;
	effort?: string; // '' = normal, 'ultracode'
	engine?: AgentEngine; // missing = claude (layouts saved before Codex support)
	model?: string;
	cwd?: string;
	outputBuffer: string;
	timeline: TimelineEvent[];
	sessionId: string;
	todos?: TodoItem[];
}

/** Enough to relaunch an agent after it is closed — the Cmd+Shift+T reopen stack. */
interface ClosedAgentSnapshot {
	name: string;
	group: string;
	engine: AgentEngine;
	model?: string;
	cwd?: string;
	autoAccept: boolean;
	effort: string;
	sessionId: string;
}

interface SavedLayout {
	columns: number;
	cards: SavedCard[];
	workDir: string;
	/** When this snapshot was written. Used to pick the newer of the two copies — see saveLayout(). */
	savedAt?: number;
	/**
	 * Which cards were side by side, as indices into `cards` and in slot order.
	 * Absent or empty means the normal grid. Indices rather than names because a
	 * name is not unique and an auto-generated one is renumbered on restore.
	 */
	tiled?: number[];
}

// Agent history — kept for 30 days
interface AgentHistoryEntry {
	id: string;
	name: string;
	group: string;
	workDir: string;
	sessionId: string; // Claude Code session ID for --resume
	/** A client (the phone) is mirroring this terminal: output is streamed to it as it arrives. */
	watching?: boolean;
	pendingOutput?: string;
	outputTimer?: ReturnType<typeof setTimeout>;
	createdAt: number;
	closedAt: number;
	timeline: TimelineEvent[];
	outputSnapshot: string; // last 10k chars of output
}

const STORAGE_KEY = 'claudeSwarm.layout';
const HISTORY_KEY = 'claudeSwarm.agentHistory';
const LAUNCH_MODE_KEY = 'claudeSwarm.lastLaunchMode';
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Each history entry carries a 500-event timeline and a 10 KB output snapshot
// (~19 KB apiece in practice). Pruning by age alone let this reach ~1 MB, which
// is ~2 MB of the ~5 MB localStorage quota once encoded as UTF-16 — the pressure
// that made layout writes start failing. Cap the count as well as the age.
const HISTORY_MAX_ENTRIES = 40;
const FAVORITES_KEY = 'claudeSwarm.favoriteSessions';
const SESSION_TITLES_KEY = 'claudeSwarm.sessionTitles';
const FAVORITE_FOLDERS_KEY = 'claudeSwarm.favoriteFolders';
const HISTORY_TAB_KEY = 'claudeSwarm.historyTab';
const HISTORY_LIVE_COLLAPSED_KEY = 'claudeSwarm.historyLiveCollapsed';
const HISTORY_FAVS_COLLAPSED_KEY = 'claudeSwarm.historyFavsCollapsed';
// On by default: when the home link drops, retype `/remote-control` for Claude agents
// once the link is back and the box is idle. Stored so it can be turned off.
const REMOTE_RECONNECT_KEY = 'claudeSwarm.remoteControlAutoReconnect';
/** The Sessions panel follows the workbench theme; only the accent and status colours are Swarm's own. */
const T = {
	fg: 'var(--vscode-foreground,#CCC)',
	muted: 'var(--vscode-descriptionForeground,#888)',
	faint: 'var(--vscode-disabledForeground,#6B6B6B)',
	border: 'var(--vscode-editorGroup-border,#444)',
	hover: 'var(--vscode-list-hoverBackground,#2A2D2E)',
	inputBg: 'var(--vscode-input-background,#313131)',
	inputBorder: 'var(--vscode-input-border,#3C3C3C)',
	badgeBg: 'var(--vscode-badge-background,#4D4D4D)',
	badgeFg: 'var(--vscode-badge-foreground,#FFF)',
};
type HistoryTab = 'all' | 'live' | 'favorites' | 'codex';
const HISTORY_TABS: ReadonlyArray<{ key: HistoryTab; label: string }> = [
	{ key: 'all', label: 'All' },
	{ key: 'live', label: 'Live' },
	{ key: 'favorites', label: 'Starred' },
	{ key: 'codex', label: 'Codex' },
];

/** Short age for a history row: 5m, 3h, Thu, Sep 20. */
function sessionAge(ts: number, now: number): string {
	const mins = Math.floor((now - ts) / 60000);
	if (mins < 1) { return 'now'; }
	if (mins < 60) { return `${mins}m`; }
	if (mins < 24 * 60) { return `${Math.floor(mins / 60)}h`; }
	if (mins < 6 * 24 * 60) { return new Date(ts).toLocaleDateString('en-US', { weekday: 'short' }); }
	return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Context use read off a status line like "399k/1.0M", as 0–1; undefined when the agent shows none. */
/**
 * The folder name Claude Code gives a working directory.
 *
 * Both separators and dots become dashes — /Users/me/.local is -Users-me--local, which is
 * where the double dash comes from. Replacing only slashes looked right for ordinary repo paths
 * and quietly missed any path with a dot in it, Melo7y's scratch folder included.
 */
function projectFolderName(cwd: string): string {
	return cwd.replace(/[/.]/g, '-');
}

function contextUsage(outputBuffer: string): number | undefined {
	const tail = stripAnsiText(outputBuffer.slice(-8000));
	const re = /(\d+(?:\.\d+)?)([kKM])\/(\d+(?:\.\d+)?)([kKM])/g;
	let m: RegExpExecArray | null;
	let last: RegExpExecArray | null = null;
	while ((m = re.exec(tail))) { last = m; }
	if (!last) { return undefined; }
	const n = (v: string, u: string) => parseFloat(v) * (u === 'M' ? 1e6 : 1e3);
	const total = n(last[3], last[4]);
	return total > 0 ? Math.min(1, n(last[1], last[2]) / total) : undefined;
}
const SYNC_LAYOUT_FILE = 'layout.json';
const SYNC_FAVORITES_FILE = 'favorites.json';

type SessionInfo = { id: string; firstMessage: string; timestamp: number; project: string; sessionId: string; resource: URI; origPath: string; missing?: boolean; autoTitle?: string; engine?: AgentEngine; cwd?: string };

// A favourited chat. It points at the live transcript in place (under ~/.claude/projects, or the
// engine's own config dir) — it is NOT copied, which used to duplicate multi-hundred-MB chats onto
// disk. The list itself lives in ~/.claude-swarm/favorites/favorites.json (authoritative, survives
// a profile reset); app storage is only a synchronous cache of it. A leftover duplicate from an
// older version is reclaimed on sync once its original is confirmed present.
interface FavoriteSession {
	key: string; // `${origPath}/${fileName}`
	fileName: string; // <session>.jsonl inside ~/.claude/projects/<origPath>/
	sessionId: string;
	title: string;
	project: string;
	origPath: string;
	addedAt: number;
	backedUpAt: number; // legacy: transcript mtime at the last backup (no longer written)
	/** Codex favourites store the stable session id and cwd; Codex owns the transcript files. */
	engine?: AgentEngine;
	cwd?: string;
	folder?: string; // FavoriteFolder.id, or unset for a favourite outside any folder
}

// A folder in the Favourites tab. Folders live in ~/.claude-swarm/favorites/folders.json in display
// order; which chats are in a folder is stored on each favourite (FavoriteSession.folder).
interface FavoriteFolder {
	id: string;
	name: string;
	collapsed?: boolean;
}

// Design tokens
const C = {
	bg: '#0C0C0C',
	bgElevated: '#171717',
	bgSurface: '#111111',
	bgActive: '#1A1A1A',
	borderPrimary: '#1F1F1F',
	borderSecondary: '#252525',
	textPrimary: '#E5E5E5',
	textSecondary: '#A3A3A3',
	textTertiary: '#737373',
	textMuted: '#525252',
	accent: '#D97757',
	green: '#22C55E',
	amber: '#F59E0B',
	blue: '#3B82F6',
	red: '#EF4444',
	purple: '#A855F7',
	font: "'JetBrains Mono',Consolas,'Courier New',monospace",
};

const STATUS_COLORS: Record<AgentStatus, string> = {
	active: C.green,
	idle: C.textTertiary,
	needs_input: C.amber,
	error: C.red,
	working: C.accent,
};

const STATUS_LABELS: Record<AgentStatus, string> = {
	active: 'active',
	idle: 'idle',
	needs_input: 'input needed',
	error: 'error',
	working: 'working',
};

// Patterns to detect agent status from terminal output
// Patterns that indicate Claude is waiting for ANY user input (general idle state)
const INPUT_PATTERNS = [
	/\? for shortcuts/i,
	/enter to confirm/i,
	/\(y\/n\)/i,
	/\(yes\/no\)/i,
	/do you want to proceed/i,
	/press enter/i,
	/waiting for input/i,
	/Enter to confirm/,
	/\d+\.\s+(Yes|No)/,
];

/**
 * A numbered list the agent is waiting on — AskUserQuestion, plan mode, "1. Yes / 2. No, tell Claude…".
 *
 * INPUT_PATTERNS only knew yes/no shapes, so a question with three options left the agent reading as "working"
 * and the notch and the phone had nothing to offer. Two or more numbered lines is what makes it a choice.
 */
function looksLikeChoice(text: string): boolean {
	const numbered = text.split('\n').filter(l => /^\s*[❯>]?\s*\d{1,2}[.)]\s+\S/.test(l));
	return numbered.length >= 2;
}

// Auto-accept now uses --dangerously-skip-permissions flag instead of pattern matching

/**
 * What actually counts as an agent error.
 *
 * This used to be /\berror\b/i, /\bfailed\b/i and friends tested against the last ten lines, which
 * marked an agent as failed for saying the word. "0 failed", a test name, a summary of an error it
 * had just fixed — all of it turned the dot red, and the status stuck until new output arrived.
 * Four idle agents were reported as "exited with an error" on a phone, which only repeats
 * what the bridge is told.
 *
 * A real failure is the process exiting non-zero, which is handled separately from output. The one
 * thing worth reading out of the terminal is Claude Code's own banner, anchored to the start of a
 * line so that discussing an API error is not the same as hitting one.
 */
const ERROR_PATTERNS = [
	/^\s*(?:⎿\s*)?API Error/mi,
];

/**
 * Exit codes that are not failures: success, and the two ways a terminal is deliberately stopped.
 * 130 is SIGINT (Ctrl+C), 143 is SIGTERM — closing an agent should not light it up red.
 */
const CLEAN_EXIT_CODES = new Set([0, 130, 143]);

function mkEl<K extends keyof HTMLElementTagNameMap>(tag: K, style: string): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	el.style.cssText = style;
	return el;
}

/**
 * The latest name given to a session with /rename in a slice of its transcript, or ''. Claude Code
 * appends `{"type":"custom-title","customTitle":…}` on every rename; agent_NN values are Swarm's own
 * pinned defaults, not names anyone chose.
 */
function latestCustomTitle(text: string): string {
	let title = '';
	if (!text.includes('"custom-title"')) { return title; }
	for (const line of text.split('\n')) {
		if (!line.includes('"custom-title"')) { continue; }
		try {
			const t = String(JSON.parse(line).customTitle || '').trim();
			if (t && !/^agent_\d+$/.test(t)) { title = t.substring(0, 80); }
		} catch { /* partial line at a slice edge */ }
	}
	return title;
}

function mkSpan(text: string, style: string): HTMLSpanElement {
	const el = document.createElement('span');
	el.textContent = text;
	el.style.cssText = style;
	return el;
}

function mkDiv(style: string, ...children: HTMLElement[]): HTMLDivElement {
	const el = document.createElement('div');
	el.style.cssText = style;
	for (const child of children) {
		el.appendChild(child);
	}
	return el;
}

/** Render a tool_use block as a readable one-liner with its key argument. */
function formatToolUse(name: string, input: any): string {
	const s = (v: unknown, n = 120) => String(v ?? '').replace(/\s+/g, ' ').trim().substring(0, n);
	switch (name) {
		case 'Bash': return `⚙ Bash: ${s(input?.command)}`;
		case 'Read': return `⚙ Read ${s(input?.file_path, 80)}`;
		case 'Edit':
		case 'MultiEdit': return `⚙ Edit ${s(input?.file_path, 80)}`;
		case 'Write': return `⚙ Write ${s(input?.file_path, 80)}`;
		case 'Grep': return `⚙ Grep "${s(input?.pattern, 60)}"`;
		case 'Glob': return `⚙ Glob ${s(input?.pattern, 60)}`;
		case 'Task': return `⚙ Task: ${s(input?.description, 60)}`;
		case 'WebFetch': return `⚙ WebFetch ${s(input?.url, 80)}`;
		case 'TodoWrite': return `⚙ Updated todos`;
		default: {
			const arg = input?.command || input?.file_path || input?.path || input?.query || input?.pattern;
			return arg ? `⚙ ${name}: ${s(arg, 80)}` : `⚙ ${name}`;
		}
	}
}

/** Module-level ANSI stripper for surfacing terminal prompts to the notch. */
function stripAnsiText(s: string): string {
	return s
		// Full CSI incl. private markers (?<=>!) and intermediates ($ etc): [?2026$p, [>0q, [39m …
		.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '')
		// OSC / DCS / APC / PM / SOS strings
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
		.replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
		.replace(/\x1b[()][A-Z0-9]/g, '')
		.replace(/\x1b[=>]/g, '')
		// Bare (ESC-stripped) leftovers sometimes stored in transcripts
		.replace(/\[\?[0-9;]*[a-zA-Z$]/g, '')
		.replace(/\[[>=<][0-9;]*[a-zA-Z]/g, '')
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/** True when a message is mostly captured terminal/control noise, not real prose. */
function isTerminalNoise(s: string): boolean {
	if (!s) { return true; }
	const suspicious = (s.match(/[\[\]\x1b]|\$p|\d+;\d+[HftmR]/g) || []).length;
	return suspicious > 6 && suspicious / s.length > 0.06;
}

/**
 * Pull the agent's pending question out of the raw terminal tail — the
 * permission / y-n / plan-mode prompt that lives in the terminal, not the
 * transcript. Returns the last few meaningful lines, cleaned of TUI chrome.
 */
function extractPendingPrompt(outputBuffer: string): string {
	const clean = stripAnsiText(outputBuffer);
	const lines = clean.split('\n')
		.map(l => l.replace(/\s+$/, ''))
		.filter(l => {
			const t = l.trim();
			if (!t) { return false; }
			// Drop box-drawing borders and the "? for shortcuts" footer.
			if (/^[\s╭╮╯╰─│┌┐└┘├┤┬┴┼>·•]+$/.test(t)) { return false; }
			if (/\? for shortcuts/i.test(t)) { return false; }
			if (/esc to (cancel|interrupt)/i.test(t)) { return false; }
			return true;
		})
		.map(l => l.replace(/^[│>\s]+/, '').trim());
	// A choice box (question plus its options) needs more room than a y/n line: keep the last block, capped.
	return lines.slice(looksLikeChoice(lines.slice(-16).join('\n')) ? -16 : -6).join('\n').substring(0, 900);
}

export class ClaudeSwarmEditor extends EditorPane {

	static readonly ID = 'workbench.editor.claudeSwarm';

	private root: HTMLElement | undefined;
	private topBar: HTMLElement | undefined;
	private grid: HTMLElement | undefined;
	private countEl: HTMLElement | undefined;
	private statusDotEl: HTMLElement | undefined;
	private statusTextEl: HTMLElement | undefined;
	private searchInput: HTMLInputElement | undefined;
	private searchContainer: HTMLElement | undefined;
	private timelineContainer: HTMLElement | undefined;
	private workDirEl: HTMLElement | undefined;
	private readonly liveTerminals: LiveTerminal[] = [];
	/** Reverse map for notch commands: notch card id → its LiveTerminal. */
	private readonly notchIdMap = new Map<string, LiveTerminal>();
	// Fans the session feed to both the local notch app (7843) and the phone relay (7844).
	private readonly notchBridge = this._register(new NotchBridgeSet(
		() => this.serializeNotch(),
		cmd => this.handleNotchCommand(cmd),
	));
	// agentCounter removed — numbering is now based on UI position
	private terminalCounter = 0;
	private columns = 3;
	// Tiled view: any number of agents side by side, the rest hidden until "Back to grid"
	private tiled: LiveTerminal[] = [];
	private tileVacancy: { slot: number; at: number } | undefined;
	private tileBar: HTMLElement | undefined;
	/**
	 * FULL VIEW — when set, only this one agent is shown, as a layer ON TOP of whatever is
	 * underneath (the normal grid, or a side-by-side selection). `this.tiled` is deliberately
	 * left untouched, so leaving full view drops back to side-by-side if that's where you were,
	 * otherwise to the grid. The three stacked views are: grid → side-by-side → full view.
	 */
	private fullView: LiveTerminal | undefined;
	/** Timestamp of the last side-by-side chip drag, so the click that follows a drag doesn't toggle the chip off. */
	private tileChipDragAt = 0;
	// Sessions panel: which tab is showing, the last loaded list (so a tab switch or star doesn't re-read
	// every transcript), and renamed titles keyed like favourites (`${origPath}/${fileName}`).
	private historyTab: HistoryTab = 'all';
	private historySessions: SessionInfo[] | undefined;
	/** Repaints the Live now cards every 2s while the Sessions panel is open. */
	private historyLiveTimer: ReturnType<typeof setInterval> | undefined;
	/** Last prompt per live session id, re-read from the transcript at most every 15s. */
	private readonly livePromptCache = new Map<string, { text: string; at: number }>();
	private refreshHistoryTabs: (() => void) | undefined;
	/** The ★ Favourites tab element — a drop target when a chat is dragged from All. */
	private historyFavTab: HTMLElement | undefined;
	private sessionTitles: Record<string, string> | undefined;
	private sessionTitlesWrite: Promise<void> = Promise.resolve();
	// True while restoreLayout() is re-creating agents. Every addAgent saves the layout, so without
	// this a restart mid-restore (an auto-update does exactly that) saved only the agents restored so
	// far and the rest were gone for good.
	private restoringLayout = false;
	/** undefined until the first write, which is when the newest snapshot on disk is read. */
	private lastSnapshotSignature: string | undefined;

	/**
	 * What each transcript's title turned out to be, keyed by file and valid while its mtime and
	 * size are unchanged. Persisted, so the first History of the day is as quick as the second.
	 */
	private sessionIndex = new Map<string, { mtime: number; size: number; firstMessage: string; hidden: boolean }>();
	private sessionIndexDirty = false;
	private sessionIndexLoaded = false;
	private restoreContainer: HTMLElement | undefined;
	// Load the chat in batches, newest first, and pull older batches in on scroll-up. A resumed
	// agent's transcript can reach hundreds of MB (Remote Control writes api-request/attachment
	// entries); reading it whole trips the editor's large-file guard and leaves the panel blank.
	// `offset` is how far forward we have read (live appends resume from here); `headStart` is the
	// earliest byte boundary we have shown (older batches read backward from here).
	private static readonly CHAT_CHUNK_BYTES = 1024 * 1024;
	private chatReader: { el: HTMLElement; timer: ReturnType<typeof setInterval>; etag?: string; offset: number; headStart: number; reachedStart: boolean; loadingOlder: boolean; messages: { role: string; text: string }[] } | undefined;
	private readonly renameChecks = new WeakMap<LiveTerminal, number>();
	// Each agent card's ★ header button, so a star toggled anywhere (header or Sessions) repaints them all
	private readonly favoriteButtons = new Map<HTMLElement, HTMLElement>();
	private minimapMode = false;
	private searchMode = false;
	private timelineMode = false;
	private focusedIdx = -1;
	/** Recently closed agents, newest last — Cmd+Shift+T pops this to reopen, like a browser tab. */
	private readonly closedAgents: ClosedAgentSnapshot[] = [];
	private workDir = '';
	private historyMode = false;
	private historyContainer: HTMLElement | undefined;
	private colBtns: HTMLElement | undefined;
	private newAgentLabelEl: HTMLSpanElement | undefined;
	private closeLaunchMenu: (() => void) | undefined;
	private readonly _storageService: IStorageService;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@IFileService private readonly fileService: IFileService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@IPathService private readonly pathService: IPathService,
		@INativeHostService private readonly nativeHostService: INativeHostService,
		@IOpenerService private readonly openerService: IOpenerService,
	) {
		super(ClaudeSwarmEditor.ID, group, telemetryService, themeService, storageService);
		this._storageService = storageService;

		// Save layout before window closes
		const win = getActiveWindow();
		const beforeUnloadHandler = () => this.saveLayout();
		win.addEventListener('beforeunload', beforeUnloadHandler);
		this._register({ dispose: () => win.removeEventListener('beforeunload', beforeUnloadHandler) });

		// Auto-save layout every 30 seconds
		const autoSaveInterval = setInterval(() => this.saveLayout(), 30000);
		this._register({ dispose: () => clearInterval(autoSaveInterval) });

		// Keep every card linked to the session its process is really running. This
		// used to happen only when a NEW agent was added, so an agent restored at
		// launch, or one that ran /clear, stayed wrong until someone opened another.
		// It reads one small file per agent.
		// Agents get their session id a moment after launch — repaint the header stars when they do
		// …and pick up /rename names the terminal trigger missed (e.g. renamed before the session id was known)
		const relinkInterval = setInterval(() => {
			void this.relinkOrphanAgents().then(async () => {
				this.repaintFavoriteButtons();
				for (const lt of [...this.liveTerminals]) { await this.syncAgentNameFromTranscript(lt); }
			});
		}, 20000);
		this._register({ dispose: () => clearInterval(relinkInterval) });
	}

	protected createEditor(parent: HTMLElement): void {
		this.root = parent;
		parent.style.overflow = 'hidden';
		parent.style.background = C.bg;
		parent.style.color = C.textPrimary;
		parent.style.fontFamily = C.font;
		parent.style.display = 'flex';
		parent.style.flexDirection = 'column';
		parent.style.position = 'relative';

		const topBar = this.createTopBar();
		this.topBar = topBar;
		// The grid has an explicit height; never let the flex column shrink the
		// toolbar to zero when the side-by-side bar appears.
		topBar.style.flexShrink = '0';
		parent.appendChild(topBar);

		// Search bar (hidden by default)
		this.searchContainer = mkDiv(`display:none;align-items:center;gap:8px;padding:0 20px;height:36px;border-bottom:1px solid ${C.borderPrimary};flex-shrink:0;background:${C.bgSurface}`);
		const searchIcon = mkSpan('⌕', `font-size:13px;color:${C.textMuted}`);
		this.searchInput = mkEl('input', `flex:1;font-size:12px;background:transparent;color:${C.textPrimary};border:none;outline:none;font-family:inherit;placeholder-color:${C.textMuted}`);
		this.searchInput.type = 'text';
		this.searchInput.placeholder = 'search across all agents...';
		this.searchInput.addEventListener('input', () => this.onSearchInput());
		const searchClose = mkSpan('✕', `font-size:10px;color:${C.textMuted};cursor:pointer;padding:4px`);
		searchClose.addEventListener('click', () => this.toggleSearch());
		this.searchContainer.appendChild(searchIcon);
		this.searchContainer.appendChild(this.searchInput);
		this.searchContainer.appendChild(searchClose);
		parent.appendChild(this.searchContainer);

		// Timeline (hidden by default)
		this.timelineContainer = mkDiv(`display:none;height:120px;border-bottom:1px solid ${C.borderPrimary};flex-shrink:0;background:${C.bgSurface};overflow-x:auto;overflow-y:hidden;padding:8px 20px`);
		parent.appendChild(this.timelineContainer);

		// Grid
		this.grid = document.createElement('div');
		this.grid.style.cssText = `flex:1;min-height:0;overflow:hidden;padding:4px;display:grid;gap:4px;position:relative;grid-auto-rows:minmax(0,1fr)`;
		this.applyColumns();
		// background-color explicitly, and isolation so nothing behind blends into it: when this bar
		// failed to paint its own background the window's light material showed through, and grey
		// chip text on grey was unreadable.
		this.tileBar = mkDiv(`display:none;align-items:center;gap:8px;padding:4px 8px;border-bottom:1px solid ${C.borderPrimary};background-color:${C.bgSurface};isolation:isolate;flex-shrink:0;font-family:${C.font}`);
		parent.appendChild(this.tileBar);
		parent.appendChild(this.grid);


		// Drag-and-drop: Neutralize VS Code's editor drop overlay so files drop into our agents
		// VS Code creates #monaco-workbench-editor-drop-overlay on drag — we disable pointer-events
		// on it so drag events pass through to our agent cards underneath.
		this._dropOverlayObserver = new MutationObserver((mutations) => {
			for (const m of mutations) {
				for (const node of m.addedNodes) {
					if (node instanceof HTMLElement && node.id === 'monaco-workbench-editor-drop-overlay') {
						node.style.setProperty('pointer-events', 'none', 'important');
						console.log('[ClaudeSwarm] Disabled pointer-events on editor drop overlay');
					}
				}
			}
		});
		// Observe the nearest editor group container (parent of our editor pane)
		const editorGroupContainer = parent.closest('.editor-group-container') || parent.parentElement;
		if (editorGroupContainer) {
			this._dropOverlayObserver.observe(editorGroupContainer, { childList: true, subtree: true });
		}

		// Keyboard shortcuts — document-level capture so xterm doesn't swallow them,
		// but only act when focus is actually inside this editor's DOM.
		const win = getActiveWindow();
		win.document.addEventListener('keydown', this._onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as Node | null;
			const active = win.document.activeElement;
			if (!parent.contains(target) && !parent.contains(active)) {
				return;
			}
			// This terminal is attached inside an editor, so the workbench's Paste command
			// targets the editor instead of Codex's TUI. Send the clipboard to that TUI.
			if (e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'v') {
				const codex = this.liveTerminals.find(t => t.engine === 'codex' && t.termMount.contains(active));
				if (codex) {
					e.preventDefault();
					e.stopPropagation();
					void this.pasteIntoCodex(codex);
					return;
				}
			}
			// Cmd+1 = previous agent, Cmd+2 = next agent
			if ((e.metaKey || e.ctrlKey) && e.key === '1') {
				e.preventDefault();
				e.stopPropagation();
				this.cycleFocusedAgent(-1);
			}
			if ((e.metaKey || e.ctrlKey) && e.key === '2') {
				e.preventDefault();
				e.stopPropagation();
				this.cycleFocusedAgent(1);
			}
			// Cmd+Shift+T = reopen the most recently closed agent, and again for the one before it,
			// like a browser tab. Captured here so it beats VS Code's own "Reopen Closed Editor".
			if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 't') {
				e.preventDefault();
				e.stopPropagation();
				void this.reopenClosedAgent();
			}
			if ((e.metaKey || e.ctrlKey) && e.key === 'l') {
				e.preventDefault();
				e.stopPropagation();
				const m = this.readLaunchMode();
				this.launchAgentMode(m.effort, m.autoAccept, m.engine);
			}
			if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
				e.preventDefault();
				e.stopPropagation();
				this.toggleSearch();
			}
			if ((e.metaKey || e.ctrlKey) && e.key === 'i') {
				e.preventDefault();
				e.stopPropagation();
				this.toggleHistory();
			}
			// Escape closes Swarm's own overlays, where focus is in Swarm and the key was meant for
			// it. It deliberately does NOT leave the side-by-side view: Claude wants Escape
			// constantly — to interrupt, to back out of a prompt — and each press collapsed the
			// layout instead of reaching the agent. Leaving the view is the "Back to grid" button,
			// or a double-click on a card's header.
			if (e.key === 'Escape') {
				if (this.historyMode) {
					this.toggleHistory();
				} else if (this.searchMode) {
					this.toggleSearch();
				}
			}
		}, true);

		this.restoreLayout();
	}

	// ======================== TOP BAR ========================

	private createTopBar(): HTMLElement {
		const prompt = mkSpan('~', `color:${C.accent};font-size:14px;font-weight:600`);
		const name = mkSpan('claude_swarm', `color:${C.textPrimary};font-size:14px;font-weight:600`);

		this.countEl = mkSpan('0 agents', `color:${C.accent};font-size:11px;font-weight:500`);
		const countBadge = mkDiv(
			`display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:4px;background:${C.bgElevated};border:1px solid ${C.borderSecondary}`,
			this.countEl,
		);

		this.statusDotEl = mkSpan('', `width:6px;height:6px;border-radius:50%;background:${C.green};display:inline-block`);
		this.statusTextEl = mkSpan('all running', `color:${C.textSecondary};font-size:11px`);
		const statusBadge = mkDiv(
			`display:inline-flex;align-items:center;gap:6px;height:20px;padding:0 8px;border-radius:4px;background:${C.bgElevated};border:1px solid ${C.borderSecondary}`,
			this.statusDotEl, this.statusTextEl,
		);

		const topLeft = mkDiv('display:flex;align-items:center;gap:12px', prompt, name, countBadge, statusBadge);

		// Working directory picker (#6)
		this.workDirEl = mkSpan('~/Documents', `font-size:10px;color:${C.textSecondary};max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`);
		const workDirBtn = mkDiv(`display:flex;align-items:center;gap:4px;height:28px;padding:0 10px;border:1px solid ${C.borderSecondary};border-radius:4px;cursor:pointer;transition:border-color 0.15s`,
			mkSpan('📁', `font-size:11px`),
			this.workDirEl,
		);
		workDirBtn.addEventListener('click', () => this.pickWorkDir());
		workDirBtn.addEventListener('mouseenter', () => { workDirBtn.style.borderColor = C.textTertiary; });
		workDirBtn.addEventListener('mouseleave', () => { workDirBtn.style.borderColor = C.borderSecondary; });

		// Column selector
		const colLabel = mkSpan('cols:', `font-size:10px;color:${C.textMuted}`);
		const colBtns = mkDiv('display:flex;align-items:center;gap:2px');
		this.colBtns = colBtns;
		for (let c = 1; c <= 6; c++) {
			const btn = mkSpan(String(c), `font-size:10px;padding:2px 5px;cursor:pointer;border-radius:2px;transition:all 0.15s;${c === this.columns ? `background:${C.accent};color:${C.bg}` : `color:${C.textTertiary}`}`);
			btn.addEventListener('click', () => {
				this.columns = c;
				this.applyColumns();
				this.updateColSelector();
			});
			colBtns.appendChild(btn);
		}
		const colSelector = mkDiv(`display:flex;align-items:center;gap:4px;border:1px solid ${C.borderSecondary};padding:0 8px;height:28px;border-radius:4px`, colLabel, colBtns);

		// Toggle buttons: search (#12), history
		const searchBtn = this.mkToggleBtn('⌕', 'Search', () => this.toggleSearch());
		const historyBtn = this.mkToggleBtn('⏮', 'History (Ctrl+I)', () => this.toggleHistory());
		const restoreBtn = this.mkToggleBtn('↺', 'Restore', () => this.toggleRestorePanel());
		restoreBtn.title = 'Restore agents: bring back a saved grid or reopen recent chats';

		// New-agent button: always opens the 4-mode picker (Normal / Ultracode ×skip-perms)
		const launchMode = this.readLaunchMode();
		const newAgentLabel = mkSpan(this.launchModeLabel(launchMode.effort, launchMode.autoAccept, launchMode.engine), `font-size:11px;font-weight:600;color:${C.bg}`);
		this.newAgentLabelEl = newAgentLabel;
		const newAgentBtn = mkDiv(`display:flex;align-items:center;gap:6px;height:28px;padding:0 12px;background:${C.accent};border-radius:4px;cursor:pointer;transition:opacity 0.15s`,
			mkSpan('+', `font-weight:700;font-size:12px;color:${C.bg}`),
			newAgentLabel,
			mkSpan('▾', `font-size:10px;color:${C.bg};opacity:0.8`),
		);
		newAgentBtn.title = 'New agent — pick effort / skip-permissions';
		newAgentBtn.addEventListener('click', (e) => { e.stopPropagation(); this.showLaunchMenu(newAgentBtn); });
		newAgentBtn.addEventListener('mouseenter', () => { newAgentBtn.style.opacity = '0.85'; });
		newAgentBtn.addEventListener('mouseleave', () => { newAgentBtn.style.opacity = '1'; });

		const newTermBtn = mkDiv(`display:flex;align-items:center;height:28px;padding:0 12px;gap:6px;border:1px solid ${C.borderSecondary};cursor:pointer;border-radius:4px;transition:border-color 0.15s`,
			mkSpan('$_', `font-size:11px;color:${C.textPrimary}`),
			mkSpan('new_terminal', `font-size:11px;font-weight:500;color:${C.textTertiary}`),
		);
		newTermBtn.addEventListener('click', () => this.addTerminal());
		newTermBtn.addEventListener('mouseenter', () => { newTermBtn.style.borderColor = C.textTertiary; });
		newTermBtn.addEventListener('mouseleave', () => { newTermBtn.style.borderColor = C.borderSecondary; });

		const topRight = mkDiv('display:flex;align-items:center;gap:4px;overflow-x:auto;flex-shrink:1;min-width:0', workDirBtn, colSelector, searchBtn, historyBtn, restoreBtn, newAgentBtn, newTermBtn);
		this.ensureScrollbarStyles();
		topRight.classList.add('claude-swarm-scroll');

		return mkDiv(`display:flex;align-items:center;justify-content:space-between;padding:0 20px;height:44px;border-bottom:1px solid ${C.borderPrimary};flex-shrink:0;background:${C.bg}`, topLeft, topRight);
	}

	/** Sync the cols: button highlight with this.columns (restore can change it after the topbar is built) */
	private updateColSelector(): void {
		if (!this.colBtns) {
			return;
		}
		const siblings = this.colBtns.children;
		for (let i = 0; i < siblings.length; i++) {
			const s = siblings[i] as HTMLElement;
			s.style.background = (i + 1 === this.columns) ? C.accent : 'transparent';
			s.style.color = (i + 1 === this.columns) ? C.bg : C.textTertiary;
		}
	}

	private mkToggleBtn(icon: string, label: string, onClick: () => void): HTMLElement {
		const iconEl = mkSpan(icon, `font-size:14px;color:${C.textSecondary}`);
		const labelEl = mkSpan(label.toLowerCase(), `font-size:10px;color:${C.textMuted};font-weight:500`);
		const btn = mkDiv(`display:flex;align-items:center;gap:5px;height:28px;padding:0 10px;border:1px solid ${C.borderSecondary};border-radius:4px;cursor:pointer;transition:all 0.15s`,
			iconEl, labelEl,
		);
		btn.title = label;
		btn.addEventListener('click', onClick);
		btn.addEventListener('mouseenter', () => { btn.style.borderColor = C.textTertiary; iconEl.style.color = C.textPrimary; labelEl.style.color = C.textSecondary; });
		btn.addEventListener('mouseleave', () => { btn.style.borderColor = C.borderSecondary; iconEl.style.color = C.textSecondary; labelEl.style.color = C.textMuted; });
		return btn;
	}

	// ======================== STATUS BAR ========================

	// ======================== FEATURE: WORKING DIR PICKER (#6) ========================

	private pickWorkDir(): void {
		// Use Electron's dialog API directly from the renderer
		const win = getActiveWindow();
		const input = win.document.createElement('input');
		input.type = 'file';
		input.setAttribute('webkitdirectory', '');
		input.addEventListener('change', () => {
			if (input.files && input.files.length > 0) {
				const path = (input.files[0] as File & { path?: string }).path;
				if (path) {
					// Extract directory from the first file's path
					const dir = path.substring(0, path.lastIndexOf('/'));
					this.workDir = dir;
					if (this.workDirEl) {
						this.workDirEl.textContent = dir.length > 30 ? '…' + dir.slice(-28) : dir;
						this.workDirEl.title = dir;
					}
					this.saveLayout();
				}
			}
		});
		input.click();
	}

	// ======================== FEATURE: STATUS DETECTION (#2) ========================

	private setupStatusDetection(lt: LiveTerminal): void {
		let buffer = '';
		const stripAnsi = (s: string) => s
			.replace(/\x1b\[\?[0-9;]*[a-zA-Z]/g, '')  // Private mode sequences
			.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')     // CSI sequences
			.replace(/\x1b\][^\x07]*\x07/g, '')         // OSC sequences
			.replace(/\x1b[()][A-Z0-9]/g, '')           // Character set sequences
			.replace(/\x1b[=>]/g, '')                    // Keypad mode sequences
			.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ''); // Control chars (keep \n \r \t)

		// Append a timeline event, but (a) skip it if it repeats the previous
		// event's type within 2s and (b) cap the in-memory array. Claude's TUI
		// redraws its "? for shortcuts" footer on every spinner tick, so without
		// this guard onData would push thousands of identical 'input_needed'
		// events and grow lt.timeline unbounded — the main renderer memory leak.
		const addTimelineEvent = (type: TimelineEvent['type'], text: string) => {
			const last = lt.timeline[lt.timeline.length - 1];
			if (last && last.type === type && Date.now() - last.time < 2000) {
				return;
			}
			lt.timeline.push({ time: Date.now(), type, text });
			if (lt.timeline.length > 500) {
				lt.timeline = lt.timeline.slice(-500);
			}
			this.notchBridge.markDirty();
		};

		lt.dataListener = lt.instance.onData((data: string) => {
			buffer += data;
			lt.outputBuffer += data;
			if (lt.watching) { this.streamTerminal(lt, data); }

			// Remote Control auto-reconnect: keep the idle clock warm while a loop runs, and start
			// one when Claude says this terminal has no Remote Control. Two cases, both fixed by
			// typing /remote-control here:
			//   • a drop  — "Remote Control disconnected … run /remote-control to reconnect"
			//   • a steal — "Remote Control not started here · another Claude Code … already has
			//                Remote Control … run /remote-control to move it to this terminal"
			// The user only drives agents from Swarm, so a Swarm terminal should always own Remote
			// Control for its own conversation — claim it here. Auth drops ("run /login …") are
			// left for the user; a plain terminal running alone never sees the steal message.
			if (lt.engine === 'claude') {
				if (lt.remoteReconnect && !lt.remoteReconnect.done) { lt.remoteReconnect.lastOutputAt = Date.now(); }
				if (this.remoteReconnectEnabled()) {
					const tail = stripAnsi(buffer.split('\n').slice(-12).join('\n'));
					const drop = /Remote\s*Control\s*disconnected/i.test(tail) && /run\s*\/remote-control\s*to\s*reconnect/i.test(tail);
					const steal = /run\s*\/remote-control\s*to\s*move/i.test(tail) || /Remote\s*Control\s*not\s*started\s*here/i.test(tail);
					if ((drop || steal) && !/run\s*\/login/i.test(tail)) {
						this.beginRemoteReconnect(lt);
					}
				}
			}

			// Keep buffer at reasonable size
			if (buffer.length > 5000) {
				buffer = buffer.slice(-3000);
			}
			if (lt.outputBuffer.length > 50000) {
				lt.outputBuffer = lt.outputBuffer.slice(-30000);
			}

			// Session ID detection is now handled by detectSessionId() via filesystem polling

			// Explicit `/rename <name>` wins over everything. The CLI prints "Session renamed to: <name>",
			// but Claude Code 2.1.27x draws those spaces as cursor moves, so the stripped text reads
			// "Sessionrenamedto:<name>" and a literal match never fired — the header kept agent_NN.
			// Use the terminal line only as a trigger; the exact name comes from the transcript's
			// `custom-title` entry (which also keeps spaces the terminal text loses).
			if (!lt.isShell && /Session\s*renamed\s*to:/.test(stripAnsi(buffer))) {
				const now = Date.now();
				if (now - (this.renameChecks.get(lt) || 0) > 1500) {
					this.renameChecks.set(lt, now);
					for (const delay of [300, 1500]) { setTimeout(() => void this.syncAgentNameFromTranscript(lt), delay); }
				}
			}

			// Auto-name from first meaningful output (#5)
			if (!lt.autoNamed && !lt.isShell) {
				const match = buffer.match(/(?:^|\n)\s*>\s*(.{5,40})/);
				if (match) {
					const autoName = match[1].trim().replace(/[^a-zA-Z0-9_\- ]/g, '').substring(0, 20).replace(/\s+/g, '_').toLowerCase();
					// Reject names that look like a duration/elapsed-time stamp ("39m",
					// "1h_23m", "10s", etc.) — those leak in if a prompt happens to
					// start with a duration and confusingly replace the agent label.
					const looksLikeDuration = /^\d+(?:[hms]|hr|min|sec)(?:_\d+(?:[hms]|hr|min|sec))*$/i.test(autoName);
					if (autoName.length >= 3 && !looksLikeDuration) {
						lt.nameEl.textContent = autoName;
						lt.autoNamed = true;
						this.saveLayout();
					}
				}
			}

			// Timeline event tracking (#19)
			// Strip ANSI escape codes so patterns can match clean text
			const lastLines = stripAnsi(buffer.split('\n').slice(-10).join('\n'));

			// Detect status
			let newStatus: AgentStatus = lt.status;

			// A choice box is taller than ten lines, so it gets a longer look back than the other patterns.
			const choiceWindow = stripAnsi(buffer.split('\n').slice(-28).join('\n'));
			const needsInput = INPUT_PATTERNS.some(p => p.test(lastLines)) || looksLikeChoice(choiceWindow);
			const hasError = ERROR_PATTERNS.some(p => p.test(lastLines));

			if (needsInput) {
				newStatus = 'needs_input';
				addTimelineEvent('input_needed', 'waiting for input');
			} else if (hasError) {
				newStatus = 'error';
				addTimelineEvent('error', lastLines.trim().substring(0, 60));
			} else if (data.length > 2) {
				newStatus = 'working';
			}

			if (newStatus !== lt.status) {
				lt.status = newStatus;
				this.updateAgentStatusUI(lt);

				if (newStatus === 'needs_input' && lt.notifyEnabled) {
					this.scheduleNotification(lt);
				} else {
					this.cancelNotification(lt);
				}
			}

			// Notification badge (#14) — increment if not focused
			const idx = this.liveTerminals.indexOf(lt);
			if (idx !== this.focusedIdx && data.trim().length > 0) {
				lt.unreadCount++;
				lt.badgeEl.textContent = lt.unreadCount > 99 ? '99+' : String(lt.unreadCount);
				lt.badgeEl.style.display = lt.unreadCount > 0 ? 'inline-flex' : 'none';
			}
		});

		// Reset status to idle after no output for 3s
		let idleTimer: ReturnType<typeof setTimeout> | null = null;
		const origListener = lt.dataListener;
		const resetIdle = () => {
			if (idleTimer) {
				clearTimeout(idleTimer);
			}
			idleTimer = setTimeout(() => {
				if (lt.status === 'working') {
					lt.status = 'active';
					this.updateAgentStatusUI(lt);
				}
			}, 3000);
		};
		const idleListener = lt.instance.onData(() => resetIdle());
		lt.dataListener = {
			dispose: () => {
				if (idleTimer) {
					clearTimeout(idleTimer);
				}
				idleListener.dispose();
				origListener?.dispose();
			}
		};
	}

	// ======================== FEATURE: REMOTE CONTROL AUTO-RECONNECT ========================
	// When the home internet drops, the Claude sessions in Swarm's terminals lose Remote Control
	// and sit disconnected until someone retypes /remote-control in each one. This watches for that
	// drop and retypes it automatically — but only once the link is back AND the input box is idle
	// and empty, so it never lands in a session that is mid-turn or has text waiting in the prompt.

	private remoteReconnectEnabled(): boolean {
		return this._storageService.getBoolean(REMOTE_RECONNECT_KEY, StorageScope.APPLICATION, true);
	}

	private setRemoteReconnectEnabled(on: boolean): void {
		this._storageService.store(REMOTE_RECONNECT_KEY, on, StorageScope.APPLICATION, StorageTarget.MACHINE);
	}

	private logRemoteReconnect(lt: LiveTerminal, msg: string): void {
		const label = lt.nameEl?.textContent || 'agent';
		console.log(`[claudeSwarm] remote-control auto-reconnect [${label}]: ${msg}`);
	}

	/** Full rendered text of the terminal grid, spaces intact (unlike the redraw-mangled onData stream). */
	private readXtermText(lt: LiveTerminal): string {
		try {
			const xterm = (lt.instance as any).xterm;
			if (!xterm?.raw) { return ''; }
			const buf = xterm.raw.buffer.active;
			let text = '';
			for (let i = 0; i < buf.length; i++) {
				const line = buf.getLine(i);
				if (line) { text += line.translateToString(true) + '\n'; }
			}
			return text;
		} catch { return ''; }
	}

	/** Which Remote Control line is most recent on screen — decides whether a retry is still wanted. */
	private remoteControlState(lt: LiveTerminal): 'disconnected' | 'connected' | 'unknown' {
		const text = this.readXtermText(lt);
		if (!text) { return 'unknown'; }
		const findLast = (re: RegExp): number => { let idx = -1; for (const m of text.matchAll(re)) { idx = m.index ?? idx; } return idx; };
		// "Needs action" is either banner — the drop's "to reconnect" or the steal's "to move" /
		// "not started here". Success is a positive "connected" / "started here" line. Whichever
		// sits lower on screen is the live state. (The \s* gap in the positive form never spans the
		// "not" in "Remote Control not started here", so that banner can't read as connected.)
		const disc = Math.max(
			findLast(/run\s*\/remote-control\s*to\s*reconnect/ig),
			findLast(/run\s*\/remote-control\s*to\s*move/ig),
			findLast(/Remote\s*Control\s*not\s*started\s*here/ig),
		);
		const conn = Math.max(
			findLast(/Remote\s*Control\s*connected/ig),
			findLast(/Remote\s*Control\s*started\s*here/ig),
		);
		if (disc < 0 && conn < 0) { return 'unknown'; }
		return conn > disc ? 'connected' : 'disconnected';
	}

	/** True only when the CLI sits at an idle prompt with an empty input box — safe to type into. */
	private claudeInputBoxEmpty(lt: LiveTerminal): boolean {
		const text = this.readXtermText(lt);
		if (!text) { return false; } // can't read it → never risk clobbering typed text
		const lines = text.split('\n');
		const recent = lines.slice(-18).join('\n');
		// A busy turn shows a spinner / interrupt hint — not the moment to type.
		if (/esc to interrupt|tokens\b|Thinking…|Compacting|Running…/i.test(recent)) { return false; }
		// The idle prompt shows the "? for shortcuts" footer.
		if (!/for shortcuts/i.test(recent)) { return false; }
		const promptLine = [...lines].reverse().find(l => /[│|]\s*>/.test(l));
		if (!promptLine) { return false; }
		let m = promptLine.match(/>\s?(.*?)\s*[│|]\s*$/); // text between the prompt and the right border
		if (!m) { m = promptLine.match(/>\s?(.*)$/); }
		if (!m) { return false; }
		const content = m[1].trim();
		if (content === '') { return true; }
		// An empty box still shows a dim placeholder hint ("Try "…""); treat that as empty.
		if (/^Try\s+["“]/i.test(content)) { return true; }
		return false; // real typed text waiting → leave it alone
	}

	/** Resolve true once the network can reach Anthropic again (no-cors probe, offline-aware). */
	private async anthropicReachable(): Promise<boolean> {
		try {
			if (typeof navigator !== 'undefined' && (navigator as any)?.onLine === false) { return false; }
		} catch { /* no navigator */ }
		try {
			const ctl = new AbortController();
			const t = setTimeout(() => ctl.abort(), 4000);
			await fetch('https://api.anthropic.com/v1/health', { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
			clearTimeout(t);
			return true; // no-cors resolves (opaquely) whenever the host answered — link is up
		} catch {
			return false;
		}
	}

	private beginRemoteReconnect(lt: LiveTerminal): void {
		if (lt.remoteReconnect && !lt.remoteReconnect.done) { return; } // one loop per drop
		const st: RemoteReconnectState = { attempts: 0, timer: null, lastOutputAt: Date.now(), done: false };
		lt.remoteReconnect = st;
		this.logRemoteReconnect(lt, 'Remote Control is not active here — will claim it once the link is up and the box is idle');
		const BACKOFFS = [5000, 10000, 20000, 40000, 60000, 60000, 60000, 60000]; // after each send, before re-checking
		const MAX = BACKOFFS.length;
		const tick = async (): Promise<void> => {
			if (st.done) { return; }
			if (!this.liveTerminals.includes(lt)) { st.done = true; return; } // agent closed
			if (!this.remoteReconnectEnabled()) { this.logRemoteReconnect(lt, 'auto-reconnect turned off — stopping'); st.done = true; return; }

			// Verify before re-sending: /remote-control toggles, so a second send would turn a live link off.
			if (st.attempts > 0) {
				const state = this.remoteControlState(lt);
				if (state === 'connected') { this.logRemoteReconnect(lt, 'reconnected — Remote Control is back up'); st.done = true; return; }
				if (state !== 'disconnected') {
					this.logRemoteReconnect(lt, 'could not confirm it is still down — stopping rather than risk toggling it off');
					st.done = true; return;
				}
				if (st.attempts >= MAX) { this.logRemoteReconnect(lt, `still down after ${st.attempts} attempts — reconnect by hand with /remote-control`); st.done = true; return; }
			}

			const online = await this.anthropicReachable();
			const quiet = Date.now() - st.lastOutputAt > 3500;
			if (online && quiet && lt.status !== 'working' && this.claudeInputBoxEmpty(lt)) {
				try {
					lt.instance.sendText('/remote-control', true);
					st.attempts++;
					this.logRemoteReconnect(lt, `link is back + box idle — sent /remote-control (attempt ${st.attempts})`);
				} catch { st.done = true; return; } // pane gone
				st.timer = setTimeout(() => void tick(), BACKOFFS[Math.min(st.attempts - 1, BACKOFFS.length - 1)]);
			} else {
				st.timer = setTimeout(() => void tick(), 1500); // not ready yet — poll again, no attempt spent
			}
		};
		st.timer = setTimeout(() => void tick(), 1500);
	}

	private updateAgentStatusUI(lt: LiveTerminal): void {
		const color = STATUS_COLORS[lt.status];
		lt.dotEl.style.background = color;
		lt.statusEl.textContent = STATUS_LABELS[lt.status];
		lt.statusEl.style.color = color;

		// Update global status
		this.updateGlobalStatus();
	}

	private updateGlobalStatus(): void {
		const needsInput = this.liveTerminals.filter(lt => lt.status === 'needs_input').length;
		const errors = this.liveTerminals.filter(lt => lt.status === 'error').length;

		if (this.statusDotEl && this.statusTextEl) {
			if (needsInput > 0) {
				this.statusDotEl.style.background = C.amber;
				this.statusTextEl.textContent = `${needsInput} need input`;
			} else if (errors > 0) {
				this.statusDotEl.style.background = C.red;
				this.statusTextEl.textContent = `${errors} errors`;
			} else {
				this.statusDotEl.style.background = C.green;
				this.statusTextEl.textContent = 'all running';
			}
		}

		this.notchBridge.markDirty();
	}

	/**
	 * Snapshot every live terminal into the wire schema shared with the native
	 * notch app. Kept intentionally cheap — this runs on a throttled flush.
	 */
	private serializeNotch(): NotchPayload {
		const now = Date.now();
		this.notchIdMap.clear();
		const sessions: NotchSession[] = this.liveTerminals
			.filter(lt => !lt.isShell)
			.map(lt => {
				const firstCommand = lt.timeline.find(e => e.type === 'command');
				const last = lt.timeline[lt.timeline.length - 1];
				const started = lt.timeline.length > 0 ? lt.timeline[0].time : now;
				const id = this.notchBridge.idFor(lt);
				this.notchIdMap.set(id, lt);
				const projectName = this.workDir.split('/').filter(Boolean).pop() || 'agent';
				return {
					id,
					project: projectName,
					title: lt.nameEl.textContent ?? 'session',
					prompt: firstCommand?.text ?? '',
					activity: last?.text ?? '',
					status: lt.status,
					elapsedMs: now - started,
					unread: lt.unreadCount,
					sessionId: lt.sessionId,
					pendingPrompt: lt.status === 'needs_input'
						? extractPendingPrompt(lt.outputBuffer)
						: undefined,
					skipPermissions: lt.autoAccept,
				} satisfies NotchSession;
			});
		return { type: 'sessions', host: {}, sessions };
	}

	/** Route a command from the notch app back into the matching terminal.
	 * Resolves by Claude session id (notchi) first, then the legacy card id. */
	/**
	 * Terminal output for a watched agent, coalesced.
	 *
	 * Claude Code redraws its whole prompt on every keystroke, so raw `onData` arrives in hundreds of tiny
	 * chunks; sending each one floods the socket and the phone. 60 ms of output goes out as one message,
	 * which still reads as live.
	 */
	private streamTerminal(lt: LiveTerminal, data: string): void {
		lt.pendingOutput = (lt.pendingOutput ?? '') + data;
		if (lt.outputTimer) {
			return;
		}
		lt.outputTimer = setTimeout(() => {
			lt.outputTimer = undefined;
			const text = lt.pendingOutput ?? '';
			lt.pendingOutput = undefined;
			if (!text || !lt.watching) {
				return;
			}
			this.notchBridge.push({ type: 'terminal', id: this.notchBridge.idFor(lt), sessionId: lt.sessionId, text });
		}, 60);
	}

	private handleNotchCommand(cmd: NotchCommand): void {
		// Commands that don't target an existing agent.
		if (cmd.type === 'newAgent') {
			const m = this.readLaunchMode();
			this.launchAgentMode(m.effort, m.autoAccept, m.engine);
			return;
		}
		if (cmd.type === 'resume' && cmd.sessionId) {
			const sid = cmd.sessionId;
			void (async () => {
				const cwd = await this.findSessionCwd(sid);
				const m = this.readLaunchMode();
				const newLt = await this.addAgent(undefined, undefined, undefined, undefined, undefined, m.autoAccept, ['--resume', sid], cwd, m.effort);
				// Set the session id immediately so the notch shows it right away
				// (instead of waiting for filesystem session detection).
				if (newLt) {
					newLt.sessionId = sid;
					this.notchBridge.markDirty();
				}
			})();
			return;
		}
		const cmdSessionId = 'sessionId' in cmd ? cmd.sessionId : undefined;
		const cmdId = 'id' in cmd ? cmd.id : undefined;
		const lt = (cmdSessionId && this.liveTerminals.find(t => t.sessionId === cmdSessionId))
			|| (cmdId ? this.notchIdMap.get(cmdId) : undefined);
		if (!lt) {
			return;
		}
		switch (cmd.type) {
			case 'input':
				// Reply to the agent — answers plan-mode / y-n / free-form prompts.
				lt.instance.sendText(cmd.text, true);
				break;
			case 'watch':
				// Mirror this terminal on the phone: the scrollback now, then every byte as it arrives.
				lt.watching = cmd.on;
				if (cmd.on) {
					this.notchBridge.push({
						type: 'terminal', id: this.notchBridge.idFor(lt), sessionId: lt.sessionId,
						text: lt.outputBuffer.slice(-16000), replace: true,
						cols: lt.instance.cols, rows: lt.instance.rows,
					});
				} else if (lt.outputTimer) {
					clearTimeout(lt.outputTimer);
					lt.outputTimer = undefined;
					lt.pendingOutput = undefined;
				}
				break;
			case 'keys':
				// Raw keystrokes, exactly as if typed here: Enter is "\r", Esc "\u001b", Ctrl-C "\u0003",
				// the arrows "\u001b[A"… `input` stays for whole lines; this is what makes the phone a terminal.
				lt.instance.sendText(cmd.data, false);
				break;
			case 'focus':
				// Raise the Swarm window, then reveal + focus this agent's terminal.
				void this.nativeHostService.focusWindow();
				lt.card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
				lt.instance.focus();
				break;
			case 'chat':
				// Read the real conversation from the Claude Code transcript and
				// push it back to the notch for display.
				void this.sendNotchChat(cmd.id ?? cmd.sessionId ?? '', lt.sessionId);
				break;
			case 'skipPermissions':
				// Restart this agent with/without --dangerously-skip-permissions.
				void this.setSkipPermissions(lt, cmd.enabled);
				break;
			case 'rename':
				// Rename the agent from the notch — reflected in Swarm's grid.
				lt.nameEl.textContent = cmd.name;
				lt.autoNamed = true; // stop auto-naming from overwriting it
				this.saveLayout();
				this.notchBridge.markDirty();
				break;
		}
	}

	/** Restart an agent with/without --dangerously-skip-permissions, resuming its
	 * session — the same effect as the auto-accept toggle, driven from the notch. */
	private async setSkipPermissions(lt: LiveTerminal, enabled: boolean): Promise<void> {
		if (lt.engine === 'rovo' || lt.autoAccept === enabled) {
			return;
		}
		// Melo7y takes it live — no relaunch, so the conversation (including a hand-off chat with no
		// session id) stays. Ctrl+U clears any half-typed text before the command.
		if (isMelo7y(lt.engine)) {
			lt.autoAccept = enabled;
			this.rememberLaunchMode(lt.effort, enabled);
			try { lt.instance.sendText('\x15/auto ' + (enabled ? 'on' : 'off'), true); } catch { /* pane gone */ }
			this.saveLayout();
			return;
		}
		const savedSessionId = lt.sessionId;
		if (!savedSessionId) {
			return; // need a session id to resume
		}
		const keepEffort = lt.effort;
		const savedName = lt.nameEl.textContent || undefined;
		const savedGroup = lt.group;
		const savedNotify = lt.notifyEnabled;
		const savedTodos = lt.todos;
		const idx = this.liveTerminals.indexOf(lt);
		this.rememberLaunchMode(keepEffort, enabled);
		const resumeCwd = lt.engine === 'codex' || isMelo7y(lt.engine) ? lt.cwd : await this.findSessionCwd(savedSessionId);
		const launch: AgentLaunch = { engine: lt.engine, model: lt.model };
		this.removeAgent(lt);
		const resumeArgs = ['--resume', savedSessionId];
		if (enabled) {
			resumeArgs.push('--dangerously-skip-permissions');
		}
		const newLt = await this.addAgent(savedName, undefined, undefined, savedGroup, savedNotify, enabled, resumeArgs, resumeCwd, keepEffort, launch);
		if (newLt) {
			newLt.sessionId = savedSessionId;
			newLt.todos = savedTodos;
			if (idx >= 0 && idx < this.liveTerminals.length - 1) {
				const currentIdx = this.liveTerminals.indexOf(newLt);
				this.liveTerminals.splice(currentIdx, 1);
				this.liveTerminals.splice(idx, 0, newLt);
				if (this.grid && newLt.card.parentElement === this.grid) {
					const refNode = this.grid.children[idx] || null;
					this.grid.insertBefore(newLt.card, refNode);
				}
			}
			this.focusAgent(this.liveTerminals.indexOf(newLt));
		}
		this.saveLayout();
	}

	/** Read the last messages of a session's transcript and push them to the notch. */
	private async sendNotchChat(id: string, sessionId: string): Promise<void> {
		if (!sessionId) {
			this.notchBridge.push({ type: 'chat', id, messages: [] });
			return;
		}
		const messages = await this.readSessionMessages(sessionId, 12);
		this.notchBridge.push({ type: 'chat', id, messages });
	}

	/** Locate `<sessionId>.jsonl` under ~/.claude/projects and parse recent messages. */
	private async readSessionMessages(sessionId: string, limit: number): Promise<NotchChatMessage[]> {
		try {
			const target = (await this.findTranscript(sessionId))?.resource;
			if (!target) { return []; }

			// Read the tail of the file (transcripts can be large).
			const stat = await this.fileService.resolve(target, { resolveMetadata: true });
			const size = stat.size ?? 0;
			const window = 512 * 1024;
			const position = size > window ? size - window : 0;
			const buf = await this.fileService.readFile(target, { position, length: window });
			const text = buf.value.toString();

			const out: NotchChatMessage[] = [];
			for (const line of text.split('\n')) {
				const trimmed = line.trim();
				if (!trimmed || trimmed[0] !== '{') { continue; }
				let parsed: any;
				try { parsed = JSON.parse(trimmed); } catch { continue; }
				if (parsed.type !== 'user' && parsed.type !== 'assistant') { continue; }
				const content = parsed.message?.content;
				let textOut = '';
				if (typeof content === 'string') {
					textOut = content;
				} else if (Array.isArray(content)) {
					const parts: string[] = [];
					for (const b of content) {
						if (b?.type === 'text' && b.text) { parts.push(String(b.text)); }
						else if (b?.type === 'tool_use' && b.name) { parts.push(formatToolUse(b.name, b.input)); }
					}
					textOut = parts.join('\n');
				}
				textOut = stripAnsiText(textOut).replace(/\n{3,}/g, '\n\n').trim();
				if (!textOut) { continue; }
				// Skip command wrappers / tool-result plumbing / pasted terminal noise.
				if (textOut.startsWith('<') || textOut.startsWith('[{') || isTerminalNoise(textOut)) { continue; }
				out.push({ role: parsed.type, text: textOut.substring(0, 600) });
			}
			return out.slice(-limit);
		} catch (e) {
			return [];
		}
	}

	// ======================== FEATURE: MAC NOTIFICATIONS ========================

	/**
	 * Tell him an agent is waiting — once, by name, and only when it's worth telling.
	 *
	 * The status is a guess read from the terminal, and it flickers: a banner fired on every flip
	 * stacked up one per agent, most of them for agents that carried on by themselves a second
	 * later. So a banner waits for the agent to still be waiting after a moment, never repeats for
	 * the same agent inside a minute, is skipped when he is already looking at that agent, replaces
	 * that agent's previous banner instead of stacking, and clears itself after a minute.
	 */
	private static readonly NOTIFY_SETTLE_MS = 3000;
	private static readonly NOTIFY_COOLDOWN_MS = 60000;
	private static readonly NOTIFY_AUTO_CLEAR_MS = 60000;

	private readonly notifyTimers = new WeakMap<LiveTerminal, ReturnType<typeof setTimeout>>();
	private readonly notifyLastSent = new WeakMap<LiveTerminal, number>();

	private cancelNotification(lt: LiveTerminal): void {
		const pending = this.notifyTimers.get(lt);
		if (pending) {
			clearTimeout(pending);
			this.notifyTimers.delete(lt);
		}
	}

	private scheduleNotification(lt: LiveTerminal): void {
		this.cancelNotification(lt);
		const timer = setTimeout(() => {
			this.notifyTimers.delete(lt);
			// Still waiting? A flicker has resolved itself by now
			if (lt.status !== 'needs_input' || !this.liveTerminals.includes(lt)) {
				return;
			}
			// Nothing to announce about the agent he is already watching
			const win = getActiveWindow();
			const isWatching = win.document.hasFocus() && this.liveTerminals.indexOf(lt) === this.focusedIdx;
			if (isWatching) {
				return;
			}
			const last = this.notifyLastSent.get(lt) ?? 0;
			if (Date.now() - last < ClaudeSwarmEditor.NOTIFY_COOLDOWN_MS) {
				return;
			}
			this.notifyLastSent.set(lt, Date.now());
			this.sendNotification(lt);
		}, ClaudeSwarmEditor.NOTIFY_SETTLE_MS);
		this.notifyTimers.set(lt, timer);
	}

	private sendNotification(lt: LiveTerminal): void {
		const name = lt.nameEl.textContent || 'Agent';
		try {
			const notification = new Notification(name, {
				body: 'Waiting for you',
				// One banner per agent: a newer one replaces that agent's old one
				tag: `claudeSwarm.${lt.sessionId || name}`,
				silent: false,
			});
			notification.onclick = () => {
				getActiveWindow().focus();
				const idx = this.liveTerminals.indexOf(lt);
				if (idx >= 0) {
					this.focusAgent(idx);
				}
				notification.close();
			};
			setTimeout(() => notification.close(), ClaudeSwarmEditor.NOTIFY_AUTO_CLEAR_MS);
		} catch {
			// Notifications not available
		}
	}

	// ======================== FEATURE: ZOOM / TILE (#3) ========================

	/** Maximize the given agents side by side. */
	private tileAgents(lts: LiveTerminal[]): void {
		this.tiled = [...lts];
		this.applyTileLayout();
		this.saveLayout();
	}

	private toggleTile(lt: LiveTerminal): void {
		const slot = this.tiled.indexOf(lt);
		if (slot >= 0) {
			this.tiled.splice(slot, 1);
		} else {
			this.tiled.push(lt);
		}
		this.applyTileLayout();
		this.saveLayout();
	}

	private applyTileLayout(): void {
		if (!this.grid) {
			return;
		}
		// Establishing the side-by-side layer drops any full-view layer sitting on top of it.
		this.fullView = undefined;
		// Tiling is only a layout change. Keep the Swarm toolbar mounted so
		// History, Search, Restore and the agent switcher work after a header
		// double-click exactly as they do when tiling is entered by the button.
		if (this.topBar) {
			this.topBar.style.display = 'flex';
		}
		this.tiled = this.tiled.filter(t => this.liveTerminals.includes(t));
		if (this.tiled.length === 0) {
			this.exitTile();
			return;
		}
		// Resize handles belong to the normal grid; exitTile() rebuilds them
		this.grid.querySelectorAll('.col-resize-handle, .row-resize-handle').forEach(h => h.remove());
		this.grid.style.gridTemplateColumns = `repeat(${this.tiled.length}, minmax(0, 1fr))`;
		this.grid.style.gridTemplateRows = 'minmax(0, 1fr)';
		for (const lt of this.liveTerminals) {
			const slot = this.tiled.indexOf(lt);
			// NOTE: cards are created with display:flex in their inline cssText. Setting
			// display='' would DELETE that and drop the card to display:block, which
			// breaks the header/terminal/inputbar column — always restore to 'flex'.
			lt.card.style.display = slot >= 0 ? 'flex' : 'none';
			lt.card.style.gridColumn = slot >= 0 ? String(slot + 1) : '';
			lt.card.style.gridRow = slot >= 0 ? '1' : '';
		}
		this.renderTileBar();
		// The tile bar is a new fixed-height sibling. Recompute the grid height
		// now so it cannot overlap or squeeze the toolbar out of view.
		this.applyGridHeight();
		this.relayoutAfterGridChange();
	}

	/** Back to the normal grid with every agent visible. */
	private exitTile(): void {
		this.fullView = undefined;
		this.tiled = [];
		if (this.tileBar) {
			this.tileBar.style.display = 'none';
		}
		if (!this.grid) {
			return;
		}
		for (const lt of this.liveTerminals) {
			lt.card.style.display = 'flex';
			lt.card.style.gridColumn = '';
			lt.card.style.gridRow = '';
		}
		this.applyColumnTemplate();
		this.updateGridRowHeight();
		this.applyGridHeight();
		this.relayoutAfterGridChange();
		this.saveLayout();
	}

	/** An agent was created: restarts refill the tile they left, new agents join a tiled view if there's room. */
	private onAgentAddedForTile(lt: LiveTerminal): void {
		const vacancy = this.tileVacancy;
		this.tileVacancy = undefined;
		if (vacancy && Date.now() - vacancy.at < 10000) {
			this.tiled.splice(Math.min(vacancy.slot, this.tiled.length), 0, lt);
		} else if (this.tiled.length) {
			this.tiled.push(lt);
		} else {
			return;
		}
		// In full view the new agent just joins the side-by-side underneath; don't disturb the full-view layer.
		if (this.fullView) {
			return;
		}
		this.applyTileLayout();
	}

	/**
	 * FULL VIEW — show just this agent, on top of the current view. It does not touch `this.tiled`,
	 * so a side-by-side selection underneath survives untouched and `exitFullView()` returns to it.
	 */
	private enterFullView(lt: LiveTerminal): void {
		if (!this.grid || !this.liveTerminals.includes(lt)) {
			return;
		}
		this.fullView = lt;
		if (this.topBar) {
			this.topBar.style.display = 'flex';
		}
		// Resize handles belong to the normal grid; exitTile()/applyTileLayout() rebuild them.
		this.grid.querySelectorAll('.col-resize-handle, .row-resize-handle').forEach(h => h.remove());
		this.grid.style.gridTemplateColumns = 'minmax(0, 1fr)';
		this.grid.style.gridTemplateRows = 'minmax(0, 1fr)';
		for (const t of this.liveTerminals) {
			const on = t === lt;
			// display must go back to 'flex', never '' — see the note in applyTileLayout().
			t.card.style.display = on ? 'flex' : 'none';
			t.card.style.gridColumn = on ? '1' : '';
			t.card.style.gridRow = on ? '1' : '';
		}
		this.renderTileBar();
		this.applyGridHeight();
		this.relayoutAfterGridChange();
	}

	/** Leave full view, back to the layer beneath it: side-by-side if one is selected, otherwise the grid. */
	private exitFullView(): void {
		if (!this.fullView) {
			return;
		}
		this.fullView = undefined;
		if (this.tiled.length) {
			this.applyTileLayout();
		} else {
			this.exitTile();
		}
	}

	/**
	 * Swarm's own scrollbars.
	 *
	 * A scrollable strip in a dark bar got the platform's default scrollbar — a full-width light
	 * grey track that swamped the bar it sat in and made the chips above it unreadable. These are
	 * overlay scrollbars: no track, a thumb that is barely there until you point at it, and no
	 * space taken from the content. Injected once; pseudo-elements cannot be set inline, which is
	 * why this needs a stylesheet at all.
	 */
	private ensureScrollbarStyles(): void {
		const win = getActiveWindow();
		if (win.document.getElementById('claude-swarm-scrollbars')) { return; }
		const style = win.document.createElement('style');
		style.id = 'claude-swarm-scrollbars';
		style.textContent = `
			.claude-swarm-scroll { scrollbar-width: thin; scrollbar-color: ${C.borderSecondary} transparent; }
			.claude-swarm-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
			.claude-swarm-scroll::-webkit-scrollbar-track { background: transparent; }
			.claude-swarm-scroll::-webkit-scrollbar-corner { background: transparent; }
			.claude-swarm-scroll::-webkit-scrollbar-thumb {
				background: ${C.borderSecondary};
				border-radius: 4px;
				border: 2px solid transparent;
				background-clip: content-box;
			}
			.claude-swarm-scroll::-webkit-scrollbar-thumb:hover { background: ${C.textMuted}; background-clip: content-box; }
			/* Nothing to drag, nothing to draw. */
			.claude-swarm-scroll::-webkit-scrollbar-thumb:vertical:active,
			.claude-swarm-scroll::-webkit-scrollbar-thumb:horizontal:active { background: ${C.textTertiary}; background-clip: content-box; }
			/* Scrolls, but shows no scrollbar at all — for the tab strip. */
			.claude-swarm-scroll-none { scrollbar-width: none; -ms-overflow-style: none; }
			.claude-swarm-scroll-none::-webkit-scrollbar { width: 0; height: 0; display: none; }
		`;
		win.document.head.appendChild(style);
	}

	private renderTileBar(): void {
		const bar = this.tileBar;
		if (!bar) {
			return;
		}
		bar.replaceChildren();
		bar.style.display = 'flex';
		this.ensureScrollbarStyles();

		// FULL VIEW layer: just the agent's name and a way back to whatever is underneath.
		if (this.fullView) {
			const name = this.fullView.nameEl.textContent || 'Agent';
			bar.appendChild(mkSpan(`\u26F6 ${name}`, `font-size:11px;color:${C.textPrimary};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0`));
			const underneath = this.tiled.length ? 'side-by-side' : 'grid';
			const exit = mkSpan(`\u229E Back to ${underneath}`, `font-size:11px;color:${C.textSecondary};cursor:pointer;padding:2px 8px;flex-shrink:0`);
			exit.title = `Leave full view, back to the ${underneath}`;
			exit.addEventListener('mouseenter', () => { exit.style.color = C.textPrimary; });
			exit.addEventListener('mouseleave', () => { exit.style.color = C.textSecondary; });
			exit.addEventListener('click', () => this.exitFullView());
			bar.appendChild(exit);
			return;
		}

		const chips = mkDiv('display:flex;gap:4px;overflow-x:auto;flex:1;min-width:0');
		chips.classList.add('claude-swarm-scroll-none');
		// Vertical wheel / trackpad scrolls the strip sideways, since it only overflows horizontally.
		chips.addEventListener('wheel', (e) => {
			const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
			if (d !== 0) { chips.scrollLeft += d; e.preventDefault(); }
		}, { passive: false });
		// Each chip paints its own background rather than borrowing the bar's. A chip that only
		// has a border is legible exactly as long as whatever is behind it stays dark.
		const mkChip = (lt: LiveTerminal, inTile: boolean): HTMLElement => {
			const chip = mkSpan(`${inTile ? '\u2715' : '+'} ${lt.nameEl.textContent || ''}`, `font-size:11px;padding:2px 8px;border-radius:3px;white-space:nowrap;cursor:grab;background-color:${inTile ? C.bgActive : C.bgElevated};border:1px solid ${inTile ? C.accent : C.borderSecondary};color:${inTile ? C.textPrimary : C.textSecondary}`);
			chip.title = inTile ? 'Drag to reorder \u00B7 click to remove from side-by-side' : 'Drag to reorder \u00B7 click to add to side-by-side';
			chip.addEventListener('click', () => {
				// A drag ends with a click on the same chip; ignore it so a reorder doesn't also toggle the pane.
				if (Date.now() - this.tileChipDragAt < 250) { return; }
				this.toggleTile(lt);
			});
			(chip as HTMLElement & { __lt?: LiveTerminal }).__lt = lt;
			chip.dataset.chipOpen = inTile ? '1' : '0';
			this.wireChipReorder(chip, chips, inTile);
			return chip;
		};
		// Open chips first, in pane order (so they match the side-by-side view); then the closed "+ add"
		// chips in agent order. BOTH groups drag to reorder \u2014 open ones reorder the panes, closed ones
		// reorder their place in the agent list \u2014 each within its own group.
		for (const lt of this.tiled) {
			chips.appendChild(mkChip(lt, true));
		}
		for (const lt of this.liveTerminals) {
			if (!this.tiled.includes(lt)) {
				chips.appendChild(mkChip(lt, false));
			}
		}
		bar.appendChild(chips);
		const back = mkSpan('\u229E Back to grid', `font-size:11px;color:${C.textSecondary};cursor:pointer;padding:2px 8px;flex-shrink:0`);
		back.title = 'Back to the grid with all agents';
		back.addEventListener('mouseenter', () => { back.style.color = C.textPrimary; });
		back.addEventListener('mouseleave', () => { back.style.color = C.textSecondary; });
		back.addEventListener('click', () => this.exitTile());
		bar.appendChild(back);
	}

	/**
	 * Drag a chip left/right to reorder it. Pointer events (not HTML5 drag-and-drop), to dodge VS Code's
	 * editor drop overlays \u2014 the same reason the favourites list reorders this way. A chip only reorders
	 * within its own group: an open chip (in the side-by-side view) reorders the panes; a closed "+ add"
	 * chip reorders its place in the agent list. On drop, the matching order is committed.
	 */
	private wireChipReorder(chip: HTMLElement, strip: HTMLElement, open: boolean): void {
		const sel = `[data-chip-open="${open ? '1' : '0'}"]`;
		chip.addEventListener('mousedown', (e) => {
			if (e.button !== 0) { return; }
			e.preventDefault();
			const startX = e.clientX;
			const startY = e.clientY;
			let moved = false;
			const doc = getActiveWindow().document;
			const onMove = (ev: MouseEvent) => {
				if (!moved) {
					if (Math.abs(ev.clientX - startX) < 5 && Math.abs(ev.clientY - startY) < 5) { return; }
					moved = true;
					chip.style.opacity = '0.6';
					chip.style.cursor = 'grabbing';
				}
				const over = doc.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
				const overChip = over?.closest(sel) as HTMLElement | null;
				if (overChip && overChip !== chip) {
					const r = overChip.getBoundingClientRect();
					const before = ev.clientX < r.left + r.width / 2;
					strip.insertBefore(chip, before ? overChip : overChip.nextSibling);
				}
			};
			const onUp = () => {
				doc.removeEventListener('mousemove', onMove, true);
				doc.removeEventListener('mouseup', onUp, true);
				chip.style.opacity = '';
				chip.style.cursor = 'grab';
				if (!moved) { return; }
				this.tileChipDragAt = Date.now();
				// The group's new left-to-right order, read from the chips in the strip.
				const dropped: LiveTerminal[] = [];
				strip.querySelectorAll(sel).forEach((el) => {
					const t = (el as HTMLElement & { __lt?: LiveTerminal }).__lt;
					if (t) { dropped.push(t); }
				});
				if (open) {
					// Reorder the panes: this.tiled takes the open chips' new order.
					if (dropped.length === this.tiled.length) {
						this.tiled = dropped.filter(t => this.tiled.includes(t));
						this.applyTileLayout();
						this.saveLayout();
					}
					return;
				}
				// Reorder the closed agents inside liveTerminals, leaving the open ones where they are,
				// and move their cards to match so the grid underneath stays in the same order.
				const closedCount = this.liveTerminals.filter(t => !this.tiled.includes(t)).length;
				if (dropped.length !== closedCount) { return; }
				let i = 0;
				const next = this.liveTerminals.map(t => (this.tiled.includes(t) ? t : dropped[i++]));
				this.liveTerminals.splice(0, this.liveTerminals.length, ...next);
				if (this.grid) {
					for (const t of next) { this.grid.appendChild(t.card); }
				}
				this.applyTileLayout();
				this.saveLayout();
			};
			doc.addEventListener('mousemove', onMove, true);
			doc.addEventListener('mouseup', onUp, true);
		});
	}

	private relayoutAfterGridChange(): void {
		// Re-layout terminals — staggered, because the grid takes a moment to settle
		// after the span change, and snap each viewport to the bottom so the TUI
		// status rows (context meter etc.) stay in view at the new size.
		// setVisible(true) BEFORE layout is what actually re-fits the columns: a terminal that
		// was in a small tile keeps its old narrow width otherwise, so maximizing it (full view
		// or a single tile) left the text wrapped narrow — `/Users/me/Githu`↵`b/…`. A final
		// pass at 1000ms catches the slow settle. Only the visible card measures > 0.
		for (const delay of [50, 250, 600, 1000]) {
			setTimeout(() => {
				for (const lt of this.liveTerminals) {
					const rect = lt.termMount.getBoundingClientRect();
					if (rect.width > 0 && rect.height > 0) {
						lt.instance.setVisible(true);
						lt.instance.layout(new Dimension(rect.width, rect.height));
						try { (lt.instance as any).xterm?.raw?.scrollToBottom?.(); } catch { /* xterm not ready */ }
					}
				}
			}, delay);
		}
	}

	// ======================== FEATURE: MINIMAP (#11) ========================

	public _toggleMinimap(): void {
		this.minimapMode = !this.minimapMode;
		for (const lt of this.liveTerminals) {
			if (this.minimapMode) {
				lt.termMount.style.display = 'none';
				lt.inputBar.style.display = 'none';
				// Show last line of output as preview
				const lastLine = lt.outputBuffer.split('\n').filter(l => l.trim()).pop() || '';
				const preview = lt.card.querySelector('.minimap-preview') as HTMLElement || (() => {
					const p = mkDiv(`padding:4px 12px;font-size:10px;color:${C.textMuted};overflow:hidden;white-space:nowrap;text-overflow:ellipsis;flex:1`);
					p.classList.add('minimap-preview');
					lt.card.insertBefore(p, lt.inputBar);
					return p;
				})();
				preview.textContent = lastLine.substring(0, 80);
				preview.style.display = '';
			} else {
				lt.termMount.style.display = '';
				lt.inputBar.style.display = 'flex';
				const preview = lt.card.querySelector('.minimap-preview') as HTMLElement;
				if (preview) {
					preview.style.display = 'none';
				}
			}
		}

		if (this.grid) {
			if (this.minimapMode) {
				// Fixed compact rows; terminals are hidden so wheel-scrolling works
				this.grid.style.gridTemplateRows = '';
				this.grid.style.gridAutoRows = '60px';
				this.grid.style.overflow = 'auto';
			} else {
				this.grid.style.overflow = 'hidden';
				this.updateGridRowHeight();
			}
		}

		setTimeout(() => {
			if (!this.minimapMode) {
				for (const lt of this.liveTerminals) {
					const rect = lt.termMount.getBoundingClientRect();
					if (rect.width > 0 && rect.height > 0) {
						lt.instance.layout(new Dimension(rect.width, rect.height));
					}
				}
			}
		}, 50);
	}

	// ======================== FEATURE: SEARCH (#12) ========================

	private toggleSearch(): void {
		this.searchMode = !this.searchMode;
		if (this.searchContainer) {
			this.searchContainer.style.display = this.searchMode ? 'flex' : 'none';
		}
		this.refitGrid();
		if (this.searchMode && this.searchInput) {
			this.searchInput.focus();
			this.searchInput.value = '';
		} else {
			// Clear highlights
			for (const lt of this.liveTerminals) {
				lt.card.style.opacity = '';
			}
		}
	}

	private onSearchInput(): void {
		const query = this.searchInput?.value.toLowerCase() || '';
		if (!query) {
			for (const lt of this.liveTerminals) {
				lt.card.style.opacity = '';
			}
			return;
		}

		for (const lt of this.liveTerminals) {
			const nameMatch = (lt.nameEl.textContent || '').toLowerCase().includes(query);
			const bufferMatch = lt.outputBuffer.toLowerCase().includes(query);
			lt.card.style.opacity = (nameMatch || bufferMatch) ? '' : '0.3';
		}
	}

	// ======================== FEATURE: TIMELINE (#19) ========================

	public _toggleTimeline(): void {
		this.timelineMode = !this.timelineMode;
		if (this.timelineContainer) {
			this.timelineContainer.style.display = this.timelineMode ? 'block' : 'none';
			if (this.timelineMode) {
				this.renderTimeline();
			}
		}
		this.refitGrid();
	}

	/** Recompute row heights and terminal dimensions after the grid's available height changes */
	private refitGrid(): void {
		this.applyGridHeight();
		if (!this.minimapMode) {
			this.updateGridRowHeight();
		}
		this.relayoutTerminals();
		this.positionColumnHandles();
		setTimeout(() => {
			this.relayoutTerminals();
			this.positionRowHandles();
		}, 50);
	}

	private toggleHistory(): void {
		this.historyMode = !this.historyMode;
		if (this.historyMode) {
			if (this.historyContainer) { this.historyContainer.remove(); }
			const el = document.createElement('div');
			el.id = 'claude-swarm-history-panel';
			el.style.cssText = `position:fixed;top:0;right:0;bottom:0;width:300px;background:var(--vscode-editor-background, #1E1E1E);border-left:1px solid var(--vscode-editorGroup-border, #444);font-family:var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);overflow-y:hidden;display:flex;flex-direction:column;z-index:99999`;

			// Resize handle on left edge
			const resizeHandle = document.createElement('div');
			resizeHandle.style.cssText = 'position:absolute;top:0;left:-3px;bottom:0;width:6px;cursor:col-resize;z-index:100000';
			resizeHandle.addEventListener('mousedown', (e) => {
				e.preventDefault();
				const startX = e.clientX;
				const startW = el.offsetWidth;
				const onMove = (ev: MouseEvent) => {
					const newW = Math.max(200, Math.min(600, startW + (startX - ev.clientX)));
					el.style.width = `${newW}px`;
				};
				const onUp = () => {
					getActiveWindow().document.removeEventListener('mousemove', onMove);
					getActiveWindow().document.removeEventListener('mouseup', onUp);
				};
				getActiveWindow().document.addEventListener('mousemove', onMove);
				getActiveWindow().document.addEventListener('mouseup', onUp);
			});
			el.appendChild(resizeHandle);

			this.historyContainer = el;
			getActiveWindow().document.body.appendChild(el);
			this.renderHistory();
		} else {
			const existing = getActiveWindow().document.getElementById('claude-swarm-history-panel');
			if (existing) { existing.remove(); }
			this.historyContainer = undefined;
			clearInterval(this.historyLiveTimer);
			this.historyLiveTimer = undefined;
		}
	}

	// ======================== RESTORE AGENTS ========================

	private toggleRestorePanel(): void {
		if (this.restoreContainer) {
			this.restoreContainer.remove();
			this.restoreContainer = undefined;
			return;
		}
		if (this.historyMode) { this.toggleHistory(); }
		const el = document.createElement('div');
		el.style.cssText = `position:fixed;top:0;right:0;bottom:0;width:340px;background:var(--vscode-editor-background, #1E1E1E);border-left:1px solid var(--vscode-editorGroup-border, #444);overflow-y:auto;display:flex;flex-direction:column;z-index:99999`;
		this.restoreContainer = el;
		getActiveWindow().document.body.appendChild(el);
		void this.renderRestorePanel(el);
	}

	private async renderRestorePanel(el: HTMLElement): Promise<void> {
		const fg = 'var(--vscode-foreground,#CCC)';
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const border = 'var(--vscode-editorGroup-border,#444)';
		const hover = 'var(--vscode-list-hoverBackground,#2A2D2E)';
		el.replaceChildren();

		const head = mkDiv(`display:flex;justify-content:space-between;align-items:center;padding:8px 12px;flex-shrink:0`);
		head.appendChild(mkSpan('RESTORE AGENTS', `font-size:11px;font-weight:700;color:${fg};letter-spacing:0.3px`));
		const close = mkSpan('', `font-size:14px;color:${muted};cursor:pointer`);
		close.className = 'codicon codicon-close';
		close.addEventListener('click', () => this.toggleRestorePanel());
		head.appendChild(close);
		el.appendChild(head);
		const body = mkDiv('display:flex;flex-direction:column;gap:2px;padding-bottom:16px');
		body.appendChild(mkSpan('Loading…', `padding:12px;font-size:12px;color:${muted}`));
		el.appendChild(body);

		const openIds = new Set(this.liveTerminals.filter(t => !t.isShell && t.sessionId).map(t => t.sessionId));
		const ago = (ts: number) => {
			const m = Math.floor((Date.now() - ts) / 60000);
			return m < 1 ? 'now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
		};
		const section = (label: string, hint: string) => {
			const s = mkDiv(`padding:12px 12px 4px;border-top:1px solid ${border};margin-top:6px`);
			s.appendChild(mkSpan(label, `display:block;font-size:11px;font-weight:600;color:${fg}`));
			s.appendChild(mkSpan(hint, `display:block;font-size:11px;color:${muted};line-height:1.4;margin-top:2px`));
			body.appendChild(s);
		};
		const actionBtn = (label: string, fn: () => void) => {
			const b = mkSpan(label, `font-size:11px;color:${fg};border:1px solid ${border};border-radius:3px;padding:2px 8px;cursor:pointer;white-space:nowrap`);
			b.addEventListener('mouseenter', () => { b.style.background = hover; });
			b.addEventListener('mouseleave', () => { b.style.background = ''; });
			b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
			return b;
		};
		const reopen = async (items: Array<{ sessionId: string; name?: string; autoAccept?: boolean; effort?: string; group?: string; notifyEnabled?: boolean; engine?: AgentEngine; model?: string; cwd?: string }>) => {
			this.toggleRestorePanel();
			for (const it of items) {
				if (!it.sessionId || this.liveTerminals.some(t => t.sessionId === it.sessionId)) { continue; }
				let cwd = it.cwd;
				if (!it.engine || it.engine === 'claude') {
					try { cwd = await this.findSessionCwd(it.sessionId); } catch { /* default workDir */ }
				}
				const name = it.name && !/^agent_\d+$/.test(it.name) ? it.name : undefined;
				const lt = await this.addAgent(name, undefined, undefined, it.group, it.notifyEnabled, it.autoAccept, ['--resume', it.sessionId], cwd, it.effort, { engine: it.engine ?? 'claude', model: it.model });
				if (lt) { lt.sessionId = it.sessionId; }
			}
			this.relayoutAllTerminals();
			this.saveLayout();
		};

		const [snapshots, claudeSessions, melo7ySessions] = await Promise.all([this.loadLayoutSnapshots(), this.loadClaudeSessions(), this.loadMelo7ySessions()]);
		const sessions = [...claudeSessions, ...melo7ySessions];
		if (this.restoreContainer !== el) { return; }
		body.replaceChildren();

		// ── Saved grids ──
		section('Saved grids', 'Every time the set of open agents changed. Restore brings back the agents from that grid that are not open now.');
		const grids = snapshots.filter(g => g.cards.some(c => !c.isShell && c.sessionId && !openIds.has(c.sessionId))).slice(0, 12);
		if (grids.length === 0) {
			body.appendChild(mkSpan('Nothing to restore — every saved agent is open.', `padding:6px 12px;font-size:12px;color:${muted}`));
		}
		for (const g of grids) {
			const agents = g.cards.filter(c => !c.isShell && c.sessionId);
			const missing = agents.filter(c => !openIds.has(c.sessionId));
			const row = mkDiv(`display:flex;align-items:flex-start;gap:8px;padding:6px 12px`);
			const info = mkDiv('flex:1;min-width:0');
			info.appendChild(mkSpan(`${ago(g.savedAt || 0)} · ${agents.length} agent${agents.length === 1 ? '' : 's'}${missing.length !== agents.length ? ` · ${missing.length} not open` : ''}`, `display:block;font-size:12px;color:${fg}`));
			info.appendChild(mkSpan(agents.map(c => c.name).join(', '), `display:block;font-size:11px;color:${muted};line-height:1.4;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical`));
			row.appendChild(info);
			row.appendChild(actionBtn(`Restore ${missing.length}`, () => void reopen(missing)));
			body.appendChild(row);
		}

		// ── Recent chats ──
		const cutoff = Date.now() - 24 * 60 * 60 * 1000;
		const recent = sessions.filter(sess => sess.timestamp >= cutoff && !openIds.has(sess.sessionId)).slice(0, 30);
		section('Recent chats, not open', 'Chats active in the last 24 hours. Each reopens with the name it was given with /rename.');
		if (recent.length === 0) {
			body.appendChild(mkSpan('No recent chats that are closed.', `padding:6px 12px;font-size:12px;color:${muted}`));
			return;
		}
		const picked = new Set<string>();
		const openSel = actionBtn('Reopen selected', () => void reopen(recent.filter(r => picked.has(r.sessionId)).map(r => ({ sessionId: r.sessionId }))));
		const bar = mkDiv('display:flex;gap:6px;padding:4px 12px 6px');
		bar.appendChild(openSel);
		bar.appendChild(actionBtn(`Reopen all ${recent.length}`, () => void reopen(recent.map(r => ({ sessionId: r.sessionId })))));
		body.appendChild(bar);
		for (const r of recent) {
			const row = mkDiv(`display:flex;align-items:center;gap:8px;padding:4px 12px;cursor:pointer`);
			const cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.addEventListener('click', (e) => e.stopPropagation());
			cb.addEventListener('change', () => { if (cb.checked) { picked.add(r.sessionId); } else { picked.delete(r.sessionId); } });
			row.addEventListener('click', () => { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); });
			const info = mkDiv('flex:1;min-width:0');
			const title = mkSpan(r.firstMessage, `display:block;font-size:12px;color:${fg};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`);
			info.appendChild(title);
			info.appendChild(mkSpan(`${ago(r.timestamp)} · ${r.project}`, `display:block;font-size:11px;color:${muted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`));
			row.appendChild(cb);
			row.appendChild(info);
			body.appendChild(row);
			// Show the /rename name when there is one — that is what the agent will be called
			void this.sessionCustomTitle(r.sessionId).then(t => { if (t) { title.textContent = `${t} — ${r.firstMessage}`; } });
		}
	}

	private renderHistory(): void {
		if (!this.historyContainer) { return; }
		this.historyContainer.replaceChildren();
		const $ = this.historyContainer;

		const fg = 'var(--vscode-foreground,#CCC)';
		const muted = 'var(--vscode-descriptionForeground,#888)';

		// ── Header: History 27 · + New · refresh · close ──
		const row1 = mkDiv(`display:flex;justify-content:space-between;align-items:center;padding:12px 10px 10px 14px;flex-shrink:0`);
		const title = mkDiv('display:flex;align-items:baseline;gap:8px');
		title.appendChild(mkSpan('History', `font-size:13px;font-weight:600;color:${T.fg}`));
		const totalEl = mkSpan('', `font-size:10px;color:${T.faint};font-family:${C.font}`);
		title.appendChild(totalEl);
		row1.appendChild(title);
		const icons = mkDiv('display:flex;align-items:center;gap:4px');
		const newBtn = mkDiv(`display:flex;align-items:center;gap:4px;padding:3px 8px 3px 6px;border-radius:5px;background:${C.accent};color:#1A1A1A;font-size:11px;font-weight:600;cursor:pointer`);
		const plus = mkSpan('', 'font-size:12px');
		plus.className = 'codicon codicon-add';
		newBtn.append(plus, mkSpan('New', ''));
		newBtn.title = 'New session';
		newBtn.addEventListener('mouseenter', () => { newBtn.style.filter = 'brightness(1.1)'; });
		newBtn.addEventListener('mouseleave', () => { newBtn.style.filter = ''; });
		newBtn.addEventListener('click', () => { this.toggleHistory(); const m = this.readLaunchMode(); this.launchAgentMode(m.effort, m.autoAccept, m.engine); });
		icons.appendChild(newBtn);
		const mkI = (cls: string, tip: string, fn: () => void) => {
			const b = mkSpan('', `font-size:14px;color:${muted};cursor:pointer;padding:4px;border-radius:5px`);
			b.className = `codicon codicon-${cls}`;
			b.title = tip;
			b.addEventListener('click', fn);
			b.addEventListener('mouseenter', () => { b.style.color = fg; });
			b.addEventListener('mouseleave', () => { b.style.color = muted; });
			return b;
		};
		icons.appendChild(mkI('refresh', 'Refresh', () => this.renderHistory()));
		icons.appendChild(mkI('close', 'Close', () => this.toggleHistory()));
		row1.appendChild(icons);
		$.appendChild(row1);

		// ── Search: always visible, focused on open so typing filters straight away ──
		const searchWrap = mkDiv(`padding:0 12px 10px;flex-shrink:0`);
		const searchBox = mkDiv(`display:flex;align-items:center;gap:8px;height:30px;padding:0 10px;box-sizing:border-box;border-radius:6px;background:${T.inputBg};border:1px solid ${T.inputBorder}`);
		const searchIcon = mkSpan('', `font-size:13px;color:${T.faint}`);
		searchIcon.className = 'codicon codicon-search';
		const si = document.createElement('input');
		si.type = 'text';
		si.placeholder = 'Search sessions';
		si.style.cssText = `flex:1;min-width:0;padding:0;font-size:12px;background:transparent;color:${T.fg};border:none;outline:none;font-family:inherit`;
		si.addEventListener('focus', () => { searchBox.style.borderColor = `${C.accent}80`; });
		si.addEventListener('blur', () => { searchBox.style.borderColor = T.inputBorder; });
		si.addEventListener('input', () => {
			const q = si.value.toLowerCase().trim();
			scroll.querySelectorAll<HTMLElement>('[data-session-card], [data-live-card]').forEach(c => {
				const hit = (c.getAttribute('data-message') || '').includes(q);
				c.style.display = q ? (hit ? '' : 'none') : (c.hasAttribute('data-dup') ? 'none' : '');
			});
			scroll.querySelectorAll<HTMLElement>('[data-group-label]').forEach(c => { c.style.display = q ? 'none' : ''; });
		});
		searchBox.append(searchIcon, si);
		searchWrap.appendChild(searchBox);
		$.appendChild(searchWrap);
		setTimeout(() => si.focus(), 0);

		// ── Tabs: All / Live / Starred / Codex, each with its count ──
		try {
			const saved = getActiveWindow().localStorage.getItem(HISTORY_TAB_KEY);
			this.historyTab = HISTORY_TABS.find(t => t.key === saved)?.key ?? 'all';
		} catch { /* default */ }
		const tabs = mkDiv(`display:flex;gap:14px;padding:0 12px;border-bottom:1px solid ${T.border};flex-shrink:0`);
		const tabEls = new Map<HistoryTab, { el: HTMLElement; label: HTMLElement; count: HTMLElement }>();
		for (const { key, label } of HISTORY_TABS) {
			const el = mkDiv(`display:flex;align-items:baseline;gap:5px;padding:6px 0 7px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px`);
			const labelEl = mkSpan(label, 'font-size:11.5px');
			const countEl = mkSpan('', `font-size:9.5px;font-family:${C.font}`);
			el.append(labelEl, countEl);
			el.addEventListener('click', () => {
				if (this.historyTab === key) { return; }
				this.historyTab = key;
				try { getActiveWindow().localStorage.setItem(HISTORY_TAB_KEY, key); } catch { /* ignore */ }
				paintTabs();
				paintLive();
				cl.replaceChildren();
				if (this.historySessions) { this.renderSessionCards(this.historySessions, { textContent: '' } as HTMLElement, cl); }
			});
			tabs.appendChild(el);
			tabEls.set(key, { el, label: labelEl, count: countEl });
		}
		const liveAgents = () => this.liveTerminals.filter(t => !t.isShell);
		const paintTabs = () => {
			const all = this.historySessions;
			const liveIds = new Set(liveAgents().map(t => t.sessionId).filter(Boolean));
			const counts: Record<HistoryTab, number | undefined> = {
				all: all ? all.filter(s => !liveIds.has(s.sessionId)).length + liveAgents().length : undefined,
				live: liveAgents().length,
				favorites: this.loadFavorites().length,
				codex: all?.filter(s => s.engine === 'codex').length,
			};
			for (const [key, t] of tabEls) {
				const on = this.historyTab === key;
				t.label.style.color = on ? T.fg : T.muted;
				t.label.style.fontWeight = on ? '600' : '500';
				t.count.textContent = counts[key] === undefined ? '' : String(counts[key]);
				t.count.style.color = on ? C.accent : T.faint;
				t.el.style.borderBottomColor = on ? C.accent : 'transparent';
			}
			totalEl.textContent = counts.all === undefined ? '' : String(counts.all);
			footer.textContent = `${counts.live} live${all ? ` · ${all.length} chats` : ''}`;
		};
		$.appendChild(tabs);
		this.historyFavTab = tabEls.get('favorites')!.el;

		// ── Body: Live now cards, then the dated list ──
		const scroll = mkDiv(`flex:1;overflow-y:auto;padding:0 0 8px`);
		this.ensureScrollbarStyles();
		scroll.classList.add('claude-swarm-scroll');
		const liveBox = mkDiv('');
		const cl = mkDiv('');
		scroll.append(liveBox, cl);
		$.appendChild(scroll);

		const footerRow = mkDiv(`display:flex;align-items:center;gap:8px;padding:9px 14px;border-top:1px solid ${T.border};flex-shrink:0`);
		footerRow.appendChild(mkDiv(`width:6px;height:6px;border-radius:50%;background:${C.green}`));
		const footer = mkSpan('', `font-size:9.5px;color:${T.faint};font-family:${C.font}`);
		footerRow.appendChild(footer);
		$.appendChild(footerRow);

		const paintLive = () => {
			const onLiveTab = this.historyTab === 'live';
			liveBox.style.display = this.historyTab === 'all' || onLiveTab ? '' : 'none';
			if (liveBox.style.display !== 'none') { this.renderLiveSection(liveBox, onLiveTab, si.value.toLowerCase().trim()); }
		};
		paintTabs();
		paintLive();
		this.refreshHistoryTabs = paintTabs;

		clearInterval(this.historyLiveTimer);
		this.historyLiveTimer = setInterval(() => {
			if (!this.historyMode) { clearInterval(this.historyLiveTimer); this.historyLiveTimer = undefined; return; }
			if (liveBox.matches(':hover')) { return; } // a repaint under the pointer drops its hover state
			paintLive();
			paintTabs();
		}, 2000);

		Promise.all([this.loadClaudeSessions(), this.loadCodexSessions(), this.loadMelo7ySessions(), this.loadRovoSessions()])
			.then(async ([sessions, codexSessions, melo7ySessions, rovoSessions]) => {
				await this.loadSessionTitles();
				this.applySessionTitles(sessions);
				const synced = await this.syncFavorites(sessions);
				this.applySessionTitles(synced); // favourites restored from backup
				this.applySessionTitles(codexSessions);
				this.applySessionTitles(melo7ySessions);
				this.applySessionTitles(rovoSessions);
				return [...synced, ...codexSessions, ...melo7ySessions, ...rovoSessions].sort((a, b) => b.timestamp - a.timestamp);
			})
			.then(sessions => {
				if (!this.historyContainer || !this.historyMode) { return; }
				this.historySessions = sessions;
				paintTabs();
				if (sessions.length === 0) {
					cl.appendChild(mkSpan('No sessions yet', `display:block;text-align:center;padding:48px 16px;font-size:12px;color:${muted}`));
					return;
				}
				this.renderSessionCards(sessions, { textContent: '' } as HTMLElement, cl);
			});
	}

	/** Section divider: LABEL ───── right. */
	private historySectionHeader(label: string, right = ''): HTMLElement {
		const s = mkDiv(`display:flex;align-items:center;gap:8px;padding:14px 14px 5px`);
		s.appendChild(mkSpan(label.toUpperCase(), `font-size:9.5px;font-weight:600;letter-spacing:0.8px;color:${T.faint};flex-shrink:0`));
		s.appendChild(mkDiv(`flex:1;height:1px;background:${T.border}`));
		if (right) { s.appendChild(mkSpan(right, `font-size:9.5px;color:${T.faint};font-family:${C.font};flex-shrink:0`)); }
		s.setAttribute('data-group-label', 'true');
		return s;
	}

	/** The running agents as cards: status, pane number, last prompt, context used. Click focuses the pane. */
	private renderLiveSection(box: HTMLElement, onLiveTab: boolean, query: string): void {
		const agents = this.liveTerminals.map((lt, idx) => ({ lt, idx })).filter(a => !a.lt.isShell);
		box.replaceChildren();
		if (agents.length === 0) {
			if (onLiveTab) { box.appendChild(mkSpan('No agents running', `display:block;text-align:center;padding:48px 16px;font-size:12px;color:${T.muted}`)); }
			return;
		}
		// Collapsible, and it remembers. Eleven running agents push the whole chat history off the
		// bottom of the All tab, and they already have a tab of their own — but on that tab there
		// would be nothing left to show, so it only collapses here.
		const collapsed = !onLiveTab && this._storageService.getBoolean(HISTORY_LIVE_COLLAPSED_KEY, StorageScope.APPLICATION, false);
		const header = this.historySectionHeader('Live now', `${agents.length} pane${agents.length === 1 ? '' : 's'}`);
		if (!onLiveTab) {
			const chevron = mkSpan(collapsed ? '\u203A' : '\u2304', `font-size:11px;color:${T.faint};flex-shrink:0;width:9px;text-align:center`);
			header.insertBefore(chevron, header.firstChild);
			header.style.cursor = 'pointer';
			header.title = collapsed ? 'Show the running agents' : 'Hide the running agents';
			header.addEventListener('click', () => {
				this._storageService.store(HISTORY_LIVE_COLLAPSED_KEY, !collapsed, StorageScope.APPLICATION, StorageTarget.MACHINE);
				this.renderLiveSection(box, onLiveTab, query);
			});
		}
		box.appendChild(header);
		if (collapsed) { return; }
		for (const { lt, idx } of agents) {
			const name = lt.nameEl.textContent || 'agent';
			const color = STATUS_COLORS[lt.status];
			const prompt = this.livePrompt(lt);
			const wrap = mkDiv('padding:0 6px');
			const card = mkDiv(`display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-radius:6px;border:1px solid transparent;cursor:pointer`);
			card.addEventListener('mouseenter', () => { card.style.background = T.hover; card.style.borderColor = T.border; });
			card.addEventListener('mouseleave', () => { card.style.background = ''; card.style.borderColor = 'transparent'; });
			card.addEventListener('click', () => { this.toggleHistory(); this.revealAgent(idx); });

			const top = mkDiv('display:flex;align-items:center;gap:7px;min-width:0');
			const glow = lt.status === 'idle' ? '' : `box-shadow:0 0 6px ${color}80;`;
			top.appendChild(mkDiv(`width:7px;height:7px;border-radius:50%;background:${color};${glow}flex-shrink:0`));
			top.appendChild(mkSpan(name, `flex:1;min-width:0;font-size:12.5px;font-weight:500;color:${T.fg};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`));
			top.appendChild(mkSpan(`pane ${idx + 1}`, `font-size:9.5px;color:${T.faint};font-family:${C.font};flex-shrink:0`));
			card.appendChild(top);

			const last = prompt || lt.cwd?.replace(/^\/Users\/[^/]+/, '~') || '';
			if (last) {
				const line = mkSpan(prompt ? `› ${last}` : last, `display:block;font-size:10.5px;color:${T.muted};font-family:${C.font};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`);
				line.title = last;
				card.appendChild(line);
			}

			const meta = mkDiv('display:flex;align-items:center;gap:6px');
			meta.appendChild(mkSpan(STATUS_LABELS[lt.status], `font-size:10px;color:${color};flex-shrink:0`));
			// Nothing local is billed and the window is the model's own, so a context bar here would
			// be reading Claude's status line for a model that does not write one.
			const used = isMelo7y(lt.engine) ? undefined : contextUsage(lt.outputBuffer);
			if (used !== undefined) {
				const pct = Math.round(used * 100);
				const barColor = pct > 80 ? C.red : pct > 60 ? C.amber : T.muted;
				const bar = mkDiv(`flex:1;height:3px;border-radius:2px;background:${T.border};overflow:hidden`);
				bar.appendChild(mkDiv(`width:${pct}%;height:100%;border-radius:2px;background:${barColor}`));
				meta.appendChild(bar);
				meta.appendChild(mkSpan(`${pct}% ctx`, `font-size:9.5px;color:${T.faint};font-family:${C.font};flex-shrink:0`));
			}
			card.appendChild(meta);

			wrap.setAttribute('data-live-card', 'true');
			wrap.setAttribute('data-message', `${name} ${prompt}`.toLowerCase());
			if (query && !wrap.getAttribute('data-message')!.includes(query)) { wrap.style.display = 'none'; }
			wrap.appendChild(card);
			box.appendChild(wrap);
		}
	}

	/** Cached last user prompt of a live Claude agent; kicks off a transcript re-read when stale. */
	private livePrompt(lt: LiveTerminal): string {
		if (!lt.sessionId || lt.engine === 'codex' || lt.engine === 'rovo') { return ''; }
		const hit = this.livePromptCache.get(lt.sessionId);
		if (!hit || Date.now() - hit.at > 15000) {
			this.livePromptCache.set(lt.sessionId, { text: hit?.text ?? '', at: Date.now() });
			void this.readSessionMessages(lt.sessionId, 40).then(msgs => {
				const lastUser = [...msgs].reverse().find(m => m.role === 'user');
				if (lastUser) { this.livePromptCache.set(lt.sessionId, { text: lastUser.text.replace(/\s+/g, ' ').substring(0, 120), at: Date.now() }); }
			});
		}
		return hit?.text ?? '';
	}

	private async loadClaudeSessions(): Promise<Array<{ id: string; firstMessage: string; timestamp: number; project: string; sessionId: string; resource: URI; origPath: string; engine: AgentEngine }>> {
		const sessions: Array<{ id: string; firstMessage: string; timestamp: number; project: string; sessionId: string; resource: URI; origPath: string; engine: AgentEngine }> = [];
		await this.loadSessionIndex();
		try {
			// Every engine whose transcripts are Claude Code JSONL, not just ~/.claude. Melo7y is
			// Claude Code with its own config dir and a local model, so the same reader works; it
			// simply lives somewhere else, and each session is tagged with where it came from.
			const allFiles: Array<{ resource: URI; name: string; mtime: number; size: number; projName: string; origPath: string; engine: AgentEngine }> = [];

			for (const { engine, dir } of this.allTranscriptRoots()) {
				let projectsStat;
				try {
					projectsStat = await this.fileService.resolve(dir);
				} catch {
					// A root that does not exist is normal: Melo7y is only there once it has run.
					continue;
				}
				if (!projectsStat.children) { continue; }

				for (const projEntry of projectsStat.children) {
					if (!projEntry.isDirectory) { continue; }
					try {
						const projStat = await this.fileService.resolve(projEntry.resource, { resolveMetadata: true });
						if (!projStat.children) { continue; }

						const projName = engineLabel(engine) !== 'Claude'
							? engineLabel(engine)
							: projEntry.name.replace(/^-Users-[^-]+-/, '').replace(/-/g, '/') || 'Home';
						// Store the raw dir name — we'll resolve the real path when needed
						const origPath = projEntry.name;
						for (const fileEntry of projStat.children) {
							if (!fileEntry.name.endsWith('.jsonl')) { continue; }
							allFiles.push({
								resource: fileEntry.resource,
								name: fileEntry.name,
								mtime: fileEntry.mtime || 0,
								size: fileEntry.size || 0,
								projName,
								origPath,
								engine,
							});
						}
					} catch (e) {
						console.warn('[ClaudeSwarm] Failed to resolve project:', projEntry.name, e);
					}
				}
			}

			console.log('[ClaudeSwarm] Found', allFiles.length, 'total .jsonl files');

			// Sort by mtime descending. Read every session — the history must
			// not silently drop older chats. (Cap kept very high purely as a
			// runaway guard.)
			allFiles.sort((a, b) => b.mtime - a.mtime);
			const newest = allFiles.slice(0, 2000);

			if (newest.length > 0) {
				console.log('[ClaudeSwarm] Newest file mtime:', new Date(newest[0].mtime).toISOString(), newest[0].name);
			}

			// Read files in parallel with a concurrency limit
			const BATCH_SIZE = 10;

			for (let i = 0; i < newest.length; i += BATCH_SIZE) {
				const batch = newest.slice(i, i + BATCH_SIZE);
				const results = await Promise.allSettled(
					batch.map(async (entry) => {
						let sessionId = entry.name.replace('.jsonl', '');
						// Claude CLI logs synthetic "user" entries for slash-commands /
						// bash output / system reminders wrapped in <local-command-caveat>,
						// <command-name>, <bash-input>, <bash-stdout>, <system-reminder>
						// tags — those are not real prompts.
						const looksSynthetic = (s: string): boolean => {
							const t = s.trimStart();
							return t.startsWith('<local-command-')
								|| t.startsWith('<command-name>')
								|| t.startsWith('<command-message>')
								|| t.startsWith('<command-args>')
								|| t.startsWith('<bash-input>')
								|| t.startsWith('<bash-stdout>')
								|| t.startsWith('<bash-stderr>')
								|| t.startsWith('<system-reminder>')
								|| t.startsWith('Caveat: ');
						};

						// Parse a slice of the session file. Extract, in priority order:
						//  - aiTitle: the title Claude Code itself generated and stored in
						//    the file (`{"type":"ai-title"}`) — clean and distinct, this is
						//    the best title and covers ~93% of sessions.
						//  - prompt: the first genuine user prompt (fallback when no aiTitle).
						//  - commandTitle: a slash-command name (last-resort title).
						//  - hidden: true for headless SDK security-review runs, which are
						//    spawned programmatically (entrypoint 'sdk-py'/'sdk') on every
						//    diff and are not conversations the user opened — hide them.
						const parse = (text: string): { aiTitle: string; prompt: string; commandTitle: string; hidden: boolean } => {
							const lines = text.split('\n').filter(l => l.trim());
							let aiTitle = '';
							let prompt = '';
							let commandTitle = '';
							let hidden = false;
							for (const line of lines.slice(0, 400)) {
								try {
									const parsed = JSON.parse(line);
									if (parsed.sessionId && sessionId === entry.name.replace('.jsonl', '')) {
										sessionId = parsed.sessionId;
									}
									if (parsed.type === 'ai-title' && parsed.aiTitle) {
										aiTitle = String(parsed.aiTitle).trim().substring(0, 80);
										continue;
									}
									if (parsed.type !== 'user' || !parsed.message?.content) {
										continue;
									}
									// Headless SDK runs (entrypoint 'sdk-py'/'sdk') that review
									// diffs — spawned automatically, never opened by the user.
									const ep = String(parsed.entrypoint || '');
									if ((ep === 'sdk-py' || parsed.promptSource === 'sdk') && !prompt) {
										hidden = true;
									}
									const msgContent = parsed.message.content;
									let candidate = '';
									if (typeof msgContent === 'string') {
										candidate = msgContent;
									} else if (Array.isArray(msgContent)) {
										const textBlock = msgContent.find((b: { type?: string; text?: string }) => b.type === 'text' && b.text);
										if (textBlock) { candidate = textBlock.text; }
									}
									candidate = candidate.trim();
									if (!candidate) { continue; }
									if (looksSynthetic(candidate)) {
										if (!commandTitle) {
											const nameMatch = candidate.match(/<command-name>\s*(.+?)\s*<\/command-name>/);
											if (nameMatch) {
												const argsMatch = candidate.match(/<command-args>\s*(.+?)\s*<\/command-args>/);
												commandTitle = (nameMatch[1] + (argsMatch && argsMatch[1] ? ' ' + argsMatch[1] : '')).trim().substring(0, 80);
											}
										}
										continue;
									}
									if (!prompt) { prompt = candidate.substring(0, 80); }
								} catch { /* skip line */ }
							}
							return { aiTitle, prompt, commandTitle, hidden };
						};

						// Read a modest slice first (covers the vast majority cheaply); if
						// it yields no usable title, re-read a deeper slice. A single huge
						// leading line (pasted context, an image, a big system-reminder) can
						// push the real prompt past a small byte window — that was the cause
						// of the old "Chat session" fallbacks. The bounded read avoids
						// loading multi-MB transcripts whole.
						// Nothing has changed in a transcript that has not been written to, so the
						// answer from last time still holds. Reading a quarter-megabyte of head, a
						// quarter of tail, and sometimes a megabyte more, for six hundred files
						// every time History opens, is where the second went.
						const cacheKey = entry.resource.toString();
						const cached = this.sessionIndex.get(cacheKey);
						if (cached && cached.mtime === entry.mtime && cached.size === entry.size) {
							return cached.hidden ? null : {
								id: entry.name,
								firstMessage: cached.firstMessage,
								timestamp: entry.mtime || Date.now(),
								project: entry.projName,
								sessionId,
								resource: entry.resource,
								origPath: entry.origPath,
								engine: entry.engine,
							};
						}

						let info = { aiTitle: '', prompt: '', commandTitle: '', hidden: false };
						let headText = '';
						try {
							const head = await this.fileService.readFile(entry.resource, { position: 0, length: 262144 });
							headText = head.value.toString();
							info = parse(headText);
							if (!info.aiTitle && !info.prompt && !info.commandTitle) {
								const deep = await this.fileService.readFile(entry.resource, { position: 0, length: 1048576 });
								headText = deep.value.toString();
								info = parse(headText);
							}
						} catch (e) {
							console.warn('[ClaudeSwarm] Failed to read session head:', entry.name, e);
						}
						if (info.hidden) {
							this.sessionIndex.set(cacheKey, { mtime: entry.mtime, size: entry.size, firstMessage: '', hidden: true });
							this.sessionIndexDirty = true;
							return null;
						}
						// A name given with /rename beats Claude's generated title. Claude Code appends a
						// `custom-title` entry per rename, so the latest one is near the END of the file:
						// read the tail too (the head was already read above).
						let renamed = '';
						try {
							const tailLen = 262144;
							const tail = entry.size > tailLen
								? (await this.fileService.readFile(entry.resource, { position: entry.size - tailLen })).value.toString()
								: '';
							// The head is already in hand; reading it again was a second quarter-megabyte
							// per file for nothing.
							renamed = latestCustomTitle(tail) || latestCustomTitle(headText);
						} catch { /* keep the generated title */ }
						const firstMsg = renamed || info.aiTitle || info.prompt || info.commandTitle || 'Chat session';
						this.sessionIndex.set(cacheKey, { mtime: entry.mtime, size: entry.size, firstMessage: firstMsg, hidden: false });
						this.sessionIndexDirty = true;

						return {
							id: entry.name,
							firstMessage: firstMsg,
							timestamp: entry.mtime || Date.now(),
							project: entry.projName,
							sessionId,
							resource: entry.resource,
							origPath: entry.origPath,
							engine: entry.engine,
						};
					})
				);

				let fulfilled = 0;
				let rejected = 0;
				for (const result of results) {
					if (result.status === 'fulfilled') {
						// null = a hidden session (e.g. headless SDK security-review run).
						if (result.value) { sessions.push(result.value); }
						fulfilled++;
					} else {
						rejected++;
						console.warn('[ClaudeSwarm] Failed to read session file:', result.reason);
					}
				}
				if (rejected > 0) {
					console.warn(`[ClaudeSwarm] Batch ${Math.floor(i / BATCH_SIZE)}: ${fulfilled} ok, ${rejected} failed`);
				}
			}

			console.log('[ClaudeSwarm] Loaded', sessions.length, 'sessions successfully');
		} catch (e) {
			console.error('[ClaudeSwarm] Failed to load sessions:', e);
		}

		sessions.sort((a, b) => b.timestamp - a.timestamp);
		// Not awaited: the list is ready, and writing the index should not hold it up.
		void this.saveSessionIndex();
		return sessions;
	}

	private loadFavorites(): FavoriteSession[] {
		try {
			const raw = this._storageService.get(FAVORITES_KEY, StorageScope.APPLICATION);
			return raw ? JSON.parse(raw) : [];
		} catch {
			return [];
		}
	}

	private favoritesWrite: Promise<void> = Promise.resolve();

	private saveFavorites(favs: FavoriteSession[]): void {
		const json = JSON.stringify(favs);
		this._storageService.store(FAVORITES_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		// Chained so writes land in order
		this.favoritesWrite = this.favoritesWrite
			.then(() => this.fileService.writeFile(this.favoritesFileUri(), VSBuffer.fromString(json)))
			.then(() => this.writeSyncedFavorites(favs))
			.then(() => undefined, e => console.warn('[ClaudeSwarm] Failed to write favourites file:', e));
	}

	private async writeSyncedFavorites(favs: FavoriteSession[]): Promise<void> {
		try {
			await this.fileService.resolve(this.syncLayoutDir());
			await this.fileService.writeFile(URI.joinPath(this.syncLayoutDir(), SYNC_FAVORITES_FILE), VSBuffer.fromString(JSON.stringify({ version: 1, favorites: favs }, null, 2)));
		} catch { /* optional shared folder */ }
	}

	private async readSyncedFavorites(): Promise<FavoriteSession[]> {
		try {
			const value = JSON.parse((await this.fileService.readFile(URI.joinPath(this.syncLayoutDir(), SYNC_FAVORITES_FILE))).value.toString()) as { favorites?: FavoriteSession[] };
			return Array.isArray(value.favorites) ? value.favorites : [];
		} catch {
			return [];
		}
	}

	private loadFavoriteFolders(): FavoriteFolder[] {
		try {
			const raw = this._storageService.get(FAVORITE_FOLDERS_KEY, StorageScope.APPLICATION);
			return raw ? JSON.parse(raw) : [];
		} catch {
			return [];
		}
	}

	private saveFavoriteFolders(folders: FavoriteFolder[]): void {
		const json = JSON.stringify(folders);
		this._storageService.store(FAVORITE_FOLDERS_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.favoritesWrite = this.favoritesWrite
			.then(() => this.fileService.writeFile(this.favoriteFoldersFileUri(), VSBuffer.fromString(json)))
			.then(() => undefined, e => console.warn('[ClaudeSwarm] Failed to write favourite folders:', e));
	}

	private favoriteFoldersFileUri(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'favorites', 'folders.json');
	}

	private favoritesFileUri(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'favorites', 'favorites.json');
	}

	/**
	 * When a Claude agent closes, reclaim any legacy favourite copy for its session. Favourites now
	 * point at the live transcript, so a leftover duplicate under ~/.claude-swarm/favorites is pure
	 * waste. Deleted only once the live original is confirmed present, so it stays recoverable.
	 */
	private async reclaimFavoriteBackup(sessionId: string): Promise<void> {
		const favs = this.loadFavorites().filter(f => f.sessionId === sessionId && f.engine !== 'codex');
		for (const fav of favs) {
			try {
				// A favourite remembers which engine it came from, so a Melo7y chat resolves from the
				// Melo7y config dir rather than ~/.claude.
				const original = URI.joinPath(this.transcriptRootFor(fav.engine), fav.origPath, fav.fileName);
				if (!(await this.fileService.exists(original))) { continue; }
				const backup = this.favoriteBackupUri(fav.origPath, fav.fileName);
				if (await this.fileService.exists(backup)) { await this.fileService.del(backup); }
			} catch (e) {
				console.warn('[ClaudeSwarm] Failed to reclaim favourite copy on close:', fav.key, e);
			}
		}
	}

	private favoriteBackupUri(origPath: string, fileName: string): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'favorites', origPath, fileName);
	}

	private isSessionFavorite(sessionId: string): boolean {
		return !!sessionId && this.loadFavorites().some(f => f.sessionId === sessionId);
	}

	private repaintFavoriteButtons(): void {
		for (const lt of this.liveTerminals) {
			const btn = this.favoriteButtons.get(lt.card);
			if (!btn) { continue; }
			const on = this.isSessionFavorite(lt.sessionId);
			btn.className = `codicon codicon-${on ? 'star-full' : 'star-empty'}`;
			btn.style.color = on ? C.amber : C.textMuted;
			btn.title = !lt.sessionId
				? 'Favourite this chat (available once the agent has started its session)'
				: on ? 'Favourite — click to remove from favourites' : 'Add this chat to favourites';
		}
	}

	/** Star or unstar the chat an agent card is running, straight from its header. */
	private async toggleAgentFavorite(lt: LiveTerminal): Promise<void> {
		if (!lt.sessionId) { return; }
		const file = lt.engine === 'codex' ? await this.findCodexSessionFile(lt.sessionId) : await this.findSessionFile(lt.sessionId);
		if (!file) { return; }
		const origPath = lt.engine === 'codex' ? 'codex' : file.path.split('/').slice(-2, -1)[0];
		const name = lt.nameEl.textContent || '';
		let timestamp = Date.now();
		try { timestamp = (await this.fileService.resolve(file, { resolveMetadata: true })).mtime || timestamp; } catch { /* keep now */ }
		await this.toggleFavorite({
			id: `${lt.sessionId}.jsonl`,
			firstMessage: name && !/^agent_\d+$/.test(name) ? name : 'Chat session',
			timestamp,
			project: origPath.replace(/^-Users-[^-]+-/, '').replace(/-/g, '/') || 'Home',
			sessionId: lt.sessionId,
			resource: file,
			origPath,
			engine: lt.engine,
			cwd: lt.cwd,
		});
	}

	private async toggleFavorite(session: SessionInfo): Promise<void> {
		const favs = this.loadFavorites();
		const key = `${session.origPath}/${session.id}`;
		const idx = favs.findIndex(f => f.key === key);
		const backup = this.favoriteBackupUri(session.origPath, session.id);
		if (idx >= 0) {
			favs.splice(idx, 1);
			this.saveFavorites(favs);
			try { await this.fileService.del(backup); } catch { /* no backup */ }
			return;
		}
		const fav: FavoriteSession = {
			key,
			fileName: session.id,
			sessionId: session.sessionId,
			title: session.firstMessage,
			project: session.project,
			origPath: session.origPath,
			addedAt: Date.now(),
			backedUpAt: 0,
			engine: session.engine,
			cwd: session.cwd,
		};
		favs.unshift(fav);
		this.saveFavorites(favs);
		// A favourite now points at the live transcript in place (under ~/.claude/projects, or the
		// engine's own config dir) rather than copying it — a 633 MB chat used to cost 633 MB of
		// duplicate disk per star. syncFavorites() reads the live file and reclaims any legacy copy
		// once it has confirmed the original is still there.
	}

	/**
	 * Resolve each favourite against the live transcript in place (no copying), self-heal drifted
	 * identities, and reclaim any legacy duplicate copy once its original is confirmed present. A
	 * favourite whose original is gone falls back to a leftover backup copy if one still exists, and
	 * otherwise stays listed as missing so it can still be unstarred — never silently dropped.
	 */
	private async syncFavorites(sessions: SessionInfo[]): Promise<SessionInfo[]> {
		await this.favoritesWrite; // don't read the file under a pending write
		let favs = this.loadFavorites();
		try {
			favs = JSON.parse((await this.fileService.readFile(this.favoritesFileUri())).value.toString());
			this._storageService.store(FAVORITES_KEY, JSON.stringify(favs), StorageScope.APPLICATION, StorageTarget.MACHINE);
		} catch {
			// No file yet (favourites from before it existed) — write the cached list out
			if (favs.length) { this.saveFavorites(favs); }
		}
		// Merge metadata from another device when the optional shared folder is
		// available. The stable key keeps this idempotent and preserves the newest
		// title/folder choice without copying transcript contents.
		const syncedFavs = await this.readSyncedFavorites();
		if (syncedFavs.length) {
			const merged = new Map(favs.map(f => [f.key, f]));
			for (const incoming of syncedFavs) {
				const current = merged.get(incoming.key);
				if (!current || incoming.addedAt > current.addedAt) { merged.set(incoming.key, incoming); }
			}
			const next = [...merged.values()];
			if (next.length !== favs.length || next.some((f, i) => f.key !== favs[i]?.key)) {
				favs = next;
				this.saveFavorites(favs);
			}
		}
		try {
			const folders = JSON.parse((await this.fileService.readFile(this.favoriteFoldersFileUri())).value.toString());
			this._storageService.store(FAVORITE_FOLDERS_KEY, JSON.stringify(folders), StorageScope.APPLICATION, StorageTarget.MACHINE);
		} catch { /* no folders yet */ }
		if (favs.length === 0) { return sessions; }
		const byKey = new Map(sessions.map(s => [`${s.origPath}/${s.id}`, s]));
		// The session id is the stable identity; the key (origPath/id) can drift if the favourite was
		// saved with the wrong engine/path. Used to self-heal such entries below.
		const bySessionId = new Map(sessions.filter(s => s.sessionId).map(s => [s.sessionId, s]));
		// Each favourite remembers its engine, so a Melo7y chat is read from the Melo7y config dir.
		let changed = false;

		for (const fav of favs) {
			if (fav.engine === 'codex' || fav.origPath === 'codex') { continue; }
			let live = byKey.get(fav.key);
			// Self-heal a favourite whose stored identity drifted from the real session — e.g. a Melo7y
			// chat once saved as a Claude one (engine "claude", origPath "transcripts"), which then
			// tried to launch in "/transcripts". Match it to the live session by its id and adopt the
			// correct engine/path/cwd so it opens right and is fixed on disk for next time.
			if (!live && fav.sessionId) {
				const real = bySessionId.get(fav.sessionId);
				if (real && (fav.key !== `${real.origPath}/${real.id}` || fav.engine !== real.engine || fav.cwd !== real.cwd || fav.origPath !== real.origPath)) {
					fav.key = `${real.origPath}/${real.id}`;
					fav.fileName = real.id;
					fav.origPath = real.origPath;
					fav.engine = real.engine;
					fav.cwd = real.cwd;
					fav.project = real.project;
					changed = true;
					live = real;
				} else if (real) {
					live = real;
				}
			}
			const backup = this.favoriteBackupUri(fav.origPath, fav.fileName);
			if (live) {
				if (live.firstMessage !== 'Chat session' && live.firstMessage !== fav.title) { fav.title = live.firstMessage; changed = true; }
				// A favourite points at the live transcript in place — no copy. Reclaim any legacy
				// duplicate now that the original is confirmed present.
				try { if (await this.fileService.exists(backup)) { await this.fileService.del(backup); } } catch { /* leave it be */ }
				continue;
			}

			// Not in the loaded set: the transcript may still be on disk (past the load cap) or was
			// cleaned up/deleted.
			const original = URI.joinPath(this.transcriptRootFor(fav.engine), fav.origPath, fav.fileName);
			let timestamp = fav.backedUpAt || fav.addedAt;
			let resource = original;
			try {
				timestamp = (await this.fileService.resolve(original, { resolveMetadata: true })).mtime || timestamp;
				// Original is there — reclaim any legacy copy.
				try { if (await this.fileService.exists(backup)) { await this.fileService.del(backup); } } catch { /* leave it be */ }
			} catch {
				// Original is gone. Read a legacy backup copy in place if one still exists (favourites
				// from before this version, or a chat Claude Code cleaned up). The backup is the only
				// copy left, so it is never reclaimed.
				if (await this.fileService.exists(backup)) {
					resource = backup;
					try { timestamp = (await this.fileService.resolve(backup, { resolveMetadata: true })).mtime || timestamp; } catch { /* keep */ }
				} else {
					// Keep showing it (never silently drop a favourite) so it can still be unstarred.
					sessions.push({ id: fav.fileName, firstMessage: fav.title, timestamp, project: fav.project, sessionId: fav.sessionId, resource: original, origPath: fav.origPath, missing: true });
					continue;
				}
			}
			sessions.push({ id: fav.fileName, firstMessage: fav.title, timestamp, project: fav.project, sessionId: fav.sessionId, resource, origPath: fav.origPath });
		}

		if (changed) { this.saveFavorites(favs); }
		sessions.sort((a, b) => b.timestamp - a.timestamp);
		return sessions;
	}

	private sessionTitlesFileUri(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'session-titles.json');
	}

	/** Renamed chat titles. The file is authoritative (survives a profile reset); app storage is a cache. */
	private async loadSessionTitles(): Promise<void> {
		await this.sessionTitlesWrite;
		try {
			this.sessionTitles = JSON.parse((await this.fileService.readFile(this.sessionTitlesFileUri())).value.toString());
		} catch {
			try { this.sessionTitles = JSON.parse(this._storageService.get(SESSION_TITLES_KEY, StorageScope.APPLICATION) || '{}'); } catch { this.sessionTitles = {}; }
		}
	}

	/** Show an agent's latest /rename name (from its transcript) as its header label. */
	private async syncAgentNameFromTranscript(lt: LiveTerminal): Promise<void> {
		if (lt.engine === 'codex' || lt.engine === 'rovo' || lt.isShell || !lt.sessionId || !this.liveTerminals.includes(lt)) { return; }
		const title = await this.sessionCustomTitle(lt.sessionId);
		if (!title || lt.nameEl.textContent === title) { return; }
		lt.nameEl.textContent = title;
		lt.autoNamed = true; // block first-output auto-naming from overwriting it
		void this.clearSessionTitleOverride(lt.sessionId);
		this.saveLayout();
		this.notchBridge.markDirty();
		if (this.tiled.length) { this.renderTileBar(); }
	}

	/** A /rename supersedes a name set earlier from the Sessions panel — drop that override. */
	private async clearSessionTitleOverride(sessionId: string): Promise<void> {
		if (!sessionId) { return; }
		if (!this.sessionTitles) { await this.loadSessionTitles(); }
		if (!this.sessionTitles) { return; }
		const key = Object.keys(this.sessionTitles).find(k => k.endsWith(`/${sessionId}.jsonl`));
		if (!key) { return; }
		const titles = { ...this.sessionTitles };
		delete titles[key];
		this.sessionTitles = titles;
		const json = JSON.stringify(titles);
		this._storageService.store(SESSION_TITLES_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.sessionTitlesWrite = this.sessionTitlesWrite
			.then(() => this.fileService.writeFile(this.sessionTitlesFileUri(), VSBuffer.fromString(json)))
			.then(() => undefined, e => console.warn('[ClaudeSwarm] Failed to write session titles:', e));
	}

	private applySessionTitles(sessions: SessionInfo[]): void {
		const titles = this.sessionTitles || {};
		for (const s of sessions) {
			if (s.autoTitle === undefined) { s.autoTitle = s.firstMessage; }
			const custom = titles[`${s.origPath}/${s.id}`];
			s.firstMessage = custom || s.autoTitle;
		}
	}

	/** Rename a chat in the Sessions panel; an empty title restores the one Claude Code generated. */
	private renameSession(session: SessionInfo, title: string): void {
		const key = `${session.origPath}/${session.id}`;
		const titles = { ...(this.sessionTitles || {}) };
		const clean = title.trim().substring(0, 80);
		if (clean && clean !== session.autoTitle) { titles[key] = clean; } else { delete titles[key]; }
		this.sessionTitles = titles;
		session.firstMessage = titles[key] || session.autoTitle || session.firstMessage;

		const json = JSON.stringify(titles);
		this._storageService.store(SESSION_TITLES_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		this.sessionTitlesWrite = this.sessionTitlesWrite
			.then(() => this.fileService.writeFile(this.sessionTitlesFileUri(), VSBuffer.fromString(json)))
			.then(() => undefined, e => console.warn('[ClaudeSwarm] Failed to write session titles:', e));

		// A favourite keeps its title for when the transcript has to be restored from backup
		const favs = this.loadFavorites();
		const fav = favs.find(f => f.key === key);
		if (fav) { fav.title = session.firstMessage; this.saveFavorites(favs); }
	}

	private rerenderSessions(container: HTMLElement, sessions: SessionInfo[], headerCount: HTMLElement): void {
		container.replaceChildren();
		this.renderSessionCards(sessions, headerCount, container);
	}

	/** Inline text field used to name a new folder or rename one. Enter saves, Esc or blur-with-empty cancels. */
	private folderNameInput(initial: string, onDone: (name: string | undefined) => void): HTMLInputElement {
		const input = document.createElement('input');
		input.type = 'text';
		input.value = initial;
		input.placeholder = 'Folder name';
		input.style.cssText = `flex:1;min-width:0;box-sizing:border-box;padding:1px 4px;font-size:12px;background:var(--vscode-input-background,#313131);color:var(--vscode-foreground,#CCC);border:1px solid ${C.accent};border-radius:3px;outline:none;font-family:inherit`;
		let done = false;
		const finish = (save: boolean) => {
			if (done) { return; }
			done = true;
			const name = input.value.trim().substring(0, 40);
			onDone(save && name ? name : undefined);
		};
		input.addEventListener('keydown', (e) => {
			e.stopPropagation();
			if (e.key === 'Enter') { e.preventDefault(); finish(true); }
			if (e.key === 'Escape') { e.preventDefault(); finish(false); }
		});
		input.addEventListener('blur', () => finish(true));
		input.addEventListener('click', (e) => e.stopPropagation());
		input.addEventListener('mousedown', (e) => e.stopPropagation());
		return input;
	}

	private renderFavoritesToolbar(container: HTMLElement, sessions: SessionInfo[], headerCount: HTMLElement): void {
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const fg = 'var(--vscode-foreground,#CCC)';
		const row = mkDiv(`display:flex;align-items:center;gap:6px;padding:6px 12px 2px`);
		const add = mkSpan('', `display:flex;align-items:center;gap:5px;font-size:11px;color:${muted};cursor:pointer`);
		const icon = mkSpan('', 'font-size:13px');
		icon.className = 'codicon codicon-new-folder';
		add.appendChild(icon);
		add.appendChild(mkSpan('New folder', ''));
		add.addEventListener('mouseenter', () => { add.style.color = fg; });
		add.addEventListener('mouseleave', () => { add.style.color = muted; });
		add.addEventListener('click', () => {
			const input = this.folderNameInput('', name => {
				if (name) {
					const folders = this.loadFavoriteFolders();
					folders.push({ id: `f${Date.now().toString(36)}`, name });
					this.saveFavoriteFolders(folders);
				}
				this.rerenderSessions(container, sessions, headerCount);
			});
			row.replaceChildren(input);
			input.focus();
		});
		row.appendChild(add);
		row.setAttribute('data-group-label', 'true');
		container.appendChild(row);
	}

	private renderFavoriteFolderHeader(container: HTMLElement, folder: FavoriteFolder, count: number, sessions: SessionInfo[], headerCount: HTMLElement): void {
		const fg = 'var(--vscode-foreground,#CCC)';
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const head = mkDiv(`display:flex;align-items:center;gap:6px;padding:5px 12px;margin-top:4px;cursor:pointer;border-radius:3px;user-select:none`);
		head.setAttribute('data-folder-header', folder.id);
		head.setAttribute('data-group-label', 'true');

		const chevron = mkSpan('', `font-size:12px;color:${muted};flex-shrink:0`);
		chevron.className = `codicon codicon-chevron-${folder.collapsed ? 'right' : 'down'}`;
		const icon = mkSpan('', `font-size:13px;color:${C.amber};flex-shrink:0`);
		icon.className = `codicon codicon-${folder.collapsed ? 'folder' : 'folder-opened'}`;
		const name = mkSpan(folder.name, `font-size:12px;font-weight:600;color:${fg};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0`);
		const countEl = mkSpan(String(count), `font-size:11px;color:${muted};flex-shrink:0`);

		const mkAction = (codicon: string, tip: string, hoverColor: string, fn: () => void) => {
			const b = mkSpan('', `font-size:13px;color:${muted};cursor:pointer;flex-shrink:0;display:none`);
			b.className = `codicon codicon-${codicon}`;
			b.title = tip;
			b.addEventListener('mouseenter', () => { b.style.color = hoverColor; });
			b.addEventListener('mouseleave', () => { b.style.color = muted; });
			b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
			return b;
		};
		const renameBtn = mkAction('edit', 'Rename folder', fg, () => {
			const input = this.folderNameInput(folder.name, newName => {
				if (newName) {
					const folders = this.loadFavoriteFolders();
					const f = folders.find(x => x.id === folder.id);
					if (f) { f.name = newName; this.saveFavoriteFolders(folders); }
				}
				this.rerenderSessions(container, sessions, headerCount);
			});
			name.replaceWith(input);
			input.focus();
			input.select();
		});
		const deleteBtn = mkAction('trash', 'Delete folder (its chats stay in Favourites)', C.red, () => {
			this.saveFavoriteFolders(this.loadFavoriteFolders().filter(x => x.id !== folder.id));
			const favs = this.loadFavorites();
			let changed = false;
			for (const f of favs) { if (f.folder === folder.id) { f.folder = undefined; changed = true; } }
			if (changed) { this.saveFavorites(favs); }
			this.rerenderSessions(container, sessions, headerCount);
		});

		head.append(chevron, icon, name, countEl, renameBtn, deleteBtn);
		head.addEventListener('mouseenter', () => { head.style.background = 'var(--vscode-list-hoverBackground,#2A2D2E)'; renameBtn.style.display = ''; deleteBtn.style.display = ''; });
		head.addEventListener('mouseleave', () => { head.style.background = ''; renameBtn.style.display = 'none'; deleteBtn.style.display = 'none'; });
		head.addEventListener('click', () => {
			const folders = this.loadFavoriteFolders();
			const f = folders.find(x => x.id === folder.id);
			if (f) { f.collapsed = !f.collapsed; this.saveFavoriteFolders(folders); }
			this.rerenderSessions(container, sessions, headerCount);
		});
		container.appendChild(head);
	}

	private renderSessionCards(sessions: SessionInfo[], headerCount: HTMLElement, container: HTMLElement): void {
		const now = Date.now();
		const favKeys = new Set(this.loadFavorites().map(f => f.key));
		const isFav = (s: SessionInfo) => favKeys.has(`${s.origPath}/${s.id}`);
		const fg = 'var(--vscode-foreground,#CCC)';
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const hoverBg = 'var(--vscode-list-hoverBackground,#2A2D2E)';

		// Favourites tab: the starred chats in the order you dragged them into (new stars go on top).
		// All tab: everything by relative time, favourites included (marked by their star).
		const keyOf = (x: SessionInfo) => `${x.origPath}/${x.id}`;
		let groups: Array<{ label: string; sessions: typeof sessions; folder?: FavoriteFolder }>;
		if (this.historyTab === 'favorites') {
			const favList = this.loadFavorites();
			const order = new Map(favList.map((f, i) => [f.key, i]));
			const folderOf = new Map(favList.map(f => [f.key, f.folder || '']));
			const folders = this.loadFavoriteFolders();
			const folderIds = new Set(folders.map(f => f.id));
			const starred = sessions.filter(isFav).sort((a, b) => (order.get(keyOf(a)) ?? 0) - (order.get(keyOf(b)) ?? 0));
			const inFolder = (x: SessionInfo) => { const id = folderOf.get(keyOf(x)) || ''; return folderIds.has(id) ? id : ''; };

			this.renderFavoritesToolbar(container, sessions, headerCount);
			groups = folders.map(folder => ({ label: '', folder, sessions: starred.filter(x => inFolder(x) === folder.id) }));
			groups.push({ label: folders.length ? 'Not in a folder' : '', sessions: starred.filter(x => !inFolder(x)) });
			if (starred.length === 0 && folders.length === 0) {
				container.appendChild(mkSpan('No favourites yet. Hover a chat in All and click its star, or drag it onto the ★ Favourites tab.', `display:block;text-align:center;padding:40px 20px;font-size:12px;line-height:1.5;color:${muted}`));
				return;
			}
		} else if (this.historyTab === 'live') {
			return; // the Live now cards above are the whole tab
		} else {
			groups = [
				{ label: 'Today', sessions: [] },
				{ label: 'Yesterday', sessions: [] },
				{ label: 'This week', sessions: [] },
				{ label: 'Older', sessions: [] },
			];
			const dayMs = 86400000;
			const todayStart = new Date().setHours(0, 0, 0, 0);
			// All: running agents already sit in Live now above, so leave them out here
			const liveIds = new Set(this.liveTerminals.filter(t => !t.isShell && t.sessionId).map(t => t.sessionId));

			// Favourites get their own section at the top of All, folders and all, so the chats that
			// were starred precisely because they matter are not buried under a week of everything
			// else. Collapsing it puts them back in their dated groups, which is exactly how All
			// behaved before — so the collapsed state is the old behaviour, not a worse one.
			const favsCollapsed = this._storageService.getBoolean(HISTORY_FAVS_COLLAPSED_KEY, StorageScope.APPLICATION, false);
			let favGroups: typeof groups = [];
			const starredKeys = new Set<string>();
			if (this.historyTab === 'all') {
				const favList = this.loadFavorites();
				const order = new Map(favList.map((f, i) => [f.key, i]));
				const folderOf = new Map(favList.map(f => [f.key, f.folder || '']));
				const folders = this.loadFavoriteFolders();
				const folderIds = new Set(folders.map(f => f.id));
				const starred = sessions.filter(isFav).sort((a, b) => (order.get(keyOf(a)) ?? 0) - (order.get(keyOf(b)) ?? 0));
				const inFolder = (x: SessionInfo) => { const id = folderOf.get(keyOf(x)) || ''; return folderIds.has(id) ? id : ''; };
				if (starred.length) {
					const header = this.historySectionHeader('Favourites', `${starred.length}`);
					const chevron = mkSpan(favsCollapsed ? '\u203A' : '\u2304', `font-size:11px;color:${T.faint};flex-shrink:0;width:9px;text-align:center`);
					header.insertBefore(chevron, header.firstChild);
					header.style.cursor = 'pointer';
					header.title = favsCollapsed ? 'Show favourites here' : 'Hide favourites (they stay in their dated groups)';
					header.addEventListener('click', () => {
						this._storageService.store(HISTORY_FAVS_COLLAPSED_KEY, !favsCollapsed, StorageScope.APPLICATION, StorageTarget.MACHINE);
						container.replaceChildren();
						this.renderSessionCards(sessions, headerCount, container);
					});
					container.appendChild(header);
					if (!favsCollapsed) {
						favGroups = folders.map(folder => ({ label: '', folder, sessions: starred.filter(x => inFolder(x) === folder.id) }));
						favGroups.push({ label: folders.length ? 'Not in a folder' : '', sessions: starred.filter(x => !inFolder(x)) });
						for (const x of starred) { starredKeys.add(keyOf(x)); }
					}
				}
			}

			const listed = this.historyTab === 'codex'
				? sessions.filter(s => s.engine === 'codex')
				: sessions.filter(s => !liveIds.has(s.sessionId) && !starredKeys.has(keyOf(s)));
			if (listed.length === 0) {
				container.appendChild(mkSpan(this.historyTab === 'codex' ? 'No Codex sessions' : 'No other sessions', `display:block;text-align:center;padding:40px 20px;font-size:12px;color:${muted}`));
				return;
			}
			for (const s of listed) {
				if (s.timestamp >= todayStart) { groups[0].sessions.push(s); }
				else if (s.timestamp >= todayStart - dayMs) { groups[1].sessions.push(s); }
				else if (s.timestamp >= todayStart - 6 * dayMs) { groups[2].sessions.push(s); }
				else { groups[3].sessions.push(s); }
			}
			groups = [...favGroups, ...groups];
		}

		// Determine which sessions are currently running
		const runningSessionIds = new Set(this.liveTerminals.filter(t => !t.isShell && t.sessionId).map(t => t.sessionId));

		for (const group of groups) {
			if (group.folder) {
				this.renderFavoriteFolderHeader(container, group.folder, group.sessions.length, sessions, headerCount);
				if (group.folder.collapsed) { continue; }
				if (group.sessions.length === 0) {
					const empty = mkSpan('Empty — drag chats onto the folder name', `display:block;padding:2px 12px 6px 32px;font-size:11px;color:${muted}`);
					empty.setAttribute('data-group-label', 'true');
					container.appendChild(empty);
					continue;
				}
			}
			if (group.sessions.length === 0) { continue; }

			if (group.folder) {
				// header already drawn
			} else if (group.label) {
				container.appendChild(this.historySectionHeader(group.label, String(group.sessions.length)));
			} else {
				container.appendChild(mkDiv('height:6px'));
			}

			// Chats sharing a title within a section fold under the newest one as "×N" (favourites
			// keep every row: their order is hand-arranged)
			const dupCount = new Map<string, number>();
			if (!group.folder && this.historyTab !== 'favorites') {
				for (const s of group.sessions) { dupCount.set(s.firstMessage, (dupCount.get(s.firstMessage) ?? 0) + 1); }
			}
			const seenTitles = new Set<string>();

			for (const session of group.sessions) {
				const timeStr = sessionAge(session.timestamp, now);
				const isDup = seenTitles.has(session.firstMessage) && (dupCount.get(session.firstMessage) ?? 0) > 1;
				seenTitles.add(session.firstMessage);

				// Row: [check | ★] [title] [codex] [×N] [age → rename · star · trash on hover]
				const favorite = isFav(session);
				const card = mkDiv(`display:flex;align-items:center;gap:8px;height:27px;padding:0 14px;cursor:pointer;transition:background 0.08s`);
				card.addEventListener('mouseenter', () => { card.style.background = hoverBg; timeEl.style.display = 'none'; star.style.display = ''; if (!session.missing) { ren.style.display = ''; } if (!favorite) { del.style.display = ''; } });
				card.addEventListener('mouseleave', () => { card.style.background = ''; timeEl.style.display = ''; ren.style.display = 'none'; star.style.display = 'none'; del.style.display = 'none'; });

				const lead = mkSpan('', `font-size:11px;color:${favorite ? C.amber : T.faint};flex-shrink:0`);
				lead.className = `codicon codicon-${session.missing ? 'warning' : favorite ? 'star-full' : 'check'}`;

				// Content
				const cnt = mkDiv(`flex:1;min-width:0;display:flex;align-items:center;gap:6px`);
				// Determine session status
				const isRunning = runningSessionIds.has(session.sessionId);
				const status = isRunning ? 'in_progress' : 'completed';

				const titleEl = mkSpan(session.missing ? `${session.firstMessage} (transcript missing)` : session.firstMessage, `flex:1;min-width:0;font-size:12px;color:${session.missing ? muted : T.fg};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`);
				card.addEventListener('mouseenter', () => { titleEl.style.color = session.missing ? muted : T.fg; });
				card.addEventListener('mouseleave', () => { titleEl.style.color = session.missing ? muted : T.fg; });
				titleEl.title = session.autoTitle && session.autoTitle !== session.firstMessage ? `${session.firstMessage}\nOriginally: ${session.autoTitle}` : session.firstMessage;
				cnt.appendChild(titleEl);

				// Inline rename: Enter saves, Esc cancels, an empty title restores Claude's own
				let renaming = false;
				const beginRename = () => {
					if (renaming || session.missing) { return; }
					renaming = true;
					const input = document.createElement('input');
					input.type = 'text';
					input.value = session.firstMessage;
					input.placeholder = session.autoTitle || 'Chat title';
					input.style.cssText = `flex:1;min-width:0;box-sizing:border-box;padding:1px 4px;font-size:12px;background:var(--vscode-input-background,#313131);color:${fg};border:1px solid ${C.accent};border-radius:3px;outline:none;font-family:inherit`;
					const finish = (save: boolean) => {
						if (!renaming) { return; }
						renaming = false;
						if (save) { this.renameSession(session, input.value); }
						container.replaceChildren();
						this.renderSessionCards(sessions, headerCount, container);
					};
					input.addEventListener('keydown', (e) => {
						e.stopPropagation();
						if (e.key === 'Enter') { e.preventDefault(); finish(true); }
						if (e.key === 'Escape') { e.preventDefault(); finish(false); }
					});
					input.addEventListener('blur', () => finish(true));
					input.addEventListener('click', (e) => e.stopPropagation());
					titleEl.replaceWith(input);
					input.focus();
					input.select();
				};
				titleEl.addEventListener('dblclick', (e) => { e.stopPropagation(); beginRename(); });
				if (session.engine === 'codex' || session.engine === 'rovo') {
					cnt.appendChild(mkSpan(session.engine === 'rovo' ? 'rovo' : 'cx', `font-size:8.5px;color:${C.blue};background:${T.badgeBg};padding:1px 4px;border-radius:3px;font-family:${C.font};flex-shrink:0`));
				}
				const dups = isDup ? 0 : (dupCount.get(session.firstMessage) ?? 0);
				if (dups > 1) {
					// "×N" toggles the older chats with this title open and shut
					const badge = mkSpan(`×${dups}`, `font-size:8.5px;color:${T.badgeFg};background:${T.badgeBg};padding:1px 4px;border-radius:3px;font-family:${C.font};flex-shrink:0;cursor:pointer`);
					badge.title = `${dups - 1} older chat${dups > 2 ? 's' : ''} with this title`;
					badge.addEventListener('click', (e) => {
						e.stopPropagation();
						let sib = card.nextElementSibling as HTMLElement | null;
						while (sib && sib.getAttribute('data-dup') === session.firstMessage) {
							sib.style.display = sib.style.display === 'none' ? '' : 'none';
							sib = sib.nextElementSibling as HTMLElement | null;
						}
					});
					cnt.appendChild(badge);
				}
				const timeEl = mkSpan(timeStr, `font-size:9.5px;color:${T.faint};font-family:${C.font};flex-shrink:0`);

				const mkAct = (codicon: string, tip: string) => {
					const b = mkSpan('', `font-size:13px;color:${muted};cursor:pointer;flex-shrink:0;display:none`);
					b.className = `codicon codicon-${codicon}`;
					b.title = tip;
					return b;
				};

				// Star — toggles the favourite; the leading icon shows the current state
				const star = mkAct(favorite ? 'star-full' : 'star-empty', favorite ? 'Remove from favourites' : 'Add to favourites');
				if (favorite) { star.style.color = C.amber; }
				star.addEventListener('mouseenter', () => { star.style.color = C.amber; });
				star.addEventListener('mouseleave', () => { star.style.color = favorite ? C.amber : muted; });
				star.addEventListener('click', async (e) => {
					e.stopPropagation();
					await this.toggleFavorite(session);
					this.refreshHistoryTabs?.();
					this.repaintFavoriteButtons();
					container.replaceChildren();
					this.renderSessionCards(sessions, headerCount, container);
				});

				// Rename — pencil, hidden until hover (double-clicking the title works too)
				const ren = mkAct('edit', 'Rename chat');
				ren.addEventListener('mouseenter', () => { ren.style.color = fg; });
				ren.addEventListener('mouseleave', () => { ren.style.color = muted; });
				ren.addEventListener('click', (e) => { e.stopPropagation(); beginRename(); });

				// Trash — hidden until hover; never offered on favourites
				const del = mkAct('trash', 'Delete session');
				del.addEventListener('mouseenter', () => { del.style.color = C.red; });
				del.addEventListener('mouseleave', () => { del.style.color = muted; });
				del.addEventListener('click', async (e) => {
					e.stopPropagation();
					// Say what went wrong. This used to swallow every error, so a delete that failed
					// looked identical to one that worked-but-came-back, and three Codex chats that
					// would not go away took a filesystem dig to explain.
					try {
						// Melo7y lists a chat from its sessions/<id>.json, not the transcript, so both must go
						// or the chat comes straight back on the next refresh.
						const targets = [session.resource];
						if (session.engine === 'melo7y' && session.sessionId) {
							targets.push(this.melo7ySessionFileUri(session.engine, session.sessionId));
						}
						let lastErr: unknown;
						for (const t of targets) {
							try { await this.fileService.del(t); } catch (e) { if (await this.fileService.exists(t)) { lastErr = e; } }
						}
						if (lastErr) { throw lastErr; }
						card.remove();
					} catch (err) {
						// Already gone: the card is the stale thing, not the file.
						if (!(await this.fileService.exists(session.resource))) { card.remove(); return; }
						const why = (err as Error)?.message || 'could not be deleted';
						console.warn('[ClaudeSwarm] delete failed:', session.resource.fsPath, err);
						del.className = 'codicon codicon-error';
						del.style.color = C.red;
						// The row itself says so, which beats a toast: it stays, and it is attached to
						// the chat that would not go.
						del.title = `Not deleted — ${why}`;
					}
				});

				card.appendChild(lead);
				card.appendChild(cnt);
				card.appendChild(timeEl);
				card.appendChild(ren);
				// A Rovo snapshot belongs to a multi-file session. Do not back it up or delete it alone.
				if (session.engine !== 'rovo') {
					card.appendChild(star);
					card.appendChild(del);
				}
				if (isDup) {
					card.setAttribute('data-dup', session.firstMessage);
					card.style.display = 'none';
					card.style.paddingLeft = '33px';
				}
				card.setAttribute('data-session-card', 'true');
				card.setAttribute('data-status', status);
				card.setAttribute('data-message', session.firstMessage.toLowerCase());
				card.setAttribute('data-key', keyOf(session));
				card.setAttribute('data-folder', group.folder?.id || '');
				if (group.folder) { card.style.paddingLeft = '28px'; }

				// Drag: in Favourites, drop between chats to reorder; from All, drop on the ★ Favourites
				// tab to star. Pointer events, not HTML5 drag-and-drop: VS Code's own drop overlays catch
				// native drags. A press that moves under 5px is still a click.
				let suppressClick = false;
				card.addEventListener('mousedown', (downEv) => {
					if (session.engine === 'rovo' || downEv.button !== 0 || renaming || (downEv.target as HTMLElement).closest('.codicon, input')) { return; }
					const win = getActiveWindow();
					const onFavTab = this.historyTab === 'favorites';
					let dragging = false;
					let dropIndex = -1;
					let overTab = false;
					let overFolder: string | undefined;
					let indicator: HTMLElement | undefined;
					const onMove = (ev: MouseEvent) => {
						if (!dragging) {
							if (Math.abs(ev.clientX - downEv.clientX) < 5 && Math.abs(ev.clientY - downEv.clientY) < 5) { return; }
							dragging = true;
							card.style.opacity = '0.45';
							win.document.body.style.cursor = 'grabbing';
						}
						ev.preventDefault();
						// Folders are now on the All tab too, in the Favourites section at the top. Dropping
						// a chat on one is the obvious way to file it, so it works from either tab: on All
						// it stars the chat on the way in.
						overFolder = undefined;
						for (const h of container.querySelectorAll<HTMLElement>('[data-folder-header]')) {
							const r = h.getBoundingClientRect();
							const over = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
							h.style.background = over ? 'var(--vscode-list-dropBackground, rgba(83,89,93,0.5))' : '';
							if (over) { overFolder = h.getAttribute('data-folder-header') || undefined; }
						}
						if (overFolder !== undefined) {
							indicator?.remove();
							dropIndex = -1;
							if (this.historyFavTab) { this.historyFavTab.style.background = ''; }
							return;
						}
						if (onFavTab) {
							const others = [...container.querySelectorAll<HTMLElement>('[data-session-card]')].filter(c => c !== card);
							dropIndex = others.length;
							for (let i = 0; i < others.length; i++) {
								const r = others[i].getBoundingClientRect();
								if (ev.clientY < r.top + r.height / 2) { dropIndex = i; break; }
							}
							if (!indicator) { indicator = mkDiv(`height:2px;background:${C.accent};margin:0 12px;border-radius:1px;pointer-events:none`); }
							const ref = others[dropIndex];
							if (ref) { container.insertBefore(indicator, ref); } else { container.appendChild(indicator); }
						} else if (this.historyFavTab && !favorite) {
							const r = this.historyFavTab.getBoundingClientRect();
							overTab = ev.clientX >= r.left - 6 && ev.clientX <= r.right + 6 && ev.clientY >= r.top - 6 && ev.clientY <= r.bottom + 6;
							this.historyFavTab.style.background = overTab ? `${C.amber}26` : '';
						}
					};
					const onUp = async () => {
						win.document.removeEventListener('mousemove', onMove, true);
						win.document.removeEventListener('mouseup', onUp, true);
						card.style.opacity = '';
						win.document.body.style.cursor = '';
						indicator?.remove();
						container.querySelectorAll<HTMLElement>('[data-folder-header]').forEach(h => { h.style.background = ''; });
						if (this.historyFavTab) { this.historyFavTab.style.background = ''; }
						if (!dragging) { return; }
						suppressClick = true;
						setTimeout(() => { suppressClick = false; }, 0);
						if (overFolder !== undefined) {
							// Dropped on a folder name: into that folder, at its end. From the All tab the
							// chat is not starred yet, so star it first — otherwise there is nothing to file.
							if (!favorite) { await this.toggleFavorite(session); }
							const favs = this.loadFavorites();
							const idx = favs.findIndex(f => f.key === keyOf(session));
							if (idx >= 0) {
								const [moved] = favs.splice(idx, 1);
								moved.folder = overFolder;
								favs.push(moved);
								this.saveFavorites(favs);
							}
						} else if (onFavTab && dropIndex >= 0) {
							const otherCards = [...container.querySelectorAll<HTMLElement>('[data-session-card]')].filter(c => c !== card);
							// Dropped between chats: it joins the folder of the chat it lands before (or leaves
							// folders when dropped below everything)
							const targetFolder = otherCards[dropIndex]?.getAttribute('data-folder') || '';
							const others = otherCards.map(c => c.getAttribute('data-key') || '');
							others.splice(dropIndex, 0, keyOf(session));
							const rank = new Map(others.map((k, i) => [k, i]));
							const favs = this.loadFavorites();
							const before = new Map(favs.map((f, i) => [f.key, i]));
							// Shown favourites take their dragged position; ones not in this list (e.g. a
							// transcript that failed to load) keep their relative order after them.
							const pos = (f: FavoriteSession) => rank.get(f.key) ?? others.length + (before.get(f.key) ?? 0);
							favs.sort((a, b) => pos(a) - pos(b));
							const moved = favs.find(f => f.key === keyOf(session));
							if (moved) { moved.folder = targetFolder || undefined; }
							this.saveFavorites(favs);
						} else if (overTab && !favorite) {
							await this.toggleFavorite(session);
							this.repaintFavoriteButtons();
						} else {
							this.refreshHistoryTabs?.(); // clear the drop-target highlight
							return;
						}
						this.refreshHistoryTabs?.();
						container.replaceChildren();
						this.renderSessionCards(sessions, headerCount, container);
					};
					win.document.addEventListener('mousemove', onMove, true);
					win.document.addEventListener('mouseup', onUp, true);
				});

				card.addEventListener('click', async () => {
					if (session.missing || renaming || suppressClick) { return; }
					this.toggleHistory();
					const engine: AgentEngine = session.engine ?? 'claude';
					const cwd = engine === 'claude' ? await this.resolveProjectPath(session.origPath) : session.cwd;
					this.addAgent(undefined, undefined, undefined, undefined, undefined, undefined, ['--resume', session.sessionId], cwd, undefined, { engine });
				});

				// Right-click: open, rename, favourite, or open it on another model / engine
				card.addEventListener('contextmenu', (e) => {
					e.preventDefault();
					e.stopPropagation();
					this.showSessionMenu(session, e.clientX, e.clientY, beginRename, () => {
						container.replaceChildren();
						this.renderSessionCards(sessions, headerCount, container);
					});
				});

				container.appendChild(card);
			}
		}
	}

	/**
	 * Resolve an encoded Claude project dir name (e.g. "-Users-me-Github-Personal-Work-foo")
	 * back to the real filesystem path. Dashes are ambiguous (could be /, space, or literal -).
	 * Lists actual directory children at each level and matches against remaining encoded parts.
	 */
	/**
	 * Find the correct working directory for a session ID by locating its .jsonl file
	 * in ~/.claude/projects/ and resolving the project dir name to a real path.
	 */
	/**
	 * Every transcript root Swarm reads, with the engine each belongs to.
	 *
	 * Claude Code writes its transcripts under CLAUDE_CONFIG_DIR, and Melo7y is Claude Code with a
	 * different config dir and a local model — so its chats are the same JSONL in a different
	 * place. Everything that used to assume ~/.claude/projects asks here instead.
	 */
	private allTranscriptRoots(): Array<{ engine: AgentEngine; dir: URI }> {
		const home = this.pathService.userHome({ preferLocal: true });
		const out: Array<{ engine: AgentEngine; dir: URI }> = [];
		for (const engine of STORED_ENGINES) {
			const store = sessionStore(engine);
			if (store?.format === 'claude-projects') { out.push({ engine, dir: URI.joinPath(home, ...store.base) }); }
		}
		return out;
	}

	/** Every Melo7y store, which keeps sessions/ and transcripts/ side by side. */
	private allMelo7yStores(): Array<{ engine: AgentEngine; base: URI }> {
		const home = this.pathService.userHome({ preferLocal: true });
		const out: Array<{ engine: AgentEngine; base: URI }> = [];
		for (const engine of STORED_ENGINES) {
			const store = sessionStore(engine);
			if (store?.format === 'melo7y') { out.push({ engine, base: URI.joinPath(home, ...store.base) }); }
		}
		return out;
	}

	/** The transcript root for one engine, or Claude's when the engine has none of its own. */
	private transcriptRootFor(engine: AgentEngine | undefined): URI {
		const home = this.pathService.userHome({ preferLocal: true });
		const store = sessionStore(engine) ?? sessionStore('claude')!;
		return URI.joinPath(home, ...store.base);
	}

	/** A Melo7y conversation's transcript, which is named after its id. */
	private melo7yTranscriptUri(engine: AgentEngine, id: string): URI {
		return URI.joinPath(this.transcriptRootFor(engine), 'transcripts', `${id}.jsonl`);
	}

	/** The session file Melo7y lists a chat from. Deleting only the transcript leaves this, so the
	 * chat reappears on the next refresh — both have to go. */
	private melo7ySessionFileUri(engine: AgentEngine, id: string): URI {
		return URI.joinPath(this.transcriptRootFor(engine), 'sessions', `${id}.json`);
	}

	/**
	 * Write a hand-over recap to a file under Melo7y's store and return its path, so a conversation
	 * moving to Melo7y is seeded with a pointer rather than a mangled multi-line paste. Returns
	 * undefined if the file can't be written — the caller then starts the agent with no seed.
	 */
	private async writeMelo7yRecap(from: AgentEngine, transcript: URI, cwd: string | undefined, text: string): Promise<string | undefined> {
		try {
			const doc = melo7yRecapDoc(from, transcript.fsPath, cwd, text);
			const stamp = new Date().toISOString().replace(/[:.]/g, '-');
			const file = URI.joinPath(this.transcriptRootFor('melo7y'), 'handoffs', `from-${from}-${stamp}.md`);
			await this.fileService.writeFile(file, VSBuffer.fromString(doc));
			return file.fsPath;
		} catch (e) {
			console.warn('[ClaudeSwarm] Could not write the Melo7y hand-over recap:', e);
			return undefined;
		}
	}

	/**
	 * Melo7y conversations, read from their session files.
	 *
	 * Cheaper than the Claude path by a wide margin: each file already holds the id, title, cwd and
	 * a timestamp, so there is nothing to read partially and no title to infer.
	 */
	private async loadMelo7ySessions(): Promise<SessionInfo[]> {
		const out: SessionInfo[] = [];
		for (const { engine, base } of this.allMelo7yStores()) {
			let dir;
			try { dir = await this.fileService.resolve(URI.joinPath(base, 'sessions'), { resolveMetadata: true }); } catch { continue; }
			for (const entry of dir.children || []) {
				if (!entry.name.endsWith('.json')) { continue; }
				let parsed;
				try {
					parsed = parseMelo7ySession((await this.fileService.readFile(entry.resource)).value.toString(), entry.mtime || Date.now());
				} catch { continue; }
				if (!parsed) { continue; } // not a Melo7y session file — leftovers get skipped, not guessed at
				out.push({
					id: `${parsed.id}.jsonl`,
					firstMessage: parsed.title,
					timestamp: parsed.updatedAt,
					project: engineLabel(engine),
					sessionId: parsed.id,
					resource: this.melo7yTranscriptUri(engine, parsed.id),
					origPath: engine,
					engine,
					cwd: this.melo7yCwd(engine, parsed.cwd),
				});
			}
		}
		return out;
	}

	/**
	 * The newest Melo7y session written at or after `afterMtime` whose id isn't already claimed by
	 * another agent — how a freshly started Melo7y agent is linked to the chat it is writing. Reads
	 * the sessions/ directory of the engine's store; anything that isn't a valid session file (the
	 * folder can hold leftovers such as recall.json) is skipped, not guessed at.
	 */
	private async newestMelo7ySession(engine: AgentEngine, afterMtime: number, claimed: ReadonlySet<string | undefined>): Promise<string | undefined> {
		let dir;
		try { dir = await this.fileService.resolve(URI.joinPath(this.transcriptRootFor(engine), 'sessions'), { resolveMetadata: true }); } catch { return undefined; }
		let best: { id: string; mtime: number } | undefined;
		for (const entry of dir.children || []) {
			if (!entry.name.endsWith('.json')) { continue; }
			const mtime = entry.mtime || 0;
			if (mtime < afterMtime) { continue; }
			let parsed;
			try { parsed = parseMelo7ySession((await this.fileService.readFile(entry.resource)).value.toString(), mtime); } catch { continue; }
			if (!parsed || claimed.has(parsed.id)) { continue; }
			if (!best || mtime > best.mtime) { best = { id: parsed.id, mtime }; }
		}
		return best?.id;
	}

	/** Where a Melo7y conversation really ran (an old box recorded /work, inside its container). */
	private melo7yCwd(engine: AgentEngine, recorded: string): string {
		const store = sessionStore(engine);
		if (store?.cwdIsReally && recorded === store.cwdIsReally.recorded) {
			return URI.joinPath(this.pathService.userHome({ preferLocal: true }), ...store.cwdIsReally.path).fsPath;
		}
		return recorded;
	}

	/** Find a transcript by session id across every engine, saying which engine it belongs to. */
	private async findTranscript(sessionId: string): Promise<{ resource: URI; engine: AgentEngine; origPath: string } | undefined> {
		// Melo7y names the file after the id, so there is nothing to search for.
		for (const { engine } of this.allMelo7yStores()) {
			const resource = this.melo7yTranscriptUri(engine, sessionId);
			if (await this.fileService.exists(resource)) { return { resource, engine, origPath: engine }; }
		}
		for (const { engine, dir } of this.allTranscriptRoots()) {
			let projects;
			try { projects = await this.fileService.resolve(dir); } catch { continue; }
			for (const proj of projects.children || []) {
				if (!proj.isDirectory) { continue; }
				try {
					const entries = await this.fileService.resolve(proj.resource);
					const hit = (entries.children || []).find(c => c.name === `${sessionId}.jsonl`);
					if (hit) { return { resource: hit.resource, engine, origPath: proj.name }; }
				} catch { /* unreadable project folder */ }
			}
		}
		return undefined;
	}

	/** The transcript file for a Claude session id, wherever its project folder is. */
	private async findSessionFile(sessionId: string): Promise<URI | undefined> {
		return (await this.findTranscript(sessionId))?.resource;
	}

	/**
	 * The latest name given to a session with /rename, read from its transcript (Claude Code appends
	 * a `custom-title` entry each time). agent_NN stamps are ignored — those are Swarm's own defaults.
	 * Reads only the tail of large transcripts, since the latest rename is what counts.
	 */
	private async sessionCustomTitle(sessionId: string): Promise<string | undefined> {
		const file = await this.findSessionFile(sessionId);
		if (!file) { return undefined; }
		try {
			const size = (await this.fileService.resolve(file, { resolveMetadata: true })).size || 0;
			const window = 4 * 1024 * 1024;
			const text = (await this.fileService.readFile(file, size > window ? { position: size - window } : undefined)).value.toString();
			return latestCustomTitle(text).substring(0, 30) || undefined;
		} catch {
			return undefined;
		}
	}

	private async findSessionCwd(sessionId: string): Promise<string | undefined> {
		try {
			const hit = await this.findTranscript(sessionId);
			if (!hit) { return undefined; }
			// The box records its project folder as '-work', because that is its working directory
			// INSIDE the container. Decoding that the usual way gives /work, which does not exist on
			// the Mac — the engine says where it really is.
			const store = sessionStore(hit.engine);
			if (store?.cwdIsReally) {
				return URI.joinPath(this.pathService.userHome({ preferLocal: true }), ...store.cwdIsReally.path).fsPath;
			}
			return await this.resolveProjectPath(hit.origPath);
		} catch (e) {
			console.warn('[ClaudeSwarm] Failed to find session cwd:', sessionId, e);
		}
		return undefined;
	}

	private async resolveProjectPath(encodedDirName: string): Promise<string | undefined> {
		const raw = encodedDirName.replace(/^-/, '');
		const parts = raw.split('-');
		if (parts.length === 0) { return undefined; }

		const walk = async (currentPath: string, partIdx: number): Promise<string | null> => {
			if (partIdx >= parts.length) { return currentPath; }

			// List children of current directory
			let children: string[];
			try {
				const stat = await this.fileService.resolve(URI.file(currentPath));
				children = (stat.children || []).filter(c => c.isDirectory).map(c => c.name);
			} catch {
				return null;
			}

			// Try matching children against remaining parts joined with various separators
			// Build candidate names from parts[partIdx..] consuming 1, 2, 3... parts
			for (let consume = parts.length - partIdx; consume >= 1; consume--) {
				// Build all possible names by joining `consume` parts with -, space, or mixed
				// But that's exponential — instead, check if any child name encodes to the next N parts
				const targetParts = parts.slice(partIdx, partIdx + consume);
				const targetEncoded = targetParts.join('-');

				for (const child of children) {
					// Check if this child's encoded form matches
					const childEncoded = child.replace(/[\/ ]/g, '-');
					if (childEncoded === targetEncoded) {
						const childPath = currentPath + '/' + child;
						const result = await walk(childPath, partIdx + consume);
						if (result) { return result; }
					}
				}
			}

			return null;
		};

		// Start from root
		const resolved = await walk('/' + parts[0], 1);
		if (resolved) {
			console.log('[ClaudeSwarm] Resolved project path:', encodedDirName, '->', resolved);
		} else {
			console.warn('[ClaudeSwarm] Could not resolve project path:', encodedDirName);
		}
		return resolved || undefined;
	}

	private renderTimeline(): void {
		if (!this.timelineContainer) {
			return;
		}
		this.timelineContainer.replaceChildren();

		const now = Date.now();
		const fiveMinAgo = now - 5 * 60 * 1000;

		// Header
		const header = mkDiv(`display:flex;align-items:center;gap:8px;margin-bottom:8px`,
			mkSpan('// timeline', `font-size:10px;color:${C.textMuted};font-weight:500`),
			mkSpan('(last 5 min)', `font-size:9px;color:${C.textMuted}`),
		);
		this.timelineContainer.appendChild(header);

		// One row per agent
		for (let i = 0; i < this.liveTerminals.length; i++) {
			const lt = this.liveTerminals[i];
			const row = mkDiv(`display:flex;align-items:center;gap:8px;height:16px`);
			const label = mkSpan(lt.nameEl.textContent || `agent_${i}`, `font-size:9px;color:${C.textSecondary};width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex-shrink:0`);
			const track = mkDiv(`flex:1;height:4px;background:${C.borderPrimary};border-radius:2px;position:relative`);

			for (const ev of lt.timeline) {
				if (ev.time < fiveMinAgo) {
					continue;
				}
				const pct = ((ev.time - fiveMinAgo) / (now - fiveMinAgo)) * 100;
				const dotColor = ev.type === 'error' ? C.red : ev.type === 'input_needed' ? C.amber : C.accent;
				const dot = mkSpan('', `position:absolute;left:${pct}%;top:-2px;width:8px;height:8px;border-radius:50%;background:${dotColor};transform:translateX(-50%)`);
				dot.title = `${ev.text} (${new Date(ev.time).toLocaleTimeString()})`;
				track.appendChild(dot);
			}

			row.appendChild(label);
			row.appendChild(track);
			this.timelineContainer.appendChild(row);
		}
	}

	// ======================== ADD AGENT ========================

	private _onKeyDown: ((e: KeyboardEvent) => void) | null = null;
	private _dropOverlayObserver: MutationObserver | null = null;

	/**
	 * Bring an agent into view, then focus it.
	 *
	 * focusAgent alone was not enough from the history list: with a side-by-side view open, every
	 * agent outside it is display:none, so scrolling to it and focusing it changed nothing visible
	 * and the click looked dead. Anything hidden joins the tiled view rather than closing it —
	 * losing the arrangement to look at one agent is the more annoying of the two.
	 */
	private revealAgent(idx: number): void {
		const lt = this.liveTerminals[idx];
		if (!lt) { return; }
		if (this.tiled.length && !this.tiled.includes(lt)) {
			this.tiled.push(lt);
			this.applyTileLayout();
			this.saveLayout();
		}
		this.focusAgent(idx);
	}

	/**
	 * Move focus to the next (delta +1) or previous (-1) agent, wrapping around.
	 *
	 * With a side-by-side view open the step stays INSIDE it: Cmd+1/Cmd+2 move between the panes
	 * actually on screen, which is what they're for. Cycling the full agent list instead — as this
	 * used to — meant the shortcut focused an agent that was display:none behind the tiles, so
	 * nothing visibly moved and it looked broken. With no tiled view it walks all agents as before.
	 */
	private cycleFocusedAgent(delta: number): void {
		const ring = this.tiled.length ? this.tiled : this.liveTerminals;
		if (!ring.length) { return; }
		const focused = this.liveTerminals[this.focusedIdx];
		const here = focused ? ring.indexOf(focused) : -1;
		const next = ring[(here + delta + ring.length) % ring.length];
		if (next) { this.focusAgent(this.liveTerminals.indexOf(next)); }
	}

	private focusAgent(idx: number): void {
		const lt = this.liveTerminals[idx];
		if (!lt) {
			return;
		}
		this.focusedIdx = idx;

		// Clear unread badge
		lt.unreadCount = 0;
		lt.badgeEl.style.display = 'none';

		for (const t of this.liveTerminals) {
			t.card.style.borderColor = C.borderSecondary;
			t.card.style.boxShadow = 'none';
		}
		lt.card.style.borderColor = `${C.accent}60`;
		lt.card.style.boxShadow = `0 0 0 1px ${C.accent}40`;
		lt.card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
		lt.instance.focus(true);
	}

	/**
	 * Cmd+click on a path Claude Code wrapped across rows. Opening goes through the opener service
	 * so it lands wherever any other open would: the editor, or the file's macOS app for the types
	 * ClaudeSwarmDefaultAppOpenerContribution claims.
	 */
	private wrappedLinkContext(cwd: string | undefined): WrappedLinkContext {
		return {
			cwd: () => cwd || this.workDir || undefined,
			home: () => this.pathService.userHome({ preferLocal: true }),
			exists: async resource => {
				try { return await this.fileService.exists(resource); } catch { return false; }
			},
			open: resource => { void this.openerService.open(resource); },
			reveal: resource => { void this.nativeHostService.showItemInFolder(resource.fsPath); },
		};
	}

	private async addAgent(savedName?: string, _savedWidth?: string, _savedHeight?: string, savedGroup?: string, savedNotify?: boolean, savedAutoAccept?: boolean, extraArgs?: string[], overrideCwd?: string, savedEffort?: string, launch?: AgentLaunch): Promise<LiveTerminal | undefined> {
		if (!this.grid) {
			return;
		}
		const engine: AgentEngine = launch?.engine ?? 'claude';
		const rovo = engine === 'rovo' ? rovoArgs(extraArgs ?? []) : undefined;
		if (engine === 'rovo') {
			if (!rovo) { return; }
			savedAutoAccept = false;
			savedEffort = '';
		}

		// A resumed session keeps the name it was given with /rename, even when the grid lost it
		// (restart, a lost layout, reopening from Sessions). Without this the agent came back as
		// agent_NN and CLAUDE_CODE_SESSION_NAME below overwrote the session's own name with it.
		const resumeIdx = extraArgs ? extraArgs.indexOf('--resume') : -1;
		if (engine === 'claude' && (!savedName || /^agent_\d+$/.test(savedName)) && resumeIdx >= 0 && extraArgs![resumeIdx + 1]) {
			const title = await this.sessionCustomTitle(extraArgs![resumeIdx + 1]);
			if (title) { savedName = title; }
		}
		if (!this.grid) {
			return;
		}

		// Number based on current UI position (count of non-shell agents + 1)
		const agentIndex = this.liveTerminals.filter(t => !t.isShell).length + 1;
		const name = savedName || `agent_${String(agentIndex).padStart(2, '0')}`;

		// Card
		const card = document.createElement('div');
		card.style.cssText = `border:1px solid ${C.borderSecondary};border-radius:4px;display:flex;flex-direction:column;overflow:hidden;background:${C.bgElevated};transition:border-color 0.2s;min-height:0;min-width:0`;
		card.addEventListener('mouseenter', () => {
			if (!card.style.borderColor.includes(C.accent)) {
				card.style.borderColor = C.textTertiary;
			}
		});
		card.addEventListener('mouseleave', () => {
			if (!card.style.boxShadow || card.style.boxShadow === 'none') {
				card.style.borderColor = C.borderSecondary;
			}
		});
		card.setAttribute('data-swarm-card', 'true');

		// Header
		const dot = mkSpan('', `width:7px;height:7px;border-radius:50%;background:${C.green};display:inline-block;flex-shrink:0`);
		// One line, always: a long name wrapped to two lines filled the header and left nowhere to double-click
		const nameEl = mkSpan(name, `font-size:12px;font-weight:600;color:${C.textPrimary};cursor:default;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex-shrink:1`);
		const statusTag = mkSpan('active', `font-size:9px;font-weight:500;color:${C.green};background:${C.bgActive};padding:1px 6px;border-radius:2px;white-space:nowrap;flex-shrink:0`);

		// Notification badge (#14)
		const badge = mkSpan('', `display:none;align-items:center;justify-content:center;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:${C.accent};color:${C.bg};font-size:8px;font-weight:700;flex-shrink:0`);

		// Bell icon (notification toggle) — grey by default
		const notifyOn = savedNotify !== undefined ? savedNotify : true;
		const bell = mkSpan(notifyOn ? '●' : '○', `font-size:14px;color:${notifyOn ? C.blue : C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		bell.title = notifyOn ? 'Notifications: ON — click to disable' : 'Notifications: OFF — click to enable';
		bell.addEventListener('mouseenter', () => { bell.style.color = C.textPrimary; });
		bell.addEventListener('mouseleave', () => { bell.style.color = lt?.notifyEnabled ?? notifyOn ? C.blue : C.textMuted; });

		// Auto-accept button (default off)
		const autoAcceptInitColor = savedAutoAccept ? C.amber : C.textMuted;
		const autoAcceptBtn = mkSpan('⚡', `font-size:16px;color:${autoAcceptInitColor};cursor:pointer;padding:4px;transition:color 0.15s`);
		autoAcceptBtn.title = savedAutoAccept
			? 'Auto-accept: ON — automatically approves all Claude prompts'
			: 'Auto-accept: OFF — click to auto-approve all Claude prompts';

		const closeBtn = mkSpan('✕', `font-size:16px;color:${C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		closeBtn.title = 'Close agent';
		closeBtn.addEventListener('mouseenter', () => { closeBtn.style.color = C.red; });
		closeBtn.addEventListener('mouseleave', () => { closeBtn.style.color = C.textMuted; });

		// Which engine and model this card runs, when it isn't plain Claude on its default model
		const tagText = engine === 'rovo' ? 'rovo' : engine === 'codex'
			? ['codex', modelLabel(engine, launch?.model)].filter(Boolean).join(' · ')
			: (modelLabel(engine, launch?.model) ?? '');
		const engineTag = mkSpan(tagText, `font-size:9px;font-weight:500;color:${engine === 'codex' ? C.blue : C.textTertiary};background:${C.bgActive};padding:1px 6px;border-radius:2px;white-space:nowrap;flex-shrink:0;display:${tagText ? '' : 'none'}`);
		engineTag.title = engine === 'rovo' ? 'Rovo CLI' : 'Right-click the header to switch model';
		const headerLeft = mkDiv('display:flex;align-items:center;gap:6px;min-width:0;flex:1', dot, nameEl, engineTag, statusTag, badge);
		const tileBtn = mkSpan('\u25EB', `font-size:14px;color:${C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		tileBtn.title = 'Side by side — maximize, then add more agents from the bar (or double-click the header)';
		tileBtn.addEventListener('mouseenter', () => { tileBtn.style.color = C.textPrimary; });
		tileBtn.addEventListener('mouseleave', () => { tileBtn.style.color = C.textMuted; });
		tileBtn.addEventListener('click', () => {
			const target = this.liveTerminals.find(t => t.card === card);
			if (!target) { return; }
			if (this.tiled.length) { this.toggleTile(target); } else { this.tileAgents([target]); }
		});

		// Read chat — the conversation as text, which is the only place Arabic renders properly.
		// It was buried in the header's right-click menu; it earns a button.
		const readBtn = mkSpan('', `font-size:13px;color:${C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		readBtn.className = 'codicon codicon-book';
		readBtn.title = 'Read chat — the conversation as text, where Arabic reads properly';
		readBtn.addEventListener('mouseenter', () => { readBtn.style.color = C.textPrimary; });
		readBtn.addEventListener('mouseleave', () => { readBtn.style.color = C.textMuted; });
		readBtn.addEventListener('click', async (e) => {
			e.stopPropagation();
			const target = this.liveTerminals.find(t => t.card === card);
			// No session id yet means the agent has not started a conversation to read.
			if (!target?.sessionId) { return; }
			// Resolve from the pid at click time — the cached id can point at an older,
			// same-named chat after the process rolled to a new session.
			const sessionId = (await this.liveSessionId(target)) || target.sessionId;
			this.openChatReader({ engine: target.engine, sessionId, name: target.nameEl.textContent || 'Agent' });
		});

		// Favourite — star the chat this agent is running, without opening Sessions
		const favBtn = mkSpan('', `font-size:14px;color:${C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		favBtn.className = 'codicon codicon-star-empty';
		favBtn.title = 'Add this chat to favourites';
		const controls = [];
		if (engine !== 'rovo' || resumeIdx >= 0) { controls.push(readBtn); }
		if (engine !== 'rovo') {
			this.favoriteButtons.set(card, favBtn);
			controls.push(favBtn, autoAcceptBtn);
		}

		const headerRight = mkDiv('display:flex;align-items:center;gap:2px', bell, ...controls, tileBtn, closeBtn);
		const header = mkDiv(`display:flex;align-items:center;justify-content:space-between;padding:0 10px;height:36px;border-bottom:1px solid ${C.borderSecondary};flex-shrink:0;cursor:grab;user-select:none`,
			headerLeft, headerRight,
		);
		card.appendChild(header);

		// Drag reorder with drop indicator (#4)
		this.setupDragReorder(header, card, headerRight, nameEl);

		// Double-click to zoom (#3)
		// Double-click anywhere on the header — the name included — maximizes / restores
		header.addEventListener('dblclick', (e) => this.onHeaderDoubleClick(e, card, headerRight));

		card.setAttribute('data-agent-card', 'true');

		// Drag-and-drop: visual feedback on card, actual drop handled by termMount below
		card.addEventListener('dragover', (e) => {
			e.preventDefault();
			if (e.dataTransfer) { e.dataTransfer.dropEffect = 'copy'; }
			card.style.outline = `2px solid ${C.accent}`;
			card.style.outlineOffset = '-2px';
		});
		card.addEventListener('dragleave', () => { card.style.outline = ''; card.style.outlineOffset = ''; });
		card.addEventListener('drop', () => { card.style.outline = ''; card.style.outlineOffset = ''; });

		// Terminal mount — min-height/min-width:0 are critical: xterm gives its screen
		// a fixed pixel size, and without them this flex item refuses to shrink below
		// that, pushing the input bar and the TUI status rows out of the card
		const termMount = document.createElement('div');
		termMount.classList.add('terminal-overflow-guard');
		termMount.style.cssText = 'flex:1;height:auto;min-height:0;min-width:0;position:relative;overflow:hidden';
		card.appendChild(termMount);

		// Allow file/folder drops directly onto the terminal area.
		// Use capture-phase + stopImmediatePropagation so VS Code's built-in
		// terminal drop handler doesn't also fire (which would duplicate the path).
		termMount.addEventListener('dragover', (e) => {
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
			if (e.dataTransfer) { e.dataTransfer.dropEffect = 'copy'; }
		}, true);
		termMount.addEventListener('drop', (e) => {
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
			if (!e.dataTransfer) { return; }

			const paths: string[] = [];
			const raw = e.dataTransfer.getData('ResourceURLs');
			if (raw) {
				try { for (const u of JSON.parse(raw)) { paths.push(URI.parse(u).fsPath); } } catch { /* */ }
			}
			if (paths.length === 0) {
				const cf = e.dataTransfer.getData('CodeFiles');
				if (cf) { try { for (const p of JSON.parse(cf)) { paths.push(p); } } catch { /* */ } }
			}
			if (paths.length === 0) {
				const ce = e.dataTransfer.getData('CodeEditors');
				if (ce) { try { for (const it of JSON.parse(ce)) { paths.push(URI.parse(it.resource).fsPath); } } catch { /* */ } }
			}
			if (paths.length === 0 && e.dataTransfer.files.length > 0) {
				for (const f of Array.from(e.dataTransfer.files)) {
					const p = (f as File & { path?: string }).path || f.name;
					if (p) { paths.push(p); }
				}
			}
			if (paths.length === 0) { return; }

			const quote = (fp: string) => fp.includes(' ') || fp.includes("'")
				? `'${fp.replace(/'/g, "'\\''")}'`
				: fp;
			lt.instance.sendText(paths.map(quote).join(' ') + ' ', false);
		}, true);

		// Input bar
		const inputBar = mkDiv(`display:flex;align-items:center;gap:8px;padding:0 12px;height:32px;flex-shrink:0;background:${C.bg}`,
			mkSpan('>', `font-size:12px;font-weight:600;color:${C.accent}`),
			mkSpan('? for shortcuts', `font-size:11px;color:${C.textMuted}`),
		);
		card.appendChild(inputBar);

		this.grid.appendChild(card);

		// Create terminal
		let cwd = overrideCwd || this.workDir || undefined;
		// Never launch into a directory that is not there: the pty fails before the agent (which has
		// its own cwd fallback) can run — "Starting directory (cwd) \"/transcripts\" does not exist".
		// A bad cwd can reach here from a layout saved by an older build, or a mis-decoded path. Drop
		// it and let the engine start in its own default rather than failing the whole launch.
		if (cwd) {
			try {
				if (!(await this.fileService.exists(URI.file(cwd)))) {
					console.warn('[ClaudeSwarm] launch cwd does not exist, ignoring it:', cwd);
					cwd = undefined;
				}
			} catch { cwd = undefined; }
		}
		// Swarm passes Claude Code-style arguments everywhere (`--resume`, skip-permissions);
		// claudeSwarmEngines turns them into whatever the engine in this card actually takes.
		// Melo7y's wrapper already sets --bare, a short system prompt and a narrow tool list. Swarm's
		// usual ~15k-token prompt costs that small model about ninety seconds a message, so nothing
		// is added beyond --resume. The ⚡ toggle still works per agent — no launcher entry starts
		// one with permissions skipped, but turning it on for an agent you are watching is a
		// deliberate choice and stays available.
		const melo = isMelo7y(engine) ? melo7yArgs(engine, extraArgs || [], !!savedAutoAccept) : undefined;
		const cliArgs = rovo ?? (melo
			? melo.args
			: engine === 'codex'
				? codexArgs(extraArgs || [], !!savedAutoAccept, launch?.model, launch?.prompt)
				: claudeLaunchArgs(extraArgs || [], !!savedAutoAccept, launch?.model, launch?.prompt));
		// WHY launch via `/usr/bin/env` instead of `claude` directly:
		// The CLI writes the session .name (~/.claude/sessions/<pid>.json, what the
		// terminal title pill renders) from the CLAUDE_CODE_SESSION_NAME env var.
		// When Swarm is launched from within a *named* Claude session, that name
		// (e.g. "60hub") is inherited by the IDE and leaks into every agent — and a
		// VS Code terminal `env:{}` override does NOT win over the inherited value
		// (confirmed: agents kept .name="60hub" even with env set). `env` sets the
		// var directly on the exec'd process, which DOES win: `-u` drops the child
		// marker, then we pin the per-agent name (savedName tracks /rename; else
		// agent_NN) so each pill is distinct and matches its grid label — even on
		// --resume of old "60hub"-named sessions.
		const envArgs = melo
			// The wrapper exports its own CLAUDE_CONFIG_DIR and model; inheriting Swarm's session
			// name would only confuse a config dir that is deliberately not the user's.
			? ['-u', 'NO_COLOR', '-u', 'CLAUDE_CODE_CHILD_SESSION', '-u', 'CLAUDE_CONFIG_DIR', ...melo.env, melo.executable]
			: engine === 'codex' || engine === 'rovo'
			? ['-u', 'NO_COLOR', '-u', 'CLAUDE_CODE_CHILD_SESSION', engine]
			: [
				'-u', 'NO_COLOR',
				'-u', 'CLAUDE_CODE_CHILD_SESSION',
				`CLAUDE_CODE_SESSION_NAME=${name}`,
				'CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1',
				'claude',
			];
		const args = [...envArgs, ...cliArgs];
		const instance = await this.terminalService.createTerminal({
			config: {
				name,
				executable: '/usr/bin/env',
				args,
				// Swarm restores its own agents (resuming each session). If VS Code ALSO persisted and
				// revived these terminals, every restart ran each session twice — two `claude --resume`
				// processes writing one transcript and kicking each other off Remote Control (code 4090).
				isTransient: true,
				// Belt-and-suspenders (env args above are authoritative).
				env: engine === 'rovo' ? undefined : {
					CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1',
					CLAUDE_CODE_CHILD_SESSION: null,
					CLAUDE_CODE_SESSION_NAME: name,
				},
				...(cwd ? { cwd } : {}),
			},
			location: TerminalLocation.Panel,
		});

		// Melo7y's wrapper takes no prompt argument, so a handed-over conversation is typed straight
		// into its input box once it's up. One tidy line pointing at the recap file it should read,
		// sent with Enter — a multi-line paste would arrive mangled.
		if (isMelo7y(engine) && launch?.prompt) {
			const seed = launch.prompt;
			setTimeout(() => { try { instance.sendText(seed, true); } catch { /* agent not ready */ } }, 3500);
		}

		// Auto-accept trust prompt, then — once the agent reaches its prompt — send `/effort ultracode`
		// if this agent is in ultracode mode. `--effort ultracode` is rejected at launch (session-only),
		// so it must be typed into the live session instead.
		let trustAccepted = false;
		let trustMoves = 0;
		let effortSent = false;
		const sendUltracode = (reason: string) => {
			if (effortSent) { return; }
			effortSent = true;
			clearInterval(trustPoll);
			if (savedEffort === 'ultracode' && engine === 'claude') {
				console.log('[claudeSwarm] sending /effort ultracode (' + reason + ') to', name);
				instance.sendText('/effort ultracode', true);
			}
		};
		const trustPoll = setInterval(() => {
			if (engine === 'codex' || engine === 'rovo') {
				clearInterval(trustPoll); // Never send Claude's trust or effort keystrokes to these CLIs
				return;
			}
			try {
				const xterm = (instance as any).xterm;
				if (!xterm?.raw) { return; }
				const buf = xterm.raw.buffer.active;
				let text = '';
				for (let i = 0; i < buf.length; i++) {
					const line = buf.getLine(i);
					if (line) { text += line.translateToString(true) + '\n'; }
				}
				if (!trustAccepted && text.includes('trust this folder')) {
					// Accept by choosing the "Yes, I trust this folder" option — never by pressing Enter
					// blind. Claude Code 2.1.27x highlights "No, exit" first, so a bare Enter quit the
					// agent at once (exit code 1) whenever it opened in a folder not yet trusted.
					const lines = text.split('\n');
					const promptAt = lines.findIndex(l => l.includes('Quick safety check') || l.includes('Accessing workspace'));
					const selected = lines.slice(Math.max(0, promptAt)).find(l => l.trimStart().startsWith('❯'));
					if (selected && /\bYes\b/.test(selected)) {
						trustAccepted = true;
						instance.sendText('\r', false);
					} else if (trustMoves < 6) {
						trustMoves++;
						instance.sendText('\x1b[B', false); // arrow down; re-checked on the next poll
					}
					return;
				}
				if (text.includes('for shortcuts') || text.includes('How can I help')) {
					sendUltracode('ready');
				}
			} catch { /* not ready */ }
		}, 400);
		// Guaranteed fallback: the buffer-scrape readiness check is fragile, so send anyway ~6s
		// after launch (a trust prompt, if any, is auto-accepted within the first second).
		setTimeout(() => { sendUltracode('fallback'); }, 6000);

		instance.detachFromElement();
		instance.attachToElement(termMount);
		this._register(attachWrappedPathLinks(termMount, instance, this.wrappedLinkContext(cwd)));

		// The real error signal: the process itself. Anything the agent merely printed is its
		// conversation, not its fate.
		this._register(instance.onExit(e => {
			// onExit gives either an exit code or a launch error. Both are failures; undefined is
			// a terminal that ended without one, which is not.
			const code = typeof e === 'number' ? e : e?.code;
			const failedToLaunch = e !== undefined && typeof e !== 'number';
			if (failedToLaunch || (typeof code === 'number' && !CLEAN_EXIT_CODES.has(code))) {
				lt.status = 'error';
				this.updateAgentStatusUI(lt);
			}
		}));

		instance.setVisible(true);

		// Size it NOW, before the program has had a chance to print anything.
		//
		// The process starts the moment the terminal is created, but this used to wait 100ms to lay
		// out — so a banner printed at startup was wrapped for whatever size the pane happened to
		// have, and stayed that way, because printed text does not reflow when a terminal is
		// resized afterwards. In a narrow tile that turned Melo7y's logo into overlapping blocks,
		// and it has been quietly mangling Claude's header all along.
		const initialRect = termMount.getBoundingClientRect();
		if (initialRect.width > 0 && initialRect.height > 0) {
			instance.layout(new Dimension(initialRect.width, initialRect.height));
		}

		setTimeout(() => {
			// A second pass still earns its place: the grid can settle after this point, and laying
			// out to the size it already has costs nothing.
			const rect = termMount.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				instance.layout(new Dimension(rect.width, rect.height));
			}
			instance.focus(true);
		}, 100);

		const observer = new ResizeObserver(() => {
			const rect = termMount.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				instance.layout(new Dimension(rect.width, rect.height));
			}
		});
		observer.observe(termMount);

		const lt: LiveTerminal = {
			instance, card, termMount, nameEl, statusEl: statusTag, dotEl: dot,
			bellEl: bell, badgeEl: badge, inputBar, observer, isShell: false,
			status: 'active', outputBuffer: '', unreadCount: 0,
			notifyEnabled: notifyOn, autoAccept: savedAutoAccept ?? false, effort: savedEffort || '', group: savedGroup || '',
			engine, model: launch?.model,
			autoNamed: !!savedName, timeline: [], dataListener: null, sessionId: '', todos: [],
			// The directory this agent actually runs in. Session detection needs it:
			// Claude Code writes its transcript into a project folder derived from the
			// CWD, and an agent started anywhere other than the editor's own workDir
			// was being looked for in the wrong folder entirely. Uses the validated cwd
			// (a non-existent one was dropped above) so a bad value can't be re-saved or re-used.
			cwd: cwd || this.workDir || '',
		};
		this.liveTerminals.push(lt);
		this.onAgentAddedForTile(lt);

		// Rovo has no reliable session-to-terminal mapping. Only link explicit restores.
		if (!extraArgs || !extraArgs.includes('--resume')) {
			if (engine === 'codex') {
				this.detectCodexSessionId(lt);
			} else if (engine !== 'rovo') {
				this.detectSessionId(lt);
				// And sweep for anything already running that never got linked.
				void this.relinkOrphanAgents();
			}
		} else {
			// Extract session ID from --resume args
			const resumeIdx = extraArgs.indexOf('--resume');
			if (resumeIdx >= 0 && extraArgs[resumeIdx + 1]) {
				lt.sessionId = extraArgs[resumeIdx + 1];
			}
		}

		// Setup status detection (#2)
		this.setupStatusDetection(lt);

		// Right-click the header: rename, and switch this chat's model or engine
		header.addEventListener('contextmenu', (e) => {
			if (headerRight.contains(e.target as Node) || (e.target as HTMLElement).tagName === 'INPUT') {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			this.showAgentMenu(lt, e.clientX, e.clientY);
		});

		// Bell toggle
		bell.addEventListener('click', (e) => {
			e.stopPropagation();
			lt.notifyEnabled = !lt.notifyEnabled;
			bell.textContent = lt.notifyEnabled ? '●' : '○';
			bell.style.color = lt.notifyEnabled ? C.blue : C.textMuted;
			bell.title = lt.notifyEnabled ? 'Notifications: ON — click to disable' : 'Notifications: OFF — click to enable';
			this.saveLayout();
		});

		// Auto-accept toggle — removes old agent, creates fresh one with --dangerously-skip-permissions
		autoAcceptBtn.addEventListener('click', async (e) => {
			e.stopPropagation();
			const newAutoAccept = !lt.autoAccept;

			// Melo7y toggles in place. Relaunching would start a NEW conversation — and a chat handed
			// over from a Claude/Codex agent has no session id yet to resume, so it would vanish (the
			// bug a user hit). The agent takes `/auto on|off` live, so type it into the pane instead of
			// restarting. The leading Ctrl+U clears any half-typed text in its input box first.
			if (isMelo7y(lt.engine)) {
				lt.autoAccept = newAutoAccept;
				this.rememberLaunchMode(lt.effort, newAutoAccept);
				try { lt.instance.sendText('\x15/auto ' + (newAutoAccept ? 'on' : 'off'), true); } catch { /* pane gone */ }
				autoAcceptBtn.style.color = newAutoAccept ? C.amber : C.textMuted;
				autoAcceptBtn.title = newAutoAccept
					? 'Auto-accept: ON — runs without asking (key and secret paths still prompt)'
					: 'Auto-accept: OFF — asks before each command';
				this.saveLayout();
				return;
			}

			const keepEffort = lt.effort;
			const savedSessionId = lt.sessionId;
			const savedName = lt.nameEl.textContent || undefined;
			const savedGroup = lt.group;
			const savedNotify = lt.notifyEnabled;
			const savedTodos = lt.todos;
			const idx = this.liveTerminals.indexOf(lt);
			this.rememberLaunchMode(keepEffort, newAutoAccept);

			if (!savedSessionId) {
				// No session ID yet — still toggle and restart the terminal with the flag
				// This handles clicking auto-accept before session detection completes
				this.removeAgent(lt);
				const extraArgs = newAutoAccept ? ['--dangerously-skip-permissions'] : [];
				const newLt = await this.addAgent(savedName, undefined, undefined, savedGroup, savedNotify, newAutoAccept, extraArgs.length > 0 ? extraArgs : undefined, lt.engine === 'codex' ? lt.cwd : undefined, keepEffort, { engine: lt.engine, model: lt.model });
				if (newLt) {
					newLt.todos = savedTodos;
					if (idx >= 0 && idx < this.liveTerminals.length - 1) {
						const currentIdx = this.liveTerminals.indexOf(newLt);
						this.liveTerminals.splice(currentIdx, 1);
						this.liveTerminals.splice(idx, 0, newLt);
						if (this.grid && newLt.card.parentElement === this.grid) {
							const refNode = this.grid.children[idx] || null;
							this.grid.insertBefore(newLt.card, refNode);
						}
					}
					this.focusAgent(this.liveTerminals.indexOf(newLt));
				}
				this.saveLayout();
				return;
			}

			// Find the correct cwd for this session before removing
			const resumeCwd = lt.engine === 'codex' || isMelo7y(lt.engine) ? lt.cwd : await this.findSessionCwd(savedSessionId);

			// Remove old agent completely
			this.removeAgent(lt);

			// Create fresh agent with --resume and optionally --dangerously-skip-permissions
			const resumeArgs = ['--resume', savedSessionId];
			if (newAutoAccept) {
				resumeArgs.push('--dangerously-skip-permissions');
			}
			const newLt = await this.addAgent(savedName, undefined, undefined, savedGroup, savedNotify, newAutoAccept, resumeArgs, resumeCwd, keepEffort, { engine: lt.engine, model: lt.model });
			if (newLt) {
				newLt.sessionId = savedSessionId;
				newLt.todos = savedTodos;
				// Move to original position if possible
				if (idx >= 0 && idx < this.liveTerminals.length - 1) {
					const currentIdx = this.liveTerminals.indexOf(newLt);
					this.liveTerminals.splice(currentIdx, 1);
					this.liveTerminals.splice(idx, 0, newLt);
					// Reorder DOM
					if (this.grid && newLt.card.parentElement === this.grid) {
						const refNode = this.grid.children[idx] || null;
						this.grid.insertBefore(newLt.card, refNode);
					}
				}
				this.focusAgent(this.liveTerminals.indexOf(newLt));
			}
			this.saveLayout();
		});
		autoAcceptBtn.addEventListener('mouseenter', () => { autoAcceptBtn.style.color = lt.autoAccept ? C.amber : C.textSecondary; });
		autoAcceptBtn.addEventListener('mouseleave', () => { autoAcceptBtn.style.color = lt.autoAccept ? C.amber : C.textMuted; });

		favBtn.addEventListener('click', async (e) => {
			e.stopPropagation();
			await this.toggleAgentFavorite(lt);
			this.repaintFavoriteButtons();
			this.refreshHistoryTabs?.();
		});
		favBtn.addEventListener('mouseenter', () => { favBtn.style.color = C.amber; });
		favBtn.addEventListener('mouseleave', () => { favBtn.style.color = this.isSessionFavorite(lt.sessionId) ? C.amber : C.textMuted; });
		// The session id arrives after launch (or on resume), so paint once it can be known
		for (const delay of [0, 1500]) { setTimeout(() => this.repaintFavoriteButtons(), delay); }

		closeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.removeAgent(lt);
		});

		this.wireNameRename(lt, false);

		// Focus on click
		card.addEventListener('mousedown', () => {
			const idx = this.liveTerminals.indexOf(lt);
			if (idx >= 0) {
				this.focusAgent(idx);
			}
		});

		this.updateCount();

		// Auto-focus the newly created agent
		this.focusAgent(this.liveTerminals.length - 1);
		return lt;
	}

	// ======================== DRAG REORDER (#4) ========================

	private setupDragReorder(header: HTMLElement, card: HTMLElement, headerRight: HTMLElement, nameEl: HTMLElement): void {
		// Ensure header sits above any xterm overlays
		header.style.position = 'relative';
		header.style.zIndex = '2';

		header.addEventListener('mousedown', (e) => {
			if (headerRight.contains(e.target as Node) || (e.target as HTMLElement).tagName === 'INPUT') {
				return;
			}
			e.preventDefault();
			e.stopPropagation();
			const grid = this.grid!;
			const startX = e.clientX;
			const startY = e.clientY;
			let moved = false;
			let placeholder: HTMLElement | null = null;
			let dropIndicator: HTMLElement | null = null;

			const cardRect = card.getBoundingClientRect();
			const offsetX = e.clientX - cardRect.left;
			const offsetY = e.clientY - cardRect.top;

			// Pause ResizeObserver during drag to prevent xterm relayout interference
			const lt = this.liveTerminals.find(t => t.card === card);
			if (lt) {
				lt.observer.disconnect();
			}

			const onMouseMove = (ev: MouseEvent) => {
				ev.preventDefault();
				ev.stopPropagation();
				if (!moved) {
					const dx = Math.abs(ev.clientX - startX);
					const dy = Math.abs(ev.clientY - startY);
					if (dx < 5 && dy < 5) {
						return;
					}
					moved = true;
					placeholder = document.createElement('div');
					placeholder.style.cssText = `border:2px dashed ${C.accent};border-radius:4px;opacity:0.4`;
					// Side by side gives every card an explicit grid-column, so a visible
					// placeholder would be auto-placed into a cell of its own and stretch the
					// grid to an extra column. Keep it purely as an insertion marker there —
					// the drop indicator already shows where the card will land.
					if (this.tiled.length) {
						placeholder.style.display = 'none';
					}
					grid.insertBefore(placeholder, card);

					// Drop indicator line
					dropIndicator = document.createElement('div');
					dropIndicator.style.cssText = `position:fixed;width:3px;background:${C.accent};border-radius:2px;z-index:1001;pointer-events:none;display:none`;
					getActiveWindow().document.body.appendChild(dropIndicator);

					card.style.position = 'fixed';
					card.style.zIndex = '1000';
					card.style.width = `${cardRect.width}px`;
					card.style.height = `${cardRect.height}px`;
					card.style.pointerEvents = 'none';
					card.style.opacity = '0.9';
					header.style.cursor = 'grabbing';
				}
				card.style.left = `${ev.clientX - offsetX}px`;
				card.style.top = `${ev.clientY - offsetY}px`;

				const elBelow = getActiveWindow().document.elementFromPoint(ev.clientX, ev.clientY);
				if (elBelow && dropIndicator) {
					const targetCard = elBelow.closest('[data-swarm-card]') as HTMLElement | null;
					if (targetCard && targetCard !== card && targetCard !== placeholder) {
						const targetRect = targetCard.getBoundingClientRect();
						const midX = targetRect.left + targetRect.width / 2;

						// Show orange drop indicator
						dropIndicator.style.display = '';
						dropIndicator.style.height = `${targetRect.height}px`;
						dropIndicator.style.top = `${targetRect.top}px`;

						if (ev.clientX < midX) {
							dropIndicator.style.left = `${targetRect.left - 2}px`;
							grid.insertBefore(placeholder!, targetCard);
						} else {
							dropIndicator.style.left = `${targetRect.right - 1}px`;
							grid.insertBefore(placeholder!, targetCard.nextSibling);
						}
					} else if (dropIndicator) {
						dropIndicator.style.display = 'none';
					}
				}
			};

			const win = getActiveWindow();

			const cleanupDragState = (commit: boolean) => {
				win.document.removeEventListener('mousemove', onMouseMove, true);
				win.document.removeEventListener('mouseup', onMouseUp, true);
				win.removeEventListener('blur', onAbort, true);
				win.document.removeEventListener('visibilitychange', onAbort, true);
				win.document.removeEventListener('keydown', onKeyDown, true);
				if (dropIndicator) {
					dropIndicator.remove();
					dropIndicator = null;
				}
				if (moved) {
					card.style.position = '';
					card.style.zIndex = '';
					card.style.left = '';
					card.style.top = '';
					card.style.width = '';
					card.style.height = '';
					card.style.pointerEvents = '';
					card.style.opacity = '';
					header.style.cursor = 'grab';
				}
				if (placeholder) {
					if (commit) {
						grid.insertBefore(card, placeholder);
						const cardElements = Array.from(grid.children) as HTMLElement[];
						this.liveTerminals.sort((a, b) => cardElements.indexOf(a.card) - cardElements.indexOf(b.card));
						// A tiled card sits where `tiled` says, not where the DOM says:
						// applyTileLayout writes an explicit grid-column from its slot in that
						// list. Reordering the DOM alone left the list untouched, so the card
						// snapped straight back and side by side looked like it could not be
						// rearranged at all. Re-sort the slots the same way and re-apply.
						if (this.tiled.length) {
							this.tiled.sort((a, b) => cardElements.indexOf(a.card) - cardElements.indexOf(b.card));
							this.applyTileLayout();
						}
						this.saveLayout();
					}
					placeholder.remove();
					placeholder = null;
				}
				if (lt) {
					lt.observer.observe(lt.termMount);
				}
			};

			const onMouseUp = () => cleanupDragState(true);
			const onAbort = () => cleanupDragState(false);
			const onKeyDown = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { cleanupDragState(false); } };

			win.document.addEventListener('mousemove', onMouseMove, true);
			win.document.addEventListener('mouseup', onMouseUp, true);
			win.addEventListener('blur', onAbort, true);
			win.document.addEventListener('visibilitychange', onAbort, true);
			win.document.addEventListener('keydown', onKeyDown, true);
		});
	}

	// ======================== ADD TERMINAL ========================

	private async addTerminal(savedName?: string, _savedWidth?: string, _savedHeight?: string): Promise<LiveTerminal | undefined> {
		if (!this.grid) {
			return;
		}

		this.terminalCounter++;
		const name = savedName || `terminal_${String(this.terminalCounter).padStart(2, '0')}`;

		const card = document.createElement('div');
		card.style.cssText = `border:1px solid ${C.borderSecondary};border-radius:4px;display:flex;flex-direction:column;overflow:hidden;background:${C.bgElevated};transition:border-color 0.2s;min-height:0;min-width:0`;
		card.setAttribute('data-swarm-card', 'true');
		card.addEventListener('mouseenter', () => {
			if (!card.style.borderColor.includes(C.accent)) {
				card.style.borderColor = C.blue;
			}
		});
		card.addEventListener('mouseleave', () => {
			if (!card.style.boxShadow || card.style.boxShadow === 'none') {
				card.style.borderColor = C.borderSecondary;
			}
		});

		const dot = mkSpan('', `width:7px;height:7px;border-radius:50%;background:${C.blue};display:inline-block;flex-shrink:0`);
		// One line, always: a long name wrapped to two lines filled the header and left nowhere to double-click
		const nameEl = mkSpan(name, `font-size:12px;font-weight:600;color:${C.textPrimary};cursor:default;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex-shrink:1`);
		const statusTag = mkSpan('shell', `font-size:9px;font-weight:500;color:${C.blue};background:${C.bgActive};padding:1px 6px;border-radius:2px;white-space:nowrap;flex-shrink:0`);
		const badge = mkSpan('', `display:none`);
		const copyBtn = mkSpan('⧉', `font-size:14px;color:${C.textMuted};cursor:pointer;padding:2px;transition:color 0.15s`);
		copyBtn.title = 'Copy terminal output to clipboard';
		copyBtn.addEventListener('mouseenter', () => { copyBtn.style.color = C.blue; });
		copyBtn.addEventListener('mouseleave', () => { copyBtn.style.color = C.textMuted; });
		const closeBtn = mkSpan('✕', `font-size:10px;color:${C.textMuted};cursor:pointer;padding:4px;transition:color 0.15s`);
		closeBtn.addEventListener('mouseenter', () => { closeBtn.style.color = C.red; });
		closeBtn.addEventListener('mouseleave', () => { closeBtn.style.color = C.textMuted; });

		const headerLeft = mkDiv('display:flex;align-items:center;gap:6px;min-width:0;flex:1', dot, nameEl, statusTag);
		const headerRight = mkDiv('display:flex;align-items:center;gap:2px', copyBtn, closeBtn);
		const header = mkDiv(`display:flex;align-items:center;justify-content:space-between;padding:0 10px;height:36px;border-bottom:1px solid ${C.borderSecondary};flex-shrink:0;cursor:grab;user-select:none`,
			headerLeft, headerRight,
		);
		card.appendChild(header);
		header.addEventListener('dblclick', (e) => this.onHeaderDoubleClick(e, card, headerRight));

		// Drag reorder (same as agents)
		this.setupDragReorder(header, card, headerRight, nameEl);

		const termMount = document.createElement('div');
		termMount.classList.add('terminal-overflow-guard');
		termMount.style.cssText = 'flex:1;height:auto;min-height:0;min-width:0;position:relative;overflow:hidden';
		card.appendChild(termMount);

		const inputBar = mkDiv(`display:none`); // terminals don't show the input bar
		card.appendChild(inputBar);

		this.grid.appendChild(card);

		const cwd = this.workDir || undefined;
		const instance = await this.terminalService.createTerminal({
			config: { name, isTransient: true, ...(cwd ? { cwd } : {}) },
			location: TerminalLocation.Panel,
		});

		instance.detachFromElement();
		instance.attachToElement(termMount);
		this._register(attachWrappedPathLinks(termMount, instance, this.wrappedLinkContext(undefined)));
		instance.setVisible(true);

		// Size it NOW, before the program has had a chance to print anything.
		//
		// The process starts the moment the terminal is created, but this used to wait 100ms to lay
		// out — so a banner printed at startup was wrapped for whatever size the pane happened to
		// have, and stayed that way, because printed text does not reflow when a terminal is
		// resized afterwards. In a narrow tile that turned Melo7y's logo into overlapping blocks,
		// and it has been quietly mangling Claude's header all along.
		const initialRect = termMount.getBoundingClientRect();
		if (initialRect.width > 0 && initialRect.height > 0) {
			instance.layout(new Dimension(initialRect.width, initialRect.height));
		}

		setTimeout(() => {
			// A second pass still earns its place: the grid can settle after this point, and laying
			// out to the size it already has costs nothing.
			const rect = termMount.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				instance.layout(new Dimension(rect.width, rect.height));
			}
			instance.focus(true);
		}, 100);

		const observer = new ResizeObserver(() => {
			const rect = termMount.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				instance.layout(new Dimension(rect.width, rect.height));
			}
		});
		observer.observe(termMount);

		const lt: LiveTerminal = {
			instance, card, termMount, nameEl, statusEl: statusTag, dotEl: dot,
			bellEl: copyBtn, badgeEl: badge, inputBar, observer, isShell: true,
			status: 'active', outputBuffer: '', unreadCount: 0,
			notifyEnabled: false, autoAccept: false, effort: '', group: '', engine: 'claude',
			autoNamed: true, timeline: [], dataListener: null, sessionId: '', todos: [],
		};
		this.liveTerminals.push(lt);
		this.onAgentAddedForTile(lt);

		// Capture terminal output for copy
		lt.dataListener = lt.instance.onData((data: string) => {
			lt.outputBuffer += data;
			if (lt.watching) { this.streamTerminal(lt, data); }
			if (lt.outputBuffer.length > 50000) {
				lt.outputBuffer = lt.outputBuffer.slice(-30000);
			}
		});

		// Copy button: copy full terminal buffer to clipboard
		copyBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			let text = '';
			const stripControl = (s: string) => s
				.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')   // CSI sequences (cursor, color, etc.)
				.replace(/\x1b\][^\x07]*\x07/g, '')       // OSC sequences
				.replace(/\x1b\[\?[0-9;]*[a-zA-Z]/g, '')  // Private mode sequences
				.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '') // Control chars (keep \n \r \t)
				.replace(/\^\[\[[0-9;]*~?/g, '')           // Literal ^[[ sequences
				.replace(/\^[A-Z@\[\]\\^_]/g, '');         // Literal ^X control notation
			// Read full buffer lines from xterm raw API
			const xterm = (lt.instance as any).xterm;
			if (xterm?.raw) {
				const buf = xterm.raw.buffer.active;
				const lines: string[] = [];
				for (let i = 0; i < buf.length; i++) {
					const line = buf.getLine(i);
					if (line) {
						lines.push(line.translateToString(true));
					}
				}
				text = stripControl(lines.join('\n')).trimEnd();
			}
			// Fallback: strip from output buffer
			if (!text) {
				text = stripControl(lt.outputBuffer || '').trimEnd();
			}
			if (text) {
				const showSuccess = () => {
					copyBtn.textContent = '✓';
					copyBtn.style.color = C.green;
					setTimeout(() => { copyBtn.textContent = '⧉'; copyBtn.style.color = C.textMuted; }, 1500);
				};
				navigator.clipboard.writeText(text).then(showSuccess).catch(() => {
					// execCommand fallback if clipboard API fails
					const ta = document.createElement('textarea');
					ta.value = text;
					ta.style.cssText = 'position:fixed;opacity:0';
					getActiveWindow().document.body.appendChild(ta);
					ta.select();
					getActiveWindow().document.execCommand('copy');
					ta.remove();
					showSuccess();
				});
			}
		});

		closeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.removeAgent(lt);
		});

		this.wireNameRename(lt);

		// Focus on click (same as agents)
		card.addEventListener('mousedown', () => {
			const idx = this.liveTerminals.indexOf(lt);
			if (idx >= 0) {
				this.focusAgent(idx);
			}
		});

		this.updateCount();
		return lt;
	}

	// ======================== COMMON METHODS ========================

	/** Header double-click: maximize this card, or go back to the grid if a tiled view is open. */
	private onHeaderDoubleClick(e: MouseEvent, card: HTMLElement, headerRight: HTMLElement): void {
		const el = e.target as HTMLElement;
		if (headerRight.contains(el) || el.tagName === 'INPUT') {
			return;
		}
		e.preventDefault();
		getActiveWindow().getSelection()?.removeAllRanges(); // a double-click selects the name's text
		const target = this.liveTerminals.find(t => t.card === card);
		if (target) {
			// Double-click toggles full view ("maximize") from any layer: the normal grid or a
			// side-by-side selection open full view on top; a second double-click drops back to the
			// layer beneath. It never collapses a side-by-side selection back to the grid.
			if (this.fullView) { this.exitFullView(); }
			else { this.enterFullView(target); }
		}
	}

	/**
	 * Hover shows the full name. On terminal cards right-clicking the name renames; agent cards open
	 * a menu from anywhere on the header instead (Rename is its first item), so they pass false.
	 */
	private wireNameRename(lt: LiveTerminal, renameOnRightClick = true): void {
		lt.nameEl.addEventListener('mouseenter', () => {
			lt.nameEl.title = renameOnRightClick
				? `${lt.nameEl.textContent || ''}\nDouble-click the header to maximize · right-click the name to rename`
				: `${lt.nameEl.textContent || ''}\nDouble-click the header to maximize · right-click it to rename or switch model`;
		});
		if (!renameOnRightClick) {
			return;
		}
		lt.nameEl.addEventListener('contextmenu', (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.startRename(lt);
		});
	}

	// ======================== ENGINES & MODELS ========================

	private menuPalette() {
		return { background: C.bgElevated, border: C.borderSecondary, text: C.textPrimary, muted: C.textMuted, hover: C.bgActive, accent: C.accent, font: C.font };
	}

	/**
	 * Model items for a chat running on `current`. A model of the same engine switches in place and
	 * keeps the conversation; a model of the other engine opens a new agent that continues it.
	 */
	private modelMenuItems(current: AgentEngine, currentModel: string | undefined, pick: (engine: AgentEngine, model: string) => void): MenuItem[] {
		const items: MenuItem[] = [];
		// Every engine is offered: the current one to switch model or stay, the others to carry the
		// conversation into a new agent.
		const targets: AgentEngine[] = ['claude', 'codex'];
		const others = targets.filter(e => e !== current);
		for (const engine of [current, ...others]) {
			const isCurrent = engine === current;
			items.push({ heading: true, label: isCurrent ? `${engineLabel(engine)} · same chat` : `${engineLabel(engine)} · continue in a new agent` });
			const models = modelsFor(engine);
			if (models.length === 0) {
				// No model picker (Melo7y): a single entry that does the switch/handoff with its default.
				if (isCurrent) { continue; } // staying put on a one-model engine is a no-op
				items.push({ label: engineLabel(engine), hint: 'new agent', run: () => pick(engine, '') });
				continue;
			}
			for (const model of models) {
				items.push({
					label: model.label,
					hint: isCurrent ? undefined : 'new agent',
					checked: isCurrent && model.id === currentModel,
					run: () => pick(engine, model.id),
				});
			}
		}
		return items;
	}

	// ======================== READ CHAT ========================

	/**
	 * Read an agent's conversation as text, outside the terminal grid.
	 *
	 * The terminal is xterm, which draws one character per cell: Arabic arrives with its letters
	 * unjoined and its words backwards, and no setting fixes that — a cell grid cannot shape or
	 * reorder text. Here the transcript is ordinary HTML with `dir="auto"`, so the browser does
	 * both, and a reply typed here goes straight into the agent.
	 */
	private openChatReader(source: { engine: AgentEngine; sessionId: string; name: string; resource?: URI }): void {
		this.closeChatReader();
		if (this.historyMode) { this.toggleHistory(); }
		// Links in the reader resolve relative paths against the agent's own working directory when it's
		// still live; absolute and ~ paths need no cwd. Rebuilt per reader so it follows the open chat.
		const cwd = this.liveTerminals.find(t => t.sessionId === source.sessionId)?.cwd;
		this.readerLinkContext = this.wrappedLinkContext(cwd);
		const win = getActiveWindow();
		const el = win.document.createElement('div');
		el.style.cssText = `position:fixed;top:0;right:0;bottom:0;width:460px;max-width:60vw;background:var(--vscode-editor-background,#1E1E1E);border-left:1px solid var(--vscode-editorGroup-border,#444);display:flex;flex-direction:column;z-index:99999`;
		win.document.body.appendChild(el);
		const timer = setInterval(() => { void this.refreshChatReader(source); }, 3000);
		this.chatReader = { el, timer, offset: 0, headStart: 0, reachedStart: false, loadingOlder: false, messages: [] };
		this.buildChatReader(el, source);
		void this.refreshChatReader(source);
	}

	private closeChatReader(): void {
		if (!this.chatReader) { return; }
		clearInterval(this.chatReader.timer);
		this.chatReader.el.remove();
		this.chatReader = undefined;
	}

	private chatMessagesEl: HTMLElement | undefined;
	/** The link resolver for the open reader, built from its agent's cwd. */
	private readerLinkContext: WrappedLinkContext | undefined;

	private buildChatReader(el: HTMLElement, source: { engine: AgentEngine; sessionId: string; name: string; resource?: URI }): void {
		const fg = 'var(--vscode-foreground,#CCC)';
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const border = 'var(--vscode-editorGroup-border,#444)';

		const head = mkDiv(`display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid ${border};flex-shrink:0`);
		head.appendChild(mkSpan(source.name, `font-size:12px;font-weight:700;color:${fg};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`));
		head.appendChild(mkSpan(engineLabel(source.engine), `font-size:10px;color:${muted}`));
		// Selecting by hand is fine for a line or two; this is for the whole conversation.
		const copyAll = mkSpan('\u29C9', `font-size:13px;color:${muted};cursor:pointer;margin-left:auto;padding:0 4px`);
		copyAll.title = 'Copy the whole chat';
		copyAll.addEventListener('click', () => {
			const reader = this.chatReader;
			if (!reader || !reader.messages.length) { return; }
			const text = reader.messages
				.map(m => `${m.role === 'user' ? 'YOU' : source.name}: ${m.text}`)
				.join('\n\n');
			const done = () => {
				copyAll.textContent = '\u2713';
				copyAll.style.color = C.green;
				setTimeout(() => { copyAll.textContent = '\u29C9'; copyAll.style.color = muted; }, 1500);
			};
			navigator.clipboard.writeText(text).then(done).catch(() => {
				const ta = getActiveWindow().document.createElement('textarea');
				ta.value = text;
				ta.style.cssText = 'position:fixed;opacity:0';
				getActiveWindow().document.body.appendChild(ta);
				ta.select();
				getActiveWindow().document.execCommand('copy');
				ta.remove();
				done();
			});
		});
		head.appendChild(copyAll);

		const close = mkSpan('', `font-size:14px;color:${muted};cursor:pointer`);
		close.className = 'codicon codicon-close';
		close.title = 'Close';
		close.addEventListener('click', () => this.closeChatReader());
		head.appendChild(close);
		el.appendChild(head);

		// Ordinary text, not the terminal's cell grid: Arabic joins up and runs right-to-left.
		// user-select has to be asked for: VS Code sets `user-select:none` on body, and this panel
		// hangs off body, so without this nothing in it can be selected — or copied.
		this.ensureScrollbarStyles();
		const messages = mkDiv('flex:1;overflow-y:auto;padding:10px 14px;display:flex;flex-direction:column;gap:14px;user-select:text;-webkit-user-select:text;cursor:text');
		messages.classList.add('claude-swarm-scroll');
		el.appendChild(messages);
		this.chatMessagesEl = messages;

		// Near the top, pull in the previous batch. The chat opens on the newest batch only, so a huge
		// transcript never has to load at once — older history arrives as he scrolls up to it.
		messages.addEventListener('scroll', () => {
			if (messages.scrollTop < 120) { void this.loadOlderChat(source); }
		});

		// Typing Arabic into the terminal has the same problem, so the reply goes from here
		const live = this.liveTerminals.find(t => t.sessionId === source.sessionId && !t.isShell);
		if (live) {
			const box = mkDiv(`display:flex;gap:8px;padding:8px 12px;border-top:1px solid ${border};flex-shrink:0`);
			const input = document.createElement('textarea');
			input.rows = 2;
			input.dir = 'auto';
			input.placeholder = 'Reply to this agent…';
			// Same per-line direction as the messages, so a reply mixing the two reads as typed
			input.style.cssText = `flex:1;resize:none;padding:6px 8px;font-size:13px;line-height:1.5;unicode-bidi:plaintext;text-align:start;background:var(--vscode-input-background,#313131);color:${fg};border:1px solid var(--vscode-input-border,#3C3C3C);border-radius:4px;outline:none;font-family:inherit`;
			const send = () => {
				const text = input.value.trim();
				if (!text) { return; }
				const target = this.liveTerminals.find(t => t.sessionId === source.sessionId && !t.isShell);
				if (!target) { return; }
				target.instance.sendText(text, true);
				input.value = '';
				setTimeout(() => { void this.refreshChatReader(source); }, 1500);
			};
			input.addEventListener('keydown', (e) => {
				e.stopPropagation();
				if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
			});
			const sendBtn = mkSpan('Send', `align-self:flex-end;font-size:11px;color:${fg};border:1px solid ${border};border-radius:3px;padding:4px 10px;cursor:pointer`);
			sendBtn.addEventListener('click', send);
			box.appendChild(input);
			box.appendChild(sendBtn);
			el.appendChild(box);
		}
	}

	/** The transcript file of a chat, whichever engine wrote it. */
	private async transcriptFor(engine: AgentEngine, sessionId: string, known?: URI): Promise<URI | undefined> {
		if (known) { return known; }
		if (engine === 'rovo') {
			return isUUID(sessionId) ? URI.joinPath(this.rovoSessionsDir(), sessionId, 'session_context.json') : undefined;
		}
		return engine === 'codex' ? this.findCodexSessionFile(sessionId) : this.findSessionFile(sessionId);
	}

	/**
	 * Read whatever is new since last time and show the whole conversation.
	 *
	 * The first pass reads the entire transcript — a tail would show only the last few exchanges,
	 * because most of a long chat's bytes are tool activity rather than things anyone said. After
	 * that only the bytes added since are read, so following a live agent stays cheap.
	 */
	private async refreshChatReader(source: { engine: AgentEngine; sessionId: string; name: string; resource?: URI }): Promise<void> {
		const reader = this.chatReader;
		const list = this.chatMessagesEl;
		if (!reader || !list) { return; }

		let added: { role: string; text: string }[] = [];
		let firstPass = false;
		try {
			const resource = await this.transcriptFor(source.engine, source.sessionId, source.resource);
			if (!resource) { return; }
			const stat = await this.fileService.resolve(resource, { resolveMetadata: true });
			if (source.engine === 'rovo') {
				// A snapshot can change without growing. Replace the view only after a successful read.
				if (stat.isSymbolicLink || stat.etag === reader.etag) { return; }
				const raw = (await this.fileService.readFile(resource, { limits: { size: ClaudeSwarmEditor.ROVO_SNAPSHOT_LIMIT } })).value.toString();
				const messages = readMessages('rovo', raw, { sessionId: source.sessionId });
				if (!messages.length || this.chatReader !== reader) { return; }
				const follow = !reader.etag || list.scrollHeight - list.scrollTop - list.clientHeight < 60;
				reader.messages = messages;
				reader.reachedStart = true;
				reader.etag = stat.etag;
				list.replaceChildren(...messages.map(message => this.renderChatMessage(message, source.name)));
				if (follow) { list.scrollTop = list.scrollHeight; }
				return;
			}
			const size = stat.size || 0;
			if (size === reader.offset) { return; } // nothing new
			if (size < reader.offset) { // rewritten from the start
				reader.offset = 0; reader.headStart = 0; reader.reachedStart = false; reader.messages = [];
				list.replaceChildren();
			}
			firstPass = reader.offset === 0;
			// First open reads only the newest batch — a resumed agent's transcript can reach hundreds
			// of MB, and reading it whole trips the editor's large-file guard and blanks the panel.
			// Older batches load on scroll-up. Live appends after that read only the bytes added since.
			const from = firstPass
				? Math.max(0, size - ClaudeSwarmEditor.CHAT_CHUNK_BYTES)
				: Math.max(0, reader.offset - 1); // overlap one line so a split entry is not lost
			const raw = (await this.fileService.readFile(resource, from > 0 ? { position: from } : undefined)).value.toString();
			const cut = from > 0 ? raw.indexOf('\n') + 1 : 0; // drop the partial first line
			const text = raw.slice(cut);
			// Melo7y writes one typed event per line, not Claude's transcript entries.
			added = isMelo7y(source.engine) ? readMelo7yMessages(text) : readMessages(source.engine, text, { interactive: true });
			reader.offset = size;
			if (firstPass) { reader.headStart = from + cut; reader.reachedStart = from === 0; }
		} catch (e) {
			console.warn('[ClaudeSwarm] Could not read the chat:', e);
			return;
		}
		if (this.chatReader !== reader) { return; }
		if (added.length) {
			reader.messages.push(...added);
			// Keep following the conversation, unless he has scrolled up to read something
			const atBottom = firstPass || list.scrollHeight - list.scrollTop - list.clientHeight < 60;
			for (const message of added) { list.appendChild(this.renderChatMessage(message, source.name)); }
			if (atBottom) { list.scrollTop = list.scrollHeight; }
		}
		// If the newest batch doesn't fill the panel — a stretch of tool/attachment entries renders
		// few or no messages — there's nothing to scroll, so the scroll-up loader never fires. Prime
		// it here (loadOlderChat keeps pulling until the panel overflows or the transcript starts).
		if (firstPass && !reader.reachedStart && list.scrollHeight <= list.clientHeight + 40) {
			void this.loadOlderChat(source);
		}
	}

	/** One message block: ordinary text with per-line bidi, so Arabic joins up and runs right-to-left. */
	private renderChatMessage(message: { role: string; text: string }, name: string): HTMLElement {
		const muted = 'var(--vscode-descriptionForeground,#888)';
		const fg = 'var(--vscode-foreground,#CCC)';
		const block = mkDiv('display:flex;flex-direction:column;gap:3px');
		block.appendChild(mkSpan(message.role === 'user' ? 'YOU' : name.toUpperCase(),
			`font-size:9.5px;letter-spacing:0.6px;color:${message.role === 'user' ? muted : C.accent}`));
		// unicode-bidi:plaintext, not dir="auto" alone. dir="auto" picks ONE direction for the
		// whole message from its first strong character, so an English line inside an Arabic
		// reply came out right-aligned with its full stop thrown to the front:
		//   .The build finished at 20:00 and shipped v1.125.49
		// plaintext gives every line its own base direction, the way WhatsApp does, and
		// text-align:start then lets each line sit on its own side.
		const body = mkDiv(`font-size:13px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext;text-align:start;color:${message.role === 'user' ? muted : fg}`);
		this.linkifyInto(body, message.text);
		body.dir = 'auto'; // Arabic reads right-to-left here, unlike in the terminal
		block.appendChild(body);
		return block;
	}

	/** A URL or a path in reader text: a web address, an absolute/`~` path (a spaced filename included), or a relative one. */
	private static readonly READER_LINK = /(?:https?|file):\/\/[^\s<>()'"]+|(?:~|\.)?\/\S+(?: [^\s/]+){0,6}?\.[A-Za-z][\w]{0,7}(?![\w.])|(?:~|\.)?\/\S+|[\w.@~-]+\/\S+/g;

	/**
	 * Render reader text with its paths and URLs as clickable links. The reader is plain DOM, not a
	 * terminal, so the terminal's Cmd+click never reached it — a plain click opens, Option-click reveals
	 * in Finder, resolved against the same roots as a terminal click. An abbreviated path (a `…` an agent
	 * printed for display) simply won't resolve, and the link flashes to show nothing was found.
	 */
	private linkifyInto(container: HTMLElement, text: string): void {
		const re = new RegExp(ClaudeSwarmEditor.READER_LINK.source, 'g');
		const context = this.readerLinkContext ?? this.wrappedLinkContext(undefined);
		let last = 0;
		for (let m = re.exec(text); m; m = re.exec(text)) {
			if (m.index > last) {
				container.appendChild(getActiveWindow().document.createTextNode(text.slice(last, m.index)));
			}
			const raw = m[0];
			const link = mkSpan(raw, 'color:var(--vscode-textLink-foreground,#4daafc);cursor:pointer;text-decoration:underline;text-underline-offset:2px');
			link.title = 'Click to open · ⌥-click to show in Finder';
			link.addEventListener('click', (e) => {
				e.preventDefault();
				e.stopPropagation();
				void resolveLink(raw, context, e.altKey).then((opened) => {
					if (!opened) {
						const was = link.style.color;
						link.style.color = 'var(--vscode-errorForeground,#f48771)';
						setTimeout(() => { link.style.color = was; }, 1200);
					}
				});
			});
			container.appendChild(link);
			last = m.index + raw.length;
		}
		if (last < text.length) {
			container.appendChild(getActiveWindow().document.createTextNode(text.slice(last)));
		}
	}

	/**
	 * Pull the batch before the oldest one shown and prepend it, keeping the scroll position put.
	 * Reads backward a chunk at a time until it gathers at least one message or reaches the file
	 * start, so a stretch of pure tool/attachment entries doesn't stall the load.
	 */
	private async loadOlderChat(source: { engine: AgentEngine; sessionId: string; name: string; resource?: URI }): Promise<void> {
		const reader = this.chatReader;
		const list = this.chatMessagesEl;
		if (!reader || !list || reader.loadingOlder || reader.reachedStart) { return; }
		reader.loadingOlder = true;
		try {
			const resource = await this.transcriptFor(source.engine, source.sessionId, source.resource);
			if (!resource) { return; }
			let gathered = 0;
			// Keep pulling older batches until there's something to scroll (the panel overflows) or we
			// reach the transcript start — a single batch of pure tool entries adds no visible height.
			while (!reader.reachedStart && (gathered < 1 || list.scrollHeight <= list.clientHeight + 40)) {
				if (this.chatReader !== reader) { return; }
				const end = reader.headStart;
				if (end <= 0) { reader.reachedStart = true; break; }
				const start = Math.max(0, end - ClaudeSwarmEditor.CHAT_CHUNK_BYTES);
				const raw = (await this.fileService.readFile(resource, { position: start, length: end - start })).value.toString();
				const cut = start > 0 ? raw.indexOf('\n') + 1 : 0; // drop the partial first line
				const older = isMelo7y(source.engine) ? readMelo7yMessages(raw.slice(cut)) : readMessages(source.engine, raw.slice(cut), { interactive: true });
				reader.headStart = start + cut;
				reader.reachedStart = start === 0;
				if (!older.length) { continue; }
				reader.messages.unshift(...older);
				const prevHeight = list.scrollHeight;
				const prevTop = list.scrollTop;
				const frag = getActiveWindow().document.createDocumentFragment();
				for (const m of older) { frag.appendChild(this.renderChatMessage(m, source.name)); }
				list.insertBefore(frag, list.firstChild);
				list.scrollTop = prevTop + (list.scrollHeight - prevHeight); // stay on the same line
				gathered += older.length;
			}
		} catch (e) {
			console.warn('[ClaudeSwarm] Could not load older chat:', e);
		} finally {
			reader.loadingOlder = false;
		}
	}

	private showAgentMenu(lt: LiveTerminal, x: number, y: number): void {
		const items: MenuItem[] = [
			{
				label: this.fullView === lt ? 'Exit full view' : 'Full view',
				hint: this.fullView === lt ? undefined : 'just this chat, on top',
				run: () => { if (this.fullView === lt) { this.exitFullView(); } else { this.enterFullView(lt); } },
			},
			{ separator: true },
		];
		if (lt.engine !== 'rovo' || lt.sessionId) {
			items.push({ label: 'Read chat', hint: 'Arabic reads properly', run: async () => {
				const sessionId = (await this.liveSessionId(lt)) || lt.sessionId;
				this.openChatReader({ engine: lt.engine, sessionId, name: lt.nameEl.textContent || 'Agent' });
			} });
		}
		items.push({ label: 'Rename…', run: () => this.startRename(lt) });
		if (lt.engine === 'rovo') {
			showContextMenu(getActiveWindow().document, x, y, items, this.menuPalette());
			return;
		}
		items.push(
			...(lt.engine === 'codex' ? this.reportToClaudeItems(lt) : []),
			{ separator: true },
			...this.modelMenuItems(lt.engine, lt.model, (engine, model) => {
				if (engine === lt.engine) {
					void this.switchModel(lt, model);
				} else {
					void this.continueAgentIn(lt, engine, model);
				}
			}),
			{ separator: true },
			{
				label: 'Auto-reconnect Remote Control',
				hint: 'claim /remote-control after a drop or steal',
				checked: this.remoteReconnectEnabled(),
				run: () => this.setRemoteReconnectEnabled(!this.remoteReconnectEnabled()),
			},
		);
		showContextMenu(getActiveWindow().document, x, y, items, this.menuPalette());
	}

	/** Let the user send a Codex result into an existing Claude chat without switching engines. */
	private reportToClaudeItems(source: LiveTerminal): MenuItem[] {
		const targets = this.liveTerminals.filter(t => !t.isShell && t.engine === 'claude' && t.status !== 'working' && t.status !== 'needs_input');
		if (!targets.length) { return []; }
		return [
			{ separator: true },
			{ heading: true, label: 'Send Codex work to Claude' },
			...targets.map(target => ({
				label: target.nameEl.textContent || 'Claude agent',
				run: () => { void this.reportCodexToClaude(source, target); },
			})),
		];
	}

	private async reportCodexToClaude(source: LiveTerminal, target: LiveTerminal): Promise<void> {
		if (!this.liveTerminals.includes(source) || !this.liveTerminals.includes(target)) { return; }
		const transcript = source.sessionId ? await this.findCodexSessionFile(source.sessionId) : undefined;
		if (!transcript) {
			console.warn('[ClaudeSwarm] Codex session is not linked yet; cannot send report');
			return;
		}
		const size = (await this.fileService.resolve(transcript, { resolveMetadata: true })).size || 0;
		const window = 1536 * 1024;
		const text = (await this.fileService.readFile(transcript, size > window ? { position: size - window } : undefined)).value.toString();
		const lastReply = readMessages('codex', text).filter(m => m.role === 'assistant').at(-1)?.text.slice(0, 5000);
		const prompt = [
			`Codex agent "${source.nameEl.textContent || 'Codex'}" has work for you.`,
			...(lastReply ? ['', 'Its latest reply:', lastReply] : []),
			`Read its transcript at ${transcript.fsPath} (JSONL).`,
			`Summarize what it changed and checked, and note any remaining work. Its working directory was ${source.cwd || 'unknown'}.`,
			'Please report back here; do not start new work unless I ask.',
		].join('\n');
		target.instance.sendText(prompt, true, true);
		this.focusAgent(this.liveTerminals.indexOf(target));
	}

	/** Paste text directly; save clipboard images so Codex can inspect the real image file. */
	private async pasteIntoCodex(lt: LiveTerminal): Promise<void> {
		try {
			const image = await this.clipboardService.readImage();
			if (image.length) {
				const path = `/tmp/claude-swarm-codex-paste-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
				await this.fileService.writeFile(URI.file(path), VSBuffer.wrap(image));
				lt.instance.sendText(`Please inspect the image at ${path}. `, false);
				lt.instance.focus();
				return;
			}
			const text = await this.clipboardService.readText();
			if (text) { lt.instance.sendText(text, false, true); }
			lt.instance.focus();
		} catch (error) {
			console.warn('[ClaudeSwarm] Could not paste into Codex terminal', error);
		}
	}

	/** Restart an agent on the same chat with another model of its own engine. */
	private async switchModel(lt: LiveTerminal, model: string): Promise<void> {
		if (lt.model === model || !this.liveTerminals.includes(lt)) {
			return;
		}
		const savedSessionId = lt.sessionId;
		const savedName = lt.nameEl.textContent || undefined;
		const idx = this.liveTerminals.indexOf(lt);
		const resumeCwd = lt.engine === 'codex' || isMelo7y(lt.engine) ? lt.cwd : (savedSessionId ? await this.findSessionCwd(savedSessionId) : lt.cwd);
		const launch: AgentLaunch = { engine: lt.engine, model };
		const keep = { group: lt.group, notify: lt.notifyEnabled, autoAccept: lt.autoAccept, effort: lt.effort, todos: lt.todos };
		this.removeAgent(lt);
		const newLt = await this.addAgent(savedName, undefined, undefined, keep.group, keep.notify, keep.autoAccept,
			savedSessionId ? ['--resume', savedSessionId] : undefined, resumeCwd || undefined, keep.effort, launch);
		if (!newLt) {
			return;
		}
		if (savedSessionId) { newLt.sessionId = savedSessionId; }
		newLt.todos = keep.todos;
		if (idx >= 0 && idx < this.liveTerminals.length - 1) {
			this.liveTerminals.splice(this.liveTerminals.indexOf(newLt), 1);
			this.liveTerminals.splice(idx, 0, newLt);
			if (this.grid && newLt.card.parentElement === this.grid) {
				this.grid.insertBefore(newLt.card, this.grid.children[idx] || null);
			}
		}
		this.focusAgent(this.liveTerminals.indexOf(newLt));
		this.saveLayout();
	}

	/** Open a new agent on the other engine that carries on a live agent's conversation. */
	private async continueAgentIn(lt: LiveTerminal, engine: AgentEngine, model: string): Promise<void> {
		const transcript = lt.sessionId
			? (lt.engine === 'codex'
				? await this.findCodexSessionFile(lt.sessionId)
				: isMelo7y(lt.engine)
					? this.melo7yTranscriptUri(lt.engine, lt.sessionId)
					: await this.findSessionFile(lt.sessionId))
			: undefined;
		const name = lt.nameEl.textContent || undefined;
		await this.continueChatIn(lt.engine, transcript, lt.cwd || this.workDir || undefined, name, engine, model, lt.autoAccept);
	}

	/**
	 * Start an agent on `engine` seeded with a conversation from `from`: the transcript's path to read
	 * plus a recap of the last exchanges. Without a transcript yet, it simply starts on that engine.
	 */
	private async continueChatIn(from: AgentEngine, transcript: URI | undefined, cwd: string | undefined, name: string | undefined, engine: AgentEngine, model: string, autoAccept: boolean): Promise<void> {
		let prompt: string | undefined;
		if (transcript) {
			try {
				const size = (await this.fileService.resolve(transcript, { resolveMetadata: true })).size || 0;
				const window = 1536 * 1024; // the recap only needs the end
				const text = (await this.fileService.readFile(transcript, size > window ? { position: size - window } : undefined)).value.toString();
				if (isMelo7y(engine)) {
					// A full recap pasted into Melo7y's terminal arrives mangled and would swamp the small
					// local model. Write it to a file instead and seed a single tidy line pointing there;
					// its own tools read the file (and the full transcript it names) at its own pace.
					const recapPath = await this.writeMelo7yRecap(from, transcript, cwd, text);
					prompt = recapPath ? melo7yHandoffSeed(recapPath) : undefined;
				} else {
					prompt = handoffPrompt(from, transcript.fsPath, cwd, text);
				}
			} catch (e) {
				console.warn('[ClaudeSwarm] Could not read the transcript to hand over:', transcript.fsPath, e);
			}
		}
		const newName = name && !/^agent_\d+$/.test(name) ? `${name} · ${engineLabel(engine)}` : undefined;
		const newLt = await this.addAgent(newName, undefined, undefined, undefined, undefined, autoAccept, undefined, cwd, '', { engine, model, prompt });
		if (newLt) {
			this.focusAgent(this.liveTerminals.indexOf(newLt));
			this.saveLayout();
		}
	}

	private showSessionMenu(session: SessionInfo, x: number, y: number, beginRename: () => void, refresh: () => void): void {
		const engine: AgentEngine = session.engine ?? 'claude';
		const open = async (launch: AgentLaunch) => {
			if (this.historyMode) { this.toggleHistory(); }
			const cwd = engine === 'claude' ? await this.resolveProjectPath(session.origPath) : session.cwd;
			this.addAgent(undefined, undefined, undefined, undefined, undefined, undefined, ['--resume', session.sessionId], cwd, undefined, launch);
		};
		const items: MenuItem[] = [];
		if (!session.missing) {
			items.push({ label: 'Open', hint: engineLabel(engine), run: () => void open({ engine }) });
			items.push({
				label: 'Read chat', hint: 'Arabic reads properly',
				run: () => this.openChatReader({ engine, sessionId: session.sessionId, name: session.firstMessage, resource: session.resource }),
			});
			items.push({ label: 'Rename…', run: beginRename });
		}
		if (engine === 'claude') {
			const favorite = this.loadFavorites().some(f => f.key === `${session.origPath}/${session.id}`);
			items.push({
				label: favorite ? 'Remove from favourites' : 'Add to favourites',
				run: async () => { await this.toggleFavorite(session); this.refreshHistoryTabs?.(); this.repaintFavoriteButtons(); refresh(); },
			});
		}
		if (!session.missing && engine !== 'rovo') {
			items.push({ separator: true });
			items.push(...this.modelMenuItems(engine, undefined, (target, model) => {
				if (target === engine) {
					void open({ engine, model });
				} else {
					if (this.historyMode) { this.toggleHistory(); }
					void (async () => {
						const cwd = engine === 'claude' ? await this.resolveProjectPath(session.origPath) : session.cwd;
						await this.continueChatIn(engine, session.resource, cwd, session.firstMessage, target, model, this.readLaunchMode().autoAccept);
					})();
				}
			}));
		}
		showContextMenu(getActiveWindow().document, x, y, items, this.menuPalette());
	}

	private static readonly ROVO_SNAPSHOT_LIMIT = 16 * 1024 * 1024;

	private rovoSessionsDir(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.rovo', 'sessions');
	}

	/** Read one snapshot at a time. A missing store or a partial write must not hide other engines. */
	private async loadRovoSessions(): Promise<SessionInfo[]> {
		const sessions: SessionInfo[] = [];
		const root = await this.fileService.resolve(this.rovoSessionsDir()).catch(() => undefined);
		for (const dir of root?.children ?? []) {
			if (!dir.isDirectory || dir.isSymbolicLink || !isUUID(dir.name)) { continue; }
			try {
				const resource = URI.joinPath(dir.resource, 'session_context.json');
				const stat = await this.fileService.resolve(resource, { resolveMetadata: true });
				if (!stat.isFile || stat.isSymbolicLink || stat.size > ClaudeSwarmEditor.ROVO_SNAPSHOT_LIMIT) { continue; }
				const text = (await this.fileService.readFile(resource, { limits: { size: ClaudeSwarmEditor.ROVO_SNAPSHOT_LIMIT } })).value.toString();
				const session = parseRovoSession(text, dir.name);
				const first = session?.messages.find(message => message.role === 'user');
				if (!session || !first) { continue; }
				sessions.push({
					id: session.id, sessionId: session.id, engine: 'rovo', origPath: 'rovo', resource,
					cwd: session.cwd, project: session.cwd.split('/').filter(Boolean).pop() || session.cwd,
					firstMessage: first.text.replace(/\s+/g, ' ').slice(0, 80), timestamp: stat.mtime,
				});
			} catch { /* Session missing or being rewritten. */ }
		}
		return sessions;
	}

	private codexSessionsDir(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.codex', 'sessions');
	}

	/** ~/.codex/sessions/YYYY/MM/DD folders for the last `days` days, newest first. */
	private codexDayDirs(days: number): URI[] {
		const root = this.codexSessionsDir();
		const out: URI[] = [];
		for (let i = 0; i < days; i++) {
			const d = new Date(Date.now() - i * 86400000);
			const pad = (n: number) => String(n).padStart(2, '0');
			out.push(URI.joinPath(root, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
		}
		return out;
	}

	/**
	 * Interactive Codex chats from the last 30 days, for the Sessions list. Codex also records every
	 * SDK and `codex exec` run in the same folders (thousands of them here); those are skipped.
	 */
	private async loadCodexSessions(): Promise<SessionInfo[]> {
		const sessions: SessionInfo[] = [];
		for (const dir of this.codexDayDirs(30)) {
			let stat;
			try { stat = await this.fileService.resolve(dir, { resolveMetadata: true }); } catch { continue; }
			for (const file of stat.children || []) {
				if (!file.name.endsWith('.jsonl')) { continue; }
				try {
					const head = (await this.fileService.readFile(file.resource, { position: 0, length: 4096 })).value.toString();
					const meta = parseCodexSessionMeta(head);
					if (!meta?.interactive) { continue; }
					const early = (await this.fileService.readFile(file.resource, { position: 0, length: 512 * 1024 })).value.toString();
					const title = codexSessionTitle(early);
					if (!title) { continue; } // opened and closed without a message: nothing to resume
					sessions.push({
						id: file.name,
						firstMessage: title,
						timestamp: file.mtime || Date.now(),
						project: meta.cwd.split('/').filter(Boolean).pop() || meta.cwd,
						sessionId: meta.id,
						resource: file.resource,
						origPath: 'codex',
						engine: 'codex',
						cwd: meta.cwd,
					});
				} catch { /* unreadable file */ }
			}
		}
		return sessions;
	}

	/** The rollout file of a Codex session (named …-<session id>.jsonl), searched over the last 60 days. */
	private async findCodexSessionFile(sessionId: string): Promise<URI | undefined> {
		for (const dir of this.codexDayDirs(60)) {
			try {
				const stat = await this.fileService.resolve(dir);
				const hit = (stat.children || []).find(f => f.name.endsWith(`${sessionId}.jsonl`));
				if (hit) { return hit.resource; }
			} catch { /* no sessions that day */ }
		}
		return undefined;
	}

	/**
	 * Link a new Codex agent to its session. Codex writes its rollout file under today's folder when
	 * the session starts; the right one is the interactive session in this agent's directory that
	 * appeared after launch and that no other agent has claimed.
	 */
	private detectCodexSessionId(lt: LiveTerminal): void {
		const startTime = Date.now();
		const cwd = lt.cwd || this.workDir || this.pathService.userHome({ preferLocal: true }).fsPath;
		const check = async () => {
			if (lt.sessionId || !this.liveTerminals.includes(lt) || Date.now() - startTime > 30 * 60 * 1000) {
				return;
			}
			const claimed = new Set(this.liveTerminals.filter(t => t !== lt && t.sessionId).map(t => t.sessionId));
			let best: { id: string; mtime: number } | undefined;
			for (const dir of this.codexDayDirs(2)) {
				try {
					const stat = await this.fileService.resolve(dir, { resolveMetadata: true });
					for (const f of stat.children || []) {
						if (!f.name.endsWith('.jsonl') || (f.mtime ?? 0) < startTime - 2000) { continue; }
						const head = (await this.fileService.readFile(f.resource, { position: 0, length: 4096 })).value.toString();
						const meta = parseCodexSessionMeta(head);
						if (!meta?.interactive || meta.cwd !== cwd || claimed.has(meta.id)) { continue; }
						if (!best || (f.mtime ?? 0) > best.mtime) { best = { id: meta.id, mtime: f.mtime ?? 0 }; }
					}
				} catch { /* folder not there yet */ }
			}
			if (best) {
				lt.sessionId = best.id;
				this.saveLayout();
				this.notchBridge.markDirty();
				console.log('[ClaudeSwarm] Detected Codex session:', best.id);
				return;
			}
			setTimeout(check, Date.now() - startTime < 30000 ? 3000 : 15000);
		};
		setTimeout(check, 3000);
	}

	private startRename(lt: LiveTerminal): void {
		const currentName = lt.nameEl.textContent || '';
		const input = mkEl('input', `font-size:12px;font-weight:600;background:${C.bgActive};color:${C.textPrimary};border:1px solid ${C.accent};outline:none;padding:0 6px;height:22px;font-family:inherit;width:160px;min-width:60px;flex-shrink:1;border-radius:2px`);
		input.type = 'text';
		input.value = currentName;

		const parent = lt.nameEl.parentElement;
		if (!parent) {
			return;
		}

		parent.replaceChild(input, lt.nameEl);
		input.focus();
		input.select();

		const commit = () => {
			const newName = input.value.trim() || currentName;
			lt.nameEl.textContent = newName;
			lt.autoNamed = true; // prevent auto-rename after manual rename
			if (input.parentElement) {
				input.parentElement.replaceChild(lt.nameEl, input);
			}
			this.saveLayout();
		};

		input.addEventListener('blur', commit);
		// Keep clicks and keys inside the field — the card would otherwise refocus its terminal or start a drag
		input.addEventListener('mousedown', (e) => e.stopPropagation());
		input.addEventListener('dblclick', (e) => e.stopPropagation());
		input.addEventListener('keydown', (e) => {
			e.stopPropagation();
			if (e.key === 'Enter') {
				commit();
			} else if (e.key === 'Escape') {
				lt.nameEl.textContent = currentName;
				if (input.parentElement) {
					input.parentElement.replaceChild(lt.nameEl, input);
				}
			}
		});
	}

	private removeAgent(lt: LiveTerminal): void {
		// Save to agent history before removing (don't let errors block removal)
		try { this.saveAgentToHistory(lt); } catch { /* ignore */ }

		// Remember enough to reopen it with Cmd+Shift+T (newest last). Shells carry no session or
		// engine worth restoring, so only real agents go on the stack.
		if (!lt.isShell) {
			this.closedAgents.push({
				name: lt.nameEl.textContent || 'agent',
				group: lt.group || '',
				engine: lt.engine,
				model: lt.model,
				cwd: lt.cwd,
				autoAccept: lt.autoAccept,
				effort: lt.effort || '',
				sessionId: lt.sessionId || '',
			});
			if (this.closedAgents.length > 25) { this.closedAgents.shift(); }
		}
		if (lt.sessionId && lt.engine !== 'codex' && lt.engine !== 'rovo') { void this.reclaimFavoriteBackup(lt.sessionId); }

		try { lt.dataListener?.dispose(); } catch { /* ignore */ }
		if (lt.remoteReconnect) { lt.remoteReconnect.done = true; if (lt.remoteReconnect.timer) { clearTimeout(lt.remoteReconnect.timer); } }
		try { lt.instance.dispose(); } catch { /* ignore */ }
		try { lt.observer.disconnect(); } catch { /* ignore */ }
		this.cancelNotification(lt);
		lt.card.remove();
		this.favoriteButtons.delete(lt.card);
		const idx = this.liveTerminals.indexOf(lt);
		if (idx >= 0) {
			this.liveTerminals.splice(idx, 1);
		}
		// If the full-viewed agent is the one closing, drop the full-view layer first.
		const wasFull = this.fullView === lt;
		if (wasFull) { this.fullView = undefined; }
		const slot = this.tiled.indexOf(lt);
		if (slot >= 0) {
			// Remember the tile so a restart (⚡/✦ toggles re-create the agent) lands back in it
			this.tiled.splice(slot, 1);
			this.tileVacancy = { slot, at: Date.now() };
			this.applyTileLayout();
		} else if (wasFull) {
			// Full view over the normal grid: its card is gone, rebuild the layer underneath.
			if (this.tiled.length) { this.applyTileLayout(); } else { this.exitTile(); }
		}
		this.renumberAgents();
		this.updateCount();
	}

	/**
	 * Reopen the most recently closed agent, like Cmd+Shift+T in a browser — pressing it again
	 * walks further back through the stack. One that had a live session is resumed into that same
	 * conversation; one that never got a session id just reopens fresh in its directory and engine.
	 * The stack is this run's only (agents from before a reload are in History, reopened from there).
	 */
	private async reopenClosedAgent(): Promise<void> {
		const snap = this.closedAgents.pop();
		if (!snap) { return; }
		const extraArgs = snap.sessionId ? ['--resume', snap.sessionId] : undefined;
		// Keep a custom name; let an auto agent_NN renumber into the current grid.
		const name = snap.name && !/^agent_\d+$/.test(snap.name) ? snap.name : undefined;
		const lt = await this.addAgent(name, undefined, undefined, snap.group || undefined, undefined, snap.autoAccept, extraArgs, snap.cwd, snap.effort, { engine: snap.engine, model: snap.model });
		if (lt) { this.focusAgent(this.liveTerminals.indexOf(lt)); }
	}

	private renumberAgents(): void {
		let agentNum = 1;
		for (const lt of this.liveTerminals) {
			if (lt.isShell) { continue; }
			const currentName = lt.nameEl.textContent || '';
			// Only renumber auto-generated names (agent_XX pattern), leave custom names alone
			if (/^agent_\d+$/.test(currentName)) {
				const newName = `agent_${String(agentNum).padStart(2, '0')}`;
				lt.nameEl.textContent = newName;
			}
			agentNum++;
		}
	}

	private saveAgentToHistory(lt: LiveTerminal): void {
		try {
			let history: AgentHistoryEntry[] = [];
			// Read from localStorage first
			const rawLocal = getActiveWindow().localStorage.getItem(HISTORY_KEY);
			if (rawLocal) {
				history = JSON.parse(rawLocal);
			} else {
				const raw = this._storageService.get(HISTORY_KEY, StorageScope.APPLICATION);
				if (raw) { history = JSON.parse(raw); }
			}

			history.push({
				id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				name: lt.nameEl.textContent || 'unnamed',
				group: lt.group || '',
				workDir: this.workDir,
				sessionId: lt.sessionId || '',
				createdAt: lt.timeline.length > 0 ? lt.timeline[0].time : Date.now(),
				closedAt: Date.now(),
				timeline: lt.timeline.slice(-500),
				outputSnapshot: (lt.outputBuffer || '').slice(-10000),
			});

			const cutoff = Date.now() - HISTORY_RETENTION_MS;
			const pruned = history
				.filter(e => e.closedAt > cutoff)
				.sort((a, b) => b.closedAt - a.closedAt)
				.slice(0, HISTORY_MAX_ENTRIES);
			const json = JSON.stringify(pruned);

			// Same failure mode as the layout: a silently-rejected write leaves a
			// stale copy that the reader above prefers. Drop it instead.
			try {
				getActiveWindow().localStorage.setItem(HISTORY_KEY, json);
			} catch (e) {
				console.warn('[ClaudeSwarm] history write to localStorage failed (quota?); dropping the stale copy', e);
				try { getActiveWindow().localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
			}
			this._storageService.store(HISTORY_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		} catch {
			// Silently ignore history save errors
		}
	}

	private columnWidths: number[] = [];
	private rowHeights: number[] = [];
	private rowsManuallyResized = false;

	private applyColumns(): void {
		this.rowsManuallyResized = false;
		if (!this.grid) {
			return;
		}
		// Defensive: remove any stray children that aren't real agent cards or
		// resize handles. Drag-reorder can leak placeholder divs if mouseup
		// never fires (window blur, alt-tab mid-drag, devtools focus steal).
		const validCards = new Set(this.liveTerminals.map(lt => lt.card));
		for (const child of Array.from(this.grid.children) as HTMLElement[]) {
			if (validCards.has(child)) { continue; }
			if (child.classList?.contains('col-resize-handle')) { continue; }
			child.remove();
		}
		// Clear any fixed pixel sizes (e.g. leaked from drag-reorder or old saved
		// layouts) so every card tracks its grid cell again, and heal cards whose
		// inline display:flex got wiped (display='' falls back to block and breaks
		// the header/terminal/inputbar column)
		for (const lt of this.liveTerminals) {
			lt.card.style.width = '';
			lt.card.style.height = '';
			if (lt.card.style.display !== 'none') {
				lt.card.style.display = 'flex';
			}
		}
		// Auto-fit: use fewer columns when there are fewer agents than the column setting
		const effectiveCols = Math.min(this.columns, Math.max(1, this.liveTerminals.length));
		this.columnWidths = Array(effectiveCols).fill(1);
		this.applyColumnTemplate();
		this.updateGridRowHeight();
		this.saveLayout();
		setTimeout(() => this.relayoutTerminals(), 50);
	}

	private applyColumnTemplate(): void {
		if (!this.grid) {
			return;
		}
		const template = this.columnWidths.map(w => `minmax(0, ${w}fr)`).join(' ');
		this.grid.style.gridTemplateColumns = template;
		this.setupColumnResizeHandles();
	}

	private relayoutTerminals(): void {
		for (const lt of this.liveTerminals) {
			const rect = lt.termMount.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				lt.instance.layout(new Dimension(rect.width, rect.height));
			}
		}
	}

	/** Add invisible drag handles between grid columns for horizontal resizing */
	private setupColumnResizeHandles(): void {
		if (!this.grid) {
			return;
		}
		// Remove old handles
		this.grid.querySelectorAll('.col-resize-handle').forEach(h => h.remove());

		const effectiveCols = this.columnWidths.length;
		for (let i = 0; i < effectiveCols - 1; i++) {
			const handle = document.createElement('div');
			handle.className = 'col-resize-handle';
			handle.style.cssText = `position:absolute;top:0;bottom:0;width:8px;cursor:col-resize;z-index:10`;
			handle.addEventListener('mousedown', (e) => this.onColumnResizeStart(e, i));
			this.grid.appendChild(handle);
		}
		this.positionColumnHandles();
	}

	private positionColumnHandles(): void {
		if (!this.grid) {
			return;
		}
		const handles = this.grid.querySelectorAll('.col-resize-handle') as NodeListOf<HTMLElement>;
		const gridRect = this.grid.getBoundingClientRect();
		const totalWidth = gridRect.width - 8; // padding
		const totalFr = this.columnWidths.reduce((a, b) => a + b, 0);
		let x = 4; // left padding

		for (let i = 0; i < handles.length; i++) {
			x += (this.columnWidths[i] / totalFr) * totalWidth;
			handles[i].style.left = `${x - 4}px`;
		}
	}

	private onColumnResizeStart(e: MouseEvent, colIdx: number): void {
		e.preventDefault();
		if (colIdx + 1 >= this.columnWidths.length) { return; }
		const grid = this.grid!;
		const gridRect = grid.getBoundingClientRect();
		const totalWidth = gridRect.width - 8;
		const totalFr = this.columnWidths.reduce((a, b) => a + b, 0);
		if (totalFr === 0 || totalWidth === 0) { return; }
		const startX = e.clientX;
		const startLeftWidth = this.columnWidths[colIdx];
		const startRightWidth = this.columnWidths[colIdx + 1];
		const pixelsPerFr = totalWidth / totalFr;

		const onMouseMove = (ev: MouseEvent) => {
			const dx = ev.clientX - startX;
			const dFr = dx / pixelsPerFr;
			const newLeft = Math.max(0.3, startLeftWidth + dFr);
			const newRight = Math.max(0.3, startRightWidth - dFr);
			this.columnWidths[colIdx] = newLeft;
			this.columnWidths[colIdx + 1] = newRight;
			this.applyColumnTemplate();
			this.positionColumnHandles();
		};

		const onMouseUp = () => {
			getActiveWindow().document.removeEventListener('mousemove', onMouseMove);
			getActiveWindow().document.removeEventListener('mouseup', onMouseUp);
			this.relayoutTerminals();
			this.saveLayout();
		};

		getActiveWindow().document.addEventListener('mousemove', onMouseMove);
		getActiveWindow().document.addEventListener('mouseup', onMouseUp);
	}

	// Remembered launch mode for the "new agent" button — { effort, autoAccept }
	private readLaunchMode(): { effort: string; autoAccept: boolean; engine: AgentEngine } {
		try {
			const raw = getActiveWindow().localStorage.getItem(LAUNCH_MODE_KEY);
			if (raw) {
				const m = JSON.parse(raw);
				if (m.engine === 'rovo') { return { engine: 'rovo', effort: '', autoAccept: false }; }
				const engines: AgentEngine[] = ['codex'];
				return {
					effort: m.effort === 'ultracode' ? 'ultracode' : '',
					autoAccept: !!m.autoAccept,
					engine: engines.includes(m.engine) ? m.engine as AgentEngine : 'claude',
				};
			}
		} catch { /* ignore */ }
		return { effort: '', autoAccept: false, engine: 'claude' };
	}

	/** `engine` left out keeps whichever engine was last launched (the ⚡ toggles pass none). */
	private rememberLaunchMode(effort: string, autoAccept: boolean, engine?: AgentEngine): void {
		const keptEngine = engine ?? this.readLaunchMode().engine;
		const json = JSON.stringify({ effort: effort === 'ultracode' ? 'ultracode' : '', autoAccept: !!autoAccept, engine: keptEngine });
		try { getActiveWindow().localStorage.setItem(LAUNCH_MODE_KEY, json); } catch { /* ignore */ }
		this._storageService.store(LAUNCH_MODE_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		if (this.newAgentLabelEl) {
			this.newAgentLabelEl.textContent = this.launchModeLabel(effort, autoAccept, keptEngine);
		}
	}

	private launchModeLabel(effort: string, autoAccept: boolean, engine: AgentEngine = 'claude'): string {
		if (isMelo7y(engine) || engine === 'rovo') { return engine; }
		const base = engine === 'codex' ? 'codex' : effort === 'ultracode' ? 'ultracode' : 'new_agent';
		return autoAccept ? base + ' ⚡' : base;
	}

	// Launch a new agent in a specific mode, remembering it as the default
	private launchAgentMode(effort: string, autoAccept: boolean, engine: AgentEngine = 'claude'): void {
		this.rememberLaunchMode(effort, autoAccept, engine);
		this.addAgent(undefined, undefined, undefined, undefined, undefined, autoAccept, undefined, undefined, engine === 'claude' ? effort : '', { engine });
	}

	// Launch menu anchored to the new-agent button
	private showLaunchMenu(anchor: HTMLElement): void {
		const win = getActiveWindow();
		const existing = win.document.getElementById('claude-swarm-launch-menu');
		if (existing) { this.closeLaunchMenu?.(); return; }

		const current = this.readLaunchMode();
		const menu = mkDiv(`position:fixed;z-index:1000;background:${C.bgElevated};border:1px solid ${C.borderSecondary};border-radius:4px;padding:4px 0;min-width:200px;box-shadow:0 4px 16px rgba(0,0,0,0.5)`);
		menu.id = 'claude-swarm-launch-menu';

		const modes: { effort: string; autoAccept: boolean; engine: AgentEngine; label: string; hint: string }[] = [
			{ effort: '', autoAccept: false, engine: 'claude', label: 'Normal', hint: 'claude' },
			{ effort: 'ultracode', autoAccept: false, engine: 'claude', label: 'Ultracode', hint: '/effort ultracode' },
			{ effort: '', autoAccept: true, engine: 'claude', label: 'Normal · skip-perms', hint: '--dangerously-skip-permissions' },
			{ effort: 'ultracode', autoAccept: true, engine: 'claude', label: 'Ultracode · skip-perms', hint: '/effort ultracode + skip-perms' },
			{ effort: '', autoAccept: false, engine: 'codex', label: 'Codex', hint: 'codex' },
			{ effort: '', autoAccept: true, engine: 'codex', label: 'Codex · full access', hint: '--dangerously-bypass-approvals-and-sandbox' },
			{ effort: '', autoAccept: false, engine: 'rovo', label: engineLabel('rovo'), hint: 'rovo run' },
		];

		for (const m of modes) {
			const isCurrent = m.engine === current.engine && m.effort === (current.engine === 'codex' ? '' : current.effort) && m.autoAccept === current.autoAccept;
			const dot = mkSpan(isCurrent ? '●' : '', `width:10px;display:inline-block;font-size:9px;color:${C.accent}`);
			const label = mkSpan(m.label, `font-size:12px;font-weight:600;color:${m.effort === 'ultracode' ? C.accent : C.textPrimary}`);
			const hint = mkSpan(m.hint, `font-size:10px;color:${C.textMuted};margin-left:auto;padding-left:16px`);
			const item = mkDiv('display:flex;align-items:center;padding:6px 12px;cursor:pointer', dot, label, hint);
			item.addEventListener('mouseenter', () => { item.style.background = C.bgActive; });
			item.addEventListener('mouseleave', () => { item.style.background = ''; });
			item.addEventListener('click', () => {
				cleanup();
				this.launchAgentMode(m.effort, m.autoAccept, m.engine);
			});
			menu.appendChild(item);
		}

		win.document.body.appendChild(menu);
		const rect = anchor.getBoundingClientRect();
		menu.style.top = `${rect.bottom + 4}px`;
		menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;

		const cleanup = () => {
			menu.remove();
			win.document.removeEventListener('click', closeHandler);
			this.closeLaunchMenu = undefined;
		};
		const closeHandler = (e: MouseEvent) => {
			if (!menu.contains(e.target as Node) && e.target !== anchor) {
				cleanup();
			}
		};
		this.closeLaunchMenu = cleanup;
		setTimeout(() => win.document.addEventListener('click', closeHandler), 10);
	}

	private saveLayout(): void {
		// Don't save if terminals have been disposed (e.g. during shutdown), or while a restore is
		// still re-creating agents (the half-built grid would overwrite the full one)
		if (this.liveTerminals.length === 0 || this.restoringLayout) {
			return;
		}
		const layout: SavedLayout = {
			columns: this.columns,
			workDir: this.workDir,
			savedAt: Date.now(),
			// Slot order matters: this is what puts the agents back in the same columns
			tiled: this.tiled.map(t => this.liveTerminals.indexOf(t)).filter(i => i >= 0),
			cards: this.liveTerminals.map(lt => ({
				name: lt.nameEl.textContent || '',
				isShell: lt.isShell,
				// Cards are sized by the grid — never persist pixel sizes
				width: '',
				height: '',
				group: lt.group,
				notifyEnabled: lt.notifyEnabled,
				autoAccept: lt.autoAccept,
				effort: lt.effort || '',
				engine: lt.isShell ? undefined : lt.engine,
				model: lt.model,
				cwd: lt.cwd,
				outputBuffer: (lt.outputBuffer || '').slice(-10000),
				timeline: (lt.timeline || []).slice(-200),
				sessionId: lt.sessionId || '',
				todos: lt.todos || [],
			})),
		};
		void this.mirrorLayoutOut(layout);
		const json = JSON.stringify(layout);
		// The layout is written to two places: localStorage (fast, survives a hard
		// crash) and the storage service (SQLite, no size cap). localStorage is
		// limited to ~5 MB per origin, so once that fills up setItem throws and the
		// PREVIOUS value silently survives. A stale copy that restore then prefers
		// is how agents beyond the first few came back as brand-new agents. If the
		// write fails, drop the key entirely so the stale copy can never win again
		// and restore falls through to the storage service.
		try {
			getActiveWindow().localStorage.setItem(STORAGE_KEY, json);
		} catch (e) {
			console.warn('[ClaudeSwarm] layout write to localStorage failed (quota?); dropping the stale copy so the storage service wins', e);
			try { getActiveWindow().localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
		}
		this._storageService.store(STORAGE_KEY, json, StorageScope.APPLICATION, StorageTarget.MACHINE);
		void this.writeLayoutSnapshot(layout);
		void this.writeSyncedLayout(layout);
	}

	private sessionIndexUri(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'session-index.json');
	}

	/** Read the index once per window. A missing or unreadable one just means a slow first load. */
	private async loadSessionIndex(): Promise<void> {
		if (this.sessionIndexLoaded) { return; }
		this.sessionIndexLoaded = true;
		try {
			const raw = JSON.parse((await this.fileService.readFile(this.sessionIndexUri())).value.toString()) as Record<string, { mtime: number; size: number; firstMessage: string; hidden: boolean }>;
			for (const [k, v] of Object.entries(raw)) {
				if (v && typeof v.mtime === 'number' && typeof v.size === 'number') { this.sessionIndex.set(k, v); }
			}
		} catch { /* no index yet */ }
	}

	private async saveSessionIndex(): Promise<void> {
		if (!this.sessionIndexDirty) { return; }
		this.sessionIndexDirty = false;
		try {
			// Bounded: transcripts get deleted, and an index that only ever grows would end up
			// describing files that are long gone.
			const entries = [...this.sessionIndex.entries()].slice(-4000);
			await this.fileService.writeFile(this.sessionIndexUri(), VSBuffer.fromString(JSON.stringify(Object.fromEntries(entries))));
		} catch (e) {
			console.warn('[ClaudeSwarm] could not save the session index:', e);
		}
	}

	private layoutSnapshotsDir(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'layouts');
	}

	/** Optional portable state for a shared iCloud/Dropbox/Syncthing folder. */
	/**
	 * Where the mirrored view is written.
	 *
	 * NOT syncLayoutDir(): despite the name that is the old iCloud Drive location
	 * (~/Library/Mobile Documents/…/Claude Swarm), which the relay sync knows nothing about and
	 * which does not exist on either of these Macs — the first version of this wrote there and
	 * nothing ever appeared. ~/.claude-swarm/layouts/layout.json is the path the sync carries.
	 */
	private mirrorLayoutUri(): URI {
		return URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'layouts', SYNC_LAYOUT_FILE);
	}

	/**
	 * Which end of the layout mirror this machine is.
	 *
	 * A plain file rather than a setting, because both machines run the same build and the answer
	 * is about the machine, not the user: ~/.claude-swarm/layout-mirror holding "send" or
	 * "receive". Anything else, including the file being absent, means off — which is every
	 * machine that has not been set up for this.
	 */
	private async layoutMirrorRole(): Promise<'send' | 'receive' | 'off'> {
		try {
			const file = URI.joinPath(this.pathService.userHome({ preferLocal: true }), '.claude-swarm', 'layout-mirror');
			const value = (await this.fileService.readFile(file)).value.toString().trim();
			return value === 'send' || value === 'receive' ? value : 'off';
		} catch {
			return 'off';
		}
	}

	/** The arrangement, session ids included, so the other Mac opens the same chats. */
	private async mirrorLayoutOut(layout: SavedLayout): Promise<void> {
		if (await this.layoutMirrorRole() !== 'send') { return; }
		try {
			// sessionId is kept, so the other Mac resumes the same conversations rather than
			// laying out empty panes — which is the point, and no different from resuming one by
			// hand from History. The transcripts themselves sync, so whichever Mac you pick up
			// continues from wherever the other left off.
			//
			// The hazard is using both at once: two Claudes in one session both appending to one
			// transcript. Appends are offset-checked, so that surfaces as a refused write rather
			// than a corrupted file, and the usual habit is to close a chat on one Mac before
			// opening it on the other.
			//
			// The buffer and timeline are still dropped: 10KB of scrollback per card, twelve
			// cards, rewritten every thirty seconds is a lot of syncing for something a resumed
			// session prints out again anyway.
			const view: SavedLayout = {
				...layout,
				cards: layout.cards.map(c => ({ ...c, outputBuffer: '', timeline: [] })),
			};
			await this.fileService.writeFile(this.mirrorLayoutUri(), VSBuffer.fromString(JSON.stringify(view, null, 2)));
		} catch (e) {
			console.warn('[ClaudeSwarm] could not mirror the layout:', e);
		}
	}

	/** The mirrored arrangement, when this machine is the receiving end. */
	private async mirroredLayout(): Promise<SavedLayout | undefined> {
		if (await this.layoutMirrorRole() !== 'receive') { return undefined; }
		try {
			const raw = (await this.fileService.readFile(this.mirrorLayoutUri())).value.toString();
			const layout = JSON.parse(raw) as SavedLayout;
			return layout.cards?.length ? layout : undefined;
		} catch {
			return undefined;
		}
	}

	private syncLayoutDir(): URI {
		const home = this.pathService.userHome({ preferLocal: true });
		const configured = env['CLAUDE_SWARM_SYNC_DIR'];
		if (configured) {
			return URI.file(configured.replace(/^~(?=\/|$)/, home.fsPath));
		}
		return URI.joinPath(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Claude Swarm');
	}

	private syncLayoutUri(): URI {
		return URI.joinPath(this.syncLayoutDir(), SYNC_LAYOUT_FILE);
	}

	private async writeSyncedLayout(layout: SavedLayout): Promise<void> {
		try {
			const dir = this.syncLayoutDir();
			// Do not create the folder implicitly: users can opt in by creating it,
			// and machines without a shared provider continue using local storage.
			await this.fileService.resolve(dir);
			const portable: SavedLayout = {
				...layout,
				cards: layout.cards.map(c => ({ ...c, outputBuffer: '', timeline: [] })),
			};
			await this.fileService.writeFile(this.syncLayoutUri(), VSBuffer.fromString(JSON.stringify({ version: 1, layout: portable }, null, 2)));
		} catch {
			// Optional sync is best effort and must never block normal restores.
		}
	}

	private async readSyncedLayout(): Promise<SavedLayout | undefined> {
		try {
			const value = JSON.parse((await this.fileService.readFile(this.syncLayoutUri())).value.toString()) as { layout?: SavedLayout };
			return value.layout;
		} catch {
			return undefined;
		}
	}

	/**
	 * Keep a history of grids on disk, one file per change in which agents are open, so a grid that
	 * gets lost (a bad restore, an update, a crash) can always be brought back with "restore".
	 * Output buffers are left out to keep each file small; the last 40 are kept.
	 */
	/** The signature of the newest snapshot already saved, so a restart does not duplicate it. */
	private async newestSnapshotSignature(): Promise<string> {
		try {
			const stat = await this.fileService.resolve(this.layoutSnapshotsDir());
			const newest = (stat.children || []).filter(c => c.name.endsWith('.json')).map(c => c.name).sort().pop();
			if (!newest) { return ''; }
			const saved = JSON.parse((await this.fileService.readFile(URI.joinPath(this.layoutSnapshotsDir(), newest))).value.toString()) as SavedLayout;
			return (saved.cards || []).filter(c => !c.isShell).map(c => `${c.name}|${c.cwd ?? ''}|${c.engine ?? 'claude'}`).join(',');
		} catch {
			return '';
		}
	}

	private async writeLayoutSnapshot(layout: SavedLayout): Promise<void> {
		const agents = layout.cards.filter(c => !c.isShell);
		if (agents.length === 0) { return; }
		// What makes two snapshots the same grid: the same agents, in the same order, on the same
		// folders. NOT sessionId — that changes every time an agent is resumed, so keying on it
		// wrote a "new" snapshot for a grid that had not changed at all.
		const signature = agents.map(c => `${c.name}|${c.cwd ?? ''}|${c.engine ?? 'claude'}`).join(',');
		// Compare against what is actually on disk the first time, not just this session's memory.
		// The signature was process-local, so every restart wrote another copy of the same grid —
		// forty snapshots, all but a handful identical in everything that matters.
		if (this.lastSnapshotSignature === undefined) {
			this.lastSnapshotSignature = await this.newestSnapshotSignature();
		}
		if (signature === this.lastSnapshotSignature) { return; }
		this.lastSnapshotSignature = signature;
		const slim: SavedLayout = { ...layout, cards: layout.cards.map(c => ({ ...c, outputBuffer: '', timeline: [] })) };
		const dir = this.layoutSnapshotsDir();
		try {
			const stamp = new Date(layout.savedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
			await this.fileService.writeFile(URI.joinPath(dir, `${stamp}.json`), VSBuffer.fromString(JSON.stringify(slim)));
			const stat = await this.fileService.resolve(dir);
			const files = (stat.children || []).filter(c => c.name.endsWith('.json')).map(c => c.name).sort();
			for (const old of files.slice(0, Math.max(0, files.length - 40))) {
				await this.fileService.del(URI.joinPath(dir, old));
			}
		} catch (e) {
			console.warn('[ClaudeSwarm] Failed to write layout snapshot:', e);
		}
	}

	private async loadLayoutSnapshots(): Promise<SavedLayout[]> {
		try {
			const stat = await this.fileService.resolve(this.layoutSnapshotsDir());
			const names = (stat.children || []).filter(c => c.name.endsWith('.json')).map(c => c.name).sort().reverse();
			const out: SavedLayout[] = [];
			for (const n of names) {
				try { out.push(JSON.parse((await this.fileService.readFile(URI.joinPath(this.layoutSnapshotsDir(), n))).value.toString())); } catch { /* skip */ }
			}
			return out;
		} catch {
			return [];
		}
	}

	private async restoreLayout(): Promise<void> {
		this.restoringLayout = true;
		try {
			await this.restoreLayoutInner();
		} finally {
			this.restoringLayout = false;
			this.saveLayout();
			this.repaintFavoriteButtons();
		}
	}

	private async restoreLayoutInner(): Promise<void> {
		// Both copies are read and the NEWER one wins. Preferring localStorage
		// unconditionally (as this used to) meant that once its ~5 MB quota was
		// exhausted, its last-successful snapshot shadowed the storage service's
		// up-to-date one forever — so a restart restored only the agents that
		// existed when the quota was first hit, and every agent added after that
		// came back as a new one.
		let rawLocal: string | null | undefined;
		try { rawLocal = getActiveWindow().localStorage.getItem(STORAGE_KEY); } catch { /* ignore */ }
		const rawStored = this._storageService.get(STORAGE_KEY, StorageScope.APPLICATION);
		const savedAtOf = (candidate: string | null | undefined): number => {
			if (!candidate) { return -1; }
			try { return (JSON.parse(candidate) as SavedLayout).savedAt ?? 0; } catch { return -1; }
		};
		// Snapshots written before savedAt existed report 0, so a stamped snapshot
		// always beats a legacy one — which is what we want on the upgrade.
		const syncedLayout = await this.readSyncedLayout();
		const syncedRaw = syncedLayout ? JSON.stringify(syncedLayout) : undefined;
		const localRaw = savedAtOf(rawStored) > savedAtOf(rawLocal) ? rawStored : (rawLocal || rawStored);
		const raw = savedAtOf(syncedRaw) > savedAtOf(localRaw) ? syncedRaw : localRaw;
		if (!raw) {
			// Only add a default agent if we have no terminals yet (avoid duplicates on retry)
			if (this.liveTerminals.length === 0) {
				this.addAgent();
			}
			return;
		}

		try {
			let layout: SavedLayout = JSON.parse(raw);

			if (layout.workDir) {
				this.workDir = layout.workDir;
				if (this.workDirEl) {
					this.workDirEl.textContent = layout.workDir.length > 30 ? '…' + layout.workDir.slice(-28) : layout.workDir;
					this.workDirEl.title = layout.workDir;
				}
			}

			if (layout.columns >= 1 && layout.columns <= 6) {
				this.columns = layout.columns;
				this.applyColumns();
				this.updateColSelector();
			}

			// On the receiving Mac the mirrored arrangement wins: that is the whole point of it.
			// Its cards carry session ids, so each one resumes the same conversation.
			const mirrored = await this.mirroredLayout();
			if (mirrored) {
				console.log('[ClaudeSwarm] restoring the mirrored layout from the other Mac');
				layout = mirrored;
			}

			if (layout.cards.length === 0) {
				if (this.liveTerminals.length === 0) {
					this.addAgent();
				}
				return;
			}

			// Clear any default agents that were added before restore
			while (this.liveTerminals.length > 0) {
				const lt = this.liveTerminals[0];
				lt.dataListener?.dispose();
				lt.instance.dispose();
				lt.observer.disconnect();
				lt.card.remove();
				this.favoriteButtons.delete(lt.card);
				this.liveTerminals.splice(0, 1);
			}

			// Parallel to layout.cards, so a card that failed to restore leaves a hole
			// rather than shifting every tile slot after it by one.
			const restoredByIndex: (LiveTerminal | undefined)[] = [];
			for (const saved of layout.cards) {
				try {
					let lt: LiveTerminal | undefined;
					// Don't preserve auto-generated names like "agent_03" — let addAgent renumber them
					const isAutoName = /^agent_\d+$/.test(saved.name);
					const nameToRestore = isAutoName ? undefined : saved.name;
					if (saved.isShell) {
						lt = await this.addTerminal(saved.name, saved.width, saved.height);
					} else {
						// Resume previous session if sessionId is available
						let resumeArgs: string[] | undefined;
						let resumeCwd: string | undefined;
						const savedEngine: AgentEngine = saved.engine ?? 'claude';
						if (saved.sessionId) {
							resumeArgs = ['--resume', saved.sessionId];
							// Find the correct cwd for this session
							if (savedEngine !== 'claude') {
								resumeCwd = saved.cwd;
							} else {
								try { resumeCwd = await this.findSessionCwd(saved.sessionId); } catch { /* use default workDir */ }
							}
						}
						lt = await this.addAgent(nameToRestore, saved.width, saved.height, saved.group, saved.notifyEnabled, saved.autoAccept, resumeArgs, resumeCwd || (savedEngine !== 'claude' ? saved.cwd : undefined), saved.effort, { engine: savedEngine, model: saved.model });
					}
					// Restore persisted output buffer and timeline
					if (lt) {
						if (saved.outputBuffer) {
							lt.outputBuffer = saved.outputBuffer;
						}
						if (saved.timeline && saved.timeline.length > 0) {
							lt.timeline = saved.timeline;
						}
						if (saved.sessionId) {
							lt.sessionId = saved.sessionId;
						}
						if (saved.todos) {
							lt.todos = saved.todos;
						}
					}
					restoredByIndex.push(lt);
				} catch (e) {
					console.warn('[ClaudeSwarm] Failed to restore agent:', saved.name, e);
					restoredByIndex.push(undefined);
				}
			}

			// Put the side-by-side view back. Agents that failed to restore are simply
			// left out of it; if none of them made it, this falls through to the normal
			// grid rather than tiling something the user never chose.
			const savedSlots = layout.tiled ?? [];
			if (savedSlots.length > 0) {
				const slots = savedSlots
					.map(i => restoredByIndex[i])
					.filter((lt): lt is LiveTerminal => !!lt);
				if (slots.length > 0) {
					this.tileAgents(slots);
				}
			}

			// Re-layout all terminals after restore — earlier terminals may have had 0 dimensions
			// during sequential creation before the grid stabilized
			this.relayoutAllTerminals();
		} catch {
			if (this.liveTerminals.length === 0) {
				this.addAgent();
			}
		}
	}

	private relayoutAllTerminals(): void {
		// Stagger re-layouts to give the grid time to settle
		const delays = [200, 500, 1000];
		for (const delay of delays) {
			setTimeout(() => {
				for (const lt of this.liveTerminals) {
					lt.instance.setVisible(true);
					const rect = lt.termMount.getBoundingClientRect();
					if (rect.width > 0 && rect.height > 0) {
						lt.instance.layout(new Dimension(rect.width, rect.height));
					}
				}
			}, delay);
		}
	}

	/**
	 * Re-link an agent that is already running but has no session id.
	 *
	 * detectSessionId only runs when an agent is created, so an agent that was
	 * missed — because it was started in another directory, or because nobody
	 * typed into it for the first half-hour — stays unlinked for its whole life.
	 * Its transcript cannot then be read by the notch, by the bridge, or by the
	 * IDE itself, even though the conversation is right there in the terminal.
	 *
	 * Deliberately refuses to choose. It links only when the agent's own project
	 * folder holds EXACTLY ONE unclaimed transcript: with two candidates there is
	 * no way to tell which belongs to this agent, and showing someone the wrong
	 * conversation is worse than showing them none.
	 */
	private async relinkOrphanAgents(): Promise<void> {
		// Exact first. Every agent whose process can say which session it is running
		// is linked to that — including one that WAS linked but has since moved on
		// (/clear, or a /resume typed into the terminal), whose old id now points at a
		// conversation it is no longer having.
		let changed = false;
		for (const lt of this.liveTerminals) {
			if (lt.isShell || lt.engine === 'codex' || lt.engine === 'rovo') { continue; }
			const sid = await this.sessionIdFromPid(lt);
			if (sid && sid !== lt.sessionId) {
				console.log('[ClaudeSwarm] Linked agent by pid', lt.instance.processId, 'to session', sid, lt.sessionId ? `(was ${lt.sessionId})` : '');
				lt.sessionId = sid;
				changed = true;
			}
		}
		if (changed) { this.saveLayout(); this.notchBridge.markDirty(); }

		// Then the old guess, for a Claude Code too old to write its pid file.
		const orphans = this.liveTerminals.filter(t => !t.isShell && t.engine !== 'codex' && t.engine !== 'rovo' && !t.sessionId);
		if (!orphans.length) { return; }
		const claimed = new Set(this.liveTerminals.filter(t => t.sessionId).map(t => t.sessionId));

		for (const lt of orphans) {
			const cwd = lt.cwd || this.workDir;
			if (!cwd) { continue; }
			try {
				// An agent's transcript is under ITS engine's root. The box also names its folder
				// after the container's /work rather than anything on this Mac.
				const folder = projectFolderName(cwd);
				const dir = URI.joinPath(this.transcriptRootFor(lt.engine), folder);
				const stat = await this.fileService.resolve(dir, { resolveMetadata: true });
				const candidates = (stat.children || [])
					.filter(f => f.name.endsWith('.jsonl'))
					.map(f => f.name.replace('.jsonl', ''))
					.filter(id => !claimed.has(id));
				if (candidates.length !== 1) { continue; }
				lt.sessionId = candidates[0];
				claimed.add(lt.sessionId);
				this.saveLayout();
				this.notchBridge.markDirty();
				console.log('[ClaudeSwarm] Re-linked orphan agent to session', lt.sessionId);
			} catch { /* folder may not exist */ }
		}
	}

	/**
	 * The session a live agent is ACTUALLY running, from Claude Code itself.
	 *
	 * Claude Code writes ~/.claude/sessions/<pid>.json for every process it runs,
	 * holding that process's sessionId. Agents are launched as `/usr/bin/env claude`
	 * and env execs into claude, so the terminal's own pid IS the claude pid — and
	 * this is an exact answer, where everything else here is inference from which
	 * transcript changed most recently. With a dozen agents sharing one project
	 * folder that inference refuses to pick (correctly), or picks another agent's
	 * conversation (worse); this does neither.
	 *
	 * `notBefore` guards the first seconds of a new agent: until claude has written
	 * its own file, a file left behind by a dead process that happened to have the
	 * same pid could still be sitting there.
	 */
	private async sessionIdFromPid(lt: LiveTerminal, notBefore = 0): Promise<string | undefined> {
		const pid = lt.instance.processId;
		if (!pid) { return undefined; }
		try {
			const homeDir = this.pathService.userHome({ preferLocal: true });
			const file = URI.joinPath(homeDir, '.claude', 'sessions', `${pid}.json`);
			const d = JSON.parse((await this.fileService.readFile(file)).value.toString());
			if (d?.pid !== pid || typeof d.sessionId !== 'string' || !d.sessionId) { return undefined; }
			if (notBefore && typeof d.startedAt === 'number' && d.startedAt < notBefore) { return undefined; }
			return d.sessionId;
		} catch {
			return undefined; // not started yet, or a Claude Code too old to write it
		}
	}

	/**
	 * The session a live agent is running RIGHT NOW. Its pid is the source of truth:
	 * lt.sessionId can be stale once the process has rolled to a new session — a
	 * restart (its old pid parks the job and a new one picks it up), an interactive
	 * --resume that forked a fresh file, or a /clear or /resume typed in. When that
	 * happens lt.sessionId still points at the old, same-named transcript, so "Read
	 * chat" and hand-over showed the wrong conversation. Consult the pid, heal the
	 * cached id when it disagrees (so Open and hand-over read the live chat too), and
	 * fall back to the cached id for Codex/Melo7y or a Claude too old to write its pid
	 * file.
	 */
	private async liveSessionId(lt: LiveTerminal): Promise<string | undefined> {
		if (lt.isShell || lt.engine !== 'claude') { return lt.sessionId; }
		const sid = await this.sessionIdFromPid(lt);
		if (sid && sid !== lt.sessionId) {
			console.log('[ClaudeSwarm] Session rolled on', lt.instance.processId, 'from', lt.sessionId, 'to', sid);
			lt.sessionId = sid;
			this.saveLayout();
			this.notchBridge.markDirty();
		}
		return lt.sessionId;
	}

	private detectSessionId(lt: LiveTerminal): void {
		// Poll the .claude/projects directory for a newly created .jsonl file
		const startTime = Date.now();
		const homeDir = this.pathService.userHome({ preferLocal: true });
		const projectsDir = this.transcriptRootFor(lt.engine);

		// Build the expected project dir name from the working directory
		// Claude Code converts "/Users/me/Github/foo" to "-Users-me-Github-foo"
		// The AGENT's own directory, not the editor's.
		//
		// This used to read this.workDir for every agent, so any agent started
		// somewhere else — a resumed session, or one opened in a subfolder — had its
		// transcript looked for in a project folder that would never contain it. It
		// then polled for thirty seconds, found nothing, and gave up forever: the
		// agent kept working, its conversation kept growing on disk, and nothing
		// could ever be read back from it because no session id was ever linked.
		const cwd = lt.cwd || this.workDir || homeDir.fsPath;
		const expectedDirName = projectFolderName(cwd);

		// Track session IDs already claimed by other agents
		const claimedIds = new Set(this.liveTerminals.filter(t => t.sessionId && t !== lt).map(t => t.sessionId));

		const check = async () => {
			if (lt.sessionId) { return; } // Already found
			// Keep looking for as long as the agent is alive, up to half an hour.
			//
			// Claude Code does not write its transcript when the terminal opens — it
			// writes it when the FIRST MESSAGE is sent. Thirty seconds only detects an
			// agent someone types into immediately; open one and come back to it after
			// a coffee and it was never linked at all, which is exactly what happened
			// to two of his. Polling slows down rather than stopping, so a patient
			// agent costs almost nothing.
			if (Date.now() - startTime > 30 * 60 * 1000) { return; }
			if (!this.liveTerminals.includes(lt)) { return; } // Agent was removed

			// Melo7y keeps none of Claude's per-cwd projects/ layout and writes no pid file: a chat is
			// sessions/<id>.json beside transcripts/<id>.jsonl. Without this branch a Melo7y agent was
			// never linked, so resuming, restarting (⚡/✦) or switching engine always lost the chat and
			// started over. Pick the newest unclaimed session file written since this agent began.
			if (isMelo7y(lt.engine)) {
				const sid = await this.newestMelo7ySession(lt.engine, startTime - 2000, claimedIds);
				if (sid) {
					lt.sessionId = sid;
					claimedIds.add(sid);
					this.saveLayout();
					this.notchBridge.markDirty();
					console.log('[ClaudeSwarm] Detected Melo7y session ID:', sid);
					return;
				}
				setTimeout(check, Date.now() - startTime < 30000 ? 3000 : 15000);
				return;
			}

			const exact = await this.sessionIdFromPid(lt, startTime - 10000);
			if (exact) {
				lt.sessionId = exact;
				this.saveLayout();
				this.notchBridge.markDirty();
				console.log('[ClaudeSwarm] Detected session ID by pid:', exact);
				return;
			}

			try {
				// Try the specific project dir first
				const targetDir = URI.joinPath(projectsDir, expectedDirName);
				try {
					const projStat = await this.fileService.resolve(targetDir, { resolveMetadata: true });
					if (projStat.children) {
						// Find the newest .jsonl file created after startTime that isn't claimed by another agent
						let newest: { name: string; mtime: number } | null = null;
						for (const f of projStat.children) {
							if (!f.name.endsWith('.jsonl')) { continue; }
							const sid = f.name.replace('.jsonl', '');
							if (claimedIds.has(sid)) { continue; }
							if (f.mtime && f.mtime >= startTime - 2000) {
								if (!newest || f.mtime > newest.mtime) {
									newest = { name: sid, mtime: f.mtime };
								}
							}
						}
						if (newest) {
							lt.sessionId = newest.name;
							claimedIds.add(lt.sessionId);
							this.saveLayout();
							console.log('[ClaudeSwarm] Detected session ID:', lt.sessionId, 'in', expectedDirName);
							return;
						}
					}
				} catch { /* dir might not exist yet */ }
			} catch { /* ignore */ }

			// Fast while it is likely, then patient. A session that has not appeared in
			// the first half-minute is waiting on him to type, not on the filesystem.
			setTimeout(check, Date.now() - startTime < 30000 ? 3000 : 15000);
		};

		setTimeout(check, 2000); // Initial delay to let Claude start
	}

	private updateCount(): void {
		if (this.countEl) {
			this.countEl.textContent = `${this.liveTerminals.length} agents`;
		}
		// Reset manual row sizing when agent count changes (rows change)
		this.rowsManuallyResized = false;
		this.updateGlobalStatus();
		this.applyColumns(); // Re-fits columns AND rows to match agent count
		this.saveLayout();
	}

	override async setInput(input: ClaudeSwarmEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
	}

	// Called by VSCode before shutdown — guaranteed to run before dispose
	protected override saveState(): void {
		this.saveLayout();
		super.saveState();
	}

	private lastDimension: Dimension | undefined;

	layout(dimension: Dimension): void {
		this.lastDimension = dimension;
		if (this.root) {
			this.root.style.height = `${dimension.height}px`;
			this.root.style.width = `${dimension.width}px`;
		}
		this.applyGridHeight();
		if (!this.minimapMode) {
			this.updateGridRowHeight();
		}
		this.relayoutTerminals();
		this.positionColumnHandles();
		setTimeout(() => this.positionRowHandles(), 50);
	}

	/** Pin the grid to exactly the editor height minus whatever bars are currently visible */
	private applyGridHeight(): void {
		if (!this.grid || !this.root) {
			return;
		}
		const total = this.lastDimension?.height ?? this.root.clientHeight;
		if (total <= 0) {
			return;
		}
		// Measure the actual visible siblings above the grid (topbar, search, timeline)
		// instead of hardcoding their heights — hidden bars report offsetHeight 0
		let occupied = 0;
		for (const child of Array.from(this.root.children) as HTMLElement[]) {
			if (child === this.grid) {
				break;
			}
			occupied += child.offsetHeight;
		}
		const gridH = Math.max(0, total - occupied);
		this.grid.style.height = `${gridH}px`;
		this.grid.style.maxHeight = `${gridH}px`;
	}

	private updateGridRowHeight(): void {
		if (!this.grid || this.minimapMode) {
			return;
		}

		// If rows were manually resized, keep those sizes
		if (this.rowsManuallyResized && this.rowHeights.length > 0) {
			this.applyRowTemplate();
			this.setupRowResizeHandles();
			if (this.tiled.length) { this.applyTileLayout(); }
			return;
		}

		// Rows are pure fractions of the grid height — every agent always fits the
		// viewport, the grid never scrolls. minmax(0, 1fr) lets rows shrink below
		// their content's min-content size so xterm just renders fewer lines.
		const count = this.liveTerminals.length || 1;
		const rows = Math.ceil(count / Math.min(this.columns, Math.max(1, count)));
		this.grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
		this.grid.style.gridAutoRows = 'minmax(0, 1fr)';
		this.rowHeights = Array(rows).fill(1);
		this.setupRowResizeHandles();
		// The grid recomputed its templates (agent added/removed, columns changed) — keep the tiled view
		if (this.tiled.length) { this.applyTileLayout(); }
	}

	private applyRowTemplate(): void {
		if (!this.grid) {
			return;
		}
		const template = this.rowHeights.map(h => `minmax(0, ${h}fr)`).join(' ');
		this.grid.style.gridTemplateRows = template;
		this.grid.style.gridAutoRows = 'minmax(0, 1fr)';
	}

	private setupRowResizeHandles(): void {
		if (!this.grid) {
			return;
		}
		this.grid.querySelectorAll('.row-resize-handle').forEach(h => h.remove());

		const count = this.liveTerminals.length || 1;
		const rows = Math.ceil(count / Math.min(this.columns, Math.max(1, count)));

		for (let i = 0; i < rows - 1; i++) {
			const handle = document.createElement('div');
			handle.className = 'row-resize-handle';
			handle.style.cssText = `position:absolute;left:0;right:0;height:8px;cursor:row-resize;z-index:10`;
			handle.addEventListener('mousedown', (e) => this.onRowResizeStart(e, i));
			this.grid.appendChild(handle);
		}
		this.positionRowHandles();
	}

	private positionRowHandles(): void {
		if (!this.grid) {
			return;
		}
		const handles = this.grid.querySelectorAll('.row-resize-handle') as NodeListOf<HTMLElement>;
		if (handles.length === 0) {
			return;
		}

		// Get row positions from the first card in each row
		const count = this.liveTerminals.length;
		const rows = Math.ceil(count / Math.min(this.columns, Math.max(1, count)));
		const gridRect = this.grid.getBoundingClientRect();

		for (let r = 0; r < handles.length; r++) {
			// Find the first card in row r+1 (the row below the handle)
			const cardIdx = (r + 1) * this.columns;
			if (cardIdx < count) {
				const cardRect = this.liveTerminals[cardIdx].card.getBoundingClientRect();
				handles[r].style.top = `${cardRect.top - gridRect.top - 4}px`;
			} else if (r < rows - 1) {
				// Estimate position
				const totalH = gridRect.height - 8;
				const rowH = totalH / rows;
				handles[r].style.top = `${(r + 1) * rowH - 4}px`;
			}
		}
	}

	private onRowResizeStart(e: MouseEvent, rowIdx: number): void {
		e.preventDefault();
		const grid = this.grid!;
		const gridRect = grid.getBoundingClientRect();
		const totalHeight = gridRect.height - 8;

		// Initialize row heights from current fr values if not manually set yet
		if (!this.rowsManuallyResized) {
			const count = this.liveTerminals.length || 1;
			const rows = Math.ceil(count / Math.min(this.columns, Math.max(1, count)));
			this.rowHeights = Array(rows).fill(1);
			this.rowsManuallyResized = true;
		}

		const totalFr = this.rowHeights.reduce((a, b) => a + b, 0);
		const startY = e.clientY;
		const startTopHeight = this.rowHeights[rowIdx];
		const startBottomHeight = this.rowHeights[rowIdx + 1];
		const pixelsPerFr = totalHeight / totalFr;

		const onMouseMove = (ev: MouseEvent) => {
			const dy = ev.clientY - startY;
			const dFr = dy / pixelsPerFr;
			this.rowHeights[rowIdx] = Math.max(0.3, startTopHeight + dFr);
			this.rowHeights[rowIdx + 1] = Math.max(0.3, startBottomHeight - dFr);
			this.applyRowTemplate();
			this.positionRowHandles();
		};

		const onMouseUp = () => {
			getActiveWindow().document.removeEventListener('mousemove', onMouseMove);
			getActiveWindow().document.removeEventListener('mouseup', onMouseUp);
			this.relayoutTerminals();
			this.saveLayout();
		};

		getActiveWindow().document.addEventListener('mousemove', onMouseMove);
		getActiveWindow().document.addEventListener('mouseup', onMouseUp);
	}

	override dispose(): void {
		// Save layout BEFORE disposing terminals
		this.saveLayout();
		this.closeChatReader();

		if (this._onKeyDown) {
			getActiveWindow().document.removeEventListener('keydown', this._onKeyDown, true);
			this._onKeyDown = null;
		}
		if (this._dropOverlayObserver) {
			this._dropOverlayObserver.disconnect();
			this._dropOverlayObserver = null;
		}
		for (const lt of this.liveTerminals) {
			lt.dataListener?.dispose();
			lt.instance.dispose();
			lt.observer.disconnect();
		}
		this.liveTerminals.length = 0;
		super.dispose();
	}
}
