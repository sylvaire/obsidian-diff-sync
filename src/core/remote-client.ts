/**
 * The remote storage contract the sync engine works against.
 *
 * `RemoteStore` is written against this interface, not a concrete WebDAV
 * client, so the same diff/merge engine can run on WebDAV or OneDrive. The
 * engine itself only sees `RemoteStore`.
 *
 * `url`/`urlFor` are intentionally opaque keys: for WebDAV they are absolute
 * HTTP URLs, for OneDrive they are internal path keys. Callers must treat them
 * as handles and only pass them back to the same client.
 */
export class RemoteError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly target?: string,
	) {
		super(message);
		this.name = 'RemoteError';
	}

	get notFound(): boolean {
		return this.status === 404;
	}

	get preconditionFailed(): boolean {
		return this.status === 412;
	}

	get unauthorized(): boolean {
		return this.status === 401 || this.status === 403;
	}
}

export interface PutOptions {
	ifMatch?: string | null;
	contentType?: string;
	createOnly?: boolean;
}

export interface PutResult {
	ok: boolean;
	created: boolean;
	/** Validator returned by the write when the backend exposes one. */
	etag?: string | null;
}

export interface RemoteStat {
	size: number;
	etag: string | null;
}

export interface RemoteFileWithEtag {
	body: Uint8Array;
	etag: string | null;
}

export interface RemoteClient {
	/** Root of this sync's namespace, used as an opaque key. */
	readonly rootUrl: string;
	/**
	 * `sharded` stores chunks under `chunks/<2 hex>/<id>` (WebDAV, where huge
	 * directories hurt listing tools). `flat` stores `chunks/<id>` (OneDrive,
	 * whose path API makes directory creation the dominant first-sync cost).
	 */
	readonly chunkLayout?: 'sharded' | 'flat';
	/** `null` = not observed yet; `false` = server ignores preconditions. */
	readonly conditionalWritesSupported: boolean | null;

	urlFor(...segments: readonly string[]): string;
	ensureCollection(url: string, force?: boolean): Promise<void>;
	get(url: string, timeoutMs?: number): Promise<Uint8Array | null>;
	getWithEtag(url: string, timeoutMs?: number): Promise<RemoteFileWithEtag | null>;
	put(url: string, body: Uint8Array, options?: PutOptions): Promise<PutResult>;
	head(url: string): Promise<RemoteStat | null>;
	delete(url: string): Promise<boolean>;
}
