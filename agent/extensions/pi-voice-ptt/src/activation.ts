import { randomUUID } from 'node:crypto';
import { watchFile, unwatchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { atomicJson } from './profile.js';

interface ActivationPreference {
  version: 1;
  enabled: boolean;
  revision?: string;
}

async function readActivation(file: string): Promise<ActivationPreference> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<ActivationPreference> | null;
    if (
      !value ||
      value.version !== 1 ||
      typeof value.enabled !== 'boolean' ||
      (value.revision !== undefined && (typeof value.revision !== 'string' || !value.revision))
    )
      throw new Error('Expected version 1 and a boolean enabled setting.');
    return value as ActivationPreference;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, enabled: false };
    throw new Error(`Could not read shared voice activation at ${file}`, { cause: error });
  }
}

/** A machine-local arming preference, never a request to open a microphone. */
export async function loadActivation(file: string): Promise<boolean> {
  return (await readActivation(file)).enabled;
}

/** Poll the file rather than an inode: atomic replacements and initially missing files work on all platforms. */
export class SharedActivation {
  private revision = 0;
  private last: string | undefined;
  private disposed = false;
  private stopWatching: (() => void) | undefined;

  constructor(
    readonly file: string,
    private readonly change: (enabled: boolean) => Promise<void>,
    private readonly report: (error: unknown) => void,
  ) {}

  async start(): Promise<void> {
    if (this.disposed) return;
    if (!this.stopWatching) {
      const listener = () => void this.refresh();
      watchFile(this.file, { persistent: false, interval: 500 }, listener);
      this.stopWatching = () => unwatchFile(this.file, listener);
    }
    await this.refresh();
  }

  async set(enabled: boolean): Promise<void> {
    if (this.disposed) return;
    await atomicJson(this.file, { version: 1, enabled, revision: randomUUID() });
    // Read the authoritative file, not our possibly superseded write. Explicit commands can retry failures.
    await this.refresh(true);
  }

  private async refresh(force = false): Promise<void> {
    const revision = ++this.revision;
    let preference: ActivationPreference = { version: 1, enabled: false };
    try {
      preference = await readActivation(this.file);
    } catch (error) {
      if (this.disposed || revision !== this.revision) return;
      this.report(error);
      // Corrupt/unreadable shared state must not leave capture armed.
    }
    const key = `${preference.enabled}:${preference.revision ?? ''}`;
    if (this.disposed || revision !== this.revision || (!force && key === this.last)) return;
    this.last = key;
    try {
      await this.change(preference.enabled);
    } catch (error) {
      if (!this.disposed) this.report(error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.revision++;
    this.stopWatching?.();
    this.stopWatching = undefined;
  }
}
