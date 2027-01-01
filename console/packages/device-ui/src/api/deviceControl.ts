import { decryptJson, encryptJson, isEnvelope } from '../devicecrypto/envelope';
import type { DeviceCrypto } from '../devicecrypto/provider';
import type { DeviceApi, SendMessageResult } from './devices';

const routes = {
  'session.control': 'control',
  'chat.send': 'messages',
  'chat.stop': 'stop',
  'approval.respond': 'approval',
  'workspace.draft_pr': 'draft-pr',
} as const;

export type ControlAction = 'join' | 'request' | 'recover' | 'deny' | 'allow' | 'status' | 'renew';
export type CommandRoute = typeof routes[keyof typeof routes];
export interface ControlView {
  state: 'observer' | 'controller' | 'waiting' | 'denied' | 'occupied' | 'expired';
  owner: string;
  session_id: string;
  epoch: string;
  expires_at: number;
  server_time?: number;
  requester?: string;
  request_id?: string;
  request_until?: number;
  directory?: string;
  host?: string;
}

function privateClient() {
  const slot = 'jcloud:relay-controller';
  const fresh = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
  try {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const prior = navigation?.type === 'reload' && sessionStorage.getItem(slot);
    if (prior && /^[a-f0-9]{64}$/.test(prior)) return prior;
    sessionStorage.setItem(slot, fresh);
  } catch { /* Some webviews do not provide session storage. */ }
  return fresh;
}

type Pending = { command_id: string; session_id: string | null };
const unavailable = () => new Error('Refresh the device session to check control.');

// An instance belongs to one DeviceApi provider. No credential or epoch is
// included in query keys, rendered data attributes or cleartext relay routes.
export class DeviceControl {
  private readonly views = new Map<string, ControlView>();
  private readonly pending = new Map<string, Pending>();
  private readonly writing = new Set<string>();
  private client = '';

  constructor(private readonly api: DeviceApi, private readonly keys: DeviceCrypto) {}

  private key(device: string, session: string) { return JSON.stringify([device, session]); }
  view(device: string, session: string) { return this.views.get(this.key(device, session)); }
  clear(device: string, session: string) { this.views.delete(this.key(device, session)); }

  clearDevice(device: string) {
    // Preserve unresolved receipts: re-pairing must not replay a write.
    for (const key of this.views.keys()) {
      if (JSON.parse(key)[0] === device) this.views.delete(key);
    }
  }

  private unresolved(id: string): Pending | undefined {
    if (this.pending.has(id)) return this.pending.get(id);
    try {
      const value = JSON.parse(sessionStorage.getItem('jcloud:pending:' + id) || 'null');
      if (value?.command_id && typeof value.command_id === 'string') return value;
    } catch { /* in-memory fallback */ }
    return undefined;
  }

  private remember(id: string, item?: Pending) {
    if (item) this.pending.set(id, item);
    else this.pending.delete(id);
    try {
      if (item) sessionStorage.setItem('jcloud:pending:' + id, JSON.stringify(item));
      else sessionStorage.removeItem('jcloud:pending:' + id);
    } catch { /* in-memory fallback */ }
  }

  private async receipt(device: string, command: string, timeout: number) {
    const until = Date.now() + timeout;
    for (;;) {
      const state = await this.api.getCommandState(device, command);
      if (state.status === 'acked' || state.status === 'failed') {
        const key = await this.keys.getKey(device);
        const result = state.result;
        if (!isEnvelope(result) || !key) throw unavailable();
        const value = await decryptJson(key, result);
        return { ok: state.status === 'acked', value };
      }
      if (Date.now() >= until) throw new Error('Command outcome unknown. Refresh to check its receipt.');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  async update(device: string, session: string, action: ControlAction): Promise<ControlView> {
    const id = this.key(device, session);
    const version = this.keys.store.version(device);
    const before = this.views.get(id);
    const pending = this.unresolved(id);
    if (pending && !this.writing.has(id)) {
      // Read the original receipt even after reload. A retry gesture used to
      // reconcile an unknown result must never also authorize another write.
      const prior = await this.receipt(device, pending.command_id, 2500);
      this.remember(id);
      if (!prior.ok) throw new Error('The previous action failed. Check the session before continuing.');
      action = 'status';
    }
    const started = Date.now();
    const { result } = await this.command(device, session, 'session.control', {
      action, request_id: before?.request_id,
    });
    const v = result as ControlView;
    if (v?.session_id !== session || !v.epoch || !v.owner || !Number.isFinite(v.expires_at)) throw unavailable();
    // Host and browser clocks may differ by more than a lease. Base the
    // remaining interval on request start so relay latency never extends it.
    const host = v.server_time;
    const local = typeof host === 'number' && Number.isFinite(host) ? {
      ...v,
      expires_at: started + (v.expires_at - host),
      request_until: v.request_until ? started + (v.request_until - host) : undefined,
    } : v;
    if (this.keys.store.version(device) !== version) throw unavailable();
    this.views.set(id, local);
    return local;
  }

  async command(device: string, session: string, kind: keyof typeof routes, body: Record<string, unknown>) {
    const id = this.key(device, session);
    const view = this.views.get(id);
    const write = kind !== 'session.control';
    if (!this.api.enqueueSessionEnvelope || !session || session === 'new') throw unavailable();
    if (write) {
      if (view?.state !== 'controller' || Date.now() >= view.expires_at || this.writing.has(id) || this.unresolved(id)) throw unavailable();
      this.writing.add(id);
    }
    try {
      this.client ||= privateClient();
      const key = await this.keys.getKey(device);
      if (!key) throw unavailable();
      const control = { device_id: device, session_id: session, kind, client: this.client, epoch: body.action === 'join' ? '' : view?.epoch ?? '' };
      const envelope = await encryptJson(key, (await this.keys.getKeyGen(device)) ?? 1, { ...body, control });
      const accepted: SendMessageResult = await this.api.enqueueSessionEnvelope(device, session, routes[kind], envelope);
      if (!accepted.command_id || accepted.session_id !== session) throw unavailable();
      if (write) this.remember(id, { command_id: accepted.command_id, session_id: session });
      const receipt = await this.receipt(device, accepted.command_id, kind === 'workspace.draft_pr' ? 35000 : 15000);
      if (write) this.remember(id);
      if (!receipt.ok) throw new Error((receipt.value as { error?: string })?.error || 'Device rejected the action.');
      return { accepted, result: receipt.value };
    } catch (error) {
      if (write) this.clear(device, session);
      throw error;
    } finally {
      if (write) this.writing.delete(id);
    }
  }
}
