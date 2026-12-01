import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { OriginalVoiceCommand } from './backend.js';

// The private voice handler uses only the common UI context, including when restored from session_start.
// Do not fabricate command-only session-control methods for event contexts.
type VoiceCommandOptions = Omit<Parameters<ExtensionAPI['registerCommand']>[1], 'handler'> & {
  handler: OriginalVoiceCommand;
};
export interface VoiceModule {
  registerVoiceCommand(api: { registerCommand(name: string, options: VoiceCommandOptions): void }): void;
}
/** Capture upstream's handler, without registering or overriding /voice. */
export function originalVoiceCommand(module: VoiceModule): OriginalVoiceCommand {
  let handler: OriginalVoiceCommand | undefined;
  module.registerVoiceCommand({
    registerCommand(name, options) {
      if (name === 'voice') handler = options.handler;
    },
  });
  if (!handler) throw new Error('The original voice extension did not expose its command implementation.');
  return handler;
}
