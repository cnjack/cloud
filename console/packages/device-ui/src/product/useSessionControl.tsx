import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceApi } from '../api/DeviceApiProvider';
import type { Device } from '../api/devices';
import type { ControlAction, ControlView } from '../api/deviceControl';

type Snapshot = { key: string; view?: ControlView; error?: boolean; busy?: boolean };
export function useSessionControl(device: Device | undefined, session: string, online: boolean, revision: number) {
  const { control } = useDeviceApi();
  const id = device?.id ?? '';
  const supported = !!(control && device?.e2ee && device.capabilities?.session_control === 1);
  const key = JSON.stringify([id, session, device?.key_gen]);
  const [snapshot, show] = useState<Snapshot>({ key });
  const send = useRef<(action?: ControlAction) => void>(() => {});
  useEffect(() => {
    if (!supported || !control || !online || !id || !session) {
      show({ key });
      return;
    }
    let done = false;
    let busy = false;
    let refreshNeeded = false;
    let timer: ReturnType<typeof setTimeout>;
    const request = async (action?: ControlAction) => {
      if (done) return;
      if (busy) { if (!action) refreshNeeded = true; return; }
      busy = true;
      clearTimeout(timer);
      const current = control.view(id, session);
      show({ key, view: current, busy: true });
      try {
        const next = await control.update(id, session, action ?? (current ? 'status' : 'join'));
        if (done) return;
        show({ key, view: next });
        // Only the active owner renews. Observers rely on invalidations,
        // reconnect and a single read at the expiry boundary.
        const delay = next.state === 'controller' ? 25000 : next.state === 'waiting' ? 6000 :
          Math.max(5000, Math.min(next.request_until ?? Infinity, next.expires_at) - Date.now() + 1000);
        if (next.state !== 'expired') {
          timer = setTimeout(() => void request(next.state === 'controller' ? 'renew' : undefined), delay);
        }
      } catch {
        if (done) return;
        control.clear(id, session);
        show({ key, error: true });
      } finally {
        busy = false;
        if (!done && refreshNeeded) { refreshNeeded = false; void request(); }
      }
    };
    send.current = action => void request(action);
    void request();
    const refresh = () => void request();
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      done = true;
      send.current = () => {};
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [control, supported, online, id, session, key]);
  useEffect(() => { if (revision) send.current(); }, [revision]);
  const current = online && supported && key === snapshot.key ? snapshot : undefined;
  return {
    supported, view: current?.view, busy: current?.busy, error: current?.error,
    writable: current?.view?.state === 'controller' && current.view.expires_at > Date.now(),
    act: (action: ControlAction) => send.current(action),
  };
}

export function DeviceControlBar({ access, gap, last, reconnect }: { access: ReturnType<typeof useSessionControl>; gap?: boolean; last?: string; reconnect: () => void }) {
  const { t } = useTranslation();
  const { view, supported, busy, error, act } = access;
  const text = (name: string) => t('device.handoff.' + name);
  const state = view?.state;
  const location = [view?.host, view?.directory].filter(Boolean).join(' · ');
  const time = last && Number.isFinite(Date.parse(last)) ? new Date(last) : null;
  const button = (action: ControlAction) =>
    <button type="button" disabled={busy} onClick={() => act(action)}>{text(action)}</button>;
  return (
    <div className="device-control" data-control={state} role="status">
      <span>
        {view && <strong>{state === 'controller' ? text('you') : view.owner} </strong>}
        {!supported ? text('unsupported') : error ? text('unavailable') :
          !state ? text('loading') : state !== 'controller' ? text(state) :
          view?.request_id ? t('device.handoff.pending', { name: view.requester }) : ''}
        {location && <small title={location}>{location}</small>}
      </span>
      {time && <time dateTime={time.toISOString()} title={text('progress')}>{time.toLocaleTimeString()}</time>}
      {(state === 'observer' || state === 'denied') && button('request')}
      {view?.request_id && <>{button('deny')}{button('allow')}</>}
      {state === 'expired' && button('recover')}
      {error && button('join')}
      {gap && <><span>{text('gap')}</span><button type="button" onClick={reconnect}>{t('device.session.reconnect')}</button></>}
    </div>
  );
}
