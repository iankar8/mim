import {closeSync, fstatSync, openSync, readSync} from 'node:fs';
import {open} from 'node:fs/promises';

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

// Keep report submission asynchronous, including reads of unusually long records.
async function reportTail(file) {
  const fd = await open(file, 'r');
  try {
    let end = (await fd.stat()).size;
    let suffix = Buffer.alloc(0);
    for (let size = 16 * 1024; ; size *= 2) {
      const start = Math.max(0, end - size);
      const chunk = Buffer.allocUnsafe(end - start);
      for (let pos = 0; pos < chunk.length;) {
        const {bytesRead} = await fd.read(chunk, pos, chunk.length - pos, start + pos);
        if (!bytesRead) return []; // log truncated during the read
        pos += bytesRead;
      }
      suffix = suffix.length ? Buffer.concat([chunk, suffix]) : chunk;
      // Keep bytes intact until the preceding newline is present. The first
      // line of a partial read may start halfway through a UTF-8 character.
      const lines = suffix.toString('utf8').trim().split('\n');
      if (start === 0 || lines.length > 60) return lines.slice(-60);
      end = start;
    }
  } finally {
    await fd.close();
  }
}

export async function recentReportEvents(file) {
  const lines = await reportTail(file).catch(() => []);
  return lines.map(line => {
    try {
      const e = JSON.parse(line);
      return {t:e.t, outcome:e.outcome, to:e.to, error:e.error ? String(e.error).slice(0, 120) : undefined};
    } catch { return null; }
  }).filter(Boolean);
}
