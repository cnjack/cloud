import { ArrowLeft, Warning } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { RuntimeProvider, Thread } from 'jcode-ui';
import { ChatInput } from 'jcode-ui/product';
import {
  type Device,
  type DeviceSession,
  DeviceControlBar,
  useSessionControl,
  DevicePairingCard,
  DevicePairingGate,
  resolveOnline,
  useDeviceComposer,
  useDeviceSessionStream,
  useDeviceSessions,
  useDevices,
} from '@jcloud/device-ui';
import { navigateBack } from '../navigation';

/**
 * DeviceSessionPage — one session: durable history replay + live SSE stream
 * (via the shared useDeviceSessionStream), rendered by the stock jcode Thread
 * with the product composer docked below (M14). The product composer owns the
 * single stop control; approvals resolve through the runtime (relay chat
 * approval vocabulary).
 */
export function DeviceSessionPage() {
  const { deviceId = '', sessionId = '' } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();

  const devices = useDevices();
  const device = devices.data?.find((d) => d.id === deviceId);
  const back = () => navigateBack(navigate, `/devices/${deviceId}`);
  if (!device) return <div className="state-block">
    {devices.isLoading ? t('mobile.common.loading') : <>
      <p role="alert">{t('mobile.devices.loadError')}</p>
      <button onClick={() => void devices.refetch()}>{t('mobile.common.retry')}</button>
    </>}
    <button onClick={back}>{t('device.session.back')}</button>
  </div>;
  // Never join or start a private stream until this host is paired.
  return <div className="app-shell">
    <DevicePairingGate device={device} fullscreen>
      <PairedSession key={JSON.stringify([deviceId, sessionId])} device={device} sessionId={sessionId} back={back} />
    </DevicePairingGate>
  </div>;
}

function PairedSession({ device, sessionId, back }: { device: Device; sessionId: string; back: () => void }) {
  const { t } = useTranslation();
  const sessions = useDeviceSessions(device.id);
  const session = sessions.data?.find((s) => s.session_id === sessionId);
  if (!session) return <div className="state-block">
    {sessions.isLoading ? t('mobile.common.loading') : <>
      <p role="alert">{t('mobile.session.unavailable')}</p>
      <button onClick={() => void sessions.refetch()}>{t('mobile.common.retry')}</button>
    </>}
    <button onClick={back}>{t('device.session.back')}</button>
  </div>;
  return <SessionContent device={device} session={session} back={back} />;
}

function SessionContent({ device, session, back }: { device: Device; session: DeviceSession; back: () => void }) {
  const { t } = useTranslation();
  const deviceId = device.id;
  const sessionId = session.session_id;
  const { state, online: streamOnline, phase, reconnect, controlRevision, gap } = useDeviceSessionStream(deviceId, sessionId);
  const online = resolveOnline(streamOnline, device?.online);
  const access = useSessionControl(device, sessionId, online, controlRevision);
  const title = session?.meta?.title || t('mobile.common.untitled');

  const emptyTimeline =
    state.events.length === 0 && state.finalizedText.length === 0 && !state.streamingText && !state.agentRunning;

  // M14: send/approval failures land as local system rows in the Thread.
  const { host, runtime } = useDeviceComposer({
    deviceId,
    sessionId,
    device,
    streamState: state,
    sessionRunning: session?.status === 'running',
    hasMessages: !emptyTimeline,
    initialWorkspace: session?.meta?.project ? { path: session.meta.project, kind: session.meta.workspace_kind ?? 'project' } : undefined,
    initialModel: session?.meta?.provider && session.meta.model
      ? { provider: session.meta.provider, id: session.meta.model }
      : null,
  });

  return (
    <>
      <header className="topbar">
        <button type="button" onClick={back} className="topbar-back" aria-label={t('device.session.back')}>
          <ArrowLeft size={18} />
        </button>
        <div className="topbar-title">
          {title}
          {device && <span className="topbar-sub">{device.name}</span>}
        </div>
      </header>

      {!online && (
        <div className="banner" role="alert" data-testid="offline-banner">
          <Warning size={16} aria-hidden />
          <span>{t('device.session.offlineBanner')}</span>
        </div>
      )}

      {online && <DeviceControlBar access={access} gap={gap} reconnect={reconnect} last={state.events[state.events.length - 1]?.ts ?? session?.last_activity_at} />}
      <DevicePairingCard deviceId={deviceId} />

      {phase === 'error' && (
        <div className="banner" role="alert">
          <Warning size={16} aria-hidden />
          <span>{t('mobile.session.streamError')}</span>
          <button type="button" onClick={reconnect}>{t('mobile.session.reconnect')}</button>
        </div>
      )}

      {/* M14: the jcode Thread owns this scroll region (height:100% of the
          bounded .timeline-scroll parent) including scroll-follow. */}
      <div className="timeline-scroll" data-device-observer={!access.writable || undefined} data-testid="device-session">
        <RuntimeProvider runtime={runtime}>
          <Thread
            virtualize={false}
            pendingLabel={t('device.session.thinking')}
            emptyState={<p className="state-block">{t('mobile.session.emptyHistory')}</p>}
            overscanBottom={16}
          />
        </RuntimeProvider>
      </div>

      <div className="composer product-composer jcode-product" data-testid="session-composer">
        <RuntimeProvider runtime={runtime}>
          {access.writable && <ChatInput host={host} />}
        </RuntimeProvider>
      </div>
    </>
  );
}
