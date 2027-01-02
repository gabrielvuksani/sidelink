import { useEffect, useRef } from 'react';

/** What had the focus is gone, or can no longer be pressed. A keyboard would begin at the top of the page again. */
const isFocusLost = () => {
  const at = document.activeElement;
  return !at || at === document.body || at.matches(':disabled');
};

/** When the answer is there, the focus goes on at this element, unless somebody is somewhere else by then. */
export function useFocusBack(id: string, isAnswered: boolean): void {
  const was = useRef(isAnswered);
  useEffect(() => {
    if (isAnswered && !was.current && isFocusLost()) document.getElementById(id)?.focus();
    was.current = isAnswered;
  }, [id, isAnswered]);
}
