/*
 * encryptedDevices.ts — transparent E2EE over the device relay DeviceApi
 * (docs/17 §6, M5).
 *
 * The wrapper sits UNDER the react-query/hook layer, so the rendering layer
 * never sees ciphertext: session meta, durable-event payloads and SSE frame
 * payloads that arrive as envelopes (object + string `enc`) are opened with
 * the device's CEK before they reach the UI; anything without the marker is
 * gray-rollout plaintext and passes through untouched. Outgoing messages /
 * approval responses are sealed as envelopes when (and only when) this client
 * holds the device's CEK.
 *
 * Fail-visibly policy: a decrypt failure with a CEK present is a real error
 * (wrong key, tampered ciphertext) and propagates; ciphertext WITHOUT a local
 * CEK passes through as-is — the pairing card (useDevicePairing) is the
 * visible state for that, and the envelope shape simply renders as an
 * untitled/empty payload until pairing completes.
 */
import { advancePairing, historicalKey } from '../devicecrypto/generation';
import { DeviceControl } from './deviceControl';
import { decryptJson, encryptJson, isEnvelope } from '../devicecrypto/envelope';
import type { DeviceCrypto } from '../devicecrypto/provider';
import type { BrowseFoldersResult, DeviceDraftPRResult, DeviceWorkspaceChanges, Device, DeviceApi, DeviceSession, DeviceSessionEvent, DeviceStreamFrame } from './devices';

export function withDeviceCrypto(api: DeviceApi, crypto: DeviceCrypto): DeviceApi {
  /** Open an envelope when we hold the key; pass everything else through. */
  async function open<T>(deviceId: string, value: T): Promise<T> {
    if (!isEnvelope(value)) return value;
    const key = await crypto.getKey(deviceId);
    if (!key) return value;
    return (await decryptJson(key, value)) as T;
  }

  // Preserve earlier history only on clients already entitled to that
  // generation. A fresh pairing never receives a previous generation.
  const history = new Map<string, { version: number; key: Promise<CryptoKey | null> }>();
  async function readStored<T>(device: string, value: T): Promise<T | null> {
    if (!isEnvelope(value)) return value;
    const generation = await crypto.getKeyGen(device);
    if (generation === null || generation <= value.key_gen) return open(device, value);
    const slot = JSON.stringify([device, value.key_gen]);
    const version = crypto.store.version(device);
    let hit = history.get(slot);
    if (!hit || hit.version !== version) {
      const target = value.key_gen;
      const key = crypto.store.get(device).then(s => s && historicalKey(s, target));
      history.set(slot, hit = { version, key });
    }
    const key = await hit.key;
    if (!key || crypto.store.version(device) !== version) return null;
    return await decryptJson(key, value) as T;
  }

  const control = api.enqueueSessionEnvelope ? new DeviceControl(api, crypto) : undefined;
  return {
    ...api,
    control,

    prepareWorkspaceDraftPR: async (deviceId, sessionId) => {
      const key = await crypto.getKey(deviceId);
      if (!key) throw new Error('Pair this browser with the device before reviewing a draft pull request');
      const envelope = await encryptJson(key, (await crypto.getKeyGen(deviceId)) ?? 1, { session_id: sessionId });
      const state = await api.prepareWorkspaceDraftPREnvelope(deviceId, sessionId, envelope);
      if (!isEnvelope(state.result)) throw new Error('The device returned an unencrypted preview. Upgrade jcode on the device and retry.');
      const result = await open<unknown>(deviceId, state.result);
      if (state.status === 'failed') throw new Error((result as { error?: string })?.error ?? 'Could not prepare the draft preview');
      const changes = result as DeviceWorkspaceChanges;
      if (!changes || changes.session_id !== sessionId || !Array.isArray(changes.files) || !changes.base_sha) throw new Error('The draft preview could not be verified. Refresh and retry.');
      return changes;
    },
    createWorkspaceDraftPR: async (deviceId, sessionId, request) => {
      if (control) {
        const cmd = await control.command(deviceId, sessionId, 'workspace.draft_pr', { ...request, session_id: sessionId });
        const delivery = cmd.result as DeviceDraftPRResult;
        if (!delivery?.url?.startsWith('https://') || !delivery.branch) throw new Error('Delivery could not be confirmed. Inspect the original branch.');
        return delivery;
      }
      const key = await crypto.getKey(deviceId);
      if (!key) throw new Error('Pair this browser with the device before creating a draft pull request');
      const envelope = await encryptJson(key, (await crypto.getKeyGen(deviceId)) ?? 1, { ...request, session_id: sessionId });
      const state = await api.createWorkspaceDraftPREnvelope(deviceId, sessionId, envelope);
      if (!isEnvelope(state.result)) throw new Error('The device returned an unencrypted delivery result. Upgrade jcode on the device and retry.');
      const result = await open<unknown>(deviceId, state.result);
      if (state.status === 'failed') throw new Error((result as { error?: string })?.error ?? 'Could not create a draft pull request');
      const delivery = result as DeviceDraftPRResult;
      if (!delivery || !/^https:\/\//.test(delivery.url) || !delivery.branch) throw new Error('The device could not confirm the draft pull request. Retry to check the existing delivery branch.');
      return delivery;
    },
    inspectWorkspace: async (deviceId, sessionId) => {
      const key = await crypto.getKey(deviceId);
      if (!key) throw new Error('Pair this browser with the device before inspecting workspace changes');
      const keyGen = (await crypto.getKeyGen(deviceId)) ?? 1;
      const envelope = await encryptJson(key, keyGen, { session_id: sessionId });
      const state = await api.inspectWorkspaceEnvelope(deviceId, sessionId, envelope);
      if (!isEnvelope(state.result)) throw new Error('The device returned an unencrypted inspection result. Upgrade jcode on the device and retry.');
      const result = await open<unknown>(deviceId, state.result);
      if (state.status === 'failed') throw new Error((result as { error?: string })?.error ?? 'Could not inspect the device workspace');
      const changes = result as DeviceWorkspaceChanges;
      if (!changes || changes.session_id !== sessionId || !Array.isArray(changes.files)) throw new Error('The inspection result does not belong to this session. Refresh and retry.');
      return changes;
    },

    listDevices: async () => {
      const devices = await api.listDevices();
      // capabilities is reported as a sealed envelope on E2EE devices (M12) —
      // without opening it here the composer pickers (models/projects/slash)
      // silently render empty even when the device advertised them.  The
      // capabilities envelope also doubles as a cheap CEK validity check. A
      // desktop reinstall or re-login can register a fresh CEK under the same
      // stable device id/key generation, leaving this browser with a stale
      // IndexedDB key.  Do not let that one stale key fail the whole device
      // query: forget it and return the envelope so DevicePairingGate can ask
      // the user to pair this browser with the device again.
      return Promise.all(
        devices.map(async (d) => {
          // Refresh the authorized pairing before the capability probe.
          // A rotation is not a credential failure, and can land before the
          // host has republished the session index.
          // A re-pair or a second refresh can finish while this request is
          // in flight. Never drop a replacement credential on a stale reply.
          const version = crypto.store.version(d.id);
          const forget = async () => {
            if (crypto.store.version(d.id) !== version) return;
            await crypto.store.delete(d.id);
            for (const slot of history.keys()) {
              if (JSON.parse(slot)[0] === d.id) history.delete(slot);
            }
          };
          const generation = await crypto.getKeyGen(d.id);
          if (generation != null && d.key_gen && generation < d.key_gen) {
            const stored = await crypto.store.get(d.id);
            if (!stored?.pairingId) {
              await forget();
              return d;
            }
            const state = await api.getPairing(d.id, stored.pairingId);
            if (state.status !== 'approved') {
              await forget();
              return d;
            }
            if (state.key_gen > stored.keyGen) await advancePairing(crypto.store, d.id, stored, state);
          }
          if (!isEnvelope(d.capabilities)) return d;
          try {
            const capabilities = await readStored<Device['capabilities']>(d.id, d.capabilities);
            return { ...d, capabilities: capabilities ?? undefined };
          } catch {
            await forget();
            return d;
          }
        }),
      );
    },

    listSessions: async (deviceId) => {
      const sessions = await api.listSessions(deviceId);
      return Promise.all(
        sessions.map(async (s): Promise<DeviceSession> => {
          if (!isEnvelope(s.meta)) return s;
          return { ...s, meta: await readStored<DeviceSession['meta']>(deviceId, s.meta) };
        }),
      );
    },

    getCommandState: async (deviceId, commandId) => {
      const state = await api.getCommandState(deviceId, commandId);
      if (!isEnvelope(state.result)) return state;
      return { ...state, result: await open(deviceId, state.result) };
    },

    listSessionEvents: async (deviceId, sessionId, afterSeq, limit) => {
      const events = await api.listSessionEvents(deviceId, sessionId, afterSeq, limit);
      return Promise.all(
        events.map(async (e): Promise<DeviceSessionEvent> => {
          if (!isEnvelope(e.payload)) return e;
          const payload = await readStored<DeviceSessionEvent['payload']>(deviceId, e.payload);
          return payload ? { ...e, payload } : { ...e, kind: 'replay_gap', payload: {} };
        }),
      );
    },

    sendMessage: async (deviceId, sessionId, text, mode, extras) => {
      if (control && sessionId !== 'new') {
        return (await control.command(deviceId, sessionId, 'chat.send', { text, channel: 'console', ...extras, mode })).accepted;
      }
      const key = await crypto.getKey(deviceId);
      // No CEK: the plaintext gray-rollout path cannot carry the M12 compose
      // extras (the orchestrator validates the plaintext body strictly), so
      // they are dropped here — see createDeviceApi.sendMessage.
      if (!key) return api.sendMessage(deviceId, sessionId, text, mode);
      // The plaintext payload the server would have built itself (channel is
      // pinned to console — the server no longer sees the body to pin it),
      // extended with the M12 compose fields (project/model/effort/goal/
      // attachments). The orchestrator stores the envelope verbatim; the
      // connector reads these under the encryption layer.
      const keyGen = (await crypto.getKeyGen(deviceId)) ?? 1;
      const payload: Record<string, unknown> = { text, channel: 'console', ...extras };
      if (mode) payload.mode = mode;
      const envelope = await encryptJson(key, keyGen, payload);
      return api.sendEnvelope(deviceId, sessionId, envelope);
    },

    stopSession: async (deviceId, sessionId) => {
      if (control) { await control.command(deviceId, sessionId, 'chat.stop', {}); return; }
      const key = await crypto.getKey(deviceId);
      if (!key) return api.stopSession(deviceId, sessionId);
      const keyGen = (await crypto.getKeyGen(deviceId)) ?? 1;
      const envelope = await encryptJson(key, keyGen, {});
      return api.stopSession(deviceId, sessionId, envelope);
    },

    respondApproval: async (deviceId, sessionId, approvalId, decision) => {
      if (control) {
        await control.command(deviceId, sessionId, 'approval.respond', { approval_id: approvalId, decision });
        return;
      }
      const key = await crypto.getKey(deviceId);
      if (!key) return api.respondApproval(deviceId, sessionId, approvalId, decision);
      const keyGen = (await crypto.getKeyGen(deviceId)) ?? 1;
      const envelope = await encryptJson(key, keyGen, { approval_id: approvalId, decision });
      return api.respondApprovalEnvelope(deviceId, sessionId, envelope);
    },

    browseFolders: async (deviceId, path) => {
      const key = await crypto.getKey(deviceId);
      if (!key) return api.browseFolders(deviceId, path);
      const keyGen = (await crypto.getKeyGen(deviceId)) ?? 1;
      const envelope = await encryptJson(key, keyGen, { path: path ?? '' });
      const state = await api.browseFoldersEnvelope(deviceId, envelope);
      const result = await open<unknown>(deviceId, state.result);
      if (state.status === 'failed') {
        const failure = result as { error?: string } | undefined;
        throw new Error(failure?.error ?? 'Could not browse folders on the desktop device');
      }
      return result as BrowseFoldersResult;
    },

    streamDevice: (deviceId, cb) =>
      api.streamDevice(deviceId, {
        ...cb,
        onFrame: (frame: DeviceStreamFrame) => {
          if (frame.event === 'device.status' || frame.event === 'device.pairings_changed' || !isEnvelope(frame.data.payload)) {
            cb.onFrame(frame);
            return;
          }
          open(deviceId, frame.data.payload)
            .then((payload) => {
              if (payload === frame.data.payload) return; // no CEK — pass through
              cb.onFrame({ ...frame, data: { ...frame.data, payload } } as DeviceStreamFrame);
            })
            .catch((err) => cb.onError?.(err));
        },
      }),
  };
}
