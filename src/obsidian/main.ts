import {
	App,
	Modal,
	Notice,
	Platform,
	Plugin,
	Setting,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
	getLanguage,
	normalizePath,
} from 'obsidian';
import { runSync, SyncResult } from '../core/engine';
import { PathFilter } from '../core/glob';
import { HISTORY_DIR, historyPathFor, snapshotStamp, staleSnapshots } from '../core/history';
import { localeFromLanguageTag, pluralSuffix, setLocale, t } from '../core/i18n';
import { createEmptyState, parseState, SyncState } from '../core/manifest';
import { OneDriveClient } from '../core/onedrive';
import {
	OneDriveAuth,
	OneDriveAuthError,
	OneDriveTokenState,
	DEFAULT_ONEDRIVE_CLIENT_ID,
} from '../core/onedrive-auth';
import { OneDriveLoopback } from '../core/onedrive-loopback';
import { RemoteMeta, RemoteStore, VaultMismatchError } from '../core/remote';
import { RemoteClient, RemoteError } from '../core/remote-client';
import { QuotaExceededError, SyncProgress, SyncSummary } from '../core/types';
import { OneDriveThrottleInfo } from '../core/onedrive-quota';
import { errorMessage } from '../core/util';
import { WebDavClient } from '../core/webdav';
import { buildEncryptionConfig, unlockEncryption } from '../core/crypto';
import { DiskChunkCache } from './chunk-cache';
import { formatBytes, formatDuration } from './naming';
import { OneDriveCodeModal, OneDriveRedirectModal } from './onedrive-modal';
import { LogModal } from './log-modal';
import { chunkerConfigFor, isConfigured, normalizeSettings, SyncSettings } from './settings';
import { DiffSyncSettingTab } from './settings-tab';
import { obsidianTransport } from './transport';
import { SyncPanelView, VIEW_TYPE_SYNC_PANEL } from './sync-panel';
import { ObsidianVault } from './vault-adapter';

const STATE_FILE = 'sync-state.json';
const MAX_LOG_LINES = 400;
const PROGRESS_REFRESH_MS = 100;

export interface LogLine {
	at: number;
	level: 'info' | 'warn' | 'error';
	message: string;
}

export default class DiffSyncPlugin extends Plugin {
	settings!: SyncSettings;
	private chunkCache!: DiskChunkCache;
	private syncing = false;
	private abortController: AbortController | null = null;
	private statusEl: HTMLElement | null = null;
	private logLines: LogLine[] = [];
	private eventTimer: number | null = null;
	private lastResult: SyncResult | null = null;
	private sessionPassphrase: string | null = null;
	private panel: SyncPanelView | null = null;
	private intervalId: number | null = null;
	private lastIntervalSync = 0;
	private lastThrottleNotice = 0;
	private usageSaveTimer: number | null = null;

	async onload(): Promise<void> {
		// Follow Obsidian's language; anything other than Chinese gets English.
		setLocale(localeFromLanguageTag(getLanguage()));
		await this.loadSettings();
		this.chunkCache = new DiskChunkCache(this.app.vault.adapter, this.pluginDir());

		this.addRibbonIcon('refresh-cw', t('ribbon.syncNow'), () => void this.sync());
		this.addCommand({ id: 'sync-now', name: t('command.syncNow'), callback: () => void this.sync() });
		this.addCommand({
			id: 'sync-full-rescan',
			name: t('command.fullRescan'),
			callback: () => void this.sync({ alwaysRehash: true }),
		});
		this.addCommand({
			id: 'cancel-sync',
			name: t('command.cancelSync'),
			callback: () => this.cancelSync(),
		});
		this.addCommand({
			id: 'show-sync-log',
			name: t('command.showLog'),
			callback: () => this.showLog(),
		});
		this.addCommand({
			id: 'clear-chunk-cache',
			name: t('command.clearChunkCache'),
			callback: async () => {
				await this.chunkCache.clear();
				new Notice(t('notice.chunkCacheClearedDetailed'));
			},
		});
		this.addCommand({
			id: 'clear-history',
			name: t('command.clearHistory'),
			callback: async () => {
				await this.clearHistory();
				new Notice(t('notice.historyCleared'));
			},
		});

		this.registerView(VIEW_TYPE_SYNC_PANEL, (leaf) => {
			const view = new SyncPanelView(leaf, this);
			this.panel = view;
			return view;
		});
		this.addCommand({
			id: 'open-sync-panel',
			name: t('command.openPanel'),
			callback: () => void this.activatePanel(),
		});

		this.addSettingTab(new DiffSyncSettingTab(this.app, this));
		if (this.settings.showStatusBar) this.ensureStatusBar();
		this.setStatus(t('status.pending'));

		this.registerEvent(this.app.vault.on('modify', (file) => this.onVaultEvent(file)));
		this.registerEvent(this.app.vault.on('create', (file) => this.onVaultEvent(file)));
		this.registerEvent(this.app.vault.on('delete', (file) => this.onVaultEvent(file)));
		this.registerEvent(this.app.vault.on('rename', (file) => this.onVaultEvent(file)));

		this.scheduleIntervalSync();

		// Restore the sidebar panel if the user left it open.
		this.app.workspace.onLayoutReady(() => {
			if (this.settings.showPanelOnStart) void this.activatePanel(false);
			else void this.refreshPanel();
		});

		if (this.settings.autoSyncOnStart) {
			this.app.workspace.onLayoutReady(() =>
				void this.sync({ silent: true, triggered: t('trigger.startup') }),
			);
		}
	}

	onunload(): void {
		this.cancelSync();
		if (this.eventTimer) window.clearTimeout(this.eventTimer);
		this.flushOneDriveUsage();
		this.statusEl?.remove();
		this.statusEl = null;
		this.panel = null;
	}

	// ---------------------------------------------------------------- settings

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
		if (!this.settings.deviceName) {
			this.settings.deviceName = defaultDeviceName();
			await this.saveData(this.settings);
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.lastIntervalSync = Date.now();
		if (this.settings.autoSyncIntervalMinutes > 0) this.scheduleIntervalSync();
		if (this.settings.showStatusBar) this.ensureStatusBar();
		else {
			this.statusEl?.remove();
			this.statusEl = null;
		}
	}

	// ------------------------------------------------------------------ status

	private ensureStatusBar(): void {
		if (this.statusEl) return;
		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass('mod-clickable');
		this.statusEl.addEventListener('click', () => void this.sync());
		this.statusEl.setText(`⇅ ${t('status.pending')}`);
		this.statusEl.setAttribute('aria-label', t('status.barTooltip'));
	}

	setStatus(text: string): void {
		if (this.statusEl) {
			this.statusEl.setText(`⇅ ${text}`);
			this.statusEl.title = `Diff Sync — ${text}`;
		}
	}

	/** Exposed for the panel's settings/log buttons. */
	isConfigured(): boolean {
		return isConfigured(this.settings);
	}

	showLog(): void {
		const lines = this.getLog();
		if (lines.length === 0) {
			new Notice(t('notice.noLog'));
			return;
		}
		new LogModal(this.app, lines).open();
	}

	/**
	 * Open (and focus) the sidebar panel. When `focus` is false the view is only
	 * created if the user had it open before, so a fresh workspace is not
	 * cluttered with a panel they never asked for.
	 */
	async activatePanel(focus = true): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_SYNC_PANEL)[0] ?? null;

		if (!leaf && focus) {
			leaf = workspace.getRightLeaf(false);
			if (leaf) {
				await leaf.setViewState({ type: VIEW_TYPE_SYNC_PANEL, active: true });
			}
		}
		if (leaf) await workspace.revealLeaf(leaf);
		this.refreshPanel();
	}

	private refreshPanel(): void {
		this.panel?.refresh();
	}

	// -------------------------------------------------------------------- sync

	cancelSync(): void {
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
			this.log(t('log.cancelRequested'), 'warn');
		}
	}

	async sync(
		options: { alwaysRehash?: boolean; silent?: boolean; triggered?: string } = {},
	): Promise<void> {
		if (this.syncing) {
			if (!options.silent) new Notice(t('notice.alreadySyncing'));
			return;
		}
		if (!isConfigured(this.settings)) {
			if (!options.silent) new Notice(t('notice.notConfigured'));
			return;
		}

		this.syncing = true;
		this.abortController = new AbortController();
		const controller = this.abortController;
		const startedAt = Date.now();
		let lastProgressAt = -Infinity;
		let lastPhase: SyncProgress['phase'] | undefined;

		try {
			this.log(
				options.triggered
					? t('log.syncStartedWith', { trigger: options.triggered })
					: t('log.syncStarted'),
			);
			this.setStatus(t('status.preparing'));
			this.panel?.setSyncing(true);

			const { store, meta } = await this.connect();
			const state = await this.readState(store.vaultId);
			const { isExcluded, isDirectoryExcluded } = this.createPathExclusion();
			const vault = new ObsidianVault(this.app, isExcluded, isDirectoryExcluded, controller.signal);

			const result = await runSync(store, {
				vault,
				stateFiles: state.files,
				stateVaultId: state.vaultId || undefined,
				deviceName: this.settings.deviceName,
				concurrency: this.settings.requestConcurrency,
				chunker: chunkerConfigFor(this.settings),
				alwaysRehash: options.alwaysRehash ?? false,
				cache: this.chunkCache,
				collectGarbage: true,
				allowMassDelete: this.settings.allowMassDelete,
				conflictStrategy: this.settings.conflictStrategy,
				isExcluded,
				beforeOverwrite: this.settings.keepHistory
					? (path, previous) => this.saveSnapshot(path, previous)
					: undefined,
				signal: controller.signal,
				onProgress: (progress) => {
					const now = performance.now();
					const completed = progress.total > 0 && progress.current >= progress.total;
					if (progress.phase === lastPhase && !completed && now - lastProgressAt < PROGRESS_REFRESH_MS) return;
					lastPhase = progress.phase;
					lastProgressAt = now;
					this.onProgress(progress);
				},
				log: (message, level) => this.log(message, level),
			});

			await this.writeState(result.state);
			this.lastResult = result;
			if (this.settings.vaultId !== meta.vaultId) {
				this.settings.vaultId = meta.vaultId;
				await this.saveData(this.settings);
			}
			this.reportResult(result.summary, options.silent ?? false);
		} catch (error) {
			const message = describeSyncError(error);
			this.log(message, 'error');
			this.setStatus(t('status.failed'));
			this.panel?.setStatus(t('status.failed'), message);
			if (!options.silent) new Notice(t('notice.syncFailed', { message }), 12_000);
		} finally {
			this.syncing = false;
			this.abortController = null;
			this.flushOneDriveUsage();
			this.log(t('log.syncFinished', { duration: formatDuration(Date.now() - startedAt) }));
			this.panel?.setSyncing(false);
		}
	}

	private onProgress(progress: SyncProgress): void {
		const labels: Record<SyncProgress['phase'], string> = {
			scan: t('progress.scan'),
			plan: t('progress.plan'),
			download: t('progress.download'),
			upload: t('progress.upload'),
			finalize: t('progress.finalize'),
			gc: t('progress.gc'),
		};
		this.setStatus(`${labels[progress.phase]} ${progress.detail ?? ''}`.trim());
		this.panel?.updateFromProgress(progress);
	}

	private reportResult(summary: SyncSummary, silent: boolean): void {
		const moved = summary.uploadedFiles + summary.downloadedFiles;
		const deleted = summary.deletedLocal + summary.deletedRemote;
		const parts: string[] = [];
		if (summary.uploadedFiles) parts.push(`↑${summary.uploadedFiles}`);
		if (summary.downloadedFiles) parts.push(`↓${summary.downloadedFiles}`);
		if (deleted) parts.push(`✕${deleted}`);
		if (summary.conflicts) parts.push(`⚠${summary.conflicts}`);
		this.setStatus(
			`${parts.join(' ') || t('status.upToDate')} · ${formatDuration(summary.durationMs)}`,
		);

		const total = summary.bytesUploaded + summary.bytesDownloaded;
		const saved = summary.naiveBytes - total;
		const savingPct =
			summary.naiveBytes > 0 ? Math.round((saved / summary.naiveBytes) * 100) : 0;

		for (const warning of summary.warnings) this.log(warning, 'warn');
		for (const error of summary.errors) this.log(error, 'error');

		if (summary.conflicts > 0) {
			this.log(t('log.conflictCopies', { paths: summary.conflictPaths.join(', ') }), 'warn');
		}
		if (summary.gcRemoved > 0) {
			this.log(t('log.gcRemoved', { count: summary.gcRemoved }));
		}

		if (silent && moved === 0 && deleted === 0 && summary.conflicts === 0) {
			this.log(t('log.noChanges', { count: summary.skippedFiles }));
			return;
		}

		const lines = [
			t('notice.summary.line1', {
				uploaded: summary.uploadedFiles,
				uploadedPlural: pluralSuffix(summary.uploadedFiles),
				uploadedBytes: formatBytes(summary.bytesUploaded),
				downloaded: summary.downloadedFiles,
				downloadedPlural: pluralSuffix(summary.downloadedFiles),
				downloadedBytes: formatBytes(summary.bytesDownloaded),
			}),
		];
		if (summary.naiveBytes > 0) {
			lines.push(
				t('notice.summary.saved', {
					saved: formatBytes(Math.max(0, saved)),
					percent: savingPct,
					naive: formatBytes(summary.naiveBytes),
				}),
			);
		}
		if (summary.conflicts > 0) {
			lines.push(
				t('notice.summary.conflicts', {
					count: summary.conflicts,
					paths: summary.conflictPaths.slice(0, 3).map((p) => `· ${p}`).join('\n'),
				}),
			);
		}
		if (summary.errors.length > 0) {
			lines.push(t('notice.summary.errors', { errors: summary.errors.slice(0, 2).join('; ') }));
		}
		new Notice(`Diff Sync\n${lines.join('\n')}`, 8_000);
	}

	// ----------------------------------------------------------------- connect

	private async connect(): Promise<{ store: RemoteStore; meta: RemoteMeta }> {
		const client = this.createRemoteClient();

		let meta = await RemoteStore.readMeta(client);

		if (!meta) {
			if (this.settings.encryptionEnabled && !this.settings.encryptionSalt) {
				await this.initializeEncryption();
			}
			await client.ensureCollection(client.rootUrl);
			const vaultId = this.settings.vaultId && !this.settings.encryptionEnabled
				? this.settings.vaultId
				: randomId();
			const created: RemoteMeta = {
				v: 1,
				vaultId,
				encrypted: this.settings.encryptionEnabled,
				...(this.settings.encryptionEnabled
					? {
							kdf: {
								salt: this.settings.encryptionSalt,
								iterations: this.settings.encryptionIterations,
							},
							verifier: this.settings.encryptionVerifier,
						}
					: {}),
			};
			const written = await client.put(
				client.urlFor('meta.json'),
				new TextEncoder().encode(JSON.stringify(created, null, 2)),
				{ contentType: 'application/json', createOnly: true },
			);
			if (!written.ok) {
				// Another device created it first: adopt theirs.
				meta = await RemoteStore.readMeta(client);
				if (!meta) throw new Error(t('connect.metaUnreadable'));
			} else {
				meta = created;
			}
		}

		if (this.settings.vaultId && meta.vaultId !== this.settings.vaultId) {
			throw new VaultMismatchError(meta.vaultId, this.settings.vaultId);
		}

		let key: CryptoKey | null = null;
		if (meta.encrypted) {
			if (!meta.kdf || !meta.verifier) throw new Error(t('connect.encryptionMetaMissing'));
			const passphrase = await this.askPassphrase();
			if (!passphrase) throw new Error(t('connect.cancelledPassphraseRequired'));
			key = await unlockEncryption(passphrase, { kdf: meta.kdf, verifier: meta.verifier });
		}

		const store = new RemoteStore({
			client,
			meta,
			key,
			concurrency: this.settings.requestConcurrency,
		});
		await store.ensureCollections();
		return { store, meta };
	}

	private async initializeEncryption(): Promise<void> {
		const passphrase = await this.promptPassphrase({
			title: t('encryption.setTitle'),
			description: t('encryption.setDescription'),
			confirm: true,
		});
		if (!passphrase) throw new Error(t('encryption.cancelledNotSet'));
		const { config } = await buildEncryptionConfig(passphrase, 210_000);
		this.settings.encryptionSalt = config.kdf.salt;
		this.settings.encryptionIterations = config.kdf.iterations;
		this.settings.encryptionVerifier = config.verifier;
		this.sessionPassphrase = passphrase;
		await this.saveData(this.settings);
	}

	private async askPassphrase(): Promise<string | null> {
		if (this.sessionPassphrase) return this.sessionPassphrase;
		const entered = await this.promptPassphrase({
			title: t('encryption.enterTitle'),
			description: t('encryption.enterDescription'),
			confirm: false,
		});
		if (entered) this.sessionPassphrase = entered;
		return entered;
	}

	private promptPassphrase(options: {
		title: string;
		description: string;
		confirm: boolean;
	}): Promise<string | null> {
		return new Promise((resolve) => new PassphraseModal(this.app, options, resolve).open());
	}

	// ------------------------------------------------------------------- state

	private createPathExclusion(): {
		isExcluded: (path: string) => boolean;
		isDirectoryExcluded: (path: string) => boolean;
	} {
		const configDir = normalizePath(this.app.vault.configDir);
		const filter = new PathFilter(this.settings.excludePatterns);
		const isInternal = (path: string) =>
			path === configDir || path.startsWith(`${configDir}/`) ||
			path === HISTORY_DIR || path.startsWith(`${HISTORY_DIR}/`);
		return {
			isExcluded: (path) => isInternal(path) || filter.excluded(path),
			isDirectoryExcluded: (path) => isInternal(path) || filter.excludedDirectory(path),
		};
	}

	private pluginDir(): string {
		return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
	}

	private statePath(): string {
		return normalizePath(`${this.pluginDir()}/${STATE_FILE}`);
	}

	private async readState(vaultId: string): Promise<SyncState> {
		const adapter = this.app.vault.adapter;
		const path = this.statePath();
		if (!(await adapter.exists(path))) return createEmptyState(vaultId);
		try {
			const state = parseState(JSON.parse(await adapter.read(path)));
			if (!state || state.vaultId !== vaultId) return createEmptyState(vaultId);
			return state;
		} catch {
			return createEmptyState(vaultId);
		}
	}

	private async writeState(state: SyncState): Promise<void> {
		await this.app.vault.adapter.write(this.statePath(), JSON.stringify(state));
	}

	// ----------------------------------------------------------------- history

	private async saveSnapshot(path: string, previous: Uint8Array): Promise<void> {
		if (previous.length === 0) return;
		const target = normalizePath(historyPathFor(path, snapshotStamp(Date.now())));
		const adapter = this.app.vault.adapter;
		const parent = target.slice(0, target.lastIndexOf('/'));
		if (!(await adapter.exists(parent))) await adapter.mkdir(parent);
		await adapter.writeBinary(target, toArrayBuffer(previous));
		await this.pruneHistory();
	}

	private async pruneHistory(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const root = normalizePath(HISTORY_DIR);
		if (!(await adapter.exists(root))) return;
		const listing = await adapter.list(root);
		const stamps = listing.folders.map((folder) => folder.split('/').pop() ?? '');
		for (const stale of staleSnapshots(stamps, this.settings.historyLimit)) {
			await adapter.rmdir(normalizePath(`${root}/${stale}`), true).catch(() => undefined);
		}
	}

	private async clearHistory(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const root = normalizePath(HISTORY_DIR);
		if (await adapter.exists(root)) await adapter.rmdir(root, true);
	}

	/** Called by the settings tab after the user changes connection details. */
	async onSettingsChanged(): Promise<void> {
		await this.saveSettings();
		this.sessionPassphrase = null;
	}

	/**
	 * Interval sync on a 30 s tick rather than a single long timer, so changing
	 * the interval in settings takes effect without restarting the plugin.
	 */
	private scheduleIntervalSync(): void {
		if (this.intervalId === null) {
			this.intervalId = window.setInterval(() => this.maybeIntervalSync(), 30_000);
			this.registerInterval(this.intervalId);
		}
		this.lastIntervalSync = Date.now();
	}

	private maybeIntervalSync(): void {
		const minutes = this.settings.autoSyncIntervalMinutes;
		if (minutes <= 0 || this.syncing) return;
		if (Date.now() - this.lastIntervalSync < minutes * 60_000) return;
		this.lastIntervalSync = Date.now();
		void this.sync({ silent: true, triggered: t('trigger.interval') });
	}

	/** Forget the merge base so the next sync behaves like a first run. */
	async resetLocalState(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const path = this.statePath();
		if (await adapter.exists(path)) await adapter.remove(path);
		this.lastResult = null;
		this.log(t('notice.stateReset'));
	}

	// -------------------------------------------------------------- file events

	private onVaultEvent(file: TAbstractFile): void {
		if (!this.settings.syncOnFileChange || this.syncing) return;
		if (!(file instanceof TFile)) return;
		const normalized = normalizePath(file.path);
		if (this.createPathExclusion().isExcluded(normalized)) return;
		if (this.eventTimer) window.clearTimeout(this.eventTimer);
		this.eventTimer = window.setTimeout(() => {
			this.eventTimer = null;
			if (!this.syncing) void this.sync({ silent: true, triggered: t('trigger.fileChange') });
		}, this.settings.syncOnFileChangeDelayMs);
	}

	// --------------------------------------------------------------------- log

	log(message: string, level: 'info' | 'warn' | 'error' = 'info'): void {
		this.logLines.push({ at: Date.now(), level, message });
		if (this.logLines.length > MAX_LOG_LINES) {
			this.logLines.splice(0, this.logLines.length - MAX_LOG_LINES);
		}
	}

	getLog(): readonly LogLine[] {
		return this.settings.verboseLogging
			? this.logLines
			: this.logLines.filter((line) => line.level !== 'info');
	}

	lastSyncResult(): SyncResult | null {
		return this.lastResult;
	}

	isSyncing(): boolean {
		return this.syncing;
	}

	getCache(): DiskChunkCache {
		return this.chunkCache;
	}

	// ---------------------------------------------------------------- oneDrive

	private createRemoteClient(): RemoteClient {
		if (this.settings.backend === 'onedrive') {
			return new OneDriveClient({
				scopeMode: this.settings.oneDriveScopeMode,
				driveFolder: this.settings.oneDriveFolder || 'diff-sync',
				auth: this.createOneDriveAuth(),
				transport: obsidianTransport,
				quota: {
					requestsPerMinute: this.settings.oneDriveRequestsPerMinute,
					minRequestIntervalMs: this.settings.oneDriveMinRequestIntervalMs,
					dailyBytes: this.settings.oneDriveDailyQuotaMb * 1024 * 1024,
					usage: {
						day: this.settings.oneDriveUsageDay,
						bytes: this.settings.oneDriveUsageBytes,
					},
					onUsage: (usage) => this.saveOneDriveUsage(usage),
					onThrottle: (info) => this.handleOneDriveThrottle(info),
				},
			});
		}
		return new WebDavClient(
			{
				baseUrl: this.settings.serverUrl,
				username: this.settings.username,
				password: this.settings.password,
				rootDir: this.settings.remoteDir || 'diff-sync',
			},
			obsidianTransport,
		);
	}

	private oneDriveClientId(): string {
		return this.settings.oneDriveUseCustomClientId
			? this.settings.oneDriveClientId.trim()
			: DEFAULT_ONEDRIVE_CLIENT_ID;
	}

	private createOneDriveAuth(): OneDriveAuth {
		return new OneDriveAuth({
			clientId: this.oneDriveClientId(),
			tenant: this.settings.oneDriveTenant,
			scopeMode: this.settings.oneDriveScopeMode,
			transport: obsidianTransport,
			get: () => this.oneDriveTokenState(),
			save: (state) => this.saveOneDriveTokenState(state),
		});
	}

	private oneDriveTokenState(): OneDriveTokenState | null {
		const settings = this.settings;
		if (!settings.oneDriveRefreshToken) return null;
		return {
			accessToken: settings.oneDriveAccessToken,
			refreshToken: settings.oneDriveRefreshToken,
			expiresAt: settings.oneDriveTokenExpiry,
			account: settings.oneDriveAccount,
		};
	}

	private async saveOneDriveTokenState(state: OneDriveTokenState | null): Promise<void> {
		if (state) {
			this.settings.oneDriveRefreshToken = state.refreshToken;
			this.settings.oneDriveAccessToken = state.accessToken;
			this.settings.oneDriveTokenExpiry = state.expiresAt;
			this.settings.oneDriveAccount = state.account;
		} else {
			this.settings.oneDriveRefreshToken = '';
			this.settings.oneDriveAccessToken = '';
			this.settings.oneDriveTokenExpiry = 0;
			this.settings.oneDriveAccount = '';
		}
		await this.saveData(this.settings);
	}

	private saveOneDriveUsage(usage: { day: string; bytes: number }): void {
		this.settings.oneDriveUsageDay = usage.day;
		this.settings.oneDriveUsageBytes = usage.bytes;
		if (this.usageSaveTimer) return;
		this.usageSaveTimer = window.setTimeout(() => {
			this.usageSaveTimer = null;
			void this.saveData(this.settings);
		}, 5_000);
	}

	private flushOneDriveUsage(): void {
		if (!this.usageSaveTimer) return;
		window.clearTimeout(this.usageSaveTimer);
		this.usageSaveTimer = null;
		void this.saveData(this.settings);
	}

	private handleOneDriveThrottle(info: OneDriveThrottleInfo): void {
		const now = Date.now();
		if (now - this.lastThrottleNotice < 10_000) return;
		this.lastThrottleNotice = now;
		const seconds = Math.max(1, Math.ceil(info.waitMs / 1_000));
		const message = t('notice.oneDriveThrottled', { seconds });
		this.log(message, 'warn');
		this.setStatus(t('status.oneDriveThrottled', { seconds }));
		this.panel?.setStatus(
			t('status.oneDriveThrottled', { seconds }),
			t('notice.oneDriveThrottleReason'),
		);
		new Notice(
			`${message}\n${t('notice.oneDriveThrottleReason')}\n${t('notice.oneDriveThrottleHint')}`,
			15_000,
		);
	}

	/** Browser redirect sign-in: authorization code + PKCE + localhost loopback. */
	async startOneDriveSignIn(): Promise<string> {
		if (!this.oneDriveClientId()) {
			throw new OneDriveAuthError(t('onedrive.error.missingClientId'), 'missing_client_id');
		}
		const auth = this.createOneDriveAuth();
		const loopback = await OneDriveLoopback.start();
		let modal: OneDriveRedirectModal | null = null;
		try {
			const request = await auth.beginAuthorization(loopback.redirectUri);
			modal = new OneDriveRedirectModal(this.app, request.url, () => loopback.cancel());
			modal.open();
			this.openAuthUrl(request.url);
			const { code, state } = await loopback.waitForCode(5 * 60_000);
			const tokens = await auth.completeAuthorization({
				code,
				state,
				expectedState: request.state,
				codeVerifier: request.codeVerifier,
				redirectUri: loopback.redirectUri,
			});
			modal.close();
			new Notice(t('onedrive.modal.success', { account: tokens.account }));
			return tokens.account;
		} catch (error) {
			modal?.close();
			if (isAbortError(error)) return '';
			throw error;
		} finally {
			loopback.close();
		}
	}

	/** Fallback for app registrations without a localhost redirect URI. */
	async startOneDriveDeviceCodeSignIn(): Promise<string> {
		if (!this.oneDriveClientId()) {
			throw new OneDriveAuthError(t('onedrive.error.missingClientId'), 'missing_client_id');
		}
		const auth = this.createOneDriveAuth();
		const info = await auth.startDeviceCode();
		const controller = new AbortController();
		const modal = new OneDriveCodeModal(this.app, info, () => controller.abort());
		modal.open();
		try {
			const state = await auth.poll(info, controller.signal);
			modal.close();
			new Notice(t('onedrive.modal.success', { account: state.account }));
			return state.account;
		} catch (error) {
			modal.close();
			if (isAbortError(error)) return '';
			throw error;
		}
	}

	/**
	 * Open the Microsoft sign-in page exactly once.
	 *
	 * `window.open(..., 'noopener')` returns null even when the tab opens, so an
	 * anchor fallback here would open a second tab. The redirect modal already
	 * offers an "open page" button for the blocked-popup case.
	 */
	private openAuthUrl(url: string): void {
		window.open(url, '_blank', 'noopener');
	}

	async signOutOneDrive(): Promise<void> {
		await this.saveOneDriveTokenState(null);
		new Notice(t('settings.oneDrive.signedOut'));
	}

	/** Silent token clear used when the client id / tenant / scope changes. */
	async resetOneDriveTokens(): Promise<void> {
		await this.saveOneDriveTokenState(null);
	}

	async testConnection(): Promise<string> {
		const client = this.createRemoteClient();
		await client.ensureCollection(client.rootUrl);
		const probe = client.urlFor('.connection-test');
		const written = await client.put(probe, new TextEncoder().encode('ok'), {
			contentType: 'text/plain',
		});
		if (!written.ok) throw new Error(t('connection.writeFailed'));
		const read = await client.get(probe);
		await client.delete(probe);
		if (!read || new TextDecoder().decode(read) !== 'ok') {
			throw new Error(t('connection.readMismatch'));
		}
		const conditional = client.conditionalWritesSupported;
		return conditional === false ? t('connection.okDegraded') : t('connection.ok');
	}
}

// ---------------------------------------------------------------------------

function defaultDeviceName(): string {
	if (Platform.isWin) return 'windows';
	if (Platform.isMacOS) return 'mac';
	if (Platform.isLinux) return 'linux';
	return 'device';
}

function randomId(): string {
	const bytes = new Uint8Array(12);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
	return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
		? (data.buffer as ArrayBuffer)
		: data.slice().buffer;
}

function describeSyncError(error: unknown): string {
	if (error instanceof VaultMismatchError) return error.message;
	if (error instanceof QuotaExceededError) return error.message;
	if (error instanceof RemoteError) {
		return error.status === 0
			? t('error.cannotConnect', { message: error.message })
			: error.message;
	}
	return errorMessage(error);
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === 'AbortError';
}

class PassphraseModal extends Modal {
	private value = '';
	private confirmValue = '';
	private errorEl: HTMLElement | null = null;
	private settled = false;

	constructor(
		app: App,
		private readonly options: { title: string; description: string; confirm: boolean },
		private readonly resolve: (value: string | null) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.options.title });
		contentEl.createEl('p', {
			text: this.options.description,
			cls: 'setting-item-description',
		});

		new Setting(contentEl).setName(t('encryption.passphrase')).addText((text) => {
			text.inputEl.type = 'password';
			text.onChange((value) => (this.value = value));
			text.inputEl.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') this.submit();
			});
			window.setTimeout(() => text.inputEl.focus(), 50);
		});

		if (this.options.confirm) {
			new Setting(contentEl).setName(t('encryption.confirmPassphrase')).addText((text) => {
				text.inputEl.type = 'password';
				text.onChange((value) => (this.confirmValue = value));
				text.inputEl.addEventListener('keydown', (event) => {
					if (event.key === 'Enter') this.submit();
				});
			});
		}

		this.errorEl = contentEl.createEl('p', { cls: 'mod-warning' });
		this.errorEl.hidden = true;

		const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
		buttons
			.createEl('button', { text: t('common.cancel') })
			.addEventListener('click', () => this.close());
		buttons
			.createEl('button', { text: t('common.confirm'), cls: 'mod-cta' })
			.addEventListener('click', () => this.submit());
	}

	private submit(): void {
		if (!this.value.trim()) return this.showError(t('encryption.error.empty'));
		if (this.options.confirm && this.value !== this.confirmValue) {
			return this.showError(t('encryption.error.mismatch'));
		}
		if (this.options.confirm && this.value.length < 8) {
			return this.showError(t('encryption.error.tooShort'));
		}
		this.settled = true;
		this.resolve(this.value);
		this.close();
	}

	private showError(message: string): void {
		if (!this.errorEl) return;
		this.errorEl.setText(message);
		this.errorEl.hidden = false;
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.settled) this.resolve(null);
	}
}
