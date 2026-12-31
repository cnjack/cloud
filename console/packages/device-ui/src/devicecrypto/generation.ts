import { decryptJson, encryptJson, importCek } from './envelope';
import { importPairingPrivateKey, unwrapCek } from './pairing';
import type { CekStore, StoredCek } from './storage';
import type { PairingState } from '../api/devices';

type History = Array<{ generation: number; bytes: number[] }>;

async function priorKeys(stored: StoredCek): Promise<History> {
  if (!stored.history) return [];
  return await decryptJson(await importCek(stored.cek), stored.history) as History;
}

// Preserve access only to generations this installation already held. A
// historical key is for reading local history and never authorizes a command.
// No earlier secret is uploaded or sent to a newly paired client.
export async function historicalKey(stored: StoredCek, generation: number) {
  if (generation >= stored.keyGen) return null;
  const entry = (await priorKeys(stored)).find(item => item.generation === generation);
  return entry ? importCek(new Uint8Array(entry.bytes)) : null;
}

export async function advancePairing(store: CekStore, id: string, stored: StoredCek, state: PairingState) {
  if (state.status !== 'approved' || !stored.pairingId || !state.wrap || !stored.privateKeyJwk) {
    throw new Error('Cannot refresh this pairing. Pair again to continue.');
  }
  const privateKey = await importPairingPrivateKey(stored.privateKeyJwk);
  const { cek, keyGen } = await unwrapCek(privateKey, state.wrap);
  if (keyGen !== state.key_gen || keyGen <= stored.keyGen) throw new Error('Invalid pairing generation');
  const history = await priorKeys(stored);
  history.unshift({ generation: stored.keyGen, bytes: Array.from(stored.cek) });
  const sealed = await encryptJson(await importCek(cek), keyGen, history);
  // Ignore responses superseded by a revocation, a new pairing or a
  // concurrent update within this device provider.
  const current = await store.get(id);
  if (current?.pairingId !== stored.pairingId || current.keyGen !== stored.keyGen) return;
  await store.put(id, { ...stored, cek, keyGen, history: sealed });
}
