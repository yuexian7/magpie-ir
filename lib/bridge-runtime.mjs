// Read-only adapter: a confirmed sequence lives only in the request's in-memory entry.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { prepareRecovery } from './bridge-routing.mjs';

export function createBridgeRuntime(pluginDir) {
  async function defer(target) {
    let configDir, settings;
    try { ({ configDir, settings } = JSON.parse(await readFile(join(pluginDir, '.ir-bridge-state.json'), 'utf8'))); }
    catch { return { applied: false, error: 'no_host_configuration' }; }
    if (!(target.source === 'message' && settings?.messageGuard === true || target.source === 'content' && settings?.upstreamGuard === true)) return { applied: false, error: 'detector_disabled' };
    const result = await prepareRecovery({ ...target, pluginDir, configDir });
    return result.applied ? result : { ...result, error: result.reason || 'not_proven' };
  }
  async function verifyRoute(previous, fresh) {
    if (!previous.applied || previous.until <= Date.now()) return false;
    const current = await defer({ ...fresh, requestId: previous.requestId, sessionId: previous.sessionId,
      provider: previous.provider, model: previous.model, source: previous.source, until: previous.until });
    return current.applied === true && current.revision === previous.revision && current.routedModel === previous.routedModel;
  }
  return { defer, verifyRoute };
}
