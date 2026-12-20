/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { engineLabel, modelsFor, parseRovoSession, readMessages, rovoArgs, sessionStore } from '../../browser/claudeSwarmEngines.js';

suite('Claude Swarm - Rovo CLI', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const id = '12345678-1234-4321-8765-000000000001';
	const cwd = '/tmp/sample project';
	const snapshot = {
		id, workspace_path: cwd, prompts: ['First?', 'Second?'],
		message_history: [
			{ kind: 'request', parts: [
				{ part_kind: 'system-prompt', content: 'System' },
				{ part_kind: 'user-prompt', content: 'Workspace context' },
				{ part_kind: 'user-prompt', content: 'First?' },
				{ part_kind: 'user-prompt', content: 'Extra context' },
			] },
			{ kind: 'response', parts: [
				{ part_kind: 'thinking', content: 'Private' },
				{ part_kind: 'text', content: 'One.' },
			] },
			{ kind: 'request', parts: [
				{ part_kind: 'tool-return', content: 'Output' },
				{ part_kind: 'user-prompt', content: 'Second?' },
			] },
			{ kind: 'response', parts: [{ part_kind: 'text', content: 'Two.' }] },
		],
	};

	test('starts with CLI defaults and restores only an explicit UUID', () => {
		assert.deepStrictEqual([
			engineLabel('rovo'), modelsFor('rovo'), sessionStore('rovo'),
			rovoArgs([]), rovoArgs(['--dangerously-skip-permissions', '--resume', id]),
			rovoArgs(['--resume']), rovoArgs(['--resume', '--help']), rovoArgs(['--resume', '../other']),
		], ['Rovo CLI', [], undefined, ['run'], ['run', '--restore', id], undefined, undefined, undefined]);
	});

	test('keeps typed prompts and replies in order without exposing injected context', () => {
		const raw = JSON.stringify(snapshot, null, 2);
		const messages = [
			{ role: 'user', text: 'First?' }, { role: 'assistant', text: 'One.' },
			{ role: 'user', text: 'Second?' }, { role: 'assistant', text: 'Two.' },
		];
		assert.deepStrictEqual(parseRovoSession(raw, id), { id, cwd, messages });
		assert.deepStrictEqual(readMessages('rovo', raw), messages);
	});

	test('rejects mismatched, partial, malformed and subagent snapshots', () => {
		assert.deepStrictEqual(readMessages('rovo', JSON.stringify(snapshot), { sessionId: id.slice(0, -1) + '2' }), []);
		for (const override of [{ is_subagent: true }, { id: '../other' }, { workspace_path: null }, { prompts: null }, { message_history: {} }]) {
			assert.strictEqual(parseRovoSession(JSON.stringify({ ...snapshot, ...override })), undefined);
		}
		assert.strictEqual(parseRovoSession('{"id":'), undefined);
	});
});
