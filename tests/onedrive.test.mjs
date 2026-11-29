/**
 * OneDrive backend integration tests.
 *
 * Uses the real core (OneDriveAuth + OneDriveClient + RemoteStore + runSync)
 * against a real local HTTP server that speaks the Microsoft Graph/OAuth shape.
 * No mocks inside the client.
 */
import assert from 'node:assert/strict';

import { OneDriveServer } from './onedrive-server.mjs';
import { fetchTransport } from './fetch-transport.mjs';
import {
	OneDriveAuth,
	OneDriveClient,
	OneDriveLoopback,
	OneDriveQuota,
	QuotaExceededError,
	RemoteStore,
	runSync,
	createEmptyState,
	MemoryChunkCache,
	PathFilter,
	DEFAULT_EXCLUDE_PATTERNS,
	buildEncryptionConfig,
	unlockEncryption,
} from './.build/core.mjs';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);

// Core uses browser globals (window.crypto / window.setTimeout) so Obsidian's
// reviewer does not flag bare timers or globalThis. Node provides the same
// APIs; alias window to the global object for these tests.
if (typeof window === 'undefined') globalThis.window = globalThis;

class MemoryVault {
	constructor() {
		this.files = new Map();
		this.clock = Date.now();
	}
	async list() {
		return [...this.files.entries()].map(([path, file]) => ({
			path,
			size: file.bytes.length,
			mtime: file.mtime,
		}));
	}
	async stat(path) {
		const file = this.files.get(path);
		return file ? { path, size: file.bytes.length, mtime: file.mtime } : null;
	}
	async read(path) {
		const file = this.files.get(path);
		if (!file) throw new Error(`missing ${path}`);
		return new Uint8Array(file.bytes);
	}
	async write(path, bytes) {
		this.files.set(path, { bytes: new Uint8Array(bytes), mtime: ++this.clock });
	}
	async remove(path) {
		this.files.delete(path);
	}
	async exists(path) {
		return this.files.has(path);
	}
}

let failures = 0;

async function test(name, fn) {
	const started = Date.now();
	try {
		await fn();
		console.log(`  ok   ${name} (${Date.now() - started}ms)`);
	} catch (error) {
		failures++;
		console.log(`  FAIL ${name}`);
		console.log(`       ${error?.stack ?? error}`);
	}
}

async function connect(server, { folder = 'diff-sync', scopeMode = 'appfolder', tokens } = {}) {
	const auth = new OneDriveAuth({
		clientId: 'test-client',
		tenant: 'common',
		scopeMode,
		loginBaseUrl: server.loginBaseUrl,
		graphBaseUrl: server.graphBaseUrl,
		transport: fetchTransport,
		get: () => tokens.state,
		save: async (value) => {
			tokens.state = value;
		},
	});
	const info = await auth.startDeviceCode();
	await auth.poll(info);
	const client = new OneDriveClient({
		scopeMode,
		driveFolder: folder,
		auth,
		transport: fetchTransport,
		graphBaseUrl: server.graphBaseUrl,
	});
	return { auth, client };
}

async function makeStore(client, vaultId) {
	await client.ensureCollection(client.rootUrl);
	const meta = { v: 1, vaultId, encrypted: false };
	const written = await RemoteStore.writeMeta(client, meta);
	assert.ok(written.ok, 'meta.json created');
	const store = new RemoteStore({ client, meta, key: null, concurrency: 2 });
	await store.ensureCollections();
	return store;
}

function syncOpts(vault, state, device = 'device-a', extra = {}) {
	return {
		vault,
		stateFiles: state.files,
		stateVaultId: state.vaultId,
		deviceName: device,
		concurrency: 2,
		cache: new MemoryChunkCache(),
		collectGarbage: true,
		alwaysRehash: true,
		allowMassDelete: true,
		isExcluded: (path) => new PathFilter(DEFAULT_EXCLUDE_PATTERNS).excluded(path),
		...extra,
	};
}

function withState(previous, result) {
	return { ...previous, files: result.state.files, lastSync: result.state.lastSync };
}

const bigNote = '# Big\n\n' + Array.from({ length: 2000 }, (_, i) => `第 ${i} 行：用于 OneDrive 差分测试的段落。\n`).join('');

async function main() {
	console.log('\n=== OneDrive backend tests ===\n');

	await test('auth: device code (pending) -> token -> refresh -> sign-out', async () => {
		const server = new OneDriveServer({ devicePendingPolls: 1 });
		await server.start();
		try {
			const tokens = { state: null };
			const { auth } = await connect(server, { tokens });
			assert.ok(tokens.state?.accessToken, 'access token stored');
			assert.ok(tokens.state?.refreshToken, 'refresh token stored');
			assert.equal(tokens.state.account, 'Test User');
			const first = tokens.state.accessToken;
			server.expireAccessTokens();
			const next = await auth.ensureAccessToken(true);
			assert.notEqual(next, first, 'refreshed access token');
			assert.equal(server.refreshCount, 1);
			await auth.signOut();
			assert.equal(tokens.state, null);
		} finally {
			await server.stop();
		}
	});

	await test('auth: authorization code + PKCE + loopback redirect', async () => {
		const server = new OneDriveServer();
		await server.start();
		const loopback = await OneDriveLoopback.start();
		try {
			const tokens = { state: null };
			const auth = new OneDriveAuth({
				clientId: 'test-client',
				tenant: 'common',
				scopeMode: 'appfolder',
				loginBaseUrl: server.loginBaseUrl,
				graphBaseUrl: server.graphBaseUrl,
				transport: fetchTransport,
				get: () => tokens.state,
				save: async (value) => {
					tokens.state = value;
				},
			});
			const request = await auth.beginAuthorization(loopback.redirectUri);
			const url = new URL(request.url);
			assert.equal(url.searchParams.get('response_type'), 'code');
			assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
			assert.ok(url.searchParams.get('code_challenge'), 'PKCE challenge present');
			assert.equal(url.searchParams.get('state'), request.state);
			assert.equal(url.searchParams.get('redirect_uri'), loopback.redirectUri);

			const waiting = loopback.waitForCode(5_000);
			const response = await fetch(request.url); // mock 302 -> loopback server
			assert.equal(response.status, 200);
			const { code, state } = await waiting;

			await assert.rejects(
				auth.completeAuthorization({
					code,
					state,
					expectedState: 'not-the-state',
					codeVerifier: request.codeVerifier,
					redirectUri: loopback.redirectUri,
				}),
				(error) => error.code === 'state_mismatch',
			);

			const result = await auth.completeAuthorization({
				code,
				state,
				expectedState: request.state,
				codeVerifier: request.codeVerifier,
				redirectUri: loopback.redirectUri,
			});
			assert.ok(result.accessToken);
			assert.ok(result.refreshToken);
			assert.equal(result.account, 'Test User');
			assert.ok(tokens.state?.accessToken, 'tokens persisted');
		} finally {
			loopback.close();
			await server.stop();
		}
	});

	await test('quota: request window, cooldown, daily bytes and reset', async () => {
		let now = 0;
		const sleeps = [];
		const throttles = [];
		const quota = new OneDriveQuota({
			requestsPerMinute: 2,
			minRequestIntervalMs: 0,
			dailyBytes: 100,
			usage: { day: '1970-01-01', bytes: 0 },
			now: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
			onThrottle: (info) => throttles.push(info),
		});

		await quota.acquire();
		await quota.acquire();
		now += 1;
		await quota.acquire();
		assert.ok(sleeps.some((ms) => ms >= 59_000), `request window waits: ${sleeps.join(',')}`);
		assert.ok(throttles.some((info) => info.kind === 'rate'));

		quota.setCooldown(5_000);
		const before = now;
		await quota.acquire();
		assert.ok(now - before >= 5_000, `cooldown wait ${now - before}`);
		assert.ok(throttles.some((info) => info.kind === 'cooldown'));

		quota.recordBytes(60);
		assert.throws(
			() => quota.recordBytes(50),
			(error) => error instanceof QuotaExceededError,
		);
		now += 24 * 60 * 60 * 1000;
		quota.recordBytes(1);
		assert.equal(quota.currentUsage.bytes, 1, 'daily usage resets on a new day');
	});

	await test('cold upload: flat chunk layout and ~1 request per chunk', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			assert.equal(client.chunkLayout, 'flat');
			const store = await makeStore(client, 'vault-cold');
			assert.ok(
				server.stats.childrenPosts <= 2,
				`folder POSTs ${server.stats.childrenPosts} (expected at most 2)`,
			);
			const vault = new MemoryVault();
			await vault.write('notes/big.md', enc(bigNote));
			await vault.write('notes/small.md', enc('# Small\n'));
			server.resetStats();

			let state = createEmptyState('vault-cold');
			const result = await runSync(store, syncOpts(vault, state));
			state = withState(state, result);
			assert.equal(result.summary.errors.length, 0);
			assert.equal(result.summary.uploadedFiles, 2);

			const keys = server.keys();
			assert.ok(keys.includes('diff-sync/meta.json'));
			assert.ok(keys.includes('diff-sync/index.json'));
			assert.ok(keys.includes('diff-sync/chunks'));
			assert.ok(
				!keys.some((key) => /^diff-sync\/chunks\/[0-9a-f]{2}\//.test(key)),
				'chunks must be flat, not sharded',
			);
			assert.ok(
				server.stats.contentPuts <= result.summary.chunksUploaded + 2,
				`content PUTs ${server.stats.contentPuts} vs chunks ${result.summary.chunksUploaded}`,
			);
		} finally {
			await server.stop();
		}
	});

	await test('download: pre-authenticated URL without Authorization header', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			await makeStore(client, 'vault-download');
			// `get` must use @microsoft.graph.downloadUrl: the mock rejects a
			// forwarded bearer token on the download host with 401, matching
			// Microsoft's pre-authenticated content host.
			const meta = await RemoteStore.readMeta(client);
			assert.equal(meta?.vaultId, 'vault-download');
			assert.ok(server.stats.contentGets >= 1, 'download host was used');
		} finally {
			await server.stop();
		}
	});

	await test('drive scope: folder directly under the drive root', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, {
				tokens,
				folder: 'sync-drive',
				scopeMode: 'drive',
			});
			const store = await makeStore(client, 'vault-drive');
			const vault = new MemoryVault();
			await vault.write('note.md', enc('# Drive\n'));
			let state = createEmptyState('vault-drive');
			const result = await runSync(store, syncOpts(vault, state));
			assert.equal(result.summary.errors.length, 0);
			const keys = server.keys();
			assert.ok(keys.includes('sync-drive/meta.json'));
			assert.ok(keys.includes('sync-drive/index.json'));
			assert.ok(keys.includes('sync-drive/chunks'));
		} finally {
			await server.stop();
		}
	});

	await test('no-op sync moves nothing', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-noop');
			const vault = new MemoryVault();
			await vault.write('note.md', enc('# Note\n'));
			let state = createEmptyState('vault-noop');
			const first = await runSync(store, syncOpts(vault, state));
			state = withState(state, first);

			server.resetStats();
			const second = await runSync(store, syncOpts(vault, state));
			state = withState(state, second);
			assert.equal(second.summary.uploadedFiles + second.summary.downloadedFiles, 0);
			assert.equal(server.stats.contentPuts, 0);
		} finally {
			await server.stop();
		}
	});

	await test('differential edit uploads only changed chunks', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-diff');
			const vault = new MemoryVault();
			await vault.write('big.md', enc(bigNote));
			let state = createEmptyState('vault-diff');
			const first = await runSync(store, syncOpts(vault, state));
			state = withState(state, first);

			const edited = bigNote.replace('第 1000 行：', '第 1000 行【改】：');
			await vault.write('big.md', enc(edited));
			server.resetStats();
			const second = await runSync(store, syncOpts(vault, state));
			state = withState(state, second);
			const total = Buffer.byteLength(edited);
			assert.ok(second.summary.bytesUploaded < total * 0.2, `sent ${second.summary.bytesUploaded}/${total}`);
			assert.ok(server.stats.contentPuts <= 4, `PUTs ${server.stats.contentPuts}`);
		} finally {
			await server.stop();
		}
	});

	await test('second device bootstrap downloads everything', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-boot');
			const vaultA = new MemoryVault();
			await vaultA.write('notes/a.md', enc('# A\n' + bigNote.slice(0, 5000)));
			await vaultA.write('notes/b.md', enc('# B\n'));
			let stateA = createEmptyState('vault-boot');
			const first = await runSync(store, syncOpts(vaultA, stateA));
			stateA = withState(stateA, first);

			const vaultB = new MemoryVault();
			let stateB = createEmptyState('vault-boot');
			const second = await runSync(store, syncOpts(vaultB, stateB, 'device-b'));
			stateB = withState(stateB, second);
			assert.equal(second.summary.downloadedFiles, 2);
			assert.equal(dec(await vaultB.read('notes/b.md')), '# B\n');
		} finally {
			await server.stop();
		}
	});

	await test('simultaneous edits create a conflict copy', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-conflict');
			const vaultA = new MemoryVault();
			const vaultB = new MemoryVault();
			let stateA = createEmptyState('vault-conflict');
			let stateB = createEmptyState('vault-conflict');
			await vaultA.write('note.md', enc('base\n'));
			let result = await runSync(store, syncOpts(vaultA, stateA));
			stateA = withState(stateA, result);
			result = await runSync(store, syncOpts(vaultB, stateB, 'device-b'));
			stateB = withState(stateB, result);

			await vaultA.write('note.md', enc('A version\n'));
			await vaultB.write('note.md', enc('B version\n'));
			vaultB.files.get('note.md').mtime += 60_000;
			result = await runSync(store, syncOpts(vaultA, stateA));
			stateA = withState(stateA, result);
			result = await runSync(store, syncOpts(vaultB, stateB, 'device-b'));
			stateB = withState(stateB, result);
			assert.ok(result.summary.conflicts >= 1);
			const copy = result.summary.conflictPaths[0];
			assert.ok(dec(await vaultB.read(copy)).includes('A version'));
		} finally {
			await server.stop();
		}
	});

	await test('encryption: server cannot read content, second device decrypts', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens, folder: 'enc' });
			const { config, key } = await buildEncryptionConfig('test-passphrase', 2_000);
			const meta = {
				v: 1,
				vaultId: 'vault-enc',
				encrypted: true,
				kdf: config.kdf,
				verifier: config.verifier,
			};
			await client.ensureCollection(client.rootUrl);
			await RemoteStore.writeMeta(client, meta);
			const store = new RemoteStore({ client, meta, key, concurrency: 2 });
			await store.ensureCollections();

			const secret = 'SECRET_MARKER_9f3a\n' + '机密内容。\n'.repeat(300);
			const vaultA = new MemoryVault();
			await vaultA.write('secret.md', enc(secret));
			let state = createEmptyState('vault-enc');
			const result = await runSync(store, syncOpts(vaultA, state));
			state = withState(state, result);
			assert.equal(result.summary.errors.length, 0);

			const chunkId = Object.values(result.index.files)[0].c[0];
			const raw = server.nodeByPath(`enc/chunks/${chunkId}`);
			assert.ok(raw, 'chunk exists');
			assert.ok(!raw.bytes.toString('utf8').includes('SECRET_MARKER'), 'server holds no plaintext');

			const metaBack = await RemoteStore.readMeta(client);
			const key2 = await unlockEncryption('test-passphrase', {
				kdf: metaBack.kdf,
				verifier: metaBack.verifier,
			});
			const store2 = new RemoteStore({ client, meta: metaBack, key: key2, concurrency: 2 });
			const vaultB = new MemoryVault();
			let stateB = createEmptyState('vault-enc');
			const resultB = await runSync(store2, syncOpts(vaultB, stateB, 'device-b'));
			stateB = withState(stateB, resultB);
			assert.equal(dec(await vaultB.read('secret.md')), secret);
		} finally {
			await server.stop();
		}
	});

	await test('index CAS: one injected 412 is retried and converges', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-cas');
			const vault = new MemoryVault();
			await vault.write('note.md', enc('# v1\n'));
			let state = createEmptyState('vault-cas');
			let result = await runSync(store, syncOpts(vault, state));
			state = withState(state, result);

			await vault.write('note.md', enc('# v2\n'));
			server.rejectNextIfMatch = 1;
			server.resetStats();
			result = await runSync(store, syncOpts(vault, state));
			state = withState(state, result);
			assert.equal(result.summary.errors.length, 0);
			assert.ok(server.stats.preconditionFailed >= 1, '412 was injected');
			assert.ok(!result.summary.errors.length);
		} finally {
			await server.stop();
		}
	});

	await test('429 with Retry-After is retried', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			const store = await makeStore(client, 'vault-429');
			const vault = new MemoryVault();
			await vault.write('note.md', enc('# note\n'));
			let state = createEmptyState('vault-429');
			let result = await runSync(store, syncOpts(vault, state));
			state = withState(state, result);

			server.failNext429 = 1;
			server.resetStats();
			result = await runSync(store, syncOpts(vault, state));
			state = withState(state, result);
			assert.equal(result.summary.errors.length, 0);
			assert.ok(server.stats.throttled >= 1, '429 was injected');
		} finally {
			await server.stop();
		}
	});

	await test('two devices racing to create meta: one wins, one adopts', async () => {
		const server = new OneDriveServer();
		await server.start();
		try {
			const tokens = { state: null };
			const { client } = await connect(server, { tokens });
			await client.ensureCollection(client.rootUrl);
			const metaA = { v: 1, vaultId: 'vault-a', encrypted: false };
			const metaB = { v: 1, vaultId: 'vault-b', encrypted: false };
			const [a, b] = await Promise.all([
				RemoteStore.writeMeta(client, metaA),
				RemoteStore.writeMeta(client, metaB),
			]);
			assert.equal([a.ok, b.ok].filter(Boolean).length, 1, 'exactly one create succeeds');
			const read = await RemoteStore.readMeta(client);
			assert.ok(read?.vaultId === (a.ok ? 'vault-a' : 'vault-b'));
		} finally {
			await server.stop();
		}
	});

	console.log('');
	if (failures === 0) {
		console.log('OneDrive tests passed');
		process.exit(0);
	}
	console.log(`${failures} OneDrive test(s) failed`);
	process.exit(1);
}

await main();
