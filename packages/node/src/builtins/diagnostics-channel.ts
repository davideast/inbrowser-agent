import type diagnosticsChannelType from 'internal/nodelib/diagnostics_channel';
import { setGuestProcess } from '../node-internal/process-ref';
import { preserveFunctionNames } from '../node-internal/util';

let cachedDiagnosticsChannel: typeof diagnosticsChannelType | undefined;

export function createDiagnosticsChannelBuiltin(process: { env: Record<string, unknown> }) {
  setGuestProcess(process);
  if (!cachedDiagnosticsChannel) {
    const diagnosticsChannel =
      require('internal/nodelib/diagnostics_channel') as typeof diagnosticsChannelType;
    preserveFunctionNames([
      [diagnosticsChannel.Channel, 'Channel'],
      [Reflect.get(diagnosticsChannel, 'TracingChannel'), 'TracingChannel'],
      [diagnosticsChannel.channel, 'channel'],
      [diagnosticsChannel.hasSubscribers, 'hasSubscribers'],
      [diagnosticsChannel.subscribe, 'subscribe'],
      [diagnosticsChannel.unsubscribe, 'unsubscribe'],
      [diagnosticsChannel.tracingChannel, 'tracingChannel'],
    ]);
    cachedDiagnosticsChannel = diagnosticsChannel;
  }
  return cachedDiagnosticsChannel;
}
