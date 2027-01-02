// ─── Keyboard Shortcuts Hook ─────────────────────────────────────────
// Global keyboard shortcut handling for the SideLink client.
// Supports Cmd/Ctrl modifiers, navigation, and action shortcuts.

import { useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { getShortcutNavigation } from '../../../shared/navigation';
import { topWindow } from '../lib/open-windows';

/** Shortcut definition */
interface Shortcut {
  /** Key code (e.g. 'k', '/', '1') */
  key: string;
  /** Require Cmd (macOS) / Ctrl (Windows/Linux) */
  meta?: boolean;
  /** Require Shift */
  shift?: boolean;
  /** Action to perform */
  action: () => void;
  /** Description (for help display) */
  label: string;
}

const isMac = navigator.platform?.toLowerCase().includes('mac') ?? false;

/**
 * Register a set of keyboard shortcuts. Active while component is mounted.
 */
export function useKeyboardShortcuts(shortcuts: Shortcut[]) {
  const handler = useCallback(
    (e: KeyboardEvent) => {
      // Skip when typing in input/textarea/select
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if ((e.target as HTMLElement)?.isContentEditable) return;
      // They change the page behind an open window.
      if (topWindow()) return;

      for (const s of shortcuts) {
        const metaMatch = s.meta
          ? (isMac ? e.metaKey : e.ctrlKey)
          : !(isMac ? e.metaKey : e.ctrlKey);
        const shiftMatch = s.shift ? e.shiftKey : !e.shiftKey;

        if (e.key.toLowerCase() === s.key.toLowerCase() && metaMatch && shiftMatch) {
          e.preventDefault();
          s.action();
          return;
        }
      }
    },
    [shortcuts],
  );

  useEffect(() => {
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handler]);
}

/**
 * Default navigation shortcuts for the main layout.
 * Uses number keys 1-9 (with Cmd/Ctrl) for authenticated destinations.
 */
export function useGlobalShortcuts() {
  const navigate = useNavigate();

  const shortcuts: Shortcut[] = useMemo(
    () => getShortcutNavigation().map((destination) => ({
      key: destination.shortcut,
      meta: true,
      action: () => navigate(destination.path),
      label: `Go to ${destination.label}`,
    })),
    [navigate],
  );

  useKeyboardShortcuts(shortcuts);
}
