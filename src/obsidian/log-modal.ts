import { App, Modal, Notice } from 'obsidian';
import { t } from '../core/i18n';
import type { LogLine } from './main';

/** Scrollable viewer for the in-memory sync log. */
export class LogModal extends Modal {
	constructor(
		app: App,
		private readonly lines: readonly LogLine[],
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('diff-sync-log-modal');
		contentEl.createEl('h2', { text: t('log.modal.title') });
		contentEl.createEl('p', {
			text: t('log.modal.desc', { count: String(this.lines.length) }),
			cls: 'setting-item-description',
		});

		const text = formatLog(this.lines);
		contentEl.createEl('pre', { text, cls: 'diff-sync-log' });

		const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
		buttons.createEl('button', { text: t('log.modal.copy') }).addEventListener('click', () => {
			void copyText(text);
		});
		buttons
			.createEl('button', { text: t('log.modal.close'), cls: 'mod-cta' })
			.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

function formatLog(lines: readonly LogLine[]): string {
	return lines
		.map((line) => `${new Date(line.at).toLocaleString()} [${line.level}] ${line.message}`)
		.join('\n');
}

async function copyText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		new Notice(t('log.modal.copied'));
	} catch {
		new Notice(t('log.modal.copyFailed'));
	}
}
