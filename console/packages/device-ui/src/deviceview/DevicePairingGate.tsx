/*
 * DevicePairingGate — the M13 pairing gate. Devices registered with
 * `e2ee: true` reject plaintext control (409 pairing_required), so their
 * session surfaces (timeline, composer, session list) must not render until
 * this client holds the CEK. While the key is missing the gate swaps its
 * children for a pairing guide (DevicePairingCard + an explanation); the
 * CekStore subscription re-resolves on every write, so a completed pairing
 * unlocks the children without a reload.
 *
 * The CEK is account-level (one key, stored per device id — see
 * devicecrypto/provider.ts); the gate asks the provider the same way the
 * decrypt layer does: getKey(deviceId). Devices without the flag (gray
 * rollout) pass straight through — no CEK lookup, no gate.
 */
import { Lock } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Device } from '../api/devices';
import { useQueryClient } from '@tanstack/react-query';
import { dqk } from '../api/deviceQueries';
import { useDeviceApi, useDeviceCrypto } from '../api/DeviceApiProvider';
import type { DeviceCrypto } from '../devicecrypto/provider';
import { DevicePairingCard } from './DevicePairingCard';
import styles from './DevicePairingGate.module.css';

export interface DevicePairingGateProps {
  /** The device the gated surface belongs to. Undefined (still loading) passes through. */
  device: Device | undefined;
  children: ReactNode;
  /** Optional "how pairing works" link rendered under the guide card. */
  guideLink?: ReactNode;
  /** Mobile layout: the guide fills the viewport below the top bar, centered. */
  fullscreen?: boolean;
  /** Test seam — defaults to the shared runtime crypto. */
  crypto?: DeviceCrypto;
}

export function DevicePairingGate({ device, children, guideLink, fullscreen, crypto }: DevicePairingGateProps) {
  const { t } = useTranslation();
  const gated = device?.e2ee === true;
  const deviceId = device?.id ?? '';
  const providerCrypto = useDeviceCrypto();
  const keySource = crypto ?? providerCrypto;
  const qc = useQueryClient();
  const api = useDeviceApi();
  const [checked, setChecked] = useState<{ id: string; allowed: boolean } | null>(null);

  useEffect(() => {
    if (!gated) return;
    let sequence = 0;
    const check = async () => {
      const current = ++sequence;
      const key = await keySource.getKey(deviceId).catch(() => null);
      if (current !== sequence) return;
      if (!key) {
        api.control?.clearDevice(deviceId);
        qc.removeQueries({ queryKey: dqk.deviceSessions(deviceId) });
      }
      setChecked({ id: deviceId, allowed: !!key });
    };
    void check();
    const unsubscribe = keySource.store.subscribe(id => {
      if (id === deviceId) void check();
    });
    return () => {
      sequence++;
      unsubscribe();
    };
  }, [gated, deviceId, keySource, api, qc]);

  if (!gated) return <>{children}</>;
  if (checked?.id !== deviceId) return null;
  if (checked.allowed) return <>{children}</>;

  return (
    <div
      className={fullscreen ? styles.fullscreen : styles.gate}
      data-testid="device-pairing-gate"
    >
      <div className={styles.lede}>
        <Lock size={20} weight="bold" aria-hidden="true" />
        <h2 className={styles.title}>{t('device.pairing.gate.title')}</h2>
        <p className={styles.text}>{t('device.pairing.gate.body')}</p>
      </div>
      <DevicePairingCard deviceId={deviceId} guideLink={guideLink} />
    </div>
  );
}
