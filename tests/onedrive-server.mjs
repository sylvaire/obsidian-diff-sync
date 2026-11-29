/**
 * Minimal Microsoft Graph + OAuth server for tests.
 *
 * Implements exactly what `OneDriveAuth` and `OneDriveClient` use: device-code
 * login, refresh tokens, drive item metadata/content/children/delete, ETags,
 * If-Match preconditions, conflictBehavior, 401/429 injection. Backed by an
 * in-memory path tree, so tests exercise the real HTTP client.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const JSON_MIME = 'application/json; charset=utf-8';

export class OneDriveServer {
	constructor(options = {}) {
		this.options = options;
		this.server = null;
		this.port = 0;
		this.seq = 0;
		this.etagSeq = 0;
		this.nodes = new Map();
		this.byId = new Map();
		this.tokens = new Set();
		this.devices = new Map();
		this.authCodes = new Map();
		this.refreshCount = 0;
		this.accessTokenCount = 0;
		this.devicePendingPolls = options.devicePendingPolls ?? 0;
		this.failNext429 = options.failNext429 ?? 0;
		this.rejectNextIfMatch = options.rejectNextIfMatch ?? 0;
		this.latencyMs = options.latencyMs ?? 0;
		this.stats = this.newStats();
		const root = this.createNode('', '', null, true, null);
		this.byId.delete(root.id);
		root.id = 'root';
		this.byId.set('root', root);
	}

	newStats() {
		return {
			requests: {},
			contentPuts: 0,
			contentGets: 0,
			metadataGets: 0,
			childrenPosts: 0,
			deletes: 0,
			throttled: 0,
			preconditionFailed: 0,
		};
	}

	resetStats() {
		this.stats = this.newStats();
	}

	get url() {
		return `http://127.0.0.1:${this.port}`;
	}

	get loginBaseUrl() {
		return `${this.url}/login`;
	}

	get graphBaseUrl() {
		return `${this.url}/v1.0`;
	}

	async start() {
		this.server = createServer((req, res) => {
			this.handle(req, res).catch((error) => {
				if (!res.headersSent) this.sendJson(res, 500, { error: { code: 'serverError', message: String(error) } });
			});
		});
		await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		this.port = this.server.address().port;
	}

	async stop() {
		await new Promise((resolve, reject) => {
			this.server?.close((error) => (error ? reject(error) : resolve()));
		});
	}

	expireAccessTokens() {
		this.tokens.clear();
	}

	keys() {
		return [...this.nodes.keys()].filter(Boolean).sort();
	}

	nodeByPath(key) {
		return this.nodes.get(key) ?? null;
	}

	// ------------------------------------------------------------------ model

	createNode(key, name, parentKey, isFolder, bytes) {
		const id = `item-${++this.seq}`;
		const node = {
			id,
			key,
			name,
			parentKey,
			isFolder,
			bytes: isFolder ? null : Buffer.from(bytes ?? []),
			etag: `"etag-${++this.etagSeq}"`,
			mtime: Date.now(),
		};
		this.nodes.set(key, node);
		this.byId.set(id, node);
		return node;
	}

	touch(node) {
		node.etag = `"etag-${++this.etagSeq}"`;
		node.mtime = Date.now();
	}

	childrenOf(key) {
		return [...this.nodes.values()].filter((node) => node.parentKey === key);
	}

	deleteTree(key) {
		for (const child of this.childrenOf(key)) this.deleteTree(child.key);
		const node = this.nodes.get(key);
		if (!node) return;
		this.nodes.delete(key);
		this.byId.delete(node.id);
	}

	keyOf(id, itemPath) {
		const base = id === 'root' ? '' : this.byId.get(id)?.key ?? '';
		return [base, itemPath].filter(Boolean).join('/');
	}

	jsonFor(node, { download = true } = {}) {
		const body = {
			id: node.id,
			name: node.name,
			size: node.isFolder ? 0 : node.bytes.length,
			eTag: node.etag,
			lastModifiedDateTime: new Date(node.mtime).toISOString(),
		};
		if (node.isFolder) body.folder = { childCount: this.childrenOf(node.key).length };
		else if (download) body['@microsoft.graph.downloadUrl'] = `${this.url}/download/${node.id}`;
		return body;
	}

	// --------------------------------------------------------------- handling

	async handle(req, res) {
		const method = req.method ?? 'GET';
		this.stats.requests[method] = (this.stats.requests[method] ?? 0) + 1;
		if (this.latencyMs) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));

		const url = new URL(req.url ?? '/', this.url);
		const pathname = url.pathname;

		if (pathname.startsWith('/login/') && pathname.endsWith('/oauth2/v2.0/devicecode') && method === 'POST') {
			return this.deviceCode(req, res);
		}
		if (pathname.startsWith('/login/') && pathname.endsWith('/oauth2/v2.0/authorize') && method === 'GET') {
			return this.authorize(req, res);
		}
		if (pathname.startsWith('/login/') && pathname.endsWith('/oauth2/v2.0/token') && method === 'POST') {
			return this.token(req, res);
		}
		if (pathname.startsWith('/download/') && method === 'GET') {
			// The real pre-authenticated download host rejects a forwarded Graph
			// bearer token with 401. Obsidian's requestUrl forwards Authorization
			// across the /content redirect, so this catches that regression.
			if (req.headers.authorization) {
				return this.sendJson(res, 401, { error: { code: 'unauthenticated', message: 'Unauthenticated' } });
			}
			const node = this.byId.get(pathname.slice('/download/'.length));
			if (!node || node.isFolder) return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
			this.stats.contentGets++;
			return this.sendBytes(res, 200, node.bytes, { ETag: node.etag });
		}

		if (!pathname.startsWith('/v1.0/')) return this.sendJson(res, 404, { error: { code: 'notFound' } });
		if (this.failNext429 > 0) {
			this.failNext429--;
			this.stats.throttled++;
			return this.sendJson(res, 429, { error: { code: 'tooManyRequests' } }, { 'Retry-After': '0' });
		}
		if (!this.authorized(req)) {
			return this.sendJson(res, 401, { error: { code: 'InvalidAuthenticationToken' } });
		}

		if (pathname === '/v1.0/me' && method === 'GET') {
			return this.sendJson(res, 200, {
				displayName: 'Test User',
				userPrincipalName: 'test@example.com',
			});
		}
		if (pathname === '/v1.0/me/drive/special/approot' && method === 'GET') {
			const root = this.nodes.get('');
			return this.sendJson(res, 200, { ...this.jsonFor(root, { download: false }), specialFolder: { name: 'approot' } });
		}
		if (pathname === '/v1.0/me/drive/root' && method === 'GET') {
			return this.sendJson(res, 200, this.jsonFor(this.nodes.get(''), { download: false }));
		}
		if (pathname.startsWith('/v1.0/me/drive/items/')) {
			return this.items(req, res, method, pathname.slice('/v1.0/me/drive/items/'.length));
		}
		return this.sendJson(res, 404, { error: { code: 'notFound' } });
	}

	async deviceCode(req, res) {
		const body = await readBody(req);
		const form = new URLSearchParams(body.toString('utf8'));
		if (!form.get('client_id')) return this.sendJson(res, 400, { error: 'invalid_request' });
		const deviceCode = `dev-${++this.seq}`;
		this.devices.set(deviceCode, { userCode: 'TEST-CODE', polls: 0 });
		return this.sendJson(res, 200, {
			device_code: deviceCode,
			user_code: 'TEST-CODE',
			verification_uri: `${this.url}/device`,
			expires_in: 900,
			interval: 1,
		});
	}

	async authorize(req, res) {
		const url = new URL(req.url ?? '/', this.url);
		const params = url.searchParams;
		const redirectUri = params.get('redirect_uri');
		const state = params.get('state');
		const challenge = params.get('code_challenge');
		const method = params.get('code_challenge_method');
		if (!redirectUri || !state || !challenge || method !== 'S256') {
			return this.sendJson(res, 400, { error: 'invalid_request' });
		}
		const code = `code-${++this.seq}`;
		this.authCodes.set(code, { challenge, redirectUri, state });
		const location = new URL(redirectUri);
		location.searchParams.set('code', code);
		location.searchParams.set('state', state);
		res.writeHead(302, { Location: location.toString() });
		res.end();
	}

	async token(req, res) {
		const body = await readBody(req);
		const form = new URLSearchParams(body.toString('utf8'));
		const grant = form.get('grant_type');
		if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
			if (!this.devices.has(form.get('device_code'))) {
				return this.sendJson(res, 400, { error: 'bad_verification_code' });
			}
			if (this.devicePendingPolls > 0) {
				this.devicePendingPolls--;
				return this.sendJson(res, 400, { error: 'authorization_pending' });
			}
			return this.sendToken(res, true);
		}
		if (grant === 'authorization_code') {
			const code = form.get('code');
			const record = code ? this.authCodes.get(code) : null;
			if (!record || form.get('redirect_uri') !== record.redirectUri) {
				return this.sendJson(res, 400, { error: 'invalid_grant' });
			}
			const verifier = form.get('code_verifier') ?? '';
			const challenge = base64Url(createHash('sha256').update(verifier).digest());
			if (challenge !== record.challenge) {
				return this.sendJson(res, 400, {
					error: 'invalid_grant',
					error_description: 'PKCE verification failed',
				});
			}
			this.authCodes.delete(code);
			return this.sendToken(res, true);
		}
		if (grant === 'refresh_token') {
			this.refreshCount++;
			return this.sendToken(res, false);
		}
		return this.sendJson(res, 400, { error: 'unsupported_grant_type' });
	}

	sendToken(res, withRefresh) {
		const access = `access-${++this.accessTokenCount}`;
		this.tokens.add(access);
		return this.sendJson(res, 200, {
			token_type: 'Bearer',
			scope: 'Files.ReadWrite.AppFolder offline_access User.Read',
			expires_in: 3600,
			access_token: access,
			refresh_token: withRefresh ? `refresh-${++this.accessTokenCount}` : `refresh-${++this.accessTokenCount}`,
		});
	}

	async items(req, res, method, rest) {
		let id;
		let itemPath = '';
		let action = '';

		const slashAction = rest.match(/^([^/]+)\/(content|children)$/);
		if (slashAction) {
			id = decodeURIComponent(slashAction[1]);
			action = slashAction[2];
		} else {
			const colon = rest.indexOf(':/');
			if (colon >= 0) {
				id = decodeURIComponent(rest.slice(0, colon));
				let tail = rest.slice(colon + 2);
				const tailAction = tail.match(/^(.*):\/(content|children)$/);
				if (tailAction) {
					itemPath = tailAction[1];
					action = tailAction[2];
				} else {
					itemPath = tail;
				}
			} else {
				id = decodeURIComponent(rest);
			}
		}

		itemPath = itemPath
			.split('/')
			.filter(Boolean)
			.map((segment) => decodeURIComponent(segment))
			.join('/');
		const key = this.keyOf(id, itemPath);
		const node = this.nodes.get(key) ?? null;

		if (action === 'content') {
			if (method === 'GET') {
				if (!node || node.isFolder) return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
				// Graph answers /content with a 302 to a pre-authenticated URL.
				return this.redirect(res, `${this.url}/download/${encodeURIComponent(node.id)}`);
			}
			if (method === 'PUT') {
				return this.putContent(req, res, key, itemPath);
			}
			return this.sendJson(res, 405, { error: { code: 'methodNotAllowed' } });
		}

		if (action === 'children') {
			if (method === 'POST') return this.createChild(req, res, key);
			if (method === 'GET') {
				if (!node || !node.isFolder) return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
				return this.sendJson(res, 200, {
					value: this.childrenOf(key).map((child) => this.jsonFor(child, { download: false })),
				});
			}
			return this.sendJson(res, 405, { error: { code: 'methodNotAllowed' } });
		}

		if (method === 'GET') {
			if (!node) return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
			this.stats.metadataGets++;
			return this.sendJson(res, 200, this.jsonFor(node));
		}
		if (method === 'DELETE') {
			if (!node) return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
			this.stats.deletes++;
			this.deleteTree(key);
			return this.sendBytes(res, 204, Buffer.alloc(0));
		}
		return this.sendJson(res, 405, { error: { code: 'methodNotAllowed' } });
	}

	async putContent(req, res, key, itemPath) {
		const body = await readBody(req);
		const existing = this.nodes.get(key) ?? null;
		const ifMatch = req.headers['if-match'];
		if (typeof ifMatch === 'string') {
			if (this.rejectNextIfMatch > 0) {
				this.rejectNextIfMatch--;
				this.stats.preconditionFailed++;
				return this.sendJson(res, 412, { error: { code: 'preconditionFailed' } });
			}
			if (!existing || existing.etag !== ifMatch) {
				this.stats.preconditionFailed++;
				return this.sendJson(res, 412, { error: { code: 'preconditionFailed' } });
			}
		}
		const url = new URL(req.url ?? '/', this.url);
		const conflict = url.searchParams.get('@microsoft.graph.conflictBehavior');
		if (conflict === 'fail' && existing) {
			return this.sendJson(res, 409, { error: { code: 'nameAlreadyExists' } });
		}
		if (existing?.isFolder) {
			return this.sendJson(res, 400, { error: { code: 'invalidRequest' } });
		}
		const parentKey = itemPath.includes('/') ? itemPath.slice(0, itemPath.lastIndexOf('/')) : '';
		const parent = this.nodes.get(parentKey);
		if (!parent || !parent.isFolder) {
			return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
		}
		const name = itemPath.slice(itemPath.lastIndexOf('/') + 1);
		let node;
		if (existing) {
			existing.bytes = Buffer.from(body);
			existing.name = name;
			this.touch(existing);
			node = existing;
		} else {
			node = this.createNode(key, name, parentKey, false, body);
		}
		this.stats.contentPuts++;
		return this.sendJson(res, existing ? 200 : 201, this.jsonFor(node));
	}

	async createChild(req, res, parentKey) {
		const body = await readBody(req);
		let payload;
		try {
			payload = JSON.parse(body.toString('utf8'));
		} catch {
			return this.sendJson(res, 400, { error: { code: 'invalidRequest' } });
		}
		const parent = this.nodes.get(parentKey);
		if (!parent || !parent.isFolder) {
			return this.sendJson(res, 404, { error: { code: 'itemNotFound' } });
		}
		const name = String(payload?.name ?? '').trim();
		if (!name) return this.sendJson(res, 400, { error: { code: 'invalidRequest' } });
		const key = parentKey ? `${parentKey}/${name}` : name;
		if (this.nodes.has(key)) {
			return this.sendJson(res, 409, { error: { code: 'nameAlreadyExists', message: 'An item with this name already exists.' } });
		}
		const node = this.createNode(key, name, parentKey, true, null);
		this.stats.childrenPosts++;
		return this.sendJson(res, 201, this.jsonFor(node, { download: false }));
	}

	authorized(req) {
		const header = req.headers.authorization ?? '';
		if (!header.startsWith('Bearer ')) return false;
		return this.tokens.has(header.slice('Bearer '.length));
	}

	sendJson(res, status, value, headers = {}) {
		const body = Buffer.from(JSON.stringify(value));
		res.writeHead(status, {
			'Content-Type': JSON_MIME,
			'Content-Length': String(body.length),
			...headers,
		});
		res.end(body);
	}

	sendBytes(res, status, bytes, headers = {}) {
		const body = Buffer.from(bytes);
		res.writeHead(status, {
			'Content-Length': String(body.length),
			...headers,
		});
		res.end(body);
	}

	redirect(res, location) {
		res.writeHead(302, { Location: location, 'Content-Length': '0' });
		res.end();
	}
}

async function readBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	return Buffer.concat(chunks);
}

function base64Url(buffer) {
	return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
