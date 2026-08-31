import { useEffect, useRef } from 'react';

export function useStickyScroll(signal: unknown) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  /**
   * Distance from the bottom of the content to restore after the next update, used when the
   * transcript grows upwards. Loading earlier history rewrites the whole list, so without an
   * anchor the reader is thrown either to the very top or back down to the newest message.
   */
  const anchorRef = useRef<number | null>(null);

  useEffect(() => {
    void signal;
    const element = scrollRef.current;
    if (!element) return;
    const anchor = anchorRef.current;
    if (anchor !== null) {
      anchorRef.current = null;
      element.scrollTop = element.scrollHeight - anchor;
      return;
    }
    if (!atBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [signal]);

  return {
    scrollRef,
    onScroll() {
      const element = scrollRef.current;
      if (!element) return;
      atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    },
    stickToBottom() {
      atBottomRef.current = true;
    },
    holdPosition() {
      const element = scrollRef.current;
      if (!element) return;
      atBottomRef.current = false;
      anchorRef.current = element.scrollHeight - element.scrollTop;
    },
  };
}
