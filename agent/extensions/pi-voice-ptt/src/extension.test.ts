import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import register from '../index.js';
import type { VoiceBackend } from './controller.js';
import * as settingsCommands from './settings-commands.js';

const { load, kitty, dependencyWarning, refresh, persistence } = vi.hoisted(() => ({
  load: vi.fn(),
  kitty: vi.fn(() => true),
  dependencyWarning: vi.fn(),
  refresh: vi.fn(async () => ({ version: 1, model: 'base', device: 'auto' })),
  persistence: {
    enabled: false,
    listeners: new Set<(enabled: boolean) => Promise<void>>(),
    write: vi.fn(),
  },
}));
vi.mock('./activation.js', () => ({
  SharedActivation: class {
    constructor(
      readonly file: string,
      private readonly change: (enabled: boolean) => Promise<void>,
    ) {}
    async start() {
      persistence.listeners.add(this.change);
      await this.change(persistence.enabled);
    }
    async set(enabled: boolean) {
      persistence.write(enabled);
      persistence.enabled = enabled;
      for (const listener of persistence.listeners) {
        if (listener !== this.change) void listener(enabled);
      }
      await this.change(enabled);
    }
    dispose() {
      persistence.listeners.delete(this.change);
    }
  },
}));
vi.mock('./dependencies.js', () => ({ voiceDependencyWarning: dependencyWarning }));
vi.mock('./load-backend.js', () => ({ loadVoiceBackend: load }));
vi.mock('./inference.js', () => ({
  InferenceService: class {
    paths = { state: '/test/state', models: '/test/models', profile: '/test/preferences.json' };
    models = {};
    refresh = refresh;
    close = vi.fn(async () => {});
    describe = () => 'base · auto (not started)';
    subscribe = () => () => {};
  },
}));
vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/test/agent',
  CustomEditor: class {
    focused = true;
    invalidate() {}
  },
}));
vi.mock('@earendil-works/pi-tui', () => ({
  isKittyProtocolActive: kitty,
  truncateToWidth: (text: string) => text,
}));

type Handler = (args: string, ctx: ExtensionCommandContext) => Promise<unknown>;
type Lifecycle = (event: { type: 'session_start' | 'session_shutdown' }, ctx: ExtensionContext) => Promise<unknown>;

const cleanups: Array<() => Promise<unknown>> = [];
function fixture(mode = 'tui') {
  const commands = new Map<string, { handler: Handler }>();
  const events = new Map<string, Lifecycle>();
  const pi = {
    registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command),
    on: (event: string, handler: Lifecycle) => events.set(event, handler),
  };
  let editorFactory: ((tui: unknown, theme: unknown, keys: unknown) => unknown) | undefined;
  const ui = {
    notify: vi.fn(),
    setStatus: vi.fn(),
    setWidget: vi.fn(),
    getEditorComponent: vi.fn(() => editorFactory),
    setEditorComponent: vi.fn((factory?: (tui: unknown, theme: unknown, keys: unknown) => unknown) => {
      editorFactory = factory;
      factory?.({ requestRender: vi.fn() }, {}, {});
    }),
  };
  const ctx = { hasUI: true, mode, ui } as unknown as ExtensionCommandContext;
  register(pi as unknown as ExtensionAPI);
  const run = (name: string) => commands.get(name)!.handler('', ctx);
  const start = () => events.get('session_start')!({ type: 'session_start' }, ctx);
  const shutdown = events.get('session_shutdown')!;
  cleanups.push(() => shutdown({ type: 'session_shutdown' }, ctx));
  return { commands, ctx, ui, run, start, shutdown };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  persistence.enabled = false;
  persistence.listeners.clear();
  persistence.write.mockReset();
  kitty.mockReturnValue(true);
  dependencyWarning.mockReturnValue(undefined);
  load.mockResolvedValue({ start: vi.fn(), close: vi.fn() } satisfies VoiceBackend);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('additive extension commands', () => {
  it('registers only the new commands and does not initialize audio on load', () => {
    const f = fixture();
    expect([...f.commands.keys()]).toEqual(['voice-activate', 'voice-deactivate', 'voice-model', 'voice-device']);
    expect(load).not.toHaveBeenCalled();
    expect(dependencyWarning).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(f.ui.notify).not.toHaveBeenCalled();
    expect(f.ui.setEditorComponent).not.toHaveBeenCalled();
  });

  it('warns about missing dependencies on activation before initializing voice', async () => {
    const f = fixture();
    const warning = 'Missing required Pi extensions. Run pi install npm:@juicesharp/rpiv-voice@2.15.0';
    dependencyWarning.mockReturnValue(warning);
    await f.run('voice-activate');
    expect(dependencyWarning).toHaveBeenCalledExactlyOnceWith('/test/agent');
    expect(f.ui.notify).toHaveBeenCalledExactlyOnceWith(warning, 'warning');
    expect(load).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(f.ui.setStatus).not.toHaveBeenCalled();
    expect(f.ui.setEditorComponent).not.toHaveBeenCalled();

    dependencyWarning.mockReturnValue(undefined);
    await f.run('voice-activate');
    expect(load).toHaveBeenCalledTimes(1);
    expect(f.ui.setEditorComponent).toHaveBeenCalledTimes(1);
  });

  it('activates once and restores the normal editor on deactivate', async () => {
    const f = fixture();
    await f.run('voice-activate');
    await f.run('voice-activate');
    expect(load).toHaveBeenCalledExactlyOnceWith('/test/agent', f.ctx, expect.any(Function), expect.any(Object));
    expect(f.ui.setEditorComponent).toHaveBeenCalledTimes(1);
    await f.run('voice-deactivate');
    expect(f.ui.setEditorComponent).toHaveBeenLastCalledWith(undefined);
    expect(f.ui.setStatus).toHaveBeenLastCalledWith('voice-ptt', undefined);
  });

  it('refuses unsupported terminals and non-TUI sessions', async () => {
    const terminal = fixture();
    kitty.mockReturnValue(false);
    await terminal.run('voice-activate');
    kitty.mockReturnValue(true);
    const rpc = fixture('rpc');
    await rpc.run('voice-activate');
    expect(load).not.toHaveBeenCalled();
    expect(terminal.ui.notify).toHaveBeenCalledWith(expect.stringContaining('key-release'), 'error');
    expect(rpc.ui.notify).toHaveBeenCalledWith(expect.stringContaining('interactive'), 'error');
  });

  it('does not replace an unrelated editor when deactivated before activation', async () => {
    const f = fixture();
    await f.run('voice-deactivate');
    expect(f.ui.setEditorComponent).not.toHaveBeenCalled();
  });

  it('refuses activation instead of replacing an existing custom editor', async () => {
    const f = fixture();
    const foreignEditor = () => ({});
    f.ui.setEditorComponent(foreignEditor);
    await f.run('voice-activate');
    expect(load).not.toHaveBeenCalled();
    expect(f.ui.getEditorComponent()).toBe(foreignEditor);
    expect(f.ui.notify).toHaveBeenCalledWith(expect.stringContaining('another custom editor'), 'error');
  });

  it('leaves a custom editor installed later by another extension untouched', async () => {
    const f = fixture();
    await f.run('voice-activate');
    const foreignEditor = () => ({});
    f.ui.setEditorComponent(foreignEditor);
    await f.run('voice-deactivate');
    expect(f.ui.getEditorComponent()).toBe(foreignEditor);
  });

  it('can deactivate while the model is preparing without installing a late editor', async () => {
    const f = fixture();
    let resolve!: (backend: VoiceBackend) => void;
    load.mockReturnValue(
      new Promise<VoiceBackend>((res) => {
        resolve = res;
      }),
    );
    const activating = f.run('voice-activate');
    await f.run('voice-deactivate');
    const backend = { start: vi.fn(), close: vi.fn() };
    resolve(backend);
    await activating;
    expect(backend.close).toHaveBeenCalledTimes(1);
    expect(f.ui.setEditorComponent).not.toHaveBeenCalled();
  });

  it('reports initialization errors without replacing the original editor', async () => {
    const f = fixture();
    load.mockRejectedValue(new Error('unsupported voice version'));
    await f.run('voice-activate');
    expect(f.ui.notify).toHaveBeenCalledWith(expect.stringContaining('unsupported voice version'), 'error');
    expect(f.ui.setEditorComponent).not.toHaveBeenCalled();
  });

  it('shares activation and deactivation with already-running instances without opening microphones', async () => {
    const first = fixture();
    const second = fixture();
    await first.start();
    await second.start();
    expect(load).not.toHaveBeenCalled();
    await first.run('voice-activate');
    await vi.waitFor(() => expect(second.ui.getEditorComponent()).toBeTypeOf('function'));
    expect(load).toHaveBeenCalledTimes(2);
    expect(persistence.enabled).toBe(true);
    for (const result of load.mock.results) {
      const backend = (await result.value) as VoiceBackend;
      expect(backend.start).not.toHaveBeenCalled();
    }
    await second.run('voice-deactivate');
    expect(first.ui.getEditorComponent()).toBeUndefined();
    expect(second.ui.getEditorComponent()).toBeUndefined();
    expect(persistence.enabled).toBe(false);
  });

  it('restores shared arming on startup and leaves the preference enabled on shutdown/reload', async () => {
    const first = fixture();
    await first.start();
    await first.run('voice-activate');
    await first.shutdown({ type: 'session_shutdown' }, first.ctx);
    expect(persistence.write).toHaveBeenCalledExactlyOnceWith(true);
    const next = fixture();
    await next.start();
    expect(next.ui.getEditorComponent()).toBeTypeOf('function');
    expect(persistence.write).toHaveBeenCalledTimes(1);
  });

  it('does not auto-arm noninteractive sessions or overwrite their editors', async () => {
    persistence.enabled = true;
    const rpc = fixture('rpc');
    await rpc.start();
    expect(load).not.toHaveBeenCalled();
    expect(rpc.ui.setEditorComponent).not.toHaveBeenCalled();
    expect(persistence.listeners.size).toBe(0);
  });

  it('does not publish activation when local compatibility checks fail', async () => {
    const f = fixture();
    dependencyWarning.mockReturnValue('Missing voice dependency');
    await f.run('voice-activate');
    expect(persistence.write).not.toHaveBeenCalled();
    expect(persistence.enabled).toBe(false);
  });

  it('keeps global activation enabled if another instance cannot arm locally', async () => {
    persistence.enabled = true;
    dependencyWarning.mockReturnValue('Missing voice dependency');
    const f = fixture();
    await f.start();
    expect(f.ui.notify).toHaveBeenCalledWith('Missing voice dependency', 'warning');
    expect(persistence.enabled).toBe(true);
    expect(persistence.write).not.toHaveBeenCalled();
  });

  it('retries another instance when activation is repeated after its dependencies become available', async () => {
    const first = fixture();
    await first.start();
    await first.run('voice-activate');
    dependencyWarning.mockReturnValue('Missing voice dependency');
    const second = fixture();
    await second.start();
    expect(second.ui.getEditorComponent()).toBeUndefined();
    dependencyWarning.mockReturnValue(undefined);
    await first.run('voice-activate');
    await vi.waitFor(() => expect(second.ui.getEditorComponent()).toBeTypeOf('function'));
  });

  it('stops locally even when publishing shared deactivation fails', async () => {
    const f = fixture();
    await f.run('voice-activate');
    persistence.write.mockImplementation(() => {
      throw new Error('disk is read-only');
    });
    await f.run('voice-deactivate');
    expect(f.ui.getEditorComponent()).toBeUndefined();
    expect(f.ui.notify).toHaveBeenCalledWith(expect.stringContaining('stopped locally'), 'error');
  });

  it('cancels remote activation while its backend is loading and closes the late backend', async () => {
    const first = fixture();
    const second = fixture();
    await first.start();
    await second.start();
    const backend = { start: vi.fn(), close: vi.fn() };
    let resolve!: (value: VoiceBackend) => void;
    load.mockResolvedValueOnce({ start: vi.fn(), close: vi.fn() });
    load.mockReturnValueOnce(
      new Promise<VoiceBackend>((done) => {
        resolve = done;
      }),
    );
    await first.run('voice-activate');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await first.run('voice-deactivate');
    resolve(backend);
    await vi.waitFor(() => expect(backend.close).toHaveBeenCalledTimes(1));
    expect(second.ui.setEditorComponent).not.toHaveBeenCalled();
    expect(persistence.enabled).toBe(false);
  });

  it.each([
    { cancelled: false, disabled: false, loads: 1 },
    { cancelled: true, disabled: false, loads: 0 },
    { cancelled: false, disabled: true, loads: 0 },
  ])('defers shared enabling during setup: %j', async ({ cancelled, disabled, loads }) => {
    let busy = true;
    let controls!: Parameters<typeof settingsCommands.registerSettingsCommands>[1];
    const original = settingsCommands.registerSettingsCommands;
    vi.spyOn(settingsCommands, 'registerSettingsCommands').mockImplementation((pi, captured) => {
      controls = captured;
      return { ...original(pi, captured), busy: () => busy };
    });
    const f = fixture();
    await f.start();
    await Promise.all([...persistence.listeners].map((listener) => listener(true)));
    expect(load).not.toHaveBeenCalled();
    if (disabled) await Promise.all([...persistence.listeners].map((listener) => listener(false)));
    busy = false;
    await controls.settled!(f.ctx, cancelled);
    expect(load).toHaveBeenCalledTimes(loads);
  });

  it('cleans up the editor, engine and status on session shutdown or reload', async () => {
    const f = fixture();
    const backend = { start: vi.fn(), close: vi.fn() };
    load.mockResolvedValue(backend);
    await f.run('voice-activate');
    await f.shutdown({ type: 'session_shutdown' }, f.ctx);
    expect(backend.close).toHaveBeenCalledTimes(1);
    expect(f.ui.setEditorComponent).toHaveBeenLastCalledWith(undefined);
    expect(f.ui.setWidget).toHaveBeenLastCalledWith('voice-ptt', undefined);
  });
});
