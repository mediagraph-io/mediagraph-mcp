import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CliError } from '../cli/errors.js';
import { TokenStore, type StoredTokens } from './token-store.js';

export interface HostedGrant extends StoredTokens {
  resource: string;
  clientId: string;
  redirectUri: string;
  loginId: string;
}

/** Separate from the desktop credential store, including its encryption key. */
export class HostedStore {
  private readonly dir = process.env.MEDIAGRAPH_CONFIG_DIR || join(homedir(), '.mediagraph');
  private readonly path: string;
  private readonly keyPath: string;

  constructor(private readonly resource: string) {
    const name = 'hosted-' + createHash('sha256').update(resource).digest('hex');
    this.path = join(this.dir, name + '.enc');
    this.keyPath = join(this.dir, name + '.key');
  }

  load(): HostedGrant | null {
    if (!existsSync(this.path)) return null;
    let key: Buffer;
    try {
      key = readFileSync(this.keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new CliError('CONFIG_ERROR', 'Unable to read the local Mediagraph login key. Check MEDIAGRAPH_CONFIG_DIR.');
    }
    const data = new TokenStore<HostedGrant>(this.path, key).load();
    if (data?.resource !== this.resource || !data.clientId || !data.loginId || !data.redirectUri ||
        !data.tokens?.access_token || !Number.isFinite(data.tokens.expires_at)) return null;
    return data;
  }

  save(data: HostedGrant): void {
    if (!existsSync(this.keyPath)) {
      writeFileSync(this.keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 });
    }
    // Publish the complete replacement pair in one rename, even during refresh.
    const key = readFileSync(this.keyPath);
    if (key.length !== 32) {
      throw new CliError('CONFIG_ERROR', 'Invalid local Mediagraph login key.', 'Run `mediagraph auth logout` and sign in again.');
    }
    const temp = this.path + '.' + randomUUID();
    try {
      new TokenStore<HostedGrant>(temp, key).save(data);
      renameSync(temp, this.path);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  clear(): void {
    rmSync(this.path, { force: true });
    rmSync(this.keyPath, { force: true });
  }

  // Refresh tokens are single-use. Serialize refresh, login commits and logout
  // across CLI processes. Never hold this lock while waiting for the browser.
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const lock = this.path + '.lock';
    const owner = randomUUID();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 20_000;
    while (true) {
      try {
        writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // A crashed writer can leave its lock behind. OAuth POSTs time out in 15 s.
        const info = statSync(lock, { throwIfNoEntry: false });
        if (info && Date.now() - info.mtimeMs > 120_000) {
          rmSync(lock, { force: true });
          continue;
        }
        if (Date.now() >= deadline) throw new CliError('RUN_LOCKED', 'Another Mediagraph login or refresh is in progress.');
        await delay(75);
      }
    }
    try {
      return await run();
    } finally {
      if (existsSync(lock) && readFileSync(lock, 'utf8') === owner) rmSync(lock, { force: true });
    }
  }
}
