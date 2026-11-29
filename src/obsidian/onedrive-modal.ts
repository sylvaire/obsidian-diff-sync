import { App, Modal } from 'obsidian';
import { t } from '../core/i18n';
import type { DeviceCodeInfo } from '../core/onedrive-auth';

/** Shows the device code while the plugin polls Microsoft for a token. */
export class OneDriveCodeModal extends Modal {
	constructor(
		app: App,
		private readonly info: DeviceCodeInfo,
		private readonly onCancel: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('onedrive.modal.title') });
		contentEl.createEl('p', { text: t('onedrive.modal.instructions') });

		contentEl.createEl('div', {
			text: this.info.userCode,
			cls: 'diff-sync-device-code',
		});

		const link = contentEl.createEl('a', { text: this.info.verificationUri });
		link.setAttr('href', this.info.verificationUri);
		link.setAttr('target', '_blank');
		link.setAttr('rel', 'noopener');

		const openButton = contentEl.createEl('button', { text: t('onedrive.modal.open') });
		openButton.addEventListener('click', () => {
			window.open(this.info.verificationUri, '_blank', 'noopener');
		});

		contentEl.createEl('p', {
			text: t('onedrive.modal.waiting'),
			cls: 'setting-item-description',
		});

		const cancelButton = contentEl.createEl('button', { text: t('onedrive.modal.cancel') });
		cancelButton.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCancel();
	}
}

/** Shown while the browser completes the authorization-code redirect. */
export class OneDriveRedirectModal extends Modal {
	constructor(
		app: App,
		private readonly authUrl: string,
		private readonly onCancel: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: t('onedrive.modal.title') });
		contentEl.createEl('p', { text: t('onedrive.redirect.waiting') });
		contentEl.createEl('p', {
			text: t('onedrive.redirect.hint'),
			cls: 'setting-item-description',
		});

		const openButton = contentEl.createEl('button', { text: t('onedrive.modal.open') });
		openButton.addEventListener('click', () => {
			window.open(this.authUrl, '_blank', 'noopener');
		});

		const cancelButton = contentEl.createEl('button', { text: t('onedrive.modal.cancel') });
		cancelButton.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCancel();
	}
}
