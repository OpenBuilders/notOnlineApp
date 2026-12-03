/** "1d 12h", "1h 30m", "45m" */
export function formatDuration(minutes: number): string {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ') || '0m';
}

/**
 * Countdown text for the control message. Seconds only appear in the last minute,
 * matching the edit cadence (60s normally, 10s/5s near the end).
 */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return 'ending…';
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s}s`;
  const totalMin = Math.floor(s / 60);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}
