# Diff Sync

[简体中文文档](README.zh-CN.md)

Diff Sync synchronizes an Obsidian vault across desktop devices through WebDAV or Microsoft OneDrive. It splits files into content-defined chunks and transfers only the blocks missing on the receiving side. When both devices edit the same file, the plugin keeps a conflict copy so both versions remain available.

## Requirements

- Obsidian 1.13.0 or later on desktop.
- One of:
  - a WebDAV server you can read and write to, such as Nextcloud, ownCloud, Synology, or Nutstore;
  - a Microsoft OneDrive account (personal or work/school).
- The same backend, remote folder, vault identity, and encryption settings on every device that syncs the vault.

## Install and connect

1. Download `main.js`, `manifest.json`, and `styles.css` from the [GitHub release](https://github.com/sylvaire/obsidian-diff-sync/releases/latest).
2. Put the files in the `plugins/diff-sync-webdav/` folder under your vault's Obsidian configuration directory. The default location is `.obsidian/plugins/diff-sync-webdav/`.
3. Enable **Diff Sync** in Obsidian's Community plugins settings.
4. Under **Connection**, choose **WebDAV** or **OneDrive**:
   - **WebDAV**: enter the full WebDAV collection URL, user name, password or app password, and remote subdirectory. Use the connection test to verify read/write access.
   - **OneDrive**: follow the setup below.
5. Open the sync panel and start a sync. The panel shows progress, transfer counts, conflicts, and errors. The interface follows Obsidian's language: English by default and Simplified Chinese when Obsidian is set to Chinese.

## OneDrive setup

By default the plugin uses its built-in Azure app registration, so you can sign in without creating anything. The registration steps below are only needed if you want to use your own app: enable **Use a custom app ID** in the plugin settings first.

The built-in registration is maintained by the plugin author. Everyone who uses it shares the same app-level request quota, so unusually heavy usage can affect other users. Enable **Use a custom app ID** if you need isolated limits, or if the built-in registration stops working. Work or school accounts may require an administrator to approve the app before sign-in.

### Custom app ID (optional)

OneDrive uses OAuth 2.0 authorization code flow with PKCE (device code is available as a fallback). For a custom app, you need a free Azure app registration; the plugin cannot create it for you.

1. In the Microsoft Entra admin center, open **App registrations** → **New registration**.
2. Choose the account types you need (personal, work/school, or both). You can leave the redirect URI empty for now.
3. Under **Authentication**, set **Allow public client flows** to **Yes**, then add **http://localhost** under **Mobile and desktop applications** → **Redirect URIs**. The plugin picks a random local port at runtime, so register the bare `http://localhost` (Azure ignores the port for public clients).
4. Under **API permissions** → **Microsoft Graph** → **Delegated permissions**, add:
   - `Files.ReadWrite.AppFolder` for the recommended app-folder mode, or `Files.ReadWrite.All` for a folder in the whole drive;
   - `offline_access`;
   - `User.Read`.
   Grant consent.
5. Copy the **Application (client) ID**.
6. In Obsidian → Diff Sync settings → **Connection**, choose **OneDrive**. If you enabled **Use a custom app ID**, paste the client ID; otherwise leave it hidden. Pick the account type and access scope, and set the remote folder.
7. Click **Sign in to OneDrive**. The Microsoft sign-in page opens in your browser; after you approve access it returns to a local page and the plugin finishes signing in automatically. If the app registration has no localhost redirect URI, use **Use device code instead** and enter the displayed code.

Access scopes:

- **App folder** stores data in `Apps/<your app name>/<remote folder>` and needs only `Files.ReadWrite.AppFolder`. It is the least-privilege option.
- **Folder in my OneDrive** stores data in the chosen folder at the drive root and needs `Files.ReadWrite.All`. Use it when app folder is unavailable for your account.

With the built-in app, only **App folder** is available. **Folder in my OneDrive** requires a custom app ID with `Files.ReadWrite.All`.

The refresh token is stored in the plugin's local `data.json` in plain text. **Sign out** clears it. Changing the client ID, account type, or access scope also clears it, so sign in again. Anyone who can read that file can access the plugin's remote folder.

OneDrive simple uploads support files up to 250 MB. Keep the plugin's maximum file size at or below that, or use WebDAV for larger attachments.

### Rate limiting

The plugin protects the shared built-in app: it caps requests per minute (default 120), keeps a minimum gap between requests, and pauses every in-flight request when Microsoft returns 429. When it pauses, the sync panel and a notice show the wait time; the sync resumes automatically. An optional daily transfer cap (0 = unlimited) stops the current sync when reached and resumes next time; uploaded chunks are reused. These limits apply per device, not as a global quota across users. If throttling happens often, enable **Use a custom app ID** so the limits apply to your own app instead of the shared one.

## Privacy and network use

Diff Sync has no telemetry, analytics, ads, or auto-update mechanism. It only contacts the remote service you configure:

- **WebDAV**: the server URL you enter.
- **OneDrive**: `login.microsoftonline.com` for sign-in, `graph.microsoft.com` for file operations, and the pre-authenticated download URLs Microsoft returns.

Your notes and attachments are sent only to that service. WebDAV credentials and OneDrive tokens are stored locally in the plugin's `data.json`; OneDrive tokens are not encrypted at rest. **Sign out** clears them. The plugin does not send data to the author or any other third party.

## How sync works

- The first sync to an empty remote uploads the files in scope. Each chunk is a single write, remote directories are probed once per sync, and files up to the average chunk size are stored as a single chunk, keeping the initial request count low. On OneDrive, chunks are stored flat under `chunks/<id>`, so a first sync does not create hundreds of shard folders.
- Subsequent syncs reuse chunks already present on the receiving side. A one-line edit to a 200 KB note usually uploads only a few kilobytes.
- In **Advanced**, the conflict policy selects which version keeps the original filename. The default uses modification time. The size policy prefers the larger file and uses modification time when sizes match. The other version is kept as a conflict copy.
- The plugin syncs in both directions, including deletions. A mass-deletion guard can stop a sync before applying a large deletion.
- The active Obsidian configuration directory and local history folder are excluded. You can add your own exclusions using glob patterns.
- Optional end-to-end encryption protects remote chunks and the file index. Keep the passphrase available on each device.
- Optional local history saves old versions before a download overwrites a file. These snapshots cover overwritten files, while the remote store represents the current sync state.

## Build and test

```sh
npm ci
npm run build
npm test
```

Distributed under the [MIT license](LICENSE).
