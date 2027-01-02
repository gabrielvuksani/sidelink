import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { addWindow, topWindow } from '../lib/open-windows';

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

function focusIn(dialog: HTMLElement, end: 'first' | 'last') {
  const reachable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter((element) => element.tabIndex >= 0 && !element.hasAttribute('data-window-end') && !element.matches(':disabled') && element.getClientRects().length > 0);
  ((end === 'first' ? reachable[0] : reachable.at(-1)) ?? dialog).focus();
}

/**
 * The one shell for every window that covers the page. It is on screen as long as it is drawn, so
 * whoever draws it decides that. The page behind it cannot be reached, and gets the focus back at the end.
 * Name it with `label`, or with `labelledBy`, the id of its heading.
 */
export function ModalWindow({
  label,
  labelledBy,
  describedBy,
  onClose,
  canClose = true,
  closesOutside = false,
  initialFocus,
  placement = 'center',
  panelClassName,
  children,
}: {
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  onClose: () => void;
  /** False while something runs that must stay in sight. */
  canClose?: boolean;
  /** A press beside the window closes it. Not for one that asks a question. */
  closesOutside?: boolean;
  /** What to focus first. Without it that is the window itself, so its name is read out. */
  initialFocus?: RefObject<HTMLElement | null>;
  placement?: 'center' | 'top' | 'bottom';
  panelClassName: string;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, canClose });
  latest.current = { onClose, canClose };
  const close = () => { if (latest.current.canClose) latest.current.onClose(); };
  useBodyScrollLock(true);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const opener = document.activeElement;
    dialog.showModal();
    const takeOff = addWindow({ element: dialog, messages: messagesRef.current! });
    (initialFocus?.current ?? dialog).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (topWindow() !== dialog) return;
      if (event.key === 'Escape') {
        // Left to the browser, a second Escape closes the window even when it has to stay.
        event.preventDefault();
        close();
      } else if (event.key === 'Tab' && event.shiftKey && document.activeElement === dialog) {
        event.preventDefault();
        focusIn(dialog, 'last');
      }
    };
    // The browser can still close it by itself. It must not think the window is open then.
    const onClosed = () => {
      if (dialog.open) return;
      if (latest.current.canClose) latest.current.onClose();
      else dialog.showModal();
    };
    document.addEventListener('keydown', onKeyDown);
    dialog.addEventListener('close', onClosed);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      dialog.removeEventListener('close', onClosed);
      takeOff();
      dialog.close();
      if (!(opener instanceof HTMLElement) || opener === document.body) return;
      opener.focus({ preventScroll: true });
      // The button that opened it can be gone by now.
      if (document.activeElement !== opener) document.getElementById('main-content')?.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What had the focus can go while the window stays, such as the button that started an install.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && topWindow() === dialog && !dialog.contains(document.activeElement)) dialog.focus();
  });

  /** Reached with Tab, it leads to the other end, so Tab goes round and never to the page behind. */
  const end = (to: 'first' | 'last') => (
    <span data-window-end tabIndex={0} className="sr-only" onFocus={() => { if (dialogRef.current) focusIn(dialogRef.current, to); }} />
  );

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className={`sl-modal-overlay sl-modal-overlay-${placement} animate-fadeIn`}
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClick={(event) => { if (closesOutside && !panelRef.current?.contains(event.target as Node)) close(); }}
    >
      {end('last')}
      <div className="sl-modal-frame">
        <div ref={panelRef} className={panelClassName}>{children}</div>
      </div>
      <div ref={messagesRef} />
      {end('first')}
    </dialog>
  );
}
