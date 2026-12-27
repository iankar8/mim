import {closeSync, fstatSync, openSync, readSync} from 'node:fs';

// Read a snapshot from EOF, growing only when the last 400 lines need more bytes.
// The first line of a partial read may start mid-character, so never use it.
function eventTail(file) {
  const fd = openSync(file, 'r');
  try {
    let end = fstatSync(fd).size;
    let suffix = Buffer.alloc(0);
    for (let size = 128 * 1024; ; size *= 2) {
      const start = Math.max(0, end - size);
      const chunk = Buffer.allocUnsafe(end - start);
      for (let pos = 0; pos < chunk.length;) {
        const n = readSync(fd, chunk, pos, chunk.length - pos, start + pos);
        if (!n) return []; // log truncated during the read
        pos += n;
      }
      suffix = suffix.length ? Buffer.concat([chunk, suffix]) : chunk;
      const lines = suffix.toString('utf8').trim().split('\n');
      if (start === 0 || lines.length > 400) return lines.slice(-400);
      end = start;
    }
  } finally {
    closeSync(fd);
  }
}

export function recentSupportErrors(file) {
  try {
    return eventTail(file)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(e => e && (e.error_code || /error|fail|down|skipped/.test(e.outcome || '')))
      .slice(-8)
      .map(e => ({at:e.t, outcome:e.outcome, code:e.error_code || e.code || undefined, agent:e.agent || undefined}));
  } catch {
    return [];
  }
}
