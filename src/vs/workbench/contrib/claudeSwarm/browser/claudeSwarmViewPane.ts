/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';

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

export class ClaudeSwarmViewPane extends ViewPane {

	private bodyContainer: HTMLElement | undefined;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		this.bodyContainer = container;
		container.style.background = '#0A0A0A';
		container.style.color = '#FAFAFA';
		container.style.fontFamily = 'JetBrains Mono,Consolas,monospace';
		container.style.overflow = 'auto';

		// Header
		const header = mkDiv('display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid #2a2a2a;flex-shrink:0',
			mkSpan('>', 'color:#10B981;font-weight:700;font-size:18px'),
			mkSpan('claude_swarm', 'font-weight:700;font-size:14px'),
			mkSpan('[ready]', 'color:#10B981;font-size:11px'),
		);
		container.appendChild(header);

		// Agent list
		const list = document.createElement('div');
		list.style.cssText = 'padding:8px;display:flex;flex-direction:column;gap:6px';
		container.appendChild(list);

		const agents = [
			{ name: 'agent_01/frontend', status: 'active', model: 'opus', line: '$ reviewing components...' },
			{ name: 'agent_02/api_review', status: 'active', model: 'sonnet', line: '$ scanning routes...' },
			{ name: 'agent_03/db_migrate', status: 'active', model: 'opus', line: '$ generating migration...' },
			{ name: 'agent_04/deploy', status: 'error', model: 'sonnet', line: '[!] build failed' },
			{ name: 'agent_05/test_runner', status: 'active', model: 'haiku', line: '$ running tests...' },
			{ name: 'agent_06/docs', status: 'idle', model: 'haiku', line: '$ waiting for task...' },
		];

		for (const agent of agents) {
			const statusColor = agent.status === 'active' ? '#10B981' : agent.status === 'error' ? '#EF4444' : '#4B5563';
			const borderColor = agent.status === 'error' ? '#3B1111' : '#2a2a2a';
			const lineColor = agent.status === 'error' ? '#EF4444' : agent.status === 'idle' ? '#4B5563' : '#10B981';

			const dot = mkSpan('', `width:6px;height:6px;border-radius:50%;background:${statusColor};display:inline-block;flex-shrink:0`);
			const name = mkSpan(agent.name, 'font-size:11px;font-weight:500');
			const model = mkSpan(`[${agent.status === 'error' ? 'error' : agent.model}]`, `font-size:10px;color:#4B5563;margin-left:auto`);
			const cardHeader = mkDiv(`display:flex;align-items:center;gap:6px;padding:6px 8px;background:${agent.status === 'error' ? '#1A0A0A' : '#0F0F0F'}`, dot, name, model);

			const lineEl = mkSpan(agent.line, `font-size:11px;color:${lineColor};padding:6px 8px`);

			const card = mkDiv(`border:1px solid ${borderColor};display:flex;flex-direction:column;cursor:pointer;transition:border-color 0.15s`, cardHeader, lineEl);
			card.addEventListener('mouseenter', () => { card.style.borderColor = '#4B5563'; });
			card.addEventListener('mouseleave', () => { card.style.borderColor = borderColor; });

			list.appendChild(card);
		}
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this.bodyContainer) {
			this.bodyContainer.style.height = `${height}px`;
			this.bodyContainer.style.width = `${width}px`;
		}
	}
}
