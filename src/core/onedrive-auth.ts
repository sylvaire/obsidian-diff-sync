import { base64Encode, utf8Decode, utf8Encode } from './bytes';
import { sha256 } from './hash';
import { t } from './i18n';
import { sleep } from './util';
import type { HttpTransport } from './webdav';

export const DEFAULT_LOGIN_BASE = 'https://login.microsoftonline.com';
export const DEFAULT_GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

/**
 * Built-in public client app registration for the plugin. Client IDs are not
 * secrets; users can override this with their own registration in settings.
 */
export const DEFAULT_ONEDRIVE_CLIENT_ID = 'f02641a3-370d-456a-9cf4-e692f2cb2ccd';

export type OneDriveScopeMode = 'appfolder' | 'drive';

export interface OneDriveTokenState {
	accessToken: string;
	refreshToken: string;
	/** Epoch milliseconds. */
	expiresAt: number;
	account: string;
}

export interface OneDriveAuthConfig {
	clientId: string;
	/** `common`, `consumers`, `organizations`, or a tenant id. */
	tenant: string;
	scopeMode: OneDriveScopeMode;
	loginBaseUrl?: string;
	graphBaseUrl?: string;
	transport: HttpTransport;
	get: () => OneDriveTokenState | null;
	save: (state: OneDriveTokenState | null) => Promise<void>;
}

export interface DeviceCodeInfo {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	intervalMs: number;
	expiresInMs: number;
}

export interface AuthorizationRequest {
	/** Microsoft authorization URL to open in the system browser. */
	url: string;
	state: string;
	codeVerifier: string;
	redirectUri: string;
}

export class OneDriveAuthError extends Error {
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message);
		this.name = 'OneDriveAuthError';
	}
}

interface TokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	error?: string;
	error_description?: string;
}

interface DeviceCodeResponse {
	device_code?: string;
	user_code?: string;
	verification_uri?: string;
	interval?: number;
	expires_in?: number;
	error?: string;
	error_description?: string;
}

/**
 * OAuth 2.0 device-code flow for a public client. No redirect URI and no MSAL:
 * the user opens a Microsoft page, types a short code, and the plugin polls the
 * token endpoint. `offline_access` yields a refresh token so later syncs are
 * silent.
 */
export class OneDriveAuth {
	private readonly loginBase: string;
	private readonly graphBase: string;
	private refreshInFlight: Promise<string> | null = null;

	constructor(private readonly config: OneDriveAuthConfig) {
		this.loginBase = (config.loginBaseUrl ?? DEFAULT_LOGIN_BASE).replace(/\/+$/, '');
		this.graphBase = (config.graphBaseUrl ?? DEFAULT_GRAPH_BASE).replace(/\/+$/, '');
	}

	get scope(): string {
		return this.config.scopeMode === 'appfolder'
			? 'offline_access Files.ReadWrite.AppFolder User.Read'
			: 'offline_access Files.ReadWrite.All User.Read';
	}

	private get authorizeUrl(): string {
		return `${this.loginBase}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/authorize`;
	}

	private get tokenUrl(): string {
		return `${this.loginBase}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/token`;
	}

	/**
	 * Authorization-code + PKCE request. The caller owns the loopback server
	 * and passes its `redirectUri`; the browser will come back there with a
	 * `code` that must be exchanged by {@link completeAuthorization}.
	 */
	async beginAuthorization(redirectUri: string): Promise<AuthorizationRequest> {
		if (!this.config.clientId.trim()) {
			throw new OneDriveAuthError(t('onedrive.error.missingClientId'), 'missing_client_id');
		}
		const state = base64Url(randomBytes(24));
		const codeVerifier = base64Url(randomBytes(32));
		const codeChallenge = base64Url(await sha256(utf8Encode(codeVerifier)));
		const params = new URLSearchParams({
			client_id: this.config.clientId.trim(),
			response_type: 'code',
			redirect_uri: redirectUri,
			response_mode: 'query',
			scope: this.scope,
			state,
			code_challenge: codeChallenge,
			code_challenge_method: 'S256',
			prompt: 'select_account',
		});
		return {
			// `+` is valid form encoding but is safer as %20 in a browser URL.
			url: `${this.authorizeUrl}?${params.toString().replace(/\+/g, '%20')}`,
			state,
			codeVerifier,
			redirectUri,
		};
	}

	async completeAuthorization(params: {
		code: string;
		state: string;
		expectedState: string;
		codeVerifier: string;
		redirectUri: string;
	}): Promise<OneDriveTokenState> {
		if (!params.state || params.state !== params.expectedState) {
			throw new OneDriveAuthError(t('onedrive.error.stateMismatch'), 'state_mismatch');
		}
		const response = await this.postForm(this.tokenUrl, {
			grant_type: 'authorization_code',
			client_id: this.config.clientId.trim(),
			code: params.code,
			redirect_uri: params.redirectUri,
			code_verifier: params.codeVerifier,
			scope: this.scope,
		});
		const body = this.parseJson<TokenResponse>(response.bytes);
		if (!isOk(response.status) || !body?.access_token) {
			const detail = this.describe(body, response.status);
			const message = /AADSTS50011|redirect_uri/i.test(detail)
				? t('onedrive.error.redirectUri', { detail })
				: t('onedrive.error.token', { detail });
			throw new OneDriveAuthError(message, body?.error ?? 'authorization_code_failed');
		}
		return this.finish(body);
	}

	async startDeviceCode(): Promise<DeviceCodeInfo> {
		if (!this.config.clientId.trim()) {
			throw new OneDriveAuthError(t('onedrive.error.missingClientId'), 'missing_client_id');
		}
		const response = await this.postForm(`${this.loginBase}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/devicecode`, {
			client_id: this.config.clientId.trim(),
			scope: this.scope,
		});
		const body = this.parseJson<DeviceCodeResponse>(response.bytes);
		if (!isOk(response.status) || !body?.device_code || !body.user_code) {
			throw new OneDriveAuthError(
				t('onedrive.error.deviceCode', { detail: this.describe(body, response.status) }),
				'device_code_failed',
			);
		}
		return {
			deviceCode: body.device_code,
			userCode: body.user_code,
			verificationUri: body.verification_uri ?? 'https://microsoft.com/devicelogin',
			intervalMs: Math.max(1_000, (body.interval ?? 5) * 1_000),
			expiresInMs: Math.max(60_000, (body.expires_in ?? 900) * 1_000),
		};
	}

	async poll(info: DeviceCodeInfo, signal?: AbortSignal): Promise<OneDriveTokenState> {
		const deadline = Date.now() + info.expiresInMs;
		let interval = info.intervalMs;
		for (;;) {
			throwIfAborted(signal);
			if (Date.now() > deadline) {
				throw new OneDriveAuthError(t('onedrive.error.expired'), 'expired_token');
			}
			const response = await this.postForm(`${this.loginBase}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/token`, {
				grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
				client_id: this.config.clientId.trim(),
				device_code: info.deviceCode,
			});
			const body = this.parseJson<TokenResponse>(response.bytes);
			if (isOk(response.status) && body?.access_token) {
				return this.finish(body);
			}
			switch (body?.error) {
				case 'authorization_pending':
					await sleepWithSignal(interval, signal);
					break;
				case 'slow_down':
					interval += 5_000;
					await sleepWithSignal(interval, signal);
					break;
				case 'expired_token':
					throw new OneDriveAuthError(t('onedrive.error.expired'), 'expired_token');
				case 'authorization_declined':
					throw new OneDriveAuthError(t('onedrive.error.declined'), 'authorization_declined');
				default:
					throw new OneDriveAuthError(
						t('onedrive.error.token', { detail: this.describe(body, response.status) }),
						body?.error ?? 'token_failed',
					);
			}
		}
	}

	/** Returns a valid access token, refreshing it shortly before expiry. */
	async ensureAccessToken(force = false): Promise<string> {
		const state = this.config.get();
		if (!state) {
			throw new OneDriveAuthError(t('onedrive.error.notSignedIn'), 'not_signed_in');
		}
		if (!force && state.accessToken && state.expiresAt > Date.now() + 120_000) {
			return state.accessToken;
		}
		if (!state.refreshToken) {
			await this.config.save(null);
			throw new OneDriveAuthError(t('onedrive.error.invalidGrant'), 'invalid_grant');
		}
		if (!this.refreshInFlight) {
			this.refreshInFlight = this.refresh(state.refreshToken).finally(() => {
				this.refreshInFlight = null;
			});
		}
		return this.refreshInFlight;
	}

	async signOut(): Promise<void> {
		await this.config.save(null);
	}

	private async refresh(refreshToken: string): Promise<string> {
		const response = await this.postForm(`${this.loginBase}/${encodeURIComponent(this.config.tenant)}/oauth2/v2.0/token`, {
			grant_type: 'refresh_token',
			client_id: this.config.clientId.trim(),
			refresh_token: refreshToken,
			scope: this.scope,
		});
		const body = this.parseJson<TokenResponse>(response.bytes);
		if (!isOk(response.status) || !body?.access_token) {
			if (
				body?.error === 'invalid_grant' ||
				body?.error === 'interaction_required' ||
				body?.error === 'consent_required'
			) {
				await this.config.save(null);
				throw new OneDriveAuthError(t('onedrive.error.invalidGrant'), body.error);
			}
			throw new OneDriveAuthError(
				t('onedrive.error.token', { detail: this.describe(body, response.status) }),
				body?.error ?? 'token_failed',
			);
		}
		const state = await this.finish(body, refreshToken, this.config.get()?.account ?? '');
		return state.accessToken;
	}

	private async finish(
		body: TokenResponse,
		fallbackRefreshToken = '',
		fallbackAccount = '',
	): Promise<OneDriveTokenState> {
		const accessToken = body.access_token ?? '';
		const refreshToken = body.refresh_token ?? fallbackRefreshToken;
		const expiresAt = Date.now() + Math.max(60, body.expires_in ?? 3_600) * 1_000;
		const account = await this.fetchAccount(accessToken, fallbackAccount);
		const state: OneDriveTokenState = { accessToken, refreshToken, expiresAt, account };
		await this.config.save(state);
		return state;
	}

	private async fetchAccount(accessToken: string, fallback = 'OneDrive'): Promise<string> {
		try {
			const response = await this.config.transport({
				url: `${this.graphBase}/me?$select=displayName,userPrincipalName`,
				method: 'GET',
				headers: { Authorization: `Bearer ${accessToken}` },
				timeoutMs: 30_000,
			});
			if (response.status < 200 || response.status >= 300) return fallback;
			const body = this.parseJson<{ displayName?: string; userPrincipalName?: string }>(response.bytes);
			return body?.displayName?.trim() || body?.userPrincipalName?.trim() || fallback;
		} catch {
			return fallback;
		}
	}

	private async postForm(url: string, fields: Record<string, string>) {
		const body = utf8Encode(new URLSearchParams(fields).toString());
		return this.config.transport({
			url,
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body,
			timeoutMs: 30_000,
		});
	}

	private parseJson<T>(bytes: Uint8Array): T | null {
		try {
			return JSON.parse(utf8Decode(bytes)) as T;
		} catch {
			return null;
		}
	}

	private describe(body: TokenResponse | DeviceCodeResponse | null, status: number): string {
		return body?.error_description || body?.error || `HTTP ${status}`;
	}
}

function base64Url(bytes: Uint8Array): string {
	return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	globalThis.crypto.getRandomValues(bytes);
	return bytes;
}

function isOk(status: number): boolean {
	return status >= 200 && status < 300;
}

function throwIfAborted(signal?: AbortSignal): void {	if (!signal?.aborted) return;
	const error = new Error('Aborted');
	error.name = 'AbortError';
	throw error;
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	const step = 250;
	let remaining = ms;
	while (remaining > 0) {
		throwIfAborted(signal);
		const chunk = Math.min(step, remaining);
		await sleep(chunk);
		remaining -= chunk;
	}
}
