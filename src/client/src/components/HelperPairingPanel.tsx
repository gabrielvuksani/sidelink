import { useEffect, useId, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { lists, lookAtPairingCode, newPairingCode } from '../lib/lists';
import { problemOf, useLoad } from '../lib/loads';
import { usablePairing } from '../lib/pairing';
import { useCopy } from '../hooks/useCopy';
import { useToast } from './Toast';
import { ModalWindow } from './ModalWindow';
import { sentence } from '../lib/plain-words';
import { UI_LIMITS } from '../../../shared/constants';

interface HelperPairingPanelProps {
  title?: string;
  subtitle?: string;
  paired?: boolean;
  compact?: boolean;
}

export function HelperPairingPanel({
  title = 'Pair your iPhone',
  subtitle = 'Open SideLink on your iPhone and enter this code, or scan the QR code.',
  paired = false,
  compact = false,
}: HelperPairingPanelProps) {
  const load = useLoad(lists.pairingCode);
  const [refreshing, setRefreshing] = useState(false);
  const [activeModal, setActiveModal] = useState<'code' | 'qr' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { toast } = useToast();
  const copy = useCopy();
  const modalTitleId = useId();
  const pairing = usablePairing(load, nowMs);
  const problem = problemOf(load);
  const address = pairing?.backendUrl;

  // The code can end, be used, or be replaced in another window.
  useEffect(() => {
    const look = () => {
      setNowMs(Date.now());
      if (document.visibilityState === 'visible') lookAtPairingCode();
    };
    look();
    const looking = window.setInterval(look, UI_LIMITS.pairingCodeLookMs);
    const ticking = window.setInterval(() => setNowMs(Date.now()), 1000);
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    return () => {
      window.clearInterval(looking);
      window.clearInterval(ticking);
      window.removeEventListener('focus', look);
      document.removeEventListener('visibilitychange', look);
    };
  }, []);

  const isOver = load.state === 'loaded' && problem === null && pairing === null;
  useEffect(() => { if (isOver) lookAtPairingCode(); }, [isOver]);

  const askForNew = async () => {
    setRefreshing(true);
    const now = await newPairingCode();
    setNowMs(Date.now());
    setRefreshing(false);
    const refused = problemOf(now);
    if (refused === null) toast('success', 'You have a new pairing code');
    else toast('error', `SideLink could not make a pairing code. ${refused}`);
  };

  const copyCode = () => {
    // The page may have slept since it was drawn.
    const now = usablePairing(lists.pairingCode.get(), Date.now());
    setNowMs(Date.now());
    if (now) void copy(now.code, 'Pairing code copied');
    else toast('warning', 'This code is over. SideLink is getting a new one.');
  };

  const expiresLabel = pairing && new Date(pairing.endsAt).toLocaleTimeString();
  const secondsRemaining = pairing && Math.ceil((pairing.endsAt - nowMs) / 1000);

  const steps = [
    'Open SideLink on your iPhone.',
    'Choose Pair, there or in its Settings.',
    'Enter the code, or scan the QR code.',
  ];

  const showInlineQr = !compact;

  const closeModal = () => setActiveModal(null);

  const noCode = (
    <div role="status" className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 p-4 text-[12px] leading-5 text-amber-200">
      SideLink could not make a pairing code. {problem !== null && sentence(problem)} Choose New code to try again.
    </div>
  );

  const largeWindow = activeModal && (
    <ModalWindow
      labelledBy={modalTitleId}
      onClose={closeModal}
      closesOutside
      panelClassName="sl-modal-panel relative w-full overflow-hidden border-white/10 shadow-[0_40px_120px_rgba(1,8,15,0.72)] animate-scaleIn"
    >
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/35 to-transparent" />

      <div className="shrink-0 border-b border-[var(--sl-border)] bg-[linear-gradient(135deg,rgba(18,30,40,0.98),rgba(8,14,22,0.98))] px-4 py-5 sm:px-7">
        <div className="sl-modal-header">
        <div>
          <p className="sl-kicker">Pair your iPhone</p>
          <h5 id={modalTitleId} className="mt-3 text-[1.2rem] font-semibold tracking-[-0.04em] text-[var(--sl-text)] sm:text-[1.5rem]">
            {activeModal === 'qr' ? 'Scan this QR code with SideLink on your iPhone' : 'Enter this code in SideLink on your iPhone'}
          </h5>
          <p className="mt-2 max-w-2xl text-[13px] leading-6 text-[var(--sl-muted)]">
            {activeModal === 'qr'
              ? 'Choose Pair in SideLink on your iPhone, then point it at this code.'
              : 'Choose Pair in SideLink on your iPhone, then type this code.'}
          </p>
        </div>

        <div className="sl-modal-header-actions items-center sm:justify-end">
          {expiresLabel && (
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--sl-muted)]">
              New code every minute · this one ends {expiresLabel}
            </span>
          )}
          <button type="button" onClick={closeModal} className="sl-btn-ghost sl-btn-sm justify-center">
            Close
          </button>
        </div>
      </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto bg-[linear-gradient(180deg,rgba(10,17,26,0.98),rgba(6,11,18,0.98))] p-4 sm:p-7">
      <div className="mx-auto max-w-lg space-y-4">
        {!pairing ? (problem !== null ? noCode : (
          <p role="status" className="rounded-2xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-6 text-center text-[13px] text-[var(--sl-muted)]">Getting a new code…</p>
        )) : activeModal === 'qr' ? (
          <div className="mx-auto w-full max-w-[248px] rounded-[26px] border border-white/15 bg-white p-4 shadow-[0_28px_80px_rgba(15,23,42,0.24)] sm:max-w-[320px] sm:rounded-[32px] sm:p-6">
            <QRCodeSVG value={pairing.qrPayload} size={208} level="M" includeMargin className="h-auto w-full sm:[&_svg]:h-[240px] sm:[&_svg]:w-[240px]" />
          </div>
        ) : (
          <div className="rounded-[30px] border border-[var(--sl-border)] bg-[linear-gradient(135deg,rgba(45,212,191,0.16),rgba(10,18,27,0.96))] p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <p className="text-[11px] uppercase tracking-[0.18em] text-[var(--sl-muted)]">Pairing code</p>
            <p className="mt-5 break-all font-mono text-[clamp(1.45rem,9vw,4rem)] font-semibold tracking-[0.18em] text-[var(--sl-text)] sm:tracking-[0.28em]">{pairing.code}</p>
            <p className="mt-4 text-[12px] leading-6 text-[var(--sl-muted)]">
              You get a new code every minute.
            </p>
          </div>
        )}

        <div className="grid gap-3 min-[480px]:grid-cols-3">
          <button
            type="button"
            onClick={copyCode}
            disabled={!pairing}
            className="sl-btn-primary justify-center text-center"
          >
            Copy code
          </button>
          <button
            type="button"
            onClick={() => setActiveModal(activeModal === 'qr' ? 'code' : 'qr')}
            className="sl-btn-ghost justify-center text-center"
          >
            {activeModal === 'qr' ? 'Show code' : 'Show QR code'}
          </button>
          <button
            type="button"
            onClick={() => { void askForNew(); }}
            disabled={refreshing}
            className="sl-btn-ghost justify-center text-center"
          >
            {refreshing ? 'Making one…' : 'New code'}
          </button>
        </div>

        {address && (
          <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
            <p className="text-[11px] uppercase tracking-[0.16em] text-[var(--sl-muted)]">If your iPhone does not find your computer</p>
            <p className="mt-3 break-all font-mono text-[13px] text-[var(--sl-text)]">{address}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={() => void copy(address, 'Address copied')} className="sl-btn-ghost sl-btn-sm justify-center text-center">
                Copy address
              </button>
              {pairing.candidateAddresses.length > 0 && (
                <span className="break-all rounded-full border border-white/10 bg-white/[0.04] px-3 py-2 text-[10px] uppercase tracking-[0.16em] text-[var(--sl-muted)]">
                  {pairing.candidateAddresses.length} address{pairing.candidateAddresses.length === 1 ? '' : 'es'} to try
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
    </ModalWindow>
  );

  return (
    <div className={`overflow-hidden rounded-[26px] border border-[var(--sl-border)] ${compact ? 'bg-[linear-gradient(180deg,rgba(20,33,45,0.94),rgba(11,18,27,0.96))] p-4 sm:p-5' : 'bg-[linear-gradient(180deg,rgba(18,30,40,0.96),rgba(9,16,24,0.98))] p-4 sm:p-5'}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${paired ? 'bg-emerald-400 shadow-[0_0_18px_rgba(52,211,153,0.6)]' : 'bg-sky-400 shadow-[0_0_18px_rgba(56,189,248,0.5)]'}`} />
            <h4 className="text-sm font-semibold text-[var(--sl-text)]">{title}</h4>
          </div>
          <p className="mt-1 max-w-xl text-[12px] leading-5 text-[var(--sl-muted)]">{subtitle}</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          {expiresLabel && (
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--sl-muted)]">
              Expires in {secondsRemaining}s
            </span>
          )}
          {pairing && (
            <button
              type="button"
              onClick={() => setActiveModal('code')}
              className="sl-btn-primary sl-btn-xs min-[420px]:w-auto w-full justify-center"
            >
              Show it large
            </button>
          )}
          {pairing && (
            <button
              type="button"
              onClick={copyCode}
              className="sl-btn-ghost sl-btn-xs min-[420px]:w-auto w-full justify-center"
            >
              Copy code
            </button>
          )}
          <button
            type="button"
            onClick={() => { void askForNew(); }}
            disabled={refreshing}
            className="sl-btn-ghost sl-btn-xs min-[420px]:w-auto w-full justify-center"
          >
            {refreshing ? 'Making one…' : 'New code'}
          </button>
        </div>
      </div>

      {!pairing && problem === null ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-[180px,1fr]">
          <div className="aspect-square max-w-[220px] rounded-2xl border border-[var(--sl-border)] bg-white/90" />
          <div className="space-y-3">
            <div className="h-5 w-32 animate-pulse rounded bg-[var(--sl-surface-soft)]" />
            <div className="h-20 animate-pulse rounded-2xl bg-[var(--sl-surface-soft)]" />
            <div className="h-24 animate-pulse rounded-2xl bg-[var(--sl-surface-soft)]" />
          </div>
        </div>
      ) : pairing ? (
        <div className={`mt-4 grid gap-4 ${showInlineQr ? 'lg:grid-cols-[188px,1fr]' : '2xl:grid-cols-[minmax(0,1.18fr),minmax(260px,0.82fr)]'}`}>
          {showInlineQr && (
            <div className="mx-auto w-full max-w-[220px] rounded-[28px] border border-white/15 bg-white p-4 shadow-[0_24px_60px_rgba(15,23,42,0.22)] lg:mx-0">
              <QRCodeSVG value={pairing.qrPayload} size={152} level="M" includeMargin className="h-auto w-full" />
            </div>
          )}
          <div className="space-y-3">
            <div className={`grid gap-3 ${showInlineQr ? 'md:grid-cols-[minmax(0,1fr),176px]' : 'md:grid-cols-[minmax(0,1.2fr),minmax(220px,0.8fr)]'}`}>
              <div className="rounded-[24px] border border-[var(--sl-border)] bg-[linear-gradient(135deg,rgba(8,145,178,0.18),rgba(14,116,144,0.05))] p-4 sm:p-5">
                <p className="text-[11px] uppercase tracking-[0.18em] text-[var(--sl-muted)]">Pairing code</p>
                <div className="mt-2 flex flex-wrap items-end gap-x-4 gap-y-2">
                  <p className="font-mono text-[1.7rem] font-semibold tracking-[0.22em] text-[var(--sl-text)] sm:text-3xl">{pairing.code}</p>
                </div>
              </div>

              <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
                <p className="text-[11px] uppercase tracking-[0.16em] text-[var(--sl-muted)]">{showInlineQr ? 'Without the camera' : 'With the camera'}</p>
                <div className="mt-3 rounded-xl border border-[var(--sl-border)] bg-black/10 px-3 py-3">
                  {showInlineQr ? (
                    <p className="font-mono text-[1.45rem] font-semibold tracking-[0.2em] text-[var(--sl-text)] sm:text-2xl">{pairing.code}</p>
                  ) : (
                    <button type="button" onClick={() => setActiveModal('qr')} className="sl-btn-primary w-full justify-center text-center">
                      Show QR code
                    </button>
                  )}
                </div>
                <p className="mt-3 text-[11px] leading-5 text-[var(--sl-muted)]">
                  {showInlineQr
                    ? 'Choose your computer on the iPhone, then type this code.'
                    : 'Scan it with SideLink on your iPhone.'}
                </p>
              </div>
            </div>

            <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
              <p className="text-[11px] uppercase tracking-[0.16em] text-[var(--sl-muted)]">On your iPhone</p>
              <ol className="mt-3 grid gap-2 text-[12px] leading-5 text-[var(--sl-text)] min-[480px]:grid-cols-2 xl:grid-cols-3">
                {steps.map((step, index) => (
                  <li key={step} className="rounded-xl border border-white/8 bg-black/10 px-3 py-3">
                    <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[var(--sl-muted)]">Step {index + 1}</span>
                    <p className="mt-2">{step}</p>
                  </li>
                ))}
              </ol>
            </div>

            {address && (
              <div className="rounded-[24px] border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-4 sm:p-5">
                <p className="text-[11px] uppercase tracking-[0.16em] text-[var(--sl-muted)]">If your iPhone does not find your computer</p>
                <p className="mt-3 break-all font-mono text-[13px] text-[var(--sl-text)]">{address}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" onClick={() => void copy(address, 'Address copied')} className="sl-btn-ghost sl-btn-sm justify-center text-center">
                    Copy address
                  </button>
                  {pairing.candidateAddresses.length > 0 && (
                    <ul aria-label="Addresses to try" className="flex w-full flex-wrap gap-x-4 gap-y-1 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 font-mono text-[11px] text-[var(--sl-muted)]">
                      {pairing.candidateAddresses.map((address) => <li key={address} className="break-all">{address}</li>)}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : noCode}

      {largeWindow}
    </div>
  );
}
