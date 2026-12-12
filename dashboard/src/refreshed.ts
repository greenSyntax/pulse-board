// When the page on screen last loaded fresh data. Pages call markRefreshed() after each successful
// load; the top bar shows the time. Kept outside React so no page has to pass it upward.
import { useSyncExternalStore } from "react";

let last: Date | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const markRefreshed = () => { last = new Date(); emit(); };
export const clearRefreshed = () => { last = null; emit(); };
export const useRefreshed = () =>
  useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => last);

/** 24-hour clock, for example 23:41. */
export const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
