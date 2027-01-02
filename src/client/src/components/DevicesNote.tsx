/** SideLink could look for some devices and not for others. The list is there, so this only tells. */
export function DevicesNote({ problem }: { problem: string | null }) {
  return problem && <p role="status" className="text-[12px] leading-5 text-[var(--sl-muted)]">This list may not be complete. {problem}</p>;
}
