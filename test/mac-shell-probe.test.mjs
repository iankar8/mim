// Run on macOS with node --test test/mac-shell-probe.test.mjs and the Swift compiler.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('native setup drains the shell while it runs and bounds the wait for inherited stdout',
  { skip: process.platform !== 'darwin' }, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mim-probe-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    // Compile the real method without launching the app or reading shell profiles.
    const app = readFileSync(new URL('../mac/AIM.swift', import.meta.url), 'utf8');
    const start = app.indexOf('  func probeShell(');
    const end = app.indexOf('\n  }', start);
    assert.ok(start > 0 && end > start);
    writeFileSync(join(root, 'main.swift'), `import Foundation
struct Fixture {
  let fm = FileManager.default
${app.slice(start, end + 4)}
}
let args = CommandLine.arguments
let probe = Fixture().probeShell(args[1], [args[2]], timeout: Double(args[3])!)
let row: [String: Any] = ["timeout": probe.timedOut, "paths": probe.paths]
print(String(data: try JSONSerialization.data(withJSONObject: row), encoding: .utf8)!)
`);
    const binary = join(root, 'probe');
    execFileSync('swiftc', ['-O', '-j', '1', '-num-threads', '1', join(root, 'main.swift'), '-o', binary], { timeout: 90_000 });
    const shell = join(root, 'fixture');
    writeFileSync(join(root, 'banner'), 'ordinary log ' + ' '.repeat(2_097_152) + '/not-a-path\n');
    // Many filenames in two directories cross the byte limit before the real aliases.
    const paths = Array.from({ length: 6000 }, (_, i) => `/${i % 2 ? 'B' : 'A'}/${String(i).padStart(88, 'x')}`);
    writeFileSync(join(root, 'pressure'), [
      '/cafe\u0301/codex', '/caf\u00e9/codex', ...paths, "alias claude='/C/claude'", 'tool=/A/codex',
    ].join('\n'));
    writeFileSync(join(root, 'aliases'), [
      'status ' + '/x'.repeat(2048),
      'no match /prefix/rejected then cli=/one/codex and /ignored/agy',
      '  "/usr/local/claude" --flag',
      'command /first/node/second/opencode!',
      'alias bad=/tmp/codexfoo',
      'alias short=/node',
      '/path with spaces/agy',
    ].join('\n'));
    writeFileSync(shell, `#!/bin/sh
case "$1" in
  noisy)
    /bin/cat "$HOME/banner"
    printf '%16380s%s\\n' '' '/first/codex'
    /bin/cat "$HOME/banner"
    printf "%s\\n" "alias claude='/second/claude'"
    printf '/third/node'
    exit 1 ;;
  trailing) echo /early/codex; /bin/cat "$HOME/banner" ;;
  aliases) /bin/cat "$HOME/aliases" ;;
  pressure) /bin/cat "$HOME/pressure" ;;
  inherited)
    (/bin/sleep 1.5; echo /late/node) &
    echo /early/codex ;;
  fragment)
    echo /early/node; printf '/wrong/codex'
    (/bin/sleep 0.3; echo /other) & ;;
  silent) printf '/valid/codex'; (/bin/sleep 0.3) & ;;
  interrupted) echo /early/node; printf '/wrong/codex'; exec /bin/sleep 1.5 ;;
  eof) printf '/valid/codex' ;;
  closed) exec >&-; exec /bin/sleep 1.5 ;;
  stalled) echo /early/claude; exec /bin/sleep 1.5 ;;
  slow) echo /first/codex; /bin/sleep 0.1; echo /second/claude ;;
esac
`, { mode: 0o700 });
    function run(mode, budget, executable = shell) {
      return JSON.parse(execFileSync(binary, [executable, mode, String(budget)], {
        env: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root }, timeout: 1200,
      }));
    }
    assert.deepEqual(run('inherited', 0.75), { timeout: false, paths: ['/early/codex'] });
    assert.deepEqual(run('silent', 0.75), { timeout: false, paths: ['/valid/codex'] });
    assert.deepEqual(run('fragment', 0.75), { timeout: false, paths: ['/early/node', '/wrong/codex/other'] });
    assert.deepEqual(run('fragment', 0.15), { timeout: false, paths: ['/early/node'] });
    assert.deepEqual(run('interrupted', 0.15), { timeout: true, paths: ['/early/node'] });
    assert.deepEqual(run('eof', 0.75), { timeout: false, paths: ['/valid/codex'] });
    assert.deepEqual(run('noisy', 0.75), { timeout: false, paths: ['/first/codex', '/second/claude', '/third/node'] });
    assert.deepEqual(run('trailing', 0.75), { timeout: false, paths: ['/early/codex'] });
    assert.deepEqual(run('aliases', 0.75), { timeout: false, paths: [
      '/one/codex', '/usr/local/claude', '/first/node/second/opencode', '/path with spaces/agy',
    ] });
    const pressure = run('pressure', 0.75);
    assert.equal(pressure.timeout, false);
    assert.equal(pressure.paths.length, 5);
    assert.deepEqual(pressure.paths.map(dirname), ['/cafe\u0301', '/caf\u00e9', '/B', '/C', '/A']);
    assert.deepEqual(run('slow', 0.75), { timeout: false, paths: ['/first/codex', '/second/claude'] });
    assert.deepEqual(run('closed', 0.15), { timeout: true, paths: [] });
    assert.deepEqual(run('stalled', 0.15), { timeout: true, paths: ['/early/claude'] });
    assert.deepEqual(run('none', 0.15, join(root, 'absent')), { timeout: false, paths: [] });
  });
