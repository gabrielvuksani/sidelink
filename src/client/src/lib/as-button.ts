import type { KeyboardEvent } from 'react';

/** For a box that is pressed like a button but holds more than a button may: a click, Enter and Space do the same, once. */
export function asButton(press: () => void, isBusy = false) {
  const pressUnlessBusy = () => { if (!isBusy) press(); };
  return {
    role: 'button',
    tabIndex: 0,
    'aria-disabled': isBusy,
    onClick: pressUnlessBusy,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      pressUnlessBusy();
    },
  };
}
