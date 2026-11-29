import { utf8Decode, utf8Encode } from './bytes';
import { t } from './i18n';
import { DEFAULT_GRAPH_BASE, OneDriveAuth, OneDriveScopeMode } from './onedrive-auth';
import { OneDriveQuota, OneDriveQuotaOptions } from './onedrive-quota';
import {
	PutOptions,
	PutResult,
	RemoteClient,
	RemoteError,
	RemoteFileWithEtag,
	RemoteStat,
} from './remote-client';
import { sleep } from './util';
import { normalizeEtag } from './webdav';
import type { HttpTransport, HttpResponse } from './webdav';

export interface OneDriveClientConfig {
	scopeMode: OneDriveScopeMode;
	/** Folder inside the app folder / drive root, e.g. `diff-sync`. */
	driveFolder: string;
	auth: OneDriveAuth;
	transport: HttpTransport;
	graphBaseUrl?: string;
	/** Optional client-side request/byte quota. */
	quota?: OneDriveQuotaOptions;
}

interface DriveItem {
	id?: string;
	eTag?: string;
	size?: number;
	'@microsoft.graph.downloadUrl'?: string;
	error?: { code?: string; message?: string };
}

const MAX_PATH_LENGTH = 380;
const FORBIDDEN_SEGMENT_CHARS = /[\\/:*?"<>|]/;
const MAX_RETRIES = 6;
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Microsoft Graph implementation of the remote contract.
 *
 * Chunks are stored flat (`chunks/<id>`) because creating shard folders costs
 * two Graph requests each and dominates a first sync; a flat folder needs only
 * one directory.
 */
export class OneDriveClient implements RemoteClient {
	readonly chunkLayout = 'flat' as const;
	readonly conditionalWritesSupported = true;

	private readonly graphBase: string;
	private readonly driveBase: string;
	private readonly folderSegments: string[];
	private readonly quota: OneDriveQuota | null;
	private rootId: string | null = null;
	private readonly knownFolders = new Set<string>();
	private readonly folderInflight = new Map<string, Promise<void>>();
	private readonly idByPath = new Map<string, string>();

	constructor(private readonly config: OneDriveClientConfig) {
		this.graphBase = (config.graphBaseUrl ?? DEFAULT_GRAPH_BASE).replace(/\/+$/, '');
		this.driveBase =
			config.scopeMode === 'appfolder'
				? `${this.graphBase}/me/drive/special/approot`
				: `${this.graphBase}/me/drive/root`;
		this.folderSegments = config.driveFolder
			.split('/')
			.map((segment) => segment.trim())
			.filter((segment) => segment.length > 0);
		this.quota = config.quota ? new OneDriveQuota(config.quota) : null;
	}

	get rootUrl(): string {
		const folder = this.folderSegments.map(encodeURIComponent).join('/');
		return folder ? `onedrive:/${folder}` : 'onedrive:';
	}

	urlFor(...segments: readonly string[]): string {
		const parts = segments
			.flatMap((segment) => segment.split('/'))
			.filter((segment) => segment.length > 0)
			.map(encodeURIComponent);
		return [this.rootUrl, ...parts].join('/');
	}

	// ------------------------------------------------------------- transport

	async ensureCollection(url: string, force = false): Promise<void> {
		const path = this.pathOf(url);
		if (force) {
			this.knownFolders.clear();
			this.idByPath.clear();
			this.rootId = null;
		}
		await this.ensureFolder(path, force);
	}

	async get(url: string, _timeoutMs?: number): Promise<Uint8Array | null> {
		const file = await this.download(this.pathOf(url), url);
		return file?.response.bytes ?? null;
	}

	async getWithEtag(url: string, _timeoutMs?: number): Promise<RemoteFileWithEtag | null> {
		const file = await this.download(this.pathOf(url), url);
		if (!file) return null;
		return { body: file.response.bytes, etag: file.etag };
	}

	/**
	 * Download through `@microsoft.graph.downloadUrl` instead of `/content`.
	 *
	 * `/content` answers with a 302 to a pre-authenticated download host.
	 * Obsidian's `requestUrl` forwards the `Authorization` header across that
	 * redirect, and the download host rejects a Graph bearer token with 401.
	 * Using the metadata-provided URL without auth avoids the redirect entirely.
	 */
	private async download(
		path: string,
		url: string,
	): Promise<{ response: HttpResponse; etag: string | null } | null> {
		const meta = await this.metadata(path);
		if (!meta?.item) return null;
		const downloadUrl = meta.item['@microsoft.graph.downloadUrl'];
		const response = downloadUrl
			? await this.request(downloadUrl, { method: 'GET', auth: false })
			: await this.request(await this.contentUrl(path), { method: 'GET' });
		if (response.status === 404) return null;
		this.assertOk(response, 'GET', url);
		return { response, etag: normalizeEtag(meta.item.eTag ?? null) };
	}

	async put(url: string, body: Uint8Array, options: PutOptions = {}): Promise<PutResult> {
		const path = this.pathOf(url);
		const contentType = options.contentType ?? 'application/octet-stream';

		if (options.createOnly) {
			const target = `${await this.contentUrl(path)}?@microsoft.graph.conflictBehavior=fail`;
			const response = await this.request(target, {
				method: 'PUT',
				headers: { 'Content-Type': contentType },
				body,
			});
			if (response.status === 409 || response.status === 412 || this.isNameExists(response)) {
				return { ok: false, created: false };
			}
			this.assertOk(response, 'PUT', url);
			return this.readPutResult(response, path);
		}

		if (options.ifMatch) {
			const meta = await this.metadata(path);
			if (!meta?.item?.id) {
				// The file this write expects to update is gone.
				return { ok: false, created: false };
			}
			const current = normalizeEtag(meta.item.eTag ?? null);
			if (current && current !== options.ifMatch) {
				return { ok: false, created: false };
			}
			const target = `${this.graphBase}/me/drive/items/${encodeURIComponent(meta.item.id)}/content`;
			const response = await this.request(target, {
				method: 'PUT',
				headers: { 'Content-Type': contentType, 'If-Match': options.ifMatch },
				body,
			});
			if (response.status === 412) return { ok: false, created: false };
			this.assertOk(response, 'PUT', url);
			return this.readPutResult(response, path);
		}

		const response = await this.request(await this.contentUrl(path), {
			method: 'PUT',
			headers: { 'Content-Type': contentType },
			body,
		});
		this.assertOk(response, 'PUT', url);
		return this.readPutResult(response, path);
	}

	async head(url: string): Promise<RemoteStat | null> {
		const meta = await this.metadata(this.pathOf(url));
		if (!meta?.item) return null;
		return {
			size: Number(meta.item.size ?? 0),
			etag: normalizeEtag(meta.item.eTag ?? null),
		};
	}

	async delete(url: string): Promise<boolean> {
		const path = this.pathOf(url);
		const meta = await this.metadata(path);
		if (!meta?.item?.id) return false;
		const response = await this.request(
			`${this.graphBase}/me/drive/items/${encodeURIComponent(meta.item.id)}`,
			{ method: 'DELETE', retries: 1 },
		);
		if (response.status === 404) return false;
		this.assertOk(response, 'DELETE', url);
		this.idByPath.delete(path);
		return true;
	}

	// ------------------------------------------------------------- internals

	private pathOf(url: string): string {
		if (url === this.rootUrl) return '';
		const prefix = this.rootUrl.endsWith('/') ? this.rootUrl : `${this.rootUrl}/`;
		if (!url.startsWith(prefix)) {
			throw new RemoteError(t('onedrive.error.path', { path: url }), 400, url);
		}
		const path = url
			.slice(prefix.length)
			.split('/')
			.map((segment) => decodeURIComponent(segment))
			.join('/');
		this.assertSafePath(path);
		return path;
	}

	private assertSafePath(path: string): void {
		if (!path) return;
		for (const segment of path.split('/')) {
			if (
				!segment ||
				segment === '.' ||
				segment === '..' ||
				segment.length > 255 ||
				FORBIDDEN_SEGMENT_CHARS.test(segment) ||
				hasControlCharacters(segment) ||
				/[ .]$/.test(segment)
			) {
				throw new RemoteError(t('onedrive.error.path', { path }), 400, path);
			}
		}
		if (this.fullPath(path).length > MAX_PATH_LENGTH) {
			throw new RemoteError(t('onedrive.error.path', { path }), 400, path);
		}
	}

	private fullPath(path: string): string {
		return [...this.folderSegments, ...path.split('/').filter(Boolean)].join('/');
	}

	private encodeGraphPath(path: string): string {
		return path
			.split('/')
			.filter(Boolean)
			.map(encodeURIComponent)
			.join('/');
	}

	private async rootItemId(): Promise<string> {
		if (this.rootId) return this.rootId;
		const response = await this.request(this.driveBase, { method: 'GET' });
		this.assertOk(response, 'GET', this.driveBase);
		const item = this.parseJson<DriveItem>(response.bytes);
		if (!item?.id) {
			throw new RemoteError(t('onedrive.error.parentMissing', { path: this.rootUrl }), 404, this.driveBase);
		}
		this.rootId = item.id;
		return item.id;
	}

	private async itemUrl(path: string): Promise<string> {
		const id = await this.rootItemId();
		const full = this.fullPath(path);
		return full
			? `${this.graphBase}/me/drive/items/${encodeURIComponent(id)}:/${this.encodeGraphPath(full)}`
			: `${this.graphBase}/me/drive/items/${encodeURIComponent(id)}`;
	}

	private async contentUrl(path: string): Promise<string> {
		const full = this.fullPath(path);
		const base = await this.itemUrl(path);
		return full ? `${base}:/content` : `${base}/content`;
	}

	private async childrenUrl(parentPath: string): Promise<string> {
		const full = this.fullPath(parentPath);
		const base = await this.itemUrl(parentPath);
		return full ? `${base}:/children` : `${base}/children`;
	}

	private async metadata(path: string): Promise<{ item: DriveItem | null } | null> {
		const url = await this.itemUrl(path);
		const response = await this.request(url, { method: 'GET' });
		if (response.status === 404) return null;
		this.assertOk(response, 'GET', url);
		return { item: this.parseJson<DriveItem>(response.bytes) };
	}

	private ensureFolder(path: string, force: boolean): Promise<void> {
		if (!force && this.knownFolders.has(path)) return Promise.resolve();
		const key = `${force ? 'force:' : ''}${path}`;
		const existing = this.folderInflight.get(key);
		if (existing) return existing;
		const task = this.ensureFolderInner(path, force).finally(() => {
			this.folderInflight.delete(key);
		});
		this.folderInflight.set(key, task);
		return task;
	}

	private async ensureFolderInner(path: string, force: boolean): Promise<void> {
		if (!force && this.knownFolders.has(path)) return;
		if (!path) {
			await this.ensurePrefixFolders();
			this.knownFolders.add('');
			return;
		}
		await this.ensureFolder('', false);
		const cut = path.lastIndexOf('/');
		const parent = cut >= 0 ? path.slice(0, cut) : '';
		await this.ensureFolder(parent, false);
		const name = cut >= 0 ? path.slice(cut + 1) : path;
		await this.createFolder(await this.childrenUrl(parent), name);
		this.knownFolders.add(path);
	}

	private async ensurePrefixFolders(): Promise<void> {
		await this.rootItemId();
		let prefix = '';
		for (const segment of this.folderSegments) {
			const next = prefix ? `${prefix}/${segment}` : segment;
			if (!this.knownFolders.has(`prefix:${next}`)) {
				const base = prefix
					? `${this.graphBase}/me/drive/items/${encodeURIComponent(this.rootId ?? '')}:/${this.encodeGraphPath(prefix)}:/children`
					: `${this.graphBase}/me/drive/items/${encodeURIComponent(this.rootId ?? '')}/children`;
				await this.createFolder(base, segment);
				this.knownFolders.add(`prefix:${next}`);
			}
			prefix = next;
		}
	}

	private async createFolder(childrenUrl: string, name: string): Promise<void> {
		const response = await this.request(childrenUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: utf8Encode(
				JSON.stringify({
					name,
					folder: {},
					'@microsoft.graph.conflictBehavior': 'fail',
				}),
			),
		});
		if (response.status === 409 || this.isNameExists(response)) return;
		if (response.status === 404) {
			throw new RemoteError(t('onedrive.error.parentMissing', { path: childrenUrl }), 404, childrenUrl);
		}
		this.assertOk(response, 'POST', childrenUrl);
	}

	private readPutResult(response: HttpResponse, path: string): PutResult {
		const item = this.parseJson<DriveItem>(response.bytes);
		if (item?.id) this.idByPath.set(path, item.id);
		return {
			ok: true,
			created: response.status === 201,
			etag: normalizeEtag(item?.eTag ?? null),
		};
	}

	private assertOk(response: HttpResponse, method: string, target: string): void {
		if (response.status >= 200 && response.status < 300) return;
		const body = this.parseJson<DriveItem>(response.bytes);
		const detail = body?.error?.message || body?.error?.code;
		const message = detail
			? `${method} ${target} -> ${response.status}: ${detail}`
			: `${method} ${target} -> ${response.status}`;
		throw new RemoteError(message, response.status, target);
	}

	private isNameExists(response: HttpResponse): boolean {
		if (response.status !== 400 && response.status !== 409) return false;
		const body = this.parseJson<DriveItem>(response.bytes);
		return body?.error?.code === 'nameAlreadyExists';
	}

	private parseJson<T>(bytes: Uint8Array): T | null {
		try {
			return JSON.parse(utf8Decode(bytes)) as T;
		} catch {
			return null;
		}
	}

	private async request(
		url: string,
		options: {
			method: string;
			headers?: Record<string, string>;
			body?: Uint8Array;
			auth?: boolean;
			retries?: number;
		},
	): Promise<HttpResponse> {
		const retries = options.retries ?? MAX_RETRIES;
		let refreshed = false;
		let attempt = 0;
		for (;;) {
			await this.quota?.acquire();
			const headers: Record<string, string> = { ...(options.headers ?? {}) };
			if (options.auth !== false) {
				headers.Authorization = `Bearer ${await this.config.auth.ensureAccessToken()}`;
			}
			let response: HttpResponse;
			try {
				response = await this.config.transport({
					url,
					method: options.method,
					headers,
					body: options.body,
					timeoutMs: REQUEST_TIMEOUT_MS,
				});
			} catch (error) {
				if (attempt >= retries) {
					const detail = error instanceof Error ? error.message : String(error);
					throw new RemoteError(detail, 0, url);
				}
				await sleep(Math.min(30_000, 1_000 * Math.pow(2, attempt)));
				attempt++;
				continue;
			}
			// Count real traffic before status handling: a retry sends the body again.
			this.quota?.recordBytes((options.body?.length ?? 0) + response.bytes.length);
			if (response.status === 401 && options.auth !== false && !refreshed) {
				refreshed = true;
				await this.config.auth.ensureAccessToken(true);
				continue;
			}
			if (isRetryable(response.status) && attempt < retries) {
				const retryAfterMs =
					parseRetryAfter(response.headers['retry-after']) ??
					Math.min(30_000, 1_000 * Math.pow(2, attempt));
				if (this.quota) this.quota.setCooldown(retryAfterMs);
				else await sleep(retryAfterMs);
				attempt++;
				continue;
			}
			return response;
		}
	}
}

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) < 0x20) return true;
	}
	return false;
}

function isRetryable(status: number): boolean {
	return status === 429 || status === 503 || status === 502 || status === 504;
}

function parseRetryAfter(value: string | undefined): number | null {
	if (!value) return null;
	// Graph throttling can ask for minutes (135s observed on a personal drive);
	// cap at 5 minutes so a malformed header cannot stall sync indefinitely.
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(300_000, seconds * 1_000);
	const date = Date.parse(value);
	if (Number.isFinite(date)) return Math.min(300_000, Math.max(0, date - Date.now()));
	return null;
}
