/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isUUID } from '../../../../base/common/uuid.js';

/**
 * The agent engines Swarm can run and everything that differs
 * between them: how each is launched and resumed, which models it offers, how its sessions are
 * stored on disk, and how a conversation from one is handed to the other.
 *
 * Kept free of workbench services so it can be read (and changed) on its own.
 */

export type AgentEngine = 'claude' | 'codex' | 'melo7y' | 'rovo';

/**
 * Melo7y runs a local model on the host and asks before every command. It keeps its own state,
 * deliberately separate from the user's real ~/.claude.
 *
 * There was once a second, containerised variant ('melo7y-box') that ran the model sealed inside
 * a Colima VM with no access to the Mac's files or keys. The VM cost several GB for a sandbox that
 * went unused, so it was retired on 2026-10-24 — only the plain host engine remains.
 */
export const MELO7Y_ENGINES: readonly AgentEngine[] = ['melo7y'];
export const isMelo7y = (engine: AgentEngine | undefined): boolean => engine === 'melo7y';

/**
 * Where an engine keeps its conversations, and in what shape.
 *
 * Melo7y stopped being Claude Code on 2026-10-06 and became its own program, so its chats are no
 * longer Claude JSONL: each one is a small session JSON plus an append-only event log. That turns
 * out to suit Swarm better — the session file already holds the id, title, cwd and timestamps, so
 * listing history needs no partial reads and no guessing at a title.
 */
export type SessionFormat = 'claude-projects' | 'melo7y';

export interface SessionStore {
	readonly format: SessionFormat;
	/** Path segments under $HOME. For melo7y this holds sessions/ and transcripts/. */
	readonly base: readonly string[];
	/**
	 * Where this engine actually works, when the recorded cwd is not a path on this Mac. Unused
	 * since the containerised box (which recorded /work) was retired, but kept because a reader may
	 * still meet an old box session saved to a favourite before the engine went away.
	 */
	readonly cwdIsReally?: { readonly recorded: string; readonly path: readonly string[] };
}

export function sessionStore(engine: AgentEngine | undefined): SessionStore | undefined {
	switch (engine) {
		case 'melo7y':
			return { format: 'melo7y', base: ['.local', 'share', 'melo7y', 'agent'] };
		case 'rovo':
		case 'codex':
			return undefined; // Rovo snapshots and Codex rollouts are read separately
		default:
			return { format: 'claude-projects', base: ['.claude', 'projects'] };
	}
}

/** Engines whose conversations Swarm reads from disk, in whatever shape. */
export const STORED_ENGINES: readonly AgentEngine[] = ['claude', 'melo7y'];

/** One conversation as a Melo7y session file records it. */
export interface Melo7ySession {
	readonly id: string;
	readonly title: string;
	readonly cwd: string;
	readonly updatedAt: number;
}

/**
 * Read a Melo7y session file. Anything without an `id` is not one of ours — the folder has held
 * leftovers from the Claude Code era — and is skipped rather than guessed at.
 */
export function parseMelo7ySession(text: string, fallbackMtime: number): Melo7ySession | undefined {
	let d: any;
	try { d = JSON.parse(text); } catch { return undefined; }
	if (!d || typeof d.id !== 'string' || !d.id) { return undefined; }
	// `updated` is ISO with an offset and survives a file being copied between machines, which
	// mtime does not — these sync to the MacBook. Sessions written before it existed have none.
	const updated = typeof d.updated === 'string' ? Date.parse(d.updated) : NaN;
	return {
		id: d.id,
		title: typeof d.title === 'string' && d.title.trim() ? d.title.trim() : 'Chat',
		cwd: typeof d.cwd === 'string' ? d.cwd : '',
		updatedAt: Number.isFinite(updated) ? updated : fallbackMtime,
	};
}

/**
 * Melo7y's transcript is one typed event per line. Only what a person said or was told becomes a
 * message; tool calls and their output are the agent working, and thinking is not for reading
 * back.
 */
export function readMelo7yMessages(transcript: string): ChatMessage[] {
	const out: ChatMessage[] = [];
	for (const line of transcript.split('\n')) {
		if (!line.trim()) { continue; }
		let e: any;
		try { e = JSON.parse(line); } catch { continue; }
		const text = typeof e?.text === 'string' ? e.text.trim() : '';
		if (!text) { continue; }
		if (e.type === 'user') { out.push({ role: 'user', text }); }
		else if (e.type === 'assistant') { out.push({ role: 'assistant', text }); }
	}
	return out;
}


/** How to start an agent, beyond the Claude Code arguments Swarm already passes around. */
export interface AgentLaunch {
	engine?: AgentEngine;
	/** A model id the engine's CLI accepts (`--model` / `-m`). Unset = the CLI's default. */
	model?: string;
	/** A first message to send when the agent starts — used to hand a conversation over. */
	prompt?: string;
}

export interface ModelOption {
	readonly id: string;
	readonly label: string;
}

/** Aliases Claude Code resolves to its latest model of each family. */
export const CLAUDE_MODELS: readonly ModelOption[] = [
	{ id: 'fable', label: 'Fable 5.1' },
	{ id: 'opus', label: 'Opus 5' },
	{ id: 'sonnet', label: 'Sonnet 5' },
	{ id: 'haiku', label: 'Haiku 4.5' },
];

/** The models Codex 0.154 lists (`codex debug models`, visibility "list"). */
export const CODEX_MODELS: readonly ModelOption[] = [
	{ id: 'gpt-6-astra', label: 'GPT-6-Astra' },
	{ id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
	{ id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' },
	{ id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
	{ id: 'gpt-5.5', label: 'GPT-5.5' },
	{ id: 'gpt-5.2', label: 'GPT-5.2' },
];

export function engineLabel(engine: AgentEngine): string {
	switch (engine) {
		case 'codex': return 'Codex';
		case 'rovo': return 'Rovo CLI';
		case 'melo7y': return 'Melo7y';
		default: return 'Claude';
	}
}

export function modelsFor(engine: AgentEngine): readonly ModelOption[] {
	// Let Rovo use its configured model. Its available models are listed in-session with /models.
	if (engine === 'rovo' || isMelo7y(engine)) { return []; }
	return engine === 'codex' ? CODEX_MODELS : CLAUDE_MODELS;
}

/**
 * How to start a Melo7y agent.
 *
 * The wrappers pass everything after their own flags straight to `claude`, so `--resume <id>`
 * works as it does anywhere else. Nothing else is added: the wrapper already sets --bare, a short
 * system prompt and a narrow tool list, and Swarm's usual prompt would cost this small model
 * about ninety seconds a message.
 *
 * The agent asks before every command, which is how it is meant to run — so no launcher entry
 * starts it any other way. But the ⚡ button on a card still works: that is a deliberate per-agent
 * choice made after looking at what the agent is doing, which is a different thing from a default,
 * and it is the user's to make.
 */
export function melo7yArgs(_engine: AgentEngine, claudeStyleArgs: readonly string[], autoAccept: boolean): { executable: string; args: string[]; env: string[] } {
	const resumeAt = claudeStyleArgs.indexOf('--resume');
	const args = resumeAt >= 0 && claudeStyleArgs[resumeAt + 1] ? ['--resume', claudeStyleArgs[resumeAt + 1]] : [];
	// Melo7y has no bypass flag: it asks unless MELO7Y_AUTO=1 is in its environment, and refuses
	// outright without a keyboard.
	const env = autoAccept ? ['MELO7Y_AUTO=1'] : [];
	return { executable: 'melo7y-agent', args, env };
}

export function modelLabel(engine: AgentEngine, model: string | undefined): string | undefined {
	if (!model) {
		return undefined;
	}
	return modelsFor(engine).find(m => m.id === model)?.label ?? model;
}

/**
 * Codex command-line arguments for an agent.
 *
 * Swarm's restart paths speak Claude Code (`--resume <id>`, `--dangerously-skip-permissions`),
 * so they are translated here rather than taught to every caller: resuming is the `resume`
 * subcommand, and "skip permissions" is Codex's full-access flag.
 */
export function codexArgs(claudeStyleArgs: readonly string[], autoAccept: boolean, model: string | undefined, prompt: string | undefined): string[] {
	const resumeIdx = claudeStyleArgs.indexOf('--resume');
	const resumeId = resumeIdx >= 0 ? claudeStyleArgs[resumeIdx + 1] : undefined;
	const options: string[] = [];
	if (autoAccept || claudeStyleArgs.includes('--dangerously-skip-permissions')) {
		options.push('--dangerously-bypass-approvals-and-sandbox');
	}
	if (model) {
		options.push('-m', model);
	}
	if (resumeId) {
		return ['resume', ...options, resumeId, ...(prompt ? [prompt] : [])];
	}
	return [...options, ...(prompt ? [prompt] : [])];
}

/**
 * Launch the interactive CLI with its own permissions. A bare --restore would reopen the
 * most recent conversation, which could belong to a different tile.
 */
export function rovoArgs(claudeStyleArgs: readonly string[]): string[] | undefined {
	const index = claudeStyleArgs.indexOf('--resume');
	if (index === -1) { return ['run']; }
	const id = claudeStyleArgs[index + 1];
	return id && isUUID(id) ? ['run', '--restore', id] : undefined;
}

/** Claude Code command-line arguments with a model and a first message added. */
export function claudeArgs(claudeStyleArgs: readonly string[], autoAccept: boolean, model: string | undefined, prompt: string | undefined): string[] {
	const args = [...claudeStyleArgs];
	if (autoAccept && !args.includes('--dangerously-skip-permissions')) {
		args.push('--dangerously-skip-permissions');
	}
	if (model) {
		args.push('--model', model);
	}
	if (prompt) {
		args.push(prompt);
	}
	return args;
}

export interface CodexSessionMeta {
	readonly id: string;
	readonly cwd: string;
	/** False for sessions an SDK or `codex exec` ran on its own — nobody chatted in those. */
	readonly interactive: boolean;
}

/**
 * Read the `session_meta` line at the top of a Codex rollout file.
 *
 * Only the first couple of KB are needed: the fields come before `base_instructions`, which is
 * long. Regex rather than JSON.parse, because a head that short cuts that line mid-string.
 */
export function parseCodexSessionMeta(head: string): CodexSessionMeta | undefined {
	if (!head.includes('"session_meta"')) {
		return undefined;
	}
	const id = /"id":"([0-9a-f-]{36})"/.exec(head)?.[1];
	const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1];
	if (!id || cwd === undefined) {
		return undefined;
	}
	const originator = /"originator":"([^"]*)"/.exec(head)?.[1] ?? '';
	const source = /"source":"([^"]*)"/.exec(head)?.[1] ?? '';
	const interactive = source !== 'exec' && !originator.includes('sdk');
	return { id, cwd: cwd.replace(/\\(.)/g, '$1'), interactive };
}

interface ChatMessage {
	readonly role: 'user' | 'assistant';
	readonly text: string;
}

/** Text the CLIs inject into a conversation that nobody actually typed. */
function isInjected(text: string): boolean {
	const t = text.trimStart();
	return t.startsWith('<') || t.startsWith('# AGENTS.md') || t.startsWith('Caveat:');
}

/** An interactive question the agent asked (AskUserQuestion), rendered for the reader. */
function formatInteractiveQuestion(input: any): string {
	const questions = Array.isArray(input?.questions) ? input.questions : [];
	const blocks = questions.map((q: any) => {
		const head = typeof q?.question === 'string' ? q.question.trim() : '';
		const opts = (Array.isArray(q?.options) ? q.options : [])
			.map((o: any) => {
				if (typeof o?.label !== 'string') { return ''; }
				// Keep the description too — it's the subtext under each option that explains the choice.
				const desc = typeof o?.description === 'string' && o.description.trim() ? `\n      ${o.description.trim()}` : '';
				return `  • ${o.label}${desc}`;
			})
			.filter(Boolean)
			.join('\n');
		return head ? `❓ ${head}${opts ? '\n' + opts : ''}` : '';
	}).filter((b: string) => b);
	return blocks.join('\n\n');
}

/** The answer that came back for an AskUserQuestion, pulled out of the tool_result string. */
function formatInteractiveAnswer(content: any): string {
	let s = '';
	if (typeof content === 'string') {
		s = content;
	} else if (Array.isArray(content)) {
		s = content.filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text as string).join('\n');
	}
	s = s.trim();
	if (!s.startsWith('Your questions have been answered')) {
		return ''; // an ordinary tool result (shell output etc.) — not an interactive answer
	}
	const answers = [...s.matchAll(/"[^"]*"\s*=\s*"([^"]*)"/g)].map(m => m[1].trim()).filter(Boolean);
	if (answers.length) {
		return answers.map(a => `✅ ${a}`).join('\n');
	}
	// Fallback: strip the boilerplate around a free-text answer.
	return s.replace(/^Your questions have been answered:\s*/, '').replace(/\s*You can now continue.*$/, '').trim();
}

/**
 * A Rovo session is one JSON snapshot, rewritten on each turn. Injected context has the same
 * user-prompt part kind as typed messages. Only show prompts also recorded as user input.
 */
export function parseRovoSession(text: string, expectedId?: string): { id: string; cwd: string; messages: ChatMessage[] } | undefined {
	let session;
	try { session = JSON.parse(text); } catch { return undefined; }
	if (typeof session?.id !== 'string' || !isUUID(session.id) || (expectedId && expectedId !== session.id)
		|| session.is_subagent || typeof session.workspace_path !== 'string' || !session.workspace_path.startsWith('/')
		|| !Array.isArray(session.prompts) || !Array.isArray(session.message_history)) {
		return undefined;
	}
	const prompts = new Set(session.prompts);
	const messages: ChatMessage[] = [];
	for (const entry of session.message_history) {
		if (!Array.isArray(entry?.parts)) { continue; }
		for (const part of entry.parts) {
			if (typeof part?.content !== 'string' || !part.content.trim()) { continue; }
			if (entry.kind === 'request' && part.part_kind === 'user-prompt' && prompts.has(part.content)) {
				messages.push({ role: 'user', text: part.content.trim() });
			} else if (entry.kind === 'response' && part.part_kind === 'text') {
				messages.push({ role: 'assistant', text: part.content.trim() });
			}
		}
	}
	return { id: session.id, cwd: session.workspace_path, messages };
}

/** The user and assistant messages in a slice of a transcript, oldest first; with `interactive`, also the AskUserQuestion prompts and their answers. */
export function readMessages(engine: AgentEngine, transcript: string, opts?: { interactive?: boolean; sessionId?: string }): ChatMessage[] {
	if (engine === 'rovo') { return parseRovoSession(transcript, opts?.sessionId)?.messages ?? []; }
	const out: ChatMessage[] = [];
	const interactive = opts?.interactive === true;
	const push = (role: 'user' | 'assistant', raw: string): void => {
		const text = raw.trim();
		if (text && !isInjected(text)) {
			out.push({ role, text });
		}
	};
	for (const line of transcript.split('\n')) {
		if (!line.trim()) {
			continue;
		}
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // a line cut by the read window
		}
		if (engine === 'codex') {
			const payload = entry?.type === 'response_item' ? entry.payload : undefined;
			if (payload?.type !== 'message') {
				continue;
			}
			const role = payload.role;
			if (role !== 'user' && role !== 'assistant') {
				continue;
			}
			push(role, (Array.isArray(payload.content) ? payload.content : [])
				.filter((c: any) => typeof c?.text === 'string')
				.map((c: any) => c.text as string)
				.join('\n'));
			continue;
		}
		if (entry?.type !== 'user' && entry?.type !== 'assistant') {
			continue;
		}
		if (entry.isMeta) {
			continue;
		}
		const role = entry.type as 'user' | 'assistant';
		const content = entry.message?.content;
		if (typeof content === 'string') {
			push(role, content);
			continue;
		}
		const blocks = Array.isArray(content) ? content : [];
		push(role, blocks.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text as string).join('\n'));
		if (!interactive) {
			continue;
		}
		// Interactive questions the agent asked, and the answers that came back, live in tool blocks
		// that the text filter above drops. Surface them so the reader shows the whole exchange.
		for (const c of blocks) {
			if (c?.type === 'tool_use' && c?.name === 'AskUserQuestion') {
				const q = formatInteractiveQuestion(c.input);
				if (q) {
					out.push({ role: 'assistant', text: q });
				}
			} else if (c?.type === 'tool_result') {
				const a = formatInteractiveAnswer(c.content);
				if (a) {
					out.push({ role: 'user', text: a });
				}
			}
		}
	}
	return out;
}

/** A title for a Codex session: its first real user message. */
export function codexSessionTitle(transcript: string): string {
	const first = readMessages('codex', transcript).find(m => m.role === 'user');
	return first ? first.text.replace(/\s+/g, ' ').substring(0, 80) : '';
}

/**
 * The exchanges worth recapping: the last few things he said, each with the reply that closed it.
 * An agent narrates between tool calls ("checking X…", "now Y…"), so a plain tail of the transcript
 * is mostly that narration and none of his messages. Keep only the last assistant message of each
 * run — the one that answered — and stop after three of his messages.
 */
function recapMessages(messages: readonly ChatMessage[]): ChatMessage[] {
	const picked: ChatMessage[] = [];
	let users = 0;
	for (let i = messages.length - 1; i >= 0 && picked.length < 8; i--) {
		const message = messages[i];
		if (message.role === 'assistant' && picked[0]?.role === 'assistant') {
			continue; // an earlier step of the same reply
		}
		picked.unshift(message);
		if (message.role === 'user' && ++users >= 3) {
			break;
		}
	}
	return picked;
}

/**
 * Handing a conversation to Melo7y.
 *
 * The big inline recap that Claude and Codex get would choke the small local model, and a
 * multi-line paste into its terminal arrives mangled. So the recap is WRITTEN TO A FILE and Melo7y
 * is seeded with a single tidy line telling it to read that file — its own tools then pull in as
 * much of the full transcript as it wants. `melo7yRecapDoc` builds the file's contents (a few
 * hundred words: where the work stands, the recent exchanges, and the paths that matter);
 * `melo7yHandoffSeed` is the one line it is started with.
 */
export function melo7yRecapDoc(from: AgentEngine, transcriptPath: string, cwd: string | undefined, transcript: string): string {
	const recent = recapMessages(isMelo7y(from) ? readMelo7yMessages(transcript) : readMessages(from, transcript));
	const lines: string[] = [];
	for (const message of recent) {
		const text = message.text.length > 900 ? `${message.text.substring(0, 900)}…` : message.text;
		lines.push(`**${message.role === 'user' ? 'Me' : engineLabel(from)}:** ${text}`, '');
	}
	return [
		`# Handing over a conversation from ${engineLabel(from)}`,
		'',
		cwd ? `The work is in \`${cwd}\`.` : 'No working directory was recorded for this conversation.',
		'',
		`The full transcript is \`${transcriptPath}\` (JSONL, one entry per line). Read it with your own`,
		'tools for anything earlier than the recap below — it holds the whole history.',
		'',
		'## The most recent exchanges',
		'',
		lines.length ? lines.join('\n') : '_The conversation has no messages to recap yet._',
		'## What to do',
		'',
		'Read enough to understand where the work stands, then tell me in two lines where it is and',
		'what is still open, and wait for my next message.',
		'',
	].join('\n');
}

/** The single line Melo7y is started with: read the recap file and pick the conversation up. */
export function melo7yHandoffSeed(recapPath: string): string {
	return `Read the file ${recapPath} — it recaps a conversation I'm moving to you and points to the full transcript. Follow what it says: tell me in two lines where things stand, then wait for my next message.`;
}

export function handoffPrompt(from: AgentEngine, transcriptPath: string, cwd: string | undefined, transcript: string): string {
	const recent = recapMessages(isMelo7y(from) ? readMelo7yMessages(transcript) : readMessages(from, transcript));
	const budget = 6000;
	const lines: string[] = [];
	let used = 0;
	for (const message of recent.reverse()) {
		const text = message.text.length > 700 ? `${message.text.substring(0, 700)}…` : message.text;
		const line = `[${message.role === 'user' ? 'me' : engineLabel(from)}] ${text}`;
		if (used + line.length > budget) {
			break;
		}
		lines.unshift(line);
		used += line.length;
	}
	const where = cwd ? ` in ${cwd}` : '';
	return [
		`I'm continuing a conversation I had with ${engineLabel(from)}${where}.`,
		`The full transcript is ${transcriptPath} (JSONL, one entry per line) — read it for anything earlier than the recap below.`,
		'',
		lines.length ? 'The most recent exchanges:' : 'The transcript has no messages to recap yet.',
		'',
		...lines,
		'',
		'Read enough of the transcript to understand where the work stands, tell me in two lines, then wait for my next message.',
	].join('\n');
}

export interface MenuItem {
	readonly label?: string;
	readonly hint?: string;
	readonly checked?: boolean;
	/** A non-clickable section title. */
	readonly heading?: boolean;
	readonly separator?: boolean;
	readonly run?: () => void;
}

export interface MenuPalette {
	readonly background: string;
	readonly border: string;
	readonly text: string;
	readonly muted: string;
	readonly hover: string;
	readonly accent: string;
	readonly font: string;
}

/** A small right-click menu at the pointer. Closes on pick, Escape, or a click elsewhere. */
export function showContextMenu(doc: Document, x: number, y: number, items: readonly MenuItem[], palette: MenuPalette): void {
	doc.getElementById('claude-swarm-context-menu')?.remove();
	const menu = doc.createElement('div');
	menu.id = 'claude-swarm-context-menu';
	menu.style.cssText = `position:fixed;z-index:100002;min-width:230px;max-height:80vh;overflow-y:auto;padding:4px 0;background:${palette.background};border:1px solid ${palette.border};border-radius:5px;box-shadow:0 6px 20px rgba(0,0,0,0.45);font-family:${palette.font}`;

	const close = () => {
		menu.remove();
		doc.removeEventListener('mousedown', onOutside, true);
		doc.removeEventListener('keydown', onKey, true);
	};
	const onOutside = (e: MouseEvent) => {
		if (!menu.contains(e.target as Node)) {
			close();
		}
	};
	const onKey = (e: KeyboardEvent) => {
		if (e.key === 'Escape') {
			e.stopPropagation();
			close();
		}
	};

	for (const item of items) {
		if (item.separator) {
			const sep = doc.createElement('div');
			sep.style.cssText = `height:1px;margin:4px 0;background:${palette.border}`;
			menu.appendChild(sep);
			continue;
		}
		const row = doc.createElement('div');
		if (item.heading) {
			row.textContent = item.label ?? '';
			row.style.cssText = `padding:6px 12px 2px;font-size:10px;letter-spacing:0.4px;text-transform:uppercase;color:${palette.muted}`;
			menu.appendChild(row);
			continue;
		}
		row.style.cssText = `display:flex;align-items:center;gap:8px;padding:5px 12px;font-size:12px;color:${palette.text};cursor:pointer;white-space:nowrap`;
		const check = doc.createElement('span');
		check.textContent = item.checked ? '●' : '';
		check.style.cssText = `width:10px;font-size:8px;color:${palette.accent};flex-shrink:0`;
		const label = doc.createElement('span');
		label.textContent = item.label ?? '';
		row.appendChild(check);
		row.appendChild(label);
		if (item.hint) {
			const hint = doc.createElement('span');
			hint.textContent = item.hint;
			hint.style.cssText = `margin-left:auto;padding-left:18px;font-size:10px;color:${palette.muted}`;
			row.appendChild(hint);
		}
		row.addEventListener('mouseenter', () => { row.style.background = palette.hover; });
		row.addEventListener('mouseleave', () => { row.style.background = ''; });
		row.addEventListener('click', (e) => {
			e.stopPropagation();
			close();
			item.run?.();
		});
		menu.appendChild(row);
	}

	doc.body.appendChild(menu);
	// Keep it on screen
	const width = menu.offsetWidth;
	const height = menu.offsetHeight;
	const view = doc.defaultView;
	const maxX = (view?.innerWidth ?? x + width) - width - 8;
	const maxY = (view?.innerHeight ?? y + height) - height - 8;
	menu.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
	menu.style.top = `${Math.max(8, Math.min(y, maxY))}px`;

	setTimeout(() => {
		doc.addEventListener('mousedown', onOutside, true);
		doc.addEventListener('keydown', onKey, true);
	}, 0);
}
