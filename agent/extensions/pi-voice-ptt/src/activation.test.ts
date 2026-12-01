import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedActivation, loadActivation } from './activation.js';
import { atomicJson } from './profile.js';

const directories: string[] = [];
const stores: SharedActivation[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'pi-voice-activation-'));
  directories.push(dir);
  return { dir, file: join(dir, 'state', 'activation.json') };
}
function store(file: string, change = vi.fn(async (_enabled: boolean) => {})) {
  const report = vi.fn();
  const sync = new SharedActivation(file, change, report);
  stores.push(sync);
  return { sync, change, report };
}
afterEach(async () => {
  for (const sync of stores.splice(0)) sync.dispose();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const eventually = { timeout: 3000, interval: 25 };

describe('shared machine-local voice activation', () => {
  it('defaults to disarmed without creating a preference on startup', async () => {
    const { file, dir } = await fixture();
    const f = store(file);
    await f.sync.start();
    await vi.waitFor(() => expect(f.change).toHaveBeenCalledExactlyOnceWith(false), eventually);
    expect(f.report).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it('saves versioned private JSON atomically', async () => {
    const { file } = await fixture();
    const f = store(file);
    await f.sync.set(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      enabled: true,
      revision: expect.any(String),
    });
    expect(await loadActivation(file)).toBe(true);
    expect(await readdir(join(file, '..'))).toEqual(['activation.json']);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it('propagates atomic replacements between independent watchers and restores new instances', async () => {
    const { file } = await fixture();
    const first = store(file);
    const second = store(file);
    await Promise.all([first.sync.start(), second.sync.start()]);
    await first.sync.set(true);
    await vi.waitFor(() => expect(second.change).toHaveBeenLastCalledWith(true), eventually);
    // Repeating the same command must retry remote instances, not disappear behind boolean deduplication.
    const calls = second.change.mock.calls.length;
    await first.sync.set(true);
    await vi.waitFor(() => expect(second.change.mock.calls.length).toBeGreaterThan(calls), eventually);
    expect(second.change).toHaveBeenLastCalledWith(true);
    first.sync.dispose();
    expect(await loadActivation(file)).toBe(true);
    const next = store(file);
    await next.sync.start();
    expect(next.change).toHaveBeenCalledExactlyOnceWith(true);
    await second.sync.set(false);
    await vi.waitFor(() => expect(next.change).toHaveBeenLastCalledWith(false), eventually);
    expect(await loadActivation(file)).toBe(false);
  });

  it.each([null, {}, { version: 2, enabled: true }, { version: 1, enabled: 'true' }, true])(
    'rejects malformed state %j instead of implicitly enabling voice',
    async (value) => {
      const { file } = await fixture();
      await atomicJson(file, value);
      await expect(loadActivation(file)).rejects.toThrow('Could not read shared voice activation');
    },
  );

  it('disarms and reports an error if shared state becomes corrupt', async () => {
    const { file } = await fixture();
    const f = store(file);
    await f.sync.set(true);
    await f.sync.start();
    await writeFile(file, 'broken json');
    await vi.waitFor(() => expect(f.change).toHaveBeenLastCalledWith(false), eventually);
    expect(f.report).toHaveBeenCalledWith(expect.any(Error));
  });

  it('disarms when the shared preference is removed', async () => {
    const { file } = await fixture();
    const f = store(file);
    await f.sync.set(true);
    await f.sync.start();
    await rm(file);
    await vi.waitFor(() => expect(f.change).toHaveBeenLastCalledWith(false), eventually);
  });

  it('can deliver deactivation while an activation callback is still preparing', async () => {
    const { file } = await fixture();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const change = vi.fn(async (enabled: boolean) => {
      if (enabled) await pending;
    });
    const f = store(file, change);
    const activating = f.sync.set(true);
    await vi.waitFor(() => expect(change).toHaveBeenCalledWith(true));
    await f.sync.set(false);
    expect(change).toHaveBeenLastCalledWith(false);
    release();
    await activating;
  });

  it('reports write failures to the caller without leaving temporary files', async () => {
    const { file } = await fixture();
    await mkdir(file, { recursive: true });
    const f = store(file);
    await expect(f.sync.set(true)).rejects.toThrow();
    expect(f.change).not.toHaveBeenCalled();
    expect(await readdir(join(file, '..'))).toEqual(['activation.json']);
  });
});
