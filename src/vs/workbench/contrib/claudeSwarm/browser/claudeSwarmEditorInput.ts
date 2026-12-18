/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IUntypedEditorInput } from '../../../common/editor.js';
import { Schemas } from '../../../../base/common/network.js';

export class ClaudeSwarmEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.claudeSwarmInput';
	static readonly RESOURCE = URI.from({ scheme: Schemas.walkThrough, authority: 'claude_swarm_dashboard' });

	override get typeId(): string {
		return ClaudeSwarmEditorInput.ID;
	}

	override get resource(): URI {
		return ClaudeSwarmEditorInput.RESOURCE;
	}

	override getName(): string {
		return 'Claude Swarm';
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		if (super.matches(other)) {
			return true;
		}
		if (other instanceof ClaudeSwarmEditorInput) {
			return true;
		}
		return false;
	}

}
