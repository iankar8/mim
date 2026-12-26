import {closeSync, fstatSync, openSync, readSync} from 'node:fs';

// Read a snapshot from EOF, growing only when the requested lines need more bytes.
// The first line of a partial read may start mid-character, so never use it.
function readTail(file, limit, initialBytes, split) {
  const fd = openSync(file, 'r');
  try {
    let end = fstatSync(fd).size;
    let suffix = Buffer.alloc(0);
    for (let size = initialBytes; ; size *= 2) {
      const start = Math.max(0, end - size);
      const chunk = Buffer.allocUnsafe(end - start);
      for (let pos = 0; pos < chunk.length;) {
        const n = readSync(fd, chunk, pos, chunk.length - pos, start + pos);
        if (!n) return []; // log truncated during the read
        pos += n;
      }
      suffix = suffix.length ? Buffer.concat([chunk, suffix]) : chunk;
      const lines = split(suffix.toString('utf8'));
      if (start === 0 || lines.length > limit) return lines.slice(-limit);
      end = start;
    }
  } finally {
    closeSync(fd);
  }
}

export function recentSelfTests(file) {
  try {
    // Empty lines do not count toward 500, but whitespace and malformed JSON do.
    return readTail(file, 500, 64 * 1024, text => text.split('\n').filter(Boolean))
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function recentSupportErrors(file) {
  try {
    return readTail(file, 400, 128 * 1024, text => text.trim().split('\n'))
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(e => e && (e.error_code || /error|fail|down|skipped/.test(e.outcome || '')))
      .slice(-8)
      .map(e => ({at:e.t, outcome:e.outcome, code:e.error_code || e.code || undefined, agent:e.agent || undefined}));
  } catch {
    return [];
  }
}
