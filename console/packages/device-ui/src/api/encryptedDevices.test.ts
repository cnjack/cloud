/*
 * encryptedDevices.test.ts — the transparent E2EE layer over DeviceApi:
 * sessions meta / events payloads / SSE frames are opened when an envelope
 * arrives and the CEK is held; gray plaintext (no `enc` marker) passes
 * through untouched; outgoing bodies switch to the envelope form only with a
 * CEK in hand.
 */
import { describe, expect, it, vi } from 'vitest';
import { decryptJson, encryptJson, importCek, isEnvelope } from '../devicecrypto/envelope';
import { createDeviceCrypto } from '../devicecrypto/provider';
import { createMemoryCekStore } from '../devicecrypto/storage';
import { withDeviceCrypto } from './encryptedDevices';
import type {
  DeviceApi,
  DeviceSession,
  DeviceSessionEvent,
  DeviceStreamCallbacks,
  DeviceStreamFrame,
} from './devices';

const DEVICE = 'dev-1';
const CEK_RAW = crypto.getRandomValues(new Uint8Array(32));

async function sealedMeta(meta: unknown, keyGen = 1) {
  return encryptJson(await importCek(CEK_RAW), keyGen, meta);
}

interface FakeInner {
  api: DeviceApi;
  sentEnvelopeBodies: unknown[];
  approvalEnvelopeBodies: unknown[];
  stopEnvelopeBodies: unknown[];
  frames: DeviceStreamFrame[];
  browseEnvelopeBodies: unknown[];
}

function fakeInner(overrides: Partial<DeviceApi> = {}): FakeInner {
  const sentEnvelopeBodies: unknown[] = [];
  const approvalEnvelopeBodies: unknown[] = [];
  const stopEnvelopeBodies: unknown[] = [];
  const frames: DeviceStreamFrame[] = [];
  const browseEnvelopeBodies: unknown[] = [];
  const api: DeviceApi = {
    listDevices: async () => [],
    prepareWorkspaceDraftPR: async () => { throw new Error('encryption required'); },
    prepareWorkspaceDraftPREnvelope: async () => ({ status: 'failed' }),
    createWorkspaceDraftPR: async () => { throw new Error('encryption required'); },
    createWorkspaceDraftPREnvelope: async () => ({ status: 'failed' }),
    inspectWorkspace: async () => { throw new Error('encryption required'); },
    inspectWorkspaceEnvelope: async () => ({ status: 'failed' }),
    listPairings: async () => [],
    respondPairing: async () => {},
    listSessions: async () => [],
    getCommandState: async () => ({ status: 'pending' }),
    listSessionEvents: async () => [],
    sendMessage: async () => ({ command_id: 'c1', session_id: 's1' }),
    sendEnvelope: async (_d, _s, envelope) => {
      sentEnvelopeBodies.push(envelope);
      return { command_id: 'c2', session_id: 's1' };
    },
    stopSession: async (_d, _s, envelope) => {
      if (envelope) stopEnvelopeBodies.push(envelope);
    },
    browseFolders: async (_d, path) => ({ current: path ?? '/home/jack', folders: [] }),
    browseFoldersEnvelope: async (_d, envelope) => {
      browseEnvelopeBodies.push(envelope);
      return { status: 'acked', result: { current: '/home/jack', folders: [] } };
    },
    respondApproval: async () => {},
    respondApprovalEnvelope: async (_d, _s, envelope) => {
      approvalEnvelopeBodies.push(envelope);
    },
    createPairing: async () => ({ pairing_id: 'p1', status: 'pending' }),
    getPairing: async () => ({ status: 'pending', key_gen: 1 }),
    deleteDevice: async () => {},
    streamDevice: (_d, cb: DeviceStreamCallbacks) => {
      for (const f of frames) cb.onFrame(f);
      return { close: () => {} };
    },
    ...overrides,
  };
  return { api, sentEnvelopeBodies, approvalEnvelopeBodies, stopEnvelopeBodies, frames, browseEnvelopeBodies };
}

function cryptoWithCek() {
  const store = createMemoryCekStore();
  return { store, crypto: createDeviceCrypto(store) };
}

describe('withDeviceCrypto reads', () => {
  it('passes gray plaintext meta through untouched', async () => {
    const inner = fakeInner({
      listSessions: async () => [
        { session_id: 's1', status: 'idle', meta: { title: 'plain' }, updated_at: 't' },
      ],
    });
    const { crypto } = cryptoWithCek();
    const api = withDeviceCrypto(inner.api, crypto);
    const sessions = await api.listSessions(DEVICE);
    expect(sessions[0]!.meta).toEqual({ title: 'plain' });
  });

  it('opens envelope meta when the CEK is held', async () => {
    const envelope = await sealedMeta({ title: 'secret session' });
    const inner = fakeInner({
      listSessions: async () => [
        { session_id: 's1', status: 'idle', meta: envelope as never, updated_at: 't' },
      ],
    });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);
    const sessions = await api.listSessions(DEVICE);
    expect(sessions[0]!.meta).toEqual({ title: 'secret session' });
  });

  it('passes ciphertext through when unpaired (the pairing card covers the UX)', async () => {
    const envelope = await sealedMeta({ title: 'secret' });
    const inner = fakeInner({
      listSessions: async () => [
        { session_id: 's1', status: 'idle', meta: envelope as never, updated_at: 't' },
      ],
    });
    const { crypto } = cryptoWithCek(); // no CEK stored
    const api = withDeviceCrypto(inner.api, crypto);
    const sessions = await api.listSessions(DEVICE);
    expect(isEnvelope(sessions[0]!.meta)).toBe(true);
  });

  it('opens an encrypted new-session ACK result before exact correlation', async () => {
    const envelope = await sealedMeta({ session_id: 'created-1' });
    const inner = fakeInner({
      getCommandState: async () => ({ status: 'acked', result: envelope }),
    });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);

    await expect(api.getCommandState(DEVICE, 'command-1')).resolves.toEqual({
      status: 'acked',
      result: { session_id: 'created-1' },
    });
  });

  it('opens envelope device capabilities (composer pickers depend on it)', async () => {
    const envelope = await sealedMeta({ models: [{ provider: 'p', id: 'm1', label: 'M1' }] });
    const inner = fakeInner({
      listDevices: async () => [
        { id: DEVICE, name: 'd', online: true, capabilities: envelope as never },
      ],
    });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);
    const devices = await api.listDevices();
    expect(devices[0]!.capabilities).toEqual({ models: [{ provider: 'p', id: 'm1', label: 'M1' }] });
  });

  it('forgets a stale CEK instead of failing the whole device list', async () => {
    const freshCek = crypto.getRandomValues(new Uint8Array(32));
    const envelope = await encryptJson(
      await importCek(freshCek),
      1,
      { models: [{ provider: 'p', id: 'm1', label: 'M1' }] },
    );
    const inner = fakeInner({
      listDevices: async () => [
        { id: DEVICE, name: 'd', online: true, e2ee: true, capabilities: envelope as never },
      ],
    });
    const { store, crypto: deviceCrypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, deviceCrypto);

    const devices = await api.listDevices();

    expect(devices).toEqual([
      { id: DEVICE, name: 'd', online: true, e2ee: true, capabilities: envelope },
    ]);
    expect(await store.get(DEVICE)).toBeNull();
  });

  it('opens envelope event payloads', async () => {
    const envelope = await sealedMeta({ type: 'user_message', data: { text: 'hi' } });
    const inner = fakeInner({
      listSessionEvents: async (): Promise<DeviceSessionEvent[]> => [
        { seq: 1, kind: 'user', payload: envelope as never, ts: 't' },
      ],
    });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);
    const events = await api.listSessionEvents(DEVICE, 's1');
    expect(events[0]!.payload).toEqual({ type: 'user_message', data: { text: 'hi' } });
  });

  it('decrypts SSE frame payloads but never touches device.status', async () => {
    const envelope = await sealedMeta({ delta: 'hel' });
    const inner = fakeInner();
    inner.frames.push(
      { event: 'device.status', data: { online: true } },
      { event: 'session.delta', data: { session_id: 's1', kind: 'agent_text', payload: envelope as never } },
    );
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);

    const got: DeviceStreamFrame[] = [];
    const errors: unknown[] = [];
    api.streamDevice(DEVICE, { onFrame: (f) => got.push(f), onError: (e) => errors.push(e) });
    // The decrypt hop crosses several event-loop turns (WebCrypto runs off
    // the main thread); a single macrotask flush is not enough on slow CI
    // runners — wait for both frames with a bounded poll.
    await vi.waitFor(() => expect(got.length).toBe(2));

    expect(errors).toEqual([]);
    expect(got[0]).toEqual({ event: 'device.status', data: { online: true } });
    expect(got[1]).toEqual({
      event: 'session.delta',
      data: { session_id: 's1', kind: 'agent_text', payload: { delta: 'hel' } },
    });
  });
});

describe('withDeviceCrypto writes', () => {
  it('seals stop commands when the CEK is held', async () => {
    const inner = fakeInner();
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 2 });
    const api = withDeviceCrypto(inner.api, crypto);

    await api.stopSession(DEVICE, 's1');
    expect(inner.stopEnvelopeBodies).toHaveLength(1);
    const key = await importCek(CEK_RAW);
    expect(await decryptJson(key, inner.stopEnvelopeBodies[0] as never)).toEqual({});
    expect((inner.stopEnvelopeBodies[0] as { key_gen: number }).key_gen).toBe(2);
  });

  it('sends the envelope form (with channel pinned) when the CEK is held', async () => {
    const inner = fakeInner();
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 2 });
    const api = withDeviceCrypto(inner.api, crypto);

    const res = await api.sendMessage(DEVICE, 's1', 'hello', 'plan');
    expect(res.command_id).toBe('c2');
    expect(inner.sentEnvelopeBodies).toHaveLength(1);
    const env = inner.sentEnvelopeBodies[0];
    expect(isEnvelope(env)).toBe(true);
    const key = await importCek(CEK_RAW);
    expect(await decryptJson(key, env as never)).toEqual({
      text: 'hello',
      channel: 'console',
      mode: 'plan',
    });
    expect((env as { key_gen: number }).key_gen).toBe(2);
  });

  it('falls back to plaintext when unpaired', async () => {
    let plaintextBody: unknown = null;
    const inner = fakeInner({
      sendMessage: async (_d, _s, text, mode) => {
        plaintextBody = { text, mode };
        return { command_id: 'c1', session_id: 's1' };
      },
    });
    const { crypto } = cryptoWithCek();
    const api = withDeviceCrypto(inner.api, crypto);
    const res = await api.sendMessage(DEVICE, 's1', 'hello');
    expect(res.command_id).toBe('c1');
    expect(plaintextBody).toEqual({ text: 'hello', mode: undefined });
    expect(inner.sentEnvelopeBodies).toHaveLength(0);
  });

  it('merges the M12 compose extras into the envelope plaintext', async () => {
    const inner = fakeInner();
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);

    await api.sendMessage(DEVICE, 's1', 'hello', undefined, {
      project_path: '/repo/a',
      model: { provider: 'anthropic', id: 'claude-opus-4-1' },
      effort: 'high',
      goal: 'ship M12',
      attachments: [{ name: 'spec.txt', mime: 'text/plain', data_b64: 'aGk=' }],
    });
    expect(inner.sentEnvelopeBodies).toHaveLength(1);
    const key = await importCek(CEK_RAW);
    expect(await decryptJson(key, inner.sentEnvelopeBodies[0] as never)).toEqual({
      text: 'hello',
      channel: 'console',
      project_path: '/repo/a',
      model: { provider: 'anthropic', id: 'claude-opus-4-1' },
      effort: 'high',
      goal: 'ship M12',
      attachments: [{ name: 'spec.txt', mime: 'text/plain', data_b64: 'aGk=' }],
    });
  });

  it('drops the compose extras on the unpaired plaintext fallback', async () => {
    let sawExtras = false;
    const inner = fakeInner({
      sendMessage: async (_d, _s, _text, _mode, extras) => {
        sawExtras = extras !== undefined;
        return { command_id: 'c1', session_id: 's1' };
      },
    });
    const { crypto } = cryptoWithCek();
    const api = withDeviceCrypto(inner.api, crypto);
    await api.sendMessage(DEVICE, 's1', 'hello', undefined, { effort: 'high' });
    expect(sawExtras).toBe(false);
    expect(inner.sentEnvelopeBodies).toHaveLength(0);
  });

  it('seals approval responses when the CEK is held', async () => {
    const inner = fakeInner();
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);

    await api.respondApproval(DEVICE, 's1', 'a1', 'approve');
    expect(inner.approvalEnvelopeBodies).toHaveLength(1);
    const key = await importCek(CEK_RAW);
    expect(await decryptJson(key, inner.approvalEnvelopeBodies[0] as never)).toEqual({
      approval_id: 'a1',
      decision: 'approve',
    });
  });

  it('seals workspace browse requests and opens the result', async () => {
    const resultEnvelope = await sealedMeta({
      current: '/Users/jack',
      folders: [{ name: 'jcode', path: '/Users/jack/jcode' }],
    });
    const inner = fakeInner({
      browseFoldersEnvelope: async (_d, envelope) => {
        inner.browseEnvelopeBodies.push(envelope);
        return { status: 'acked', result: resultEnvelope };
      },
    });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);

    const result = await api.browseFolders(DEVICE, '/Users/jack');
    expect(result.folders[0]!.name).toBe('jcode');
    const key = await importCek(CEK_RAW);
    expect(await decryptJson(key, inner.browseEnvelopeBodies[0] as never)).toEqual({ path: '/Users/jack' });
  });

  it('picks up a CEK that arrives mid-session (cache invalidation)', async () => {
    const { store, crypto } = cryptoWithCek();
    expect(await crypto.getKey(DEVICE)).toBeNull();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    expect(await crypto.getKey(DEVICE)).not.toBeNull();
    expect(await crypto.getKeyGen(DEVICE)).toBe(1);
    await store.delete(DEVICE);
    expect(await crypto.getKey(DEVICE)).toBeNull();
  });
});

// Type-level guard: sessions from the fake stay structurally compatible.
const _session: DeviceSession = { session_id: 's', status: 'idle', meta: null, updated_at: '' };
void _session;


describe('encrypted workspace inspection', () => {
  it('seals requests, opens results and binds them to the requested session', async () => {
    const result = { session_id: 's1', workspace: '/private/repo', files: [{ path: 'secret-name.ts', patch: '+private content' }] };
    const send = vi.fn(async () => ({ status: 'acked' as const, result: await sealedMeta(result) }));
    const inner = fakeInner({ inspectWorkspaceEnvelope: send });
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const api = withDeviceCrypto(inner.api, crypto);
    expect(await api.inspectWorkspace(DEVICE, 's1')).toEqual(result);
    const args = send.mock.calls[0] as unknown as [string, string, unknown];
    expect(args.slice(0, 2)).toEqual([DEVICE, 's1']);
    expect(isEnvelope(args[2])).toBe(true);
    expect(JSON.stringify(args[2])).not.toContain('private');
    await expect(api.inspectWorkspace(DEVICE, 'other-session')).rejects.toThrow('does not belong');
  });

  it('refuses missing keys and plaintext inspection results', async () => {
    const send = vi.fn(async () => ({ status: 'acked' as const, result: { session_id: 's1', files: [] } }));
    const inner = fakeInner({ inspectWorkspaceEnvelope: send });
    const { store, crypto } = cryptoWithCek();
    const api = withDeviceCrypto(inner.api, crypto);
    await expect(api.inspectWorkspace(DEVICE, 's1')).rejects.toThrow('Pair this browser');
    expect(send).not.toHaveBeenCalled();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    await expect(api.inspectWorkspace(DEVICE, 's1')).rejects.toThrow('unencrypted');
  });
});

it('seals the reviewed draft identity and rejects plaintext delivery acknowledgments', async () => {
  const review = { session_id: 's1', base_sha: 'reviewed-base', files: [], revision: 'reviewed-revision' };
  const prepare = vi.fn(async () => ({ status: 'acked' as const, result: await sealedMeta(review) }));
  const publish = vi.fn(async () => ({ status: 'acked' as const, result: await sealedMeta({ url: 'https://github.com/owner/repo/pull/1', branch: 'jcode/reviewed' }) }));
  const inner = fakeInner({ prepareWorkspaceDraftPREnvelope: prepare, createWorkspaceDraftPREnvelope: publish });
  const { store, crypto } = cryptoWithCek();
  await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
  const api = withDeviceCrypto(inner.api, crypto);
  expect(await api.prepareWorkspaceDraftPR(DEVICE, 's1')).toEqual(review);
  const request = { repository_url: 'https://github.com/owner/repo', base_sha: 'reviewed-base', revision: 'reviewed-revision', paths: ['private-file.ts'], title: 'Reviewed title', body: 'Private body' };
  expect((await api.createWorkspaceDraftPR(DEVICE, 's1', request)).url).toContain('/pull/1');
  const args = publish.mock.calls[0] as unknown as [string, string, unknown];
  expect(args.slice(0, 2)).toEqual([DEVICE, 's1']);
  const key = await importCek(CEK_RAW);
  expect(await decryptJson(key, args[2] as never)).toEqual({ session_id: 's1', ...request });
  expect(JSON.stringify(args[2])).not.toContain('private-file');
  const plaintext = withDeviceCrypto(fakeInner({ createWorkspaceDraftPREnvelope: async () => ({ status: 'acked', result: { url: 'https://github.com/owner/repo/pull/1', branch: 'branch' } }) }).api, crypto);
  await expect(plaintext.createWorkspaceDraftPR(DEVICE, 's1', request)).rejects.toThrow('unencrypted');
});

describe('encrypted session control', () => {
  async function relay() {
    const { store, crypto } = cryptoWithCek();
    await store.put(DEVICE, { cek: CEK_RAW, keyGen: 1 });
    const commands: Array<{ route: string; body: Record<string, unknown> }> = [];
    const state = { owner: 'Browser', session_id: 's1', state: 'controller', epoch: 'epoch-1', expires_at: Date.now() + 60000 };
    const faults = { lost: false, plain: false };
    const read: string[] = [];
    const raw = fakeInner({
      enqueueSessionEnvelope: async (_, sid, route, envelope) => {
        expect(isEnvelope(envelope)).toBe(true);
        const body = await decryptJson(await importCek(CEK_RAW), envelope) as Record<string, unknown>;
        commands.push({ route, body });
        return { command_id: String(commands.length), session_id: sid };
      },
      getCommandState: async (_, command) => {
        read.push(command);
        if (faults.lost) throw new Error('interrupted');
        const data = commands[Number(command) - 1]?.route === 'control' ? state : { ok: true };
        return { status: 'acked', result: faults.plain ? data : await sealedMeta(data) };
      },
    });
    return { api: withDeviceCrypto(raw.api, crypto), state, commands, read, faults, raw };
  }

  it('uses host intervals across different clocks and expires stale writers', async () => {
    const { api, state } = await relay();
    Object.assign(state, { server_time: 1000, expires_at: 91000, request_until: 61000 });
    const start = Date.now();
    const first = await api.control!.update(DEVICE, 's1', 'join');
    expect(first.expires_at).toBeGreaterThanOrEqual(start + 90000);
    expect(first.request_until).toBeGreaterThanOrEqual(start + 60000);
    await api.stopSession(DEVICE, 's1');
    Object.assign(state, { server_time: Date.now() + 90100, expires_at: Date.now() + 90000 });
    await api.control!.update(DEVICE, 's1', 'status');
    await expect(api.stopSession(DEVICE, 's1')).rejects.toThrow();
  });

  it('binds messages, stop and approval to the current session and revokes stale writers', async () => {
    const { api, commands, state, raw } = await relay();
    await expect(api.stopSession(DEVICE, 's1')).rejects.toThrow();
    await api.control!.update(DEVICE, 's1', 'join');
    await expect(api.stopSession(DEVICE, 's2')).rejects.toThrow();
    await api.sendMessage(DEVICE, 's1', 'private text');
    await api.respondApproval(DEVICE, 's1', 'approval-1', 'approve');
    await api.stopSession(DEVICE, 's1');
    expect(commands.map(c => c.route)).toEqual(['control', 'messages', 'approval', 'stop']);
    const client = (commands[0]!.body.control as { client: string }).client;
    expect(client).toMatch(/^[a-f0-9]{64}$/);
    expect(commands.slice(1).map(c => c.body.control)).toEqual(
      ['chat.send', 'approval.respond', 'chat.stop'].map(kind => ({
        kind, client, device_id: DEVICE, session_id: 's1', epoch: 'epoch-1',
      })),
    );
    state.state = 'observer';
    state.epoch = 'epoch-2';
    await api.control!.update(DEVICE, 's1', 'status');
    await expect(api.respondApproval(DEVICE, 's1', 'approval-1', 'approve')).rejects.toThrow();
    expect(raw.approvalEnvelopeBodies).toHaveLength(0);
    expect(commands).toHaveLength(5);
  });

  it('reads the lost receipt before a new action and does not resubmit the write', async () => {
    const { api, read, faults, commands } = await relay();
    await api.control!.update(DEVICE, 's1', 'join');
    faults.lost = true;
    await expect(api.sendMessage(DEVICE, 's1', 'one')).rejects.toThrow('interrupted');
    await expect(api.sendMessage(DEVICE, 's1', 'one')).rejects.toThrow();
    faults.lost = false;
    await api.control!.update(DEVICE, 's1', 'recover');
    expect(read).toEqual(['1', '2', '2', '3']);
    expect(commands.map(c => c.route)).toEqual(['control', 'messages', 'control']);
    expect(commands[2]!.body.action).toBe('status');
  });

  it('never grants control on a plaintext receipt, wrong session or expired proof', async () => {
    const { api, state, faults } = await relay();
    faults.plain = true;
    await expect(api.control!.update(DEVICE, 's1', 'join')).rejects.toThrow();
    faults.plain = false;
    state.session_id = 'other';
    await expect(api.control!.update(DEVICE, 's1', 'join')).rejects.toThrow();
    state.session_id = 's1';
    state.expires_at = Date.now() - 1;
    await api.control!.update(DEVICE, 's1', 'join');
    await expect(api.stopSession(DEVICE, 's1')).rejects.toThrow();
  });
});

describe('offline pairing revocation', () => {
  it('revokes the selected offline client and preserves history only for an existing approved one', async () => {
    const { generatePairingKeys, wrapCekForClient } = await import('../devicecrypto/pairing');
    const pair = await generatePairingKeys();
    const next = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await wrapCekForClient(pair.pubkeyBase64, next, 2);
    const oldEvent = await sealedMeta({ type: 'user_message', data: { content: 'before' } });
    const current = await encryptJson(await importCek(next), 2, { session_control: 1 });
    const server = fakeInner({
      listDevices: async () => [{ id: DEVICE, name: 'd', online: true, e2ee: true, key_gen: 2, capabilities: current as never }],
      getPairing: async (_, id) => id === 'retained'
        ? { status: 'approved', key_gen: 2, wrap }
        : { status: 'revoked', key_gen: 2 },
      listSessionEvents: async () => [{ seq: 1, kind: 'user_message', payload: oldEvent as never, ts: 't' }],
    });
    for (const pairingId of ['retained', 'lost', 'new']) {
      const { crypto: keys, store } = cryptoWithCek();
      const client = withDeviceCrypto(server.api, keys);
      await store.put(DEVICE, pairingId === 'new'
        ? { pairingId, cek: next, keyGen: 2 }
        : { pairingId, privateKeyJwk: pair.privateKeyJwk, cek: CEK_RAW, keyGen: 1 });
      const devices = await client.listDevices();
      if (pairingId === 'lost') {
        expect(await keys.getKey(DEVICE)).toBeNull();
        expect(await store.get(DEVICE)).toBeNull();
        continue;
      }
      expect(await keys.getKeyGen(DEVICE)).toBe(2);
      expect(devices[0]!.capabilities).toEqual({ session_control: 1 });
      const events = await client.listSessionEvents(DEVICE, 'session', 0, 200);
      if (pairingId === 'new') {
        expect(events[0]!.kind).toBe('replay_gap');
      } else {
        expect(events[0]!.payload.data).toEqual({ content: 'before' });
        await client.stopSession(DEVICE, 'session');
        expect(server.stopEnvelopeBodies.at(-1)).toMatchObject({ key_gen: 2 });
      }
    }
  });
});

it('does not erase a new pairing when a previous revocation check finishes late', async () => {
  const { crypto: keys, store } = cryptoWithCek();
  await store.put(DEVICE, { pairingId: 'old', keyGen: 1, cek: CEK_RAW });
  const server = fakeInner({
    listDevices: async () => [{ id: DEVICE, name: 'd', online: true, e2ee: true, key_gen: 2 }],
    getPairing: async () => {
      await store.put(DEVICE, { pairingId: 'new', keyGen: 2, cek: CEK_RAW });
      return { status: 'revoked', key_gen: 2 };
    },
  });
  await withDeviceCrypto(server.api, keys).listDevices();
  expect((await store.get(DEVICE))?.pairingId).toBe('new');
});
