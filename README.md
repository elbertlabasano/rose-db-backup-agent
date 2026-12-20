# Rose database backup agent

Node.js background service for Windows and Linux. Watches `.sql` and `.sql.gz` files, creates standard ZIP archives, and uploads them to Google Drive without encryption. Downloaded ZIP files can be extracted directly. Original backups are never deleted or modified.

## Setup

1. Install Node.js 24.x and run `npm install`.
2. Enable Google Drive API in your Google Cloud project.
3. Copy `.env.example` to `.env` and set the backup paths. Choose the Drive authentication method below.
4. Set `GOOGLE_DRIVE_FOLDER_ID` to the ID from your destination folder's Drive URL. A dedicated backup folder is recommended; OAuth also accepts `root` for the connected account's My Drive root.
5. Run `npm test`, then `npm run drive:check`. After the connection is verified, run `npm start`. Starting the agent processes existing SQL backups as well as new ones.

### Personal Google Drive (OAuth)

1. In Google Cloud, open **Google Auth Platform → Clients → Create client**, choose **Desktop app**, and name it `Rose DB Backup Agent`. Configure the app's audience first if prompted. For a new app used only by its creator, Google's **Personal** audience avoids testing-token expiry; existing External/Internal apps cannot be switched to Personal. See [Google's audience settings](https://support.google.com/cloud/answer/15549945).
2. Download the OAuth client JSON and save it as `credentials/oauth-client.json`. A service-account key or a Web application client JSON cannot replace this Desktop app credential.
3. Set these values in `.env`:

   ```dotenv
   GOOGLE_AUTH_MODE=oauth
   GOOGLE_OAUTH_CLIENT=./credentials/oauth-client.json
   GOOGLE_OAUTH_TOKEN=./credentials/oauth-token.json
   GOOGLE_DRIVE_FOLDER_ID=your_personal_backup_folder_id
   ```

4. Run `npm run auth:google`. Open the printed link in a browser **on the computer running that command**, sign in to the account that owns the backup folder, and approve access. The callback listens only on `127.0.0.1`, uses a random port, and expires after five minutes. Desktop authorization follows [Google's loopback OAuth flow](https://developers.google.com/identity/protocols/oauth2/native-app).
5. Run `npm run drive:check` to verify account access and the destination folder without uploading files. This command does not require the backup watch folder to be configured.

The app requests the Drive scope to access the existing folder selected in `.env`; the Google consent page describes that permission. It stores a refresh token locally and refreshes access tokens automatically for unattended operation. Keep the OAuth client and token files available to the service account running Node. Reconnect with `npm run auth:google` if access is revoked or expires. External apps left in **Testing** have seven-day authorizations, so that publishing state is unsuitable for unattended long-term backups.

### Google Workspace shared drive (service account)

1. Create a dedicated service account and download its JSON key to `credentials/service-account.json`.
2. Add the service account to the shared drive with permission to add files to the destination folder.
3. Set `GOOGLE_AUTH_MODE=service_account` and `GOOGLE_SERVICE_ACCOUNT=./credentials/service-account.json` in `.env`, along with `GOOGLE_DRIVE_FOLDER_ID`.

Existing configurations without `GOOGLE_AUTH_MODE` retain service-account authentication. Service accounts have no personal Drive storage quota, so sharing a personal My Drive folder with one is insufficient. See [Google's shared drive documentation](https://developers.google.com/workspace/drive/api/guides/about-shareddrives).

Relative paths resolve from the working directory. The watch folder must exist; temp, state, and log directories are created automatically and must be outside it. Restrict access to credentials, `.env`, state, logs, and temporary archives with Windows ACLs or Unix permissions. ZIP files retained after failed processing contain plaintext database data.

## Behavior

- Watches the top level of the backup folder, including existing files on startup; symlinks and nested directories are excluded.
- Waits for a configurable stable write interval before hashing and processing. Configure this longer than expected pauses in the database writer. Prefer writing to a temporary extension then atomically renaming when finished. Stability cannot prove a producer has finished writing.
- Processes one job at a time to limit disk and memory pressure. Compression, hashing, and upload use streams.
- Persists jobs to `data/jobs.json` with atomic replacement. Source path plus SHA-256 identifies a backup revision. Identical content at the same path is skipped after success; changed content creates a new job.
- Retries failed jobs with exponential backoff (maximum 24 hours). Startup immediately retries unfinished jobs. Retained ZIP files are checked before reuse.
- Saves a Drive file ID before upload. Retries inspect that same ID, avoiding duplicate uploads after uncertain network results.
- Verifies remote size and SHA-256, with MD5 fallback if Drive does not expose SHA-256. Deletes temporary job files only after verification and recording success.
- Records JSON events in `logs/agent.jsonl`. Keep the state directory across deployments. Logs and completed job records currently have no automatic retention.
- SIGINT and SIGTERM stop discovery and wait for active jobs. A state-directory lock prevents concurrent instances using that directory. After an unclean exit, verify the PID in `data/agent.lock` is no longer running, then remove the lock before restarting. Never run multiple agents against the same source with separate state directories.

Corrupt state fails startup instead of silently losing upload history. Back up the state directory. This file-backed queue suits a single agent; it is not a distributed queue. Power loss durability depends on the filesystem. Administrative notifications, local backup deletion, multiple sources, and a dashboard are outside this initial implementation.

## Recovery

Download the `.zip` file from Google Drive and extract it with Windows **Extract All** or another ZIP tool. Restore the extracted SQL using your database's restoration procedure. `.sql.gz` entries also require gzip extraction. Test a full database restoration before relying on the service.

New uploads do not require `ENCRYPTION_KEY`. Existing completed backups are not uploaded again. Pending or failed encrypted jobs are rebuilt as ZIP files with a new Drive file ID; an encrypted upload that already reached Drive may remain there.

For older `.zip.enc` backups only, keep the original encryption key and use the legacy recovery command:

```sh
npm run decrypt -- downloaded.sql.zip.enc recovered.zip
```

This command reads `ENCRYPTION_KEY` from the environment or `.env`. It authenticates the encrypted payload before publishing the recovered ZIP and refuses to overwrite an existing output. Keep the original key for any encrypted backups you retain.

## Background operation

### Daily local database exports

`npm run backup:databases` exports `billing_tracking_laravel` and `quarry_billing` from local MariaDB into the configured `WATCH_FOLDER`. Each database gets a unique UTC-dated `.sql` file. Exports include data, schema, routines, events, and triggers; InnoDB tables use a consistent transaction snapshot. Avoid schema changes while an export is running. A `.partial` file is renamed only after successful completion, so the Drive agent never uploads an unfinished export. Failed exports are removed and logged; other databases are still attempted. Existing backups are retained.

The default executable is `C:/WebServer/mysql/bin/mysqldump.exe`, using TCP `127.0.0.1:3306` and user `root` without a password. Override the `DB_BACKUP_*` settings shown in `.env.example` if needed. `DB_BACKUP_PASSWORD`, when configured, is passed through the child process environment instead of command arguments. Exports do not require Google credentials; Drive upload runs separately through the agent. Results are logged in `LOG_FOLDER/database-backup.jsonl`.

Install the daily **6:00 PM local time** Windows task for the signed-in user:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-daily-backup-task.ps1 -At 18:00 -Interactive
```

`-Interactive` requires that user to be signed in. Omitting it requests an S4U task that runs even while signed out, without storing a Windows password; Windows may require administrator rights to register it, and its local database and output folder must be accessible to that user. The task catches up after missed schedules when Windows can run it, retries failures three times at ten-minute intervals, prevents overlapping scheduled runs, and allows up to six hours per run. The installer refuses to overwrite an existing task. Use `Start-ScheduledTask -TaskName 'Rose Daily Database Backup'` to run it immediately. The computer must be powered on; the separate Drive uploader still requires sign-in under its current configuration.

### Agent startup

For Windows Task Scheduler, run the following PowerShell command as the Windows user who configured the agent:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-scheduled-task.ps1
```

This creates and starts **Rose DB Backup Agent**. It launches in the background 30 seconds after that user signs in, including after a restart. Sign-in is required; it does not run at the Windows login screen or after signing out. The task uses the detected absolute Node path and this project as its working directory, retries failures every minute (up to 999 retries), allows battery operation, prevents duplicate task instances, and has no execution time limit. The installer refuses to replace an existing task.

The launcher recovers a lock left before the current Windows boot, or one whose recorded PID is no longer running. It refuses to remove a lock associated with a live PID from the current boot. Startup output goes to `logs/startup.stdout.log` and `logs/startup.stderr.log`; normal events remain in the configured log directory. View or stop the task in Task Scheduler, or use `Get-ScheduledTask -TaskName 'Rose DB Backup Agent'` and `Stop-ScheduledTask -TaskName 'Rose DB Backup Agent'`.

For operation before sign-in, use a Windows service such as NSSM with automatic startup and restart on failure. For Linux, use systemd with `ExecStart=/absolute/path/to/node /absolute/path/to/index.js`, `WorkingDirectory` set to this project, an appropriate `User`, and `Restart=on-failure`.

Keep `.env` and JSON credentials out of source control.

## Local Windows deployment

The active project is `C:\productions\rose-db-backup-agent`; use that folder for future changes. The agent and daily export task launch scripts from C:. Apache and PHP are installed at `C:\WebServer`. SQL exports remain in `E:\DatabaseBackups`, with daily exports scheduled for 18:00 Singapore time.

The app migration preserved all five related task schedules, accounts, and settings, including the SYSTEM task for Rose Storage. Migration records and original task definitions are in `migration/productions-to-ssd`. Original D: folders are pre-migration snapshots; they are not kept in sync with the live C: apps.
