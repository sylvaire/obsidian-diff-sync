import { t } from './i18n';
import { QuotaExceededError } from './types';
import { sleep as defaultSleep } from './util';

export interface OneDriveUsage {
	/** Local calendar day, `YYYY-MM-DD`. */
	day: string;
	bytes: number;
}

export interface OneDriveThrottleInfo {
	kind: 'rate' | 'cooldown';
	/** How long the client will pause before the next request. */
	waitMs: number;
}

export interface OneDriveQuotaOptions {
	/** Maximum requests in any rolling 60-second window. */
	requestsPerMinute: number;
	/** Minimum gap between two request starts. */
	minRequestIntervalMs: number;
	/** 0 = unlimited. Counts bytes uploaded + downloaded. */
	dailyBytes: number;
	usage?: OneDriveUsage;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	onUsage?: (usage: OneDriveUsage) => void;
	onThrottle?: (info: OneDriveThrottleInfo) => void;
}

const WINDOW_MS = 60_000;
const NOTIFY_THRESHOLD_MS = 1_000;
const MB = 1024 * 1024;

/**
 * Client-side rate limiter for Microsoft Graph.
 *
 * A shared Azure app ID means one noisy install can affect everyone, so the
 * plugin smooths its own traffic: a rolling per-minute request window, a
 * minimum gap between requests, a global cooldown after 429/503, and an
 * optional daily transfer budget. It cannot enforce a quota across different
 * users (that needs a server), but it prevents a single client from bursting.
 */
export class OneDriveQuota {
	private readonly requestsPerMinute: number;
	private readonly minIntervalMs: number;
	private readonly dailyBytes: number;
	private readonly now: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly onUsage?: (usage: OneDriveUsage) => void;
	private readonly onThrottle?: (info: OneDriveThrottleInfo) => void;

	private readonly timestamps: number[] = [];
	private nextSlot = 0;
	private cooldownUntil = 0;
	private usage: OneDriveUsage;

	constructor(options: OneDriveQuotaOptions) {
		this.requestsPerMinute = Math.max(1, Math.floor(options.requestsPerMinute));
		this.minIntervalMs = Math.max(0, Math.floor(options.minRequestIntervalMs));
		this.dailyBytes = Math.max(0, Math.floor(options.dailyBytes));
		this.now = options.now ?? Date.now;
		this.sleep = options.sleep ?? defaultSleep;
		this.onUsage = options.onUsage;
		this.onThrottle = options.onThrottle;
		this.usage = options.usage ?? { day: dayKey(this.now()), bytes: 0 };
		this.resetIfNeeded();
	}

	get currentUsage(): OneDriveUsage {
		return { ...this.usage };
	}

	/** Wait until a request is allowed under the per-minute window and cooldown. */
	async acquire(): Promise<void> {
		for (;;) {
			const now = this.now();
			this.prune(now);
			const windowWait =
				this.timestamps.length >= this.requestsPerMinute
					? this.timestamps[0] + WINDOW_MS - now
					: 0;
			const slotWait = this.nextSlot - now;
			const cooldownWait = this.cooldownUntil - now;
			const wait = Math.max(windowWait, slotWait, cooldownWait);

			if (wait <= 0) {
				this.timestamps.push(now);
				this.nextSlot = now + this.minIntervalMs;
				return;
			}
			if (cooldownWait <= 0 && wait >= NOTIFY_THRESHOLD_MS) {
				this.onThrottle?.({ kind: 'rate', waitMs: wait });
			}
			await this.sleep(wait);
		}
	}

	/** A 429/503 pause shared by every in-flight request. */
	setCooldown(ms: number): void {
		const delay = Math.max(0, Math.floor(ms));
		if (delay <= 0) return;
		const until = this.now() + delay;
		if (until <= this.cooldownUntil) return;
		this.cooldownUntil = until;
		this.onThrottle?.({ kind: 'cooldown', waitMs: delay });
	}

	/** Count real Graph traffic (request body + response body). */
	recordBytes(bytes: number): void {
		if (bytes <= 0) return;
		const now = this.now();
		const day = dayKey(now);
		if (this.usage.day !== day) this.usage = { day, bytes: 0 };
		this.usage = { day, bytes: this.usage.bytes + bytes };
		this.onUsage?.({ ...this.usage });

		if (this.dailyBytes > 0 && this.usage.bytes > this.dailyBytes) {
			throw new QuotaExceededError(
				t('onedrive.error.dailyQuota', {
					used: (this.usage.bytes / MB).toFixed(1),
					limit: (this.dailyBytes / MB).toFixed(0),
				}),
				'daily-bytes',
				this.dailyBytes,
				this.usage.bytes,
			);
		}
	}

	private prune(now: number): void {
		while (this.timestamps.length > 0 && this.timestamps[0] <= now - WINDOW_MS) {
			this.timestamps.shift();
		}
	}

	private resetIfNeeded(): void {
		const day = dayKey(this.now());
		if (this.usage.day !== day) this.usage = { day, bytes: 0 };
	}
}

function dayKey(now: number): string {
	const date = new Date(now);
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${date.getFullYear()}-${month}-${day}`;
}
