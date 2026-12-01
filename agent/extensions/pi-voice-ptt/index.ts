import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isKittyProtocolActive } from '@earendil-works/pi-tui';
import { SharedActivation } from './src/activation.js';
import type { VoiceHost } from './src/backend.js';
import { VoiceController, type VoicePhase } from './src/controller.js';
import { voiceDependencyWarning } from './src/dependencies.js';
import { HoldToTalkEditor } from './src/editor.js';
import { InferenceService } from './src/inference.js';
import { loadVoiceBackend } from './src/load-backend.js';
import { registerSettingsCommands } from './src/settings-commands.js';

const STATUS_KEY = 'voice-ptt';
const LABELS: Record<Exclude<VoicePhase, 'off'>, string> = {
  ready: 'Voice armed · hold Space to talk',
  holding: 'Voice hold Space · microphone off',
  starting: 'Voice starting · wait for Listening',
  listening: 'Voice listening · release Space to insert',
  transcribing: 'Voice transcribing…',
  stopping: 'Voice stopping…',
};

/** Keep upstream /voice and /languages intact; add gestures and a scoped inference provider. */
export default function (pi: ExtensionAPI): void {
  const inference = new InferenceService();
  let controller: VoiceController | undefined;
  let ownedEditorFactory: Parameters<ExtensionContext['ui']['setEditorComponent']>[0];
  let preparing = false;
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let disposed = false;
  let sharedEnabled = false;
  let deferredEnable = false;
  let context: ExtensionContext | undefined;
  let setup = { cancel() {}, dispose() {}, busy: () => false };
  const shared = new SharedActivation(
    join(inference.paths.state, 'activation.json'),
    async (enabled) => {
      const changed = sharedEnabled !== enabled;
      sharedEnabled = enabled;
      if (!context || disposed) return;
      if (enabled) {
        if (!context.hasUI || ('mode' in context && context.mode !== 'tui')) return;
        if (setup.busy()) {
          deferredEnable = true;
          return;
        }
        await activate(context, true);
      } else {
        deferredEnable = false;
        if (changed || controller || preparing || setup.busy()) await deactivate(context);
      }
    },
    (error) => context?.ui.notify(`Push-to-talk shared activation: ${String(error)}`, 'error'),
  );

  const deactivate = async (ctx: ExtensionContext, cancelSetup = true): Promise<void> => {
    generation++;
    preparing = false;
    if (cancelSetup) setup.cancel();
    unsubscribe?.();
    unsubscribe = undefined;
    controller?.deactivate();
    controller = undefined;
    if (ownedEditorFactory && ctx.ui.getEditorComponent() === ownedEditorFactory) ctx.ui.setEditorComponent(undefined);
    ownedEditorFactory = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    ctx.ui.setWidget(STATUS_KEY, undefined);
    await inference.close();
  };

  const activate = async (ctx: ExtensionContext, automatic = false): Promise<boolean> => {
    if (disposed) return false;
    if (!ctx.hasUI || ('mode' in ctx && ctx.mode !== 'tui')) {
      ctx.ui.notify('Push-to-talk requires the interactive terminal UI.', 'error');
      return false;
    }
    if (controller) return true;
    const dependencyWarning = voiceDependencyWarning(getAgentDir());
    if (dependencyWarning) {
      ctx.ui.notify(dependencyWarning, 'warning');
      return false;
    }
    if (!isKittyProtocolActive()) {
      ctx.ui.notify('Push-to-talk needs key-release reporting, such as Ghostty or Kitty.', 'error');
      return false;
    }
    if (preparing) {
      if (!automatic) ctx.ui.notify('Push-to-talk is already preparing.', 'info');
      return false;
    }
    if (ctx.ui.getEditorComponent()) {
      ctx.ui.notify('Push-to-talk cannot be combined with another custom editor. Disable that editor first.', 'error');
      return false;
    }
    preparing = true;
    const activation = ++generation;
    ctx.ui.setStatus(STATUS_KEY, 'Voice preparing · microphone off');
    try {
      await inference.refresh();
      let voiceHost: VoiceHost | undefined;
      const backend = await loadVoiceBackend(getAgentDir(), ctx, () => voiceHost, inference);
      if (activation !== generation) {
        backend.close();
        return false;
      }
      if (ctx.ui.getEditorComponent()) {
        backend.close();
        throw new Error('Another extension installed a custom editor while push-to-talk was preparing.');
      }
      let editor: HoldToTalkEditor | undefined;
      let currentPhase: VoicePhase = 'ready';
      const renderStatus = () => {
        const details = backend.describe?.();
        ctx.ui.setStatus(
          STATUS_KEY,
          currentPhase === 'off'
            ? undefined
            : `${LABELS[currentPhase]} [${backend.getLocale?.() ?? 'auto'}]${details ? ` · ${details}` : ''}`,
        );
      };
      controller = new VoiceController({
        backend,
        drainMs: 185_000,
        canCapture: () => editor?.focused === true,
        insert: (text) => editor?.insertDictation(text),
        status: (phase, preview, audioLevel) => {
          currentPhase = phase;
          renderStatus();
          editor?.setVoiceState(phase, preview, audioLevel);
        },
        error: (message) => ctx.ui.notify(`Push-to-talk: ${message}`, 'error'),
      });
      unsubscribe = inference.subscribe(() => {
        if (activation === generation && controller) renderStatus();
      });
      const active = controller;
      ownedEditorFactory = (tui, theme, keybindings) => {
        voiceHost = { tui, keybindings };
        editor = new HoldToTalkEditor([tui, theme, keybindings], active, () => tui.requestRender());
        editor.setVoiceState(currentPhase);
        return editor;
      };
      ctx.ui.setEditorComponent(ownedEditorFactory);
      if (automatic) ctx.ui.notify('Push-to-talk enabled by the shared setting. Hold Space to talk.', 'info');
      return true;
    } catch (error) {
      if (activation !== generation) return false;
      await deactivate(ctx);
      ctx.ui.notify(
        `Could not enable push-to-talk: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return false;
    } finally {
      if (activation === generation) preparing = false;
    }
  };

  pi.registerCommand('voice-activate', {
    description: 'Enable hold-Space dictation across Pi instances on this computer',
    handler: async (_args, ctx) => {
      context = ctx;
      if (!(await activate(ctx))) return;
      try {
        await shared.set(true);
        if (controller)
          ctx.ui.notify(
            'Push-to-talk enabled across compatible Pi instances on this computer. Hold Space (~1 second), wait for Listening, speak, then release.',
            'info',
          );
      } catch (error) {
        ctx.ui.notify(
          `Push-to-talk is armed locally, but shared activation could not be saved: ${String(error)}`,
          'error',
        );
      }
    },
  });
  pi.registerCommand('voice-deactivate', {
    description: 'Disable hold-Space dictation and stop voice workers across Pi instances',
    handler: async (_args, ctx) => {
      context = ctx;
      sharedEnabled = false;
      const stopping = deactivate(ctx);
      try {
        await shared.set(false);
        ctx.ui.notify('Push-to-talk disabled across Pi instances. The original /voice command is unchanged.', 'info');
      } catch (error) {
        ctx.ui.notify(
          `Push-to-talk stopped locally, but shared deactivation could not be saved: ${String(error)}`,
          'error',
        );
      } finally {
        await stopping;
      }
    },
  });
  setup = registerSettingsCommands(pi, {
    inference,
    stop: async (ctx) => {
      const wasActive = !!controller || preparing;
      await deactivate(ctx, false);
      return wasActive;
    },
    start: async (ctx) => {
      deferredEnable = false;
      if (sharedEnabled) await activate(ctx);
    },
    settled: async (ctx, cancelled) => {
      const rearm = deferredEnable;
      deferredEnable = false;
      if (rearm && !cancelled && sharedEnabled) await activate(ctx, true);
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    context = ctx;
    if (ctx.hasUI && (!('mode' in ctx) || ctx.mode === 'tui')) await shared.start();
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    disposed = true;
    shared.dispose();
    setup.dispose();
    await deactivate(ctx);
  });
}
