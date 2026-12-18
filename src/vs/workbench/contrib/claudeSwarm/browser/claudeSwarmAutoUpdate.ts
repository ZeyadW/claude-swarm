/*---------------------------------------------------------------------------------------------
 *  Claude Swarm IDE - Auto Update Service
 *  Checks GitHub Releases for new versions and prompts the user to update.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { IStatusbarService, StatusbarAlignment, IStatusbarEntryAccessor } from '../../../services/statusbar/browser/statusbar.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IRequestService, asJson } from '../../../../platform/request/common/request.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { URI } from '../../../../base/common/uri.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { ITerminalService } from '../../../contrib/terminal/browser/terminal.js';
import { TerminalLocation } from '../../../../platform/terminal/common/terminal.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { macUpdateScript } from './claudeSwarmUpdateScript.js';

interface IGitHubRelease {
	tag_name: string;
	name: string;
	html_url: string;
	body: string;
	published_at: string;
	assets: Array<{
		name: string;
		browser_download_url: string;
		size: number;
	}>;
}

const UPDATE_MANIFEST_URL = 'https://api.github.com/repos/ZeyadW/claude-swarm-updates/contents/latest.json';
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const INITIAL_DELAY_MS = 30 * 1000; // 30 seconds after startup
const UPDATE_MODE_KEY = 'claudeSwarm.update.mode';
// The tag whose new app is already sitting in /Applications, waiting for a restart. Persisted so
// that reopening the OLD still-running build (the swap applies on relaunch) does not download the
// same version a second time — we show "restart to apply" instead.
const INSTALLED_TAG_KEY = 'claudeSwarm.update.installedTag';

export class ClaudeSwarmAutoUpdateContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.claudeSwarmAutoUpdate';
	static instance: ClaudeSwarmAutoUpdateContribution | undefined;

	private statusbarEntry: IStatusbarEntryAccessor | undefined;
	private latestRelease: IGitHubRelease | undefined;
	private currentVersion: string;

	constructor(
		@ILifecycleService private readonly lifecycleService: ILifecycleService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@INotificationService private readonly notificationService: INotificationService,
		@IProductService private readonly productService: IProductService,
		@IRequestService private readonly requestService: IRequestService,
		@IOpenerService private readonly openerService: IOpenerService,
		@INativeHostService private readonly nativeHostService: INativeHostService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@IFileService private readonly fileService: IFileService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		super();
		ClaudeSwarmAutoUpdateContribution.instance = this;
		this.currentVersion = this.productService.version || '0.0.0';
		console.log('[ClaudeSwarm AutoUpdate] Current version:', this.currentVersion);
		// If we're now running the version we'd staged, the restart happened — forget the marker so
		// a later update starts from a clean slate.
		const staged = this.storageService.get(INSTALLED_TAG_KEY, StorageScope.APPLICATION);
		if (staged && !this.isNewerVersion(staged.replace(/^v/, ''), this.currentVersion)) {
			this.storageService.remove(INSTALLED_TAG_KEY, StorageScope.APPLICATION);
		}
		// A dev build runs from source with an older baked version — updating would
		// replace the installed /Applications app out from under the real IDE.
		if (!this.environmentService.isBuilt) {
			console.log('[ClaudeSwarm AutoUpdate] Dev build — auto-update disabled');
			return;
		}
		this.startUpdateChecker();
	}

	private async startUpdateChecker(): Promise<void> {
		await this.lifecycleService.when(LifecyclePhase.Eventually);

		const timeout = setTimeout(() => this.checkForUpdates(), INITIAL_DELAY_MS);
		this._register({ dispose: () => clearTimeout(timeout) });

		const interval = setInterval(() => this.checkForUpdates(), CHECK_INTERVAL_MS);
		this._register({ dispose: () => clearInterval(interval) });
	}

	/** What each stage the script publishes should say in the status bar. */
	private static readonly STAGE_LABELS: Record<string, string> = {
		downloading: '$(cloud-download) Downloading update…',
		mounting: '$(sync~spin) Opening the download…',
		copying: '$(sync~spin) Copying the new version…',
		verifying: '$(shield) Checking the signature…',
		installing: '$(sync~spin) Installing…',
		finishing: '$(sync~spin) Finishing up…',
	};

	public async checkForUpdates(): Promise<void> {
		if (!this.environmentService.isBuilt) {
			return;
		}
		try {
			console.log('[ClaudeSwarm AutoUpdate] Checking for updates...');
			const context = await this.requestService.request({
				type: 'GET',
				url: UPDATE_MANIFEST_URL,
				headers: {
					'Accept': 'application/vnd.github.v3+json',
					'User-Agent': `ClaudeSwarmIDE/${this.currentVersion}`,
				},
				callSite: 'claudeSwarm.autoUpdate.checkForUpdates',
			}, CancellationToken.None);

			if (context.res.statusCode !== 200) {
				console.log('[ClaudeSwarm AutoUpdate] API returned status:', context.res.statusCode);
				return;
			}

			// GitHub Contents API returns { content: "base64...", encoding: "base64" }
			const apiResponse = await asJson<{ content?: string; encoding?: string } & IGitHubRelease>(context);
			let release: IGitHubRelease | null = null;
			if (apiResponse && apiResponse.content && apiResponse.encoding === 'base64') {
				// Decode base64 content from GitHub API
				const decoded = atob(apiResponse.content.replace(/\n/g, ''));
				release = JSON.parse(decoded) as IGitHubRelease;
			} else if (apiResponse && apiResponse.tag_name) {
				// Direct JSON response (raw URL)
				release = apiResponse;
			}
			if (!release || !release.tag_name) {
				return;
			}

			const latestVersion = release.tag_name.replace(/^v/, '');
			console.log('[ClaudeSwarm AutoUpdate] Latest:', latestVersion, 'Current:', this.currentVersion);

			if (this.isNewerVersion(latestVersion, this.currentVersion)) {
				console.log('[ClaudeSwarm AutoUpdate] Update available!');
				// Only record a release as pending when it's actually newer —
				// otherwise hasUpdate() lies and the manual check shows nothing
				this.latestRelease = release;
				this.showUpdateAvailable(release);
			} else {
				console.log('[ClaudeSwarm AutoUpdate] Already up to date');
			}
		} catch (e) {
			console.log('[ClaudeSwarm AutoUpdate] Check failed:', e);
		}
	}

	public hasUpdate(): boolean {
		return !!this.latestRelease;
	}

	private isNewerVersion(latest: string, current: string): boolean {
		const latestParts = latest.split(/[.\-]/).map(p => parseInt(p, 10) || 0);
		const currentParts = current.split(/[.\-]/).map(p => parseInt(p, 10) || 0);

		for (let i = 0; i < Math.max(latestParts.length, currentParts.length); i++) {
			const l = latestParts[i] || 0;
			const c = currentParts[i] || 0;
			if (l > c) { return true; }
			if (l < c) { return false; }
		}
		return false;
	}

	/** 'automatic' downloads and installs on its own; 'manual' waits for a click. Defaults to manual. */
	private get updateMode(): 'automatic' | 'manual' {
		return this.configurationService.getValue<string>(UPDATE_MODE_KEY) === 'automatic' ? 'automatic' : 'manual';
	}

	private showUpdateAvailable(release: IGitHubRelease): void {
		// Already downloaded this version in a previous session (the swap applies on restart): don't
		// fetch it again — just point at the restart.
		if (this.storageService.get(INSTALLED_TAG_KEY, StorageScope.APPLICATION) === release.tag_name) {
			this.updateStatusBar('$(check) Update ready — restart', `Claude Swarm IDE ${release.tag_name} is installed. Click to restart.`, 'claudeSwarm.restartForUpdate');
			return;
		}

		if (this.updateMode === 'automatic') {
			// Download and install silently; the user only sees the staged progress in the status
			// bar and a "Restart Now" prompt once the new app is on disk.
			this.updateStatusBar(
				'$(sync~spin) Installing Update...',
				`Downloading & installing Claude Swarm IDE ${release.tag_name}`
			);
			void this.installUpdate();
			return;
		}

		// Manual: surface the update but download nothing until the user asks. Clicking the status
		// bar entry (or the notification button) is what starts installUpdate().
		this.updateStatusBar(
			'$(cloud-download) Update available',
			`Claude Swarm IDE ${release.tag_name} is available. Click to install.`,
			'claudeSwarm.installUpdateNow'
		);
		this.notificationService.prompt(
			Severity.Info,
			`Claude Swarm IDE ${release.tag_name} is available.`,
			[{ label: 'Install', run: () => void this.installUpdate() }],
			{ sticky: false },
		);
	}

	private updateStatusBar(text: string, tooltip: string, command: string = 'claudeSwarm.installUpdate'): void {
		const entry = {
			name: 'Claude Swarm Update',
			text,
			tooltip,
			ariaLabel: 'Update available',
			command,
		};

		if (!this.statusbarEntry) {
			this.statusbarEntry = this.statusbarService.addEntry(
				entry,
				'claudeSwarm.updateStatus',
				StatusbarAlignment.LEFT,
				-100
			);
			this._register(this.statusbarEntry);
		} else {
			this.statusbarEntry.update(entry);
		}
	}

	/** The staged version is already in /Applications; just relaunch onto it. */
	public restartForUpdate(): void {
		void this.nativeHostService.relaunch({});
	}

	public async installUpdate(): Promise<void> {
		if (!this.latestRelease) {
			await this.checkForUpdates();
			if (!this.latestRelease) {
				this.notificationService.info('You are on the latest version.');
				return;
			}
		}

		const userAgent = navigator.userAgent.toLowerCase();
		const isMac = userAgent.includes('mac') || userAgent.includes('darwin');

		if (isMac) {
			// Pick the DMG matching this Mac's arch; fall back to whatever DMG exists.
			const arch = (typeof (globalThis as any).process !== 'undefined' && (globalThis as any).process.arch === 'arm64') ? 'arm64' : 'x64';
			const archAsset = this.latestRelease.assets.find(a => a.name.includes(`darwin-${arch}`));
			const anyMacAsset = archAsset || this.latestRelease.assets.find(a => a.name.includes('darwin-') && a.name.endsWith('.dmg'));
			if (anyMacAsset) {
				await this.installMacOSUpdate(anyMacAsset.browser_download_url, this.latestRelease.tag_name);
			} else {
				await this.openerService.open(URI.parse(this.latestRelease.html_url));
			}
		} else {
			const platform = this.getPlatformAssetName();
			const isWin = platform.startsWith('win32-');
			const winInstaller = isWin ? this.latestRelease.assets.find(a => a.name.includes(platform) && a.name.toLowerCase().endsWith('.exe')) : undefined;
			if (winInstaller) {
				await this.installWindowsUpdate(winInstaller.browser_download_url, this.latestRelease.tag_name);
				return;
			}
			const asset = this.latestRelease.assets.find(a => a.name.includes(platform));
			if (asset) {
				await this.openerService.open(URI.parse(asset.browser_download_url));
			} else {
				await this.openerService.open(URI.parse(this.latestRelease.html_url));
			}
			this.notificationService.prompt(
				Severity.Info,
				'Download started. Replace your current installation, then click Restart.',
				[{ label: 'Restart', run: () => this.nativeHostService.relaunch({}) }],
			);
		}
	}

	private async installWindowsUpdate(installerUrl: string, tagName: string): Promise<void> {
		this.updateStatusBar('$(sync~spin) Installing Update...', 'Installing update...');
		try {
			// Download via PowerShell, then launch Inno Setup with /VERYSILENT.
			// The setup binary will close the running app, install, and exit cleanly.
			const tmpExe = '%TEMP%\\ClaudeSwarmIDE-update.exe';
			const ps = [
				`$ErrorActionPreference='Stop'`,
				`$out=[System.IO.Path]::Combine($env:TEMP,'ClaudeSwarmIDE-update.exe')`,
				`Invoke-WebRequest -Uri '${installerUrl}' -OutFile $out`,
				`Start-Process -FilePath $out -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/MERGETASKS=!runcode'`,
			].join('; ');
			await this.terminalService.createTerminal({
				config: {
					name: 'Claude Swarm Update',
					executable: 'powershell.exe',
					args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
				},
				location: TerminalLocation.Panel,
			});
			this.notificationService.prompt(
				Severity.Info,
				`Claude Swarm IDE ${tagName} is installing in the background. The app will restart automatically once done.`,
				[{ label: 'Cancel', run: () => { /* user can kill terminal manually */ } }],
			);
			void tmpExe; // referenced for clarity in script comment
		} catch (e) {
			console.error('[ClaudeSwarm AutoUpdate] Windows install failed:', e);
			this.updateStatusBar('$(error) Update Failed', 'Click to download manually');
			await this.openerService.open(URI.parse(installerUrl));
		}
	}

	private async installMacOSUpdate(dmgUrl: string, tagName: string): Promise<void> {
		this.updateStatusBar('$(sync~spin) Starting update…', 'Starting the update');

		try {
			const markerFile = '/tmp/.claude-swarm-update-done';
			const failFile = '/tmp/.claude-swarm-update-fail';

			// Refuse to install what is already here: two windows both updating to the same tag is
			// how one install ended up "rolling back" over another's finished one.
			const wanted = tagName.replace(/^v/, '');
			if (!this.isNewerVersion(wanted, this.currentVersion)) {
				console.log('[ClaudeSwarm AutoUpdate] already on', this.currentVersion, '— skipping', tagName);
				this.updateStatusBar('', '');
				return;
			}

			const stageFile = '/tmp/.claude-swarm-update-stage';
			const script = macUpdateScript({
				dmgUrl,
				expectedVersion: wanted,
				currentVersion: this.currentVersion,
				markerFile,
				failFile,
				stageFile,
			});

			const term = await this.terminalService.createTerminal({
				config: {
					name: 'Claude Swarm Update',
					executable: '/bin/bash',
					// The script marks its own failure — appending `|| touch` here is what let a
					// failed step fall through into the destructive one (2026-09-25).
					args: ['-c', script],
				},
				location: TerminalLocation.Panel,
			});
			// Bring the terminal panel to focus so the user sees download progress.
			try { await this.terminalService.setActiveInstance(term); } catch { /* ignore */ }

			// Poll for marker file using fileService
			const markerUri = URI.file(markerFile);
			const failUri = URI.file(failFile);
			const stageUri = URI.file(stageFile);
			let shown = '';
			const result = await new Promise<boolean>((resolve) => {
				let checks = 0;
				const poll = setInterval(async () => {
					checks++;
					if (checks > 1800) { clearInterval(poll); resolve(false); return; } // 30min timeout (slow networks)
					// Follow the script rather than claiming one state for the whole run: a slow
					// download spent minutes reading "Installing Update...", which it was not doing.
					try {
						const stage = (await this.fileService.readFile(stageUri)).value.toString().trim();
						const label = ClaudeSwarmAutoUpdateContribution.STAGE_LABELS[stage];
						if (label && stage !== shown) {
							shown = stage;
							this.updateStatusBar(label, label.replace(/^\$\([a-z~-]+\)\s*/, ''));
						}
					} catch { /* the script has not written a stage yet */ }
					try {
						await this.fileService.stat(markerUri);
						clearInterval(poll);
						resolve(true);
					} catch {
						try {
							await this.fileService.stat(failUri);
							clearInterval(poll);
							resolve(false);
						} catch { /* still running */ }
					}
				}, 1000);
			});

			if (result) {
				// Remember it's on disk so a reopen before restarting doesn't download it again.
				this.storageService.store(INSTALLED_TAG_KEY, tagName, StorageScope.APPLICATION, StorageTarget.MACHINE);
				this.updateStatusBar('$(check) Update Installed', 'Click to restart', 'claudeSwarm.restartForUpdate');
				this.notificationService.prompt(
					Severity.Info,
					`Claude Swarm IDE ${tagName} installed. Restart to apply.`,
					[{ label: 'Restart Now', run: () => this.nativeHostService.relaunch({}) }],
				);
			} else {
				throw new Error('Install script failed');
			}
		} catch (e) {
			console.error('[ClaudeSwarm AutoUpdate] Install failed:', e);
			this.updateStatusBar('$(error) Update Failed', 'Click to download manually');
			await this.openerService.open(URI.parse(dmgUrl));
			this.notificationService.prompt(
				Severity.Warning,
				`Auto-install failed. Download opened in browser — replace the app manually, then restart.`,
				[{ label: 'Restart', run: () => this.nativeHostService.relaunch({}) }],
			);
		}
	}

	private getPlatformAssetName(): string {
		// Use process.arch for reliable detection (navigator.userAgent doesn't show arm64 on Apple Silicon)
		const arch = (typeof (globalThis as any).process !== 'undefined' && (globalThis as any).process.arch === 'arm64') ? 'arm64' : 'x64';
		const userAgent = navigator.userAgent.toLowerCase();

		if (userAgent.includes('mac') || userAgent.includes('darwin')) {
			return `darwin-${arch}`;
		} else if (userAgent.includes('win')) {
			return `win32-${arch}`;
		} else {
			return `linux-${arch}`;
		}
	}
}
