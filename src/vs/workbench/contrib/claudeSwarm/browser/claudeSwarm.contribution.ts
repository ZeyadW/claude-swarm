/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../../../nls.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { ClaudeSwarmEditor } from './claudeSwarmEditor.js';
import { ClaudeSwarmEditorInput } from './claudeSwarmEditorInput.js';
import { Action2, registerAction2, MenuId } from '../../../../platform/actions/common/actions.js';
import { ServicesAccessor, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ClaudeSwarmAutoUpdateContribution } from './claudeSwarmAutoUpdate.js';
import { ClaudeSwarmDefaultAppOpenerContribution } from './claudeSwarmDefaultAppOpener.js';

// Settings shown under Claude Swarm in the Settings UI.
Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'claudeSwarm',
	title: localize('claudeSwarm.title', 'Claude Swarm'),
	type: 'object',
	properties: {
		'claudeSwarm.update.mode': {
			type: 'string',
			enum: ['automatic', 'manual'],
			enumDescriptions: [
				localize('claudeSwarm.update.mode.automatic', 'Download and install a new version in the background as soon as one is found, then offer to restart.'),
				localize('claudeSwarm.update.mode.manual', 'Only show that an update is available; nothing is downloaded until you click Install.'),
			],
			default: 'manual',
			description: localize('claudeSwarm.update.mode.description', 'How Claude Swarm applies a new version. "manual" never downloads on its own — you click to install.'),
		},
	},
});

// Register editor pane (full-screen tab)
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(
		ClaudeSwarmEditor,
		ClaudeSwarmEditor.ID,
		localize('claudeSwarm', "Claude Swarm")
	),
	[new SyncDescriptor(ClaudeSwarmEditorInput)]
);

// Serializer so the tab survives reload
class ClaudeSwarmInputSerializer implements IEditorSerializer {
	canSerialize(): boolean { return true; }
	serialize(): string { return '{}'; }
	deserialize(_instantiationService: IInstantiationService): ClaudeSwarmEditorInput {
		return new ClaudeSwarmEditorInput();
	}
}
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(ClaudeSwarmEditorInput.ID, ClaudeSwarmInputSerializer);

// Command: open dashboard (Cmd+Shift+S or command palette)
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'claudeSwarm.openDashboard',
			title: localize2('openClaudeSwarm', 'Open Claude Swarm Dashboard'),
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyS,
				weight: KeybindingWeight.WorkbenchContrib,
			},
		});
	}
	override run(accessor: ServicesAccessor): void {
		const editorService = accessor.get(IEditorService);
		editorService.openEditor(new ClaudeSwarmEditorInput(), { pinned: true, sticky: true, index: 0 });
	}
});

// Command: check for updates / install update (triggered from status bar, command palette, or app menu)
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'claudeSwarm.installUpdate',
			title: localize2('installUpdate', 'Check for Updates...'),
			f1: true,
			menu: {
				id: MenuId.MenubarPreferencesMenu,
				group: '9_update',
				order: 1,
			},
		});
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const notificationService = accessor.get(INotificationService);
		const instance = ClaudeSwarmAutoUpdateContribution.instance;
		if (instance) {
			notificationService.info('Checking for updates...');
			await instance.checkForUpdates();
			if (!instance.hasUpdate()) {
				notificationService.info('You are on the latest version.');
			}
		} else {
			notificationService.info('Update checker not ready yet. Try again in a moment.');
		}
	}
});

// Command: download & install the pending update now (status bar click in manual mode).
registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'claudeSwarm.installUpdateNow', title: localize2('installUpdateNow', 'Install Claude Swarm Update'), f1: false });
	}
	override async run(): Promise<void> {
		await ClaudeSwarmAutoUpdateContribution.instance?.installUpdate();
	}
});

// Command: restart onto an update that is already staged in /Applications.
registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'claudeSwarm.restartForUpdate', title: localize2('restartForUpdate', 'Restart to Apply Claude Swarm Update'), f1: false });
	}
	override run(): void {
		ClaudeSwarmAutoUpdateContribution.instance?.restartForUpdate();
	}
});

// Auto-open Claude Swarm dashboard on startup + hide auxiliary bar (chat)
class ClaudeSwarmStartupContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.claudeSwarmStartup';

	constructor(
		@IEditorService private readonly editorService: IEditorService,
		@ILifecycleService private readonly lifecycleService: ILifecycleService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
	) {
		super();
		this.openOnStartup();
	}

	private async openOnStartup(): Promise<void> {
		await this.lifecycleService.when(LifecyclePhase.Restored);

		// Never let VS Code revive terminals on restart. Swarm restores agents itself; terminals revived
		// from an older run (created before they were marked transient) would otherwise come back as a
		// second, hidden copy of every agent's session — and be persisted again on quit, forever.
		for (const [key, value] of [['terminal.integrated.enablePersistentSessions', false], ['terminal.integrated.persistentSessionReviveProcess', 'never']] as const) {
			if (this.configurationService.getValue(key) !== value) {
				this.configurationService.updateValue(key, value);
			}
		}

		// Set activity bar to top (like Cursor)
		const currentLocation = this.configurationService.getValue('workbench.activityBar.location');
		if (currentLocation !== 'top') {
			this.configurationService.updateValue('workbench.activityBar.location', 'top');
		}

		// Center activity bar icons in sidebar header (like Cursor)
		// Icons are in .part.sidebar .header-or-footer .composite-bar-container
		setTimeout(() => {
			const headers = document.querySelectorAll('.pane-composite-part .header-or-footer .composite-bar-container') as NodeListOf<HTMLElement>;
			headers.forEach(el => {
				el.style.setProperty('justify-content', 'center', 'important');
			});
			// Also center the header-or-footer itself
			const headerFooters = document.querySelectorAll('.pane-composite-part > .header-or-footer') as NodeListOf<HTMLElement>;
			headerFooters.forEach(el => {
				el.style.setProperty('justify-content', 'center', 'important');
			});
			// Make icons bigger
			const icons = document.querySelectorAll('.pane-composite-part > .header-or-footer .action-item .codicon') as NodeListOf<HTMLElement>;
			icons.forEach(el => {
				el.style.setProperty('font-size', '18px', 'important');
			});
			const actionItems = document.querySelectorAll('.pane-composite-part > .header-or-footer .action-item') as NodeListOf<HTMLElement>;
			actionItems.forEach(el => {
				el.style.setProperty('width', '32px', 'important');
				el.style.setProperty('height', '32px', 'important');
			});
			const actionLabels = document.querySelectorAll('.pane-composite-part > .header-or-footer .action-label') as NodeListOf<HTMLElement>;
			actionLabels.forEach(el => {
				el.style.setProperty('width', '32px', 'important');
				el.style.setProperty('height', '32px', 'important');
				el.style.setProperty('line-height', '32px', 'important');
			});
			console.log('[ClaudeSwarm] Centered', headers.length, 'composite bars, resized', icons.length, 'icons');
		}, 1500);

		// Hide auxiliary bar (chat panel) by default
		if (this.layoutService.isVisible(Parts.AUXILIARYBAR_PART)) {
			this.layoutService.setPartHidden(true, Parts.AUXILIARYBAR_PART);
		}

		// Open Claude Swarm dashboard — pinned and sticky so it stays as tab #1
		this.editorService.openEditor(new ClaudeSwarmEditorInput(), { pinned: true, sticky: true, index: 0 });
	}
}

registerWorkbenchContribution2(ClaudeSwarmStartupContribution.ID, ClaudeSwarmStartupContribution, WorkbenchPhase.AfterRestored);

// Register auto-update checker
registerWorkbenchContribution2(ClaudeSwarmAutoUpdateContribution.ID, ClaudeSwarmAutoUpdateContribution, WorkbenchPhase.Eventually);

// Must be registered before any editor resolves, including the ones a reload restores
registerWorkbenchContribution2(ClaudeSwarmDefaultAppOpenerContribution.ID, ClaudeSwarmDefaultAppOpenerContribution, WorkbenchPhase.BlockStartup);
