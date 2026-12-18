/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { env } from '../../../../base/common/process.js';

/**
 * Wire protocol shared with the native `swarm-notch` macOS app.
 * The notch app hosts a WebSocket server on 127.0.0.1:<port>; Claude Swarm
 * connects out as a client and pushes the full session list on every change.
 * Keep this schema in sync with SwarmNotch's `SwarmPayload` (Swift).
 */
export interface NotchSession {
	id: string;
	project: string;
	title: string;
	prompt: string;
	activity: string;
	status: 'active' | 'idle' | 'needs_input' | 'error' | 'working';
	agent?: string;
	model?: string;
	terminal?: string;
	elapsedMs: number;
	unread: number;
	sessionId: string;
	/** The live terminal prompt when the agent is waiting (permission / y-n / plan-mode). */
	pendingPrompt?: string;
	/** Whether this agent is running with --dangerously-skip-permissions. */
	skipPermissions?: boolean;
}

export interface NotchHost {
	memPct?: number;
	usageWindow?: string;
	usagePct?: number;
	resetIn?: string;
}

export interface NotchPayload {
	type: 'sessions';
	host: NotchHost;
	sessions: NotchSession[];
}

/** Commands sent from the notch app back to Swarm (notch → renderer → terminal).
 * `sessionId` (Claude Code session id) is the primary key used by notchi;
 * `id` (synthetic swarm card id) is kept for the legacy bridge. */
export type NotchCommand =
	| { type: 'input'; id?: string; sessionId?: string; text: string }
	| { type: 'focus'; id?: string; sessionId?: string }
	| { type: 'chat'; id?: string; sessionId?: string }
	| { type: 'skipPermissions'; id?: string; sessionId?: string; enabled: boolean }
	| { type: 'newAgent' }
	| { type: 'resume'; sessionId: string }
	| { type: 'rename'; id?: string; sessionId?: string; name: string }
	/** Start/stop streaming an agent's raw terminal output to the client. */
	| { type: 'watch'; id?: string; sessionId?: string; on: boolean }
	/** Raw keystrokes for an agent's terminal: text, "\r", "\u001b", "\u0003", "\u001b[A"… */
	| { type: 'keys'; id?: string; sessionId?: string; data: string };

export interface NotchChatMessage {
	role: 'user' | 'assistant';
	text: string;
}

/**
 * Live terminal output for a watched agent. `replace` marks the first message after `watch`, which carries the
 * scrollback so the client can draw the screen as it already is instead of waiting for the next keypress.
 */
export interface NotchTerminal {
	type: 'terminal';
	id: string;
	sessionId: string;
	text: string;
	replace?: boolean;
	/** The terminal's own size, sent with the scrollback so a client can shape its screen the same way. */
	cols?: number;
	rows?: number;
}

/** Chat transcript pushed to the notch in response to a `chat` command. */
export interface NotchChat {
	type: 'chat';
	id: string;
	messages: NotchChatMessage[];
}

const RECONNECT_MS = 3000;
const FLUSH_THROTTLE_MS = 400;

/**
 * Outbound bridge from the Swarm editor to the notch app. The renderer cannot
 * host a socket server, so we connect as a client and reconnect forever while
 * the notch app comes and goes. Publishing is coalesced: callers mark the state
 * dirty on any status/timeline change and we flush at most every 400ms.
 */
export class NotchBridge extends Disposable {

	private ws: WebSocket | undefined;
	private dirty = false;
	private flushTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	// Stable per-terminal ids so the notch app can diff cards across pushes,
	// even as the underlying array is spliced. Keyed on the LiveTerminal object.
	private readonly ids = new WeakMap<object, string>();
	private counter = 0;

	constructor(
		private readonly serialize: () => NotchPayload,
		private readonly onCommand: (cmd: NotchCommand) => void,
		private readonly port = 7843,
	) {
		super();
		this.connect();
	}

	/** Assign (or reuse) a stable id for a LiveTerminal instance. */
	idFor(obj: object): string {
		let id = this.ids.get(obj);
		if (!id) {
			id = `s${++this.counter}`;
			this.ids.set(obj, id);
		}
		return id;
	}

	/** Send an arbitrary message to the notch app now (e.g. a chat response). */
	push(message: unknown): void {
		const socket = this.ws;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			return;
		}
		try {
			socket.send(JSON.stringify(message));
		} catch {
			// socket going down; onclose will reconnect
		}
	}

	/** Note that session state changed; a throttled flush follows. */
	markDirty(): void {
		if (this.disposed) {
			return;
		}
		this.dirty = true;
		if (this.flushTimer) {
			return;
		}
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined;
			if (this.dirty) {
				this.flush();
			}
		}, FLUSH_THROTTLE_MS);
	}

	private connect(): void {
		// A dev build (scripts/code.sh) must not push its sessions over the installed IDE's in the notch
		if (this.disposed || env['VSCODE_DEV']) {
			return;
		}
		let socket: WebSocket;
		try {
			socket = new WebSocket(`ws://127.0.0.1:${this.port}`);
		} catch {
			this.scheduleReconnect();
			return;
		}
		this.ws = socket;
		socket.onopen = () => this.flush();
		socket.onmessage = (ev: MessageEvent) => {
			try {
				const cmd = JSON.parse(String(ev.data)) as NotchCommand;
				if (cmd && typeof cmd.type === 'string') {
					this.onCommand(cmd);
				}
			} catch {
				// ignore malformed commands
			}
		};
		socket.onclose = () => {
			if (this.ws === socket) {
				this.ws = undefined;
			}
			this.scheduleReconnect();
		};
		socket.onerror = () => {
			try {
				socket.close();
			} catch {
				// ignore — onclose handles reconnect
			}
		};
	}

	private scheduleReconnect(): void {
		if (this.disposed || this.reconnectTimer) {
			return;
		}
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			this.connect();
		}, RECONNECT_MS);
	}

	private flush(): void {
		this.dirty = false;
		const socket = this.ws;
		if (!socket || socket.readyState !== WebSocket.OPEN) {
			return;
		}
		try {
			socket.send(JSON.stringify(this.serialize()));
		} catch {
			// A failed send means the socket is going down; onclose will reconnect.
		}
	}

	override dispose(): void {
		this.disposed = true;
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = undefined;
		}
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
		if (this.ws) {
			try {
				this.ws.close();
			} catch {
				// ignore
			}
			this.ws = undefined;
		}
		super.dispose();
	}
}

/** The notch app's loopback server; notchi owns this port and must not be disturbed. */
export const NOTCH_PORT = 7843;
/** A second, independent consumer (the phone relay) connects here. The relay — not notchi —
 * hosts this socket; when nothing is listening the bridge just keeps retrying, same as 7843. */
export const NOTCH_RELAY_PORT = 7844;

/**
 * Fans the single Swarm session feed out to several notch-protocol consumers at once — the
 * local notch app on {@link NOTCH_PORT} and the phone relay on {@link NOTCH_RELAY_PORT}. Each
 * target is an independent {@link NotchBridge} (its own socket, reconnect and throttle), so one
 * consumer coming or going never disturbs the other. Card ids are allocated HERE, once, and
 * shared across every bridge: a `terminal`/`chat` message carries an id, and the editor maps that
 * id back to a terminal, so the two feeds must agree on it. The editor talks to this set exactly
 * as it talked to a lone bridge — `idFor`, `push`, `markDirty` — so nothing else changes.
 */
export class NotchBridgeSet extends Disposable {

	private readonly bridges: NotchBridge[] = [];
	// The one id space, shared by every bridge. Keyed on the LiveTerminal object.
	private readonly ids = new WeakMap<object, string>();
	private counter = 0;

	constructor(
		serialize: () => NotchPayload,
		onCommand: (cmd: NotchCommand) => void,
		ports: number[] = [NOTCH_PORT, NOTCH_RELAY_PORT],
	) {
		super();
		// De-dupe in case the two ports ever collapse to one, so we never open two sockets to it.
		for (const port of Array.from(new Set(ports))) {
			this.bridges.push(this._register(new NotchBridge(serialize, onCommand, port)));
		}
	}

	/** Assign (or reuse) a stable id for a LiveTerminal instance, shared across every bridge. */
	idFor(obj: object): string {
		let id = this.ids.get(obj);
		if (!id) {
			id = `s${++this.counter}`;
			this.ids.set(obj, id);
		}
		return id;
	}

	/** Send a message to every connected consumer now (e.g. a chat or terminal push). */
	push(message: unknown): void {
		for (const bridge of this.bridges) {
			bridge.push(message);
		}
	}

	/** Note that session state changed; each bridge flushes on its own throttle. */
	markDirty(): void {
		for (const bridge of this.bridges) {
			bridge.markDirty();
		}
	}
}
