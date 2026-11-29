import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { t } from './i18n';
import { OneDriveAuthError } from './onedrive-auth';

export interface LoopbackCode {
	code: string;
	state: string;
}

/**
 * Short-lived local HTTP server used as the OAuth redirect target.
 *
 * Azure app registrations add `http://localhost` under "Mobile and desktop
 * applications"; the port is chosen at runtime and the browser is sent to
 * `http://localhost:<port>`. PKCE still protects the code if another local
 * process guesses the port, and the `state` value is checked before exchange.
 */
export class OneDriveLoopback {
	private port = 0;
	private waiter: { resolve: (value: LoopbackCode) => void; reject: (error: Error) => void } | null =
		null;
	private result: LoopbackCode | null = null;
	private failure: Error | null = null;
	private timer: number | null = null;
	private closed = false;

	private constructor(private readonly server: Server) {
		server.on('request', (req, res) => this.handle(req, res));
	}

	static async start(): Promise<OneDriveLoopback> {
		const server = createServer();
		const loopback = new OneDriveLoopback(server);
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				resolve();
			});
		});
		loopback.port = (server.address() as AddressInfo).port;
		return loopback;
	}

	get redirectUri(): string {
		return `http://localhost:${this.port}`;
	}

	waitForCode(timeoutMs = 5 * 60_000): Promise<LoopbackCode> {
		if (this.result) return Promise.resolve(this.result);
		if (this.failure) return Promise.reject(this.failure);
		if (this.closed) {
			return Promise.reject(
				new OneDriveAuthError(t('onedrive.error.redirectTimeout'), 'redirect_timeout'),
			);
		}
		return new Promise<LoopbackCode>((resolve, reject) => {
			this.waiter = { resolve, reject };
			this.timer = window.setTimeout(() => {
				this.fail(
					new OneDriveAuthError(t('onedrive.error.redirectTimeout'), 'redirect_timeout'),
				);
				this.close();
			}, timeoutMs);
		});
	}

	cancel(): void {
		const error = new Error('Aborted');
		error.name = 'AbortError';
		this.fail(error);
		this.close();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.clearTimer();
		if (!this.result && !this.failure) {
			this.fail(
				new OneDriveAuthError(t('onedrive.error.redirectTimeout'), 'redirect_timeout'),
			);
		}
		try {
			this.server.close();
			this.server.closeAllConnections?.();
		} catch {
			// Already closed.
		}
	}

	private handle(req: IncomingMessage, res: ServerResponse): void {
		const url = new URL(req.url ?? '/', 'http://localhost');
		if (req.method !== 'GET' || (url.pathname !== '/' && url.pathname !== '/callback')) {
			this.sendHtml(res, 404, t('onedrive.redirect.errorTitle'), t('onedrive.error.redirectMissingCode'));
			return;
		}
		if (this.result || this.closed) {
			this.sendHtml(res, 200, t('onedrive.redirect.successTitle'), t('onedrive.redirect.successBody'));
			return;
		}

		const error = url.searchParams.get('error');
		const description = url.searchParams.get('error_description') ?? error ?? '';
		if (error) {
			this.sendHtml(res, 200, t('onedrive.redirect.errorTitle'), description);
			this.fail(
				new OneDriveAuthError(t('onedrive.error.redirectFailed', { detail: description }), error),
			);
			window.setTimeout(() => this.close(), 0);
			return;
		}

		const code = url.searchParams.get('code');
		const state = url.searchParams.get('state');
		if (!code || !state) {
			this.sendHtml(
				res,
				200,
				t('onedrive.redirect.errorTitle'),
				t('onedrive.error.redirectMissingCode'),
			);
			this.fail(
				new OneDriveAuthError(t('onedrive.error.redirectMissingCode'), 'missing_code'),
			);
			window.setTimeout(() => this.close(), 0);
			return;
		}

		this.sendHtml(res, 200, t('onedrive.redirect.successTitle'), t('onedrive.redirect.successBody'));
		this.settle({ code, state });
		window.setTimeout(() => this.close(), 0);
	}

	private settle(value: LoopbackCode): void {
		this.result = value;
		this.clearTimer();
		const waiter = this.waiter;
		this.waiter = null;
		waiter?.resolve(value);
	}

	private fail(error: Error): void {
		this.failure = error;
		this.clearTimer();
		const waiter = this.waiter;
		this.waiter = null;
		waiter?.reject(error);
	}

	private clearTimer(): void {
		if (!this.timer) return;
		window.clearTimeout(this.timer);
		this.timer = null;
	}

	private sendHtml(res: ServerResponse, status: number, title: string, body: string): void {
		const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f5f5f5;color:#222;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
main{background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.08);padding:32px 40px;max-width:520px;text-align:center}
h1{font-size:1.35rem;margin:0 0 12px}p{color:#555;line-height:1.55;margin:0}
small{color:#999}
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p><p><small>Diff Sync · OneDrive</small></p></main>
<script>window.setTimeout(function(){try{window.close()}catch(e){}},1200)</script>
</body></html>`;
		res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
		res.end(html);
	}
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}
