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
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ClaudeSwarmEditorInput } from './claudeSwarmEditorInput.js';

export class ClaudeSwarmLauncherPane extends ViewPane {

	private bodyContainer: HTMLElement | undefined;
	private hasOpened = false;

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
		@IEditorService private readonly editorService: IEditorService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.bodyContainer = container;
		container.style.background = '#0A0A0A';
		container.style.color = '#FAFAFA';
		container.style.fontFamily = 'JetBrains Mono,Consolas,monospace';
		container.style.display = 'flex';
		container.style.flexDirection = 'column';
		container.style.alignItems = 'center';
		container.style.justifyContent = 'center';
		container.style.gap = '16px';
		container.style.padding = '20px';
		container.style.cursor = 'pointer';

		const icon = document.createElement('span');
		icon.textContent = '>';
		icon.style.cssText = 'color:#10B981;font-weight:700;font-size:48px';
		container.appendChild(icon);

		const title = document.createElement('span');
		title.textContent = 'claude_swarm';
		title.style.cssText = 'font-weight:700;font-size:16px';
		container.appendChild(title);

		const subtitle = document.createElement('span');
		subtitle.textContent = 'click to open dashboard';
		subtitle.style.cssText = 'font-size:11px;color:#6B7280';
		container.appendChild(subtitle);

		container.addEventListener('click', () => {
			this.openDashboard();
		});
	}

	override setExpanded(expanded: boolean): boolean {
		const result = super.setExpanded(expanded);
		if (expanded && !this.hasOpened) {
			this.hasOpened = true;
			this.openDashboard();
		}
		return result;
	}

	private openDashboard(): void {
		this.editorService.openEditor(new ClaudeSwarmEditorInput());
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		if (this.bodyContainer) {
			this.bodyContainer.style.height = `${height}px`;
			this.bodyContainer.style.width = `${width}px`;
		}
	}
}
