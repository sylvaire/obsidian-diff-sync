import { DEFAULT_CHUNKER, ChunkerConfig } from '../core/chunker';
import { DEFAULT_EXCLUDE_PATTERNS } from '../core/glob';
import { DEFAULT_ONEDRIVE_CLIENT_ID } from '../core/onedrive-auth';
import type { ConflictStrategy } from '../core/types';
import { DEFAULT_RETENTION } from '../core/history';

export type SyncBackend = 'webdav' | 'onedrive';
export type OneDriveScopeMode = 'appfolder' | 'drive';

export interface SyncSettings {
	backend: SyncBackend;

	serverUrl: string;
	username: string;
	password: string;
	remoteDir: string;

	oneDriveUseCustomClientId: boolean;
	oneDriveClientId: string;
	oneDriveTenant: string;
	oneDriveScopeMode: OneDriveScopeMode;
	oneDriveFolder: string;
	/** Refresh token is the durable credential; access token is a cache. */
	oneDriveRefreshToken: string;
	oneDriveAccessToken: string;
	oneDriveTokenExpiry: number;
	oneDriveAccount: string;

	/** Client-side Graph quota. Daily quota 0 = unlimited. */
	oneDriveRequestsPerMinute: number;
	oneDriveMinRequestIntervalMs: number;
	oneDriveDailyQuotaMb: number;
	oneDriveUsageDay: string;
	oneDriveUsageBytes: number;

	/** End-to-end encryption. Passphrase is never persisted remotely. */
	encryptionEnabled: boolean;
	/** Verifier/salt from the remote; cached so we can detect a wrong vault. */
	encryptionSalt: string;
	encryptionIterations: number;
	encryptionVerifier: string;

	autoSyncOnStart: boolean;
	autoSyncIntervalMinutes: number;
	syncOnFileChange: boolean;
	syncOnFileChangeDelayMs: number;

	excludePatterns: string[];
	requestConcurrency: number;
	chunkSizeKb: number;
	verifyDownloads: boolean;
	allowMassDelete: boolean;
	conflictStrategy: ConflictStrategy;
	maxFileSizeKb: number;

	/** Keep local snapshots before overwriting on download. */
	keepHistory: boolean;
	historyLimit: number;

	deviceName: string;
	vaultId: string | null;

	showStatusBar: boolean;
	showPanelOnStart: boolean;
	verboseLogging: boolean;
}

export const DEFAULT_SETTINGS: SyncSettings = {
	backend: 'webdav',

	serverUrl: '',
	username: '',
	password: '',
	remoteDir: 'diff-sync',

	oneDriveUseCustomClientId: false,
	oneDriveClientId: '',
	oneDriveTenant: 'common',
	oneDriveScopeMode: 'appfolder',
	oneDriveFolder: 'diff-sync',
	oneDriveRefreshToken: '',
	oneDriveAccessToken: '',
	oneDriveTokenExpiry: 0,
	oneDriveAccount: '',

	oneDriveRequestsPerMinute: 120,
	oneDriveMinRequestIntervalMs: 50,
	oneDriveDailyQuotaMb: 0,
	oneDriveUsageDay: '',
	oneDriveUsageBytes: 0,

	encryptionEnabled: false,
	encryptionSalt: '',
	encryptionIterations: 0,
	encryptionVerifier: '',

	autoSyncOnStart: true,
	autoSyncIntervalMinutes: 30,
	syncOnFileChange: false,
	syncOnFileChangeDelayMs: 20_000,

	excludePatterns: [...DEFAULT_EXCLUDE_PATTERNS],
	requestConcurrency: 4,
	chunkSizeKb: 8,
	verifyDownloads: true,
	allowMassDelete: false,
	conflictStrategy: 'time',
	maxFileSizeKb: 50 * 1024,

	keepHistory: true,
	historyLimit: DEFAULT_RETENTION,
	deviceName: '',
	vaultId: null,

	showStatusBar: true,
	showPanelOnStart: false,
	verboseLogging: false,
};

/** Validate and coerce persisted data (settings.json is user-editable). */
export function normalizeSettings(raw: unknown): SyncSettings {
	const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<SyncSettings>;
	const settings: SyncSettings = { ...DEFAULT_SETTINGS };

	const str = (value: unknown, fallback: string): string =>
		typeof value === 'string' ? value : fallback;
	const bool = (value: unknown, fallback: boolean): boolean =>
		typeof value === 'boolean' ? value : fallback;
	const num = (value: unknown, fallback: number, min: number, max: number): number => {
		if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
		return Math.min(max, Math.max(min, value));
	};

	settings.backend = input.backend === 'onedrive' ? 'onedrive' : 'webdav';

	settings.serverUrl = str(input.serverUrl, settings.serverUrl).trim();
	settings.username = str(input.username, settings.username);
	settings.password = str(input.password, settings.password);
	settings.remoteDir = str(input.remoteDir, settings.remoteDir).trim() || 'diff-sync';

	settings.oneDriveUseCustomClientId = bool(
		input.oneDriveUseCustomClientId,
		settings.oneDriveUseCustomClientId,
	);
	settings.oneDriveClientId = str(input.oneDriveClientId, '').trim();
	const tenant = str(input.oneDriveTenant, 'common').trim();
	settings.oneDriveTenant =
		tenant === 'consumers' || tenant === 'organizations' ? tenant : 'common';
	settings.oneDriveScopeMode = input.oneDriveScopeMode === 'drive' ? 'drive' : 'appfolder';
	settings.oneDriveFolder = str(input.oneDriveFolder, 'diff-sync').trim() || 'diff-sync';
	settings.oneDriveRefreshToken = str(input.oneDriveRefreshToken, '');
	settings.oneDriveAccessToken = str(input.oneDriveAccessToken, '');
	settings.oneDriveTokenExpiry = num(input.oneDriveTokenExpiry, 0, 0, Number.MAX_SAFE_INTEGER);
	settings.oneDriveAccount = str(input.oneDriveAccount, '');
	settings.oneDriveRequestsPerMinute = num(
		input.oneDriveRequestsPerMinute,
		settings.oneDriveRequestsPerMinute,
		30,
		1200,
	);
	settings.oneDriveMinRequestIntervalMs = num(
		input.oneDriveMinRequestIntervalMs,
		settings.oneDriveMinRequestIntervalMs,
		0,
		1_000,
	);
	settings.oneDriveDailyQuotaMb = num(
		input.oneDriveDailyQuotaMb,
		settings.oneDriveDailyQuotaMb,
		0,
		102_400,
	);
	settings.oneDriveUsageDay = str(input.oneDriveUsageDay, '');
	settings.oneDriveUsageBytes = num(
		input.oneDriveUsageBytes,
		0,
		0,
		Number.MAX_SAFE_INTEGER,
	);

	settings.conflictStrategy = input.conflictStrategy === 'size' ? 'size' : 'time';
	settings.encryptionEnabled = bool(input.encryptionEnabled, settings.encryptionEnabled);
	settings.encryptionSalt = str(input.encryptionSalt, '');
	settings.encryptionIterations = num(input.encryptionIterations, 0, 0, 2_000_000);
	settings.encryptionVerifier = str(input.encryptionVerifier, '');

	settings.autoSyncOnStart = bool(input.autoSyncOnStart, settings.autoSyncOnStart);
	settings.autoSyncIntervalMinutes = num(
		input.autoSyncIntervalMinutes,
		settings.autoSyncIntervalMinutes,
		0,
		24 * 60,
	);
	settings.syncOnFileChange = bool(input.syncOnFileChange, settings.syncOnFileChange);
	settings.syncOnFileChangeDelayMs = num(
		input.syncOnFileChangeDelayMs,
		settings.syncOnFileChangeDelayMs,
		2_000,
		10 * 60_000,
	);

	if (Array.isArray(input.excludePatterns)) {
		settings.excludePatterns = input.excludePatterns.filter(
			(pattern): pattern is string => typeof pattern === 'string',
		);
	}

	settings.requestConcurrency = num(input.requestConcurrency, settings.requestConcurrency, 1, 16);
	settings.chunkSizeKb = num(input.chunkSizeKb, settings.chunkSizeKb, 2, 64);
	settings.verifyDownloads = bool(input.verifyDownloads, settings.verifyDownloads);
	settings.allowMassDelete = bool(input.allowMassDelete, settings.allowMassDelete);
	settings.maxFileSizeKb = num(input.maxFileSizeKb, settings.maxFileSizeKb, 0, 10 * 1024 * 1024);

	settings.keepHistory = bool(input.keepHistory, settings.keepHistory);
	settings.historyLimit = num(input.historyLimit, settings.historyLimit, 1, 500);
	settings.deviceName = str(input.deviceName, settings.deviceName);
	settings.vaultId = typeof input.vaultId === 'string' && input.vaultId ? input.vaultId : null;

	settings.showStatusBar = bool(input.showStatusBar, settings.showStatusBar);
	settings.showPanelOnStart = bool(input.showPanelOnStart, settings.showPanelOnStart);
	settings.verboseLogging = bool(input.verboseLogging, settings.verboseLogging);

	return settings;
}

export function chunkerConfigFor(settings: SyncSettings): ChunkerConfig {
	const avg = Math.max(2, settings.chunkSizeKb) * 1024;
	return {
		minSize: Math.max(512, Math.floor(avg / 4)),
		avgSize: avg,
		maxSize: avg * 4,
	};
}

export function isConfigured(settings: SyncSettings): boolean {
	if (settings.backend === 'onedrive') {
		const clientId = settings.oneDriveUseCustomClientId
			? settings.oneDriveClientId.trim()
			: DEFAULT_ONEDRIVE_CLIENT_ID;
		return Boolean(clientId && settings.oneDriveRefreshToken.trim());
	}
	return settings.serverUrl.trim().length > 0 && settings.remoteDir.trim().length > 0;
}

export { DEFAULT_CHUNKER };
