// Small parsing and formatting helpers shared by the CLI and the daemon.

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/**
 * Parse "90s", "10m", "1h30m" or a bare number of seconds into milliseconds.
 * @throws {Error} on anything else, or on less than one second
 */
export function parseDuration(text) {
  const s = String(text ?? "").trim();
  let ms;
  if (/^\d+(\.\d+)?$/.test(s)) {
    ms = Number(s) * 1000;
  } else if (/^(\d+(\.\d+)?(ms|s|m|h))+$/.test(s)) {
    ms = 0;
    for (const [, n, , unit] of s.matchAll(/(\d+(\.\d+)?)(ms|s|m|h)/g)) ms += Number(n) * UNIT_MS[unit];
  } else {
    throw new Error(`bad duration "${text}" (use e.g. 90s, 10m or 1h30m)`);
  }
  if (ms < 1000) throw new Error(`duration "${text}" is too short (minimum 1s)`);
  return Math.round(ms);
}

/** 61_000 → "1m01s", 600_000 → "10m", 5_400_000 → "1h30m". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m${pad(seconds)}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h${pad(rest)}m` : `${hours}h`;
}

/** 1536 → "1.5 KB". */
export function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(1)} ${units[i]}`;
}

const pad = (n) => String(n).padStart(2, "0");
