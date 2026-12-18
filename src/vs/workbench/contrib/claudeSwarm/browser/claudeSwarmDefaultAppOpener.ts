/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationError } from '../../../../base/common/errors.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { extname } from '../../../../base/common/resources.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IEditorResolverService, RegisteredEditorPriority } from '../../../services/editor/common/editorResolverService.js';

/**
 * Hand documents to the app macOS would use for them, instead of opening them in an editor.
 *
 * A PDF Cmd+clicked in an agent's terminal used to open as a tab full of `%PDF-1.4` and binary
 * noise: every path VS Code opens goes to an editor, and this build has no PDF viewer. These are
 * the types nobody wants to read as text — Preview for a PDF and for images, Word for a .docx,
 * Excel for a spreadsheet including .csv. Code and config (.json, .md, .yaml, .svg) stay in the
 * editor, where you can actually edit them; .svg in particular is markup worth reading.
 *
 * Registered at `default` priority, so `workbench.editorAssociations` can still force a type back
 * into the editor (`"*.pdf": "default"`) or send another type to its app
 * (`"*.sketch": "claudeSwarm.openInDefaultApp"`).
 */
export class ClaudeSwarmDefaultAppOpenerContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.claudeSwarmDefaultAppOpener';

	/** Documents, archives and disk images: binary, and every one of them has an owning app. */
	private static readonly DEFAULT_EXTENSIONS = [
		'.pdf',
		'.doc', '.docx', '.rtf', '.odt', '.pages',
		'.xls', '.xlsx', '.xlsm', '.ods', '.numbers',
		'.ppt', '.pptx', '.odp', '.key',
		'.zip', '.dmg', '.pkg', '.rar', '.7z',
		'.psd', '.ai', '.sketch', '.fig',
		'.mp4', '.mov', '.m4a', '.mp3', '.wav',
		'.epub',
		// Spreadsheets, not text: a .csv opened as text loses the columns that are the point of it
		'.csv', '.tsv',
		// Images go to Preview — it crops, annotates and converts, which the editor cannot
		'.png', '.jpg', '.jpeg', '.gif', '.heic', '.heif', '.webp', '.tiff', '.tif', '.bmp', '.avif',
	];

	constructor(
		@IEditorResolverService editorResolverService: IEditorResolverService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IConfigurationService configurationService: IConfigurationService,
	) {
		super();

		const configured = configurationService.getValue<string[] | undefined>('claudeSwarm.openInDefaultApp.extensions');
		const extensions = new Set((Array.isArray(configured) && configured.length ? configured : ClaudeSwarmDefaultAppOpenerContribution.DEFAULT_EXTENSIONS)
			.map(e => (e.startsWith('.') ? e : `.${e}`).toLowerCase()));

		// A pattern with no path separator is matched against the basename (editorResolverService)
		const glob = `*.{${[...extensions].map(e => e.slice(1)).join(',')}}`;

		this._register(editorResolverService.registerEditor(
			glob,
			{
				id: 'claudeSwarm.openInDefaultApp',
				label: localize('claudeSwarm.openInDefaultApp', "Default Application"),
				detail: localize('claudeSwarm.openInDefaultApp.detail', "Claude Swarm"),
				priority: RegisteredEditorPriority.default,
			},
			{
				canSupportResource: resource => resource.scheme === Schemas.file && extensions.has(extname(resource).toLowerCase()),
			},
			{
				createEditorInput: ({ resource }) => {
					void this.openerService.open(resource, { openExternal: true });
					// There is no editor to show. A CancellationError is the one way to say
					// "nothing opens here": onUnexpectedError drops it, so no error appears.
					throw new CancellationError();
				},
			},
		));
	}
}
