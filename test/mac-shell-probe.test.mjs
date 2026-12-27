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

    // Run the real probe and discovery without launching the app or reading shell profiles.
    const app = readFileSync(new URL('../mac/AIM.swift', import.meta.url), 'utf8');
    function method(name) {
      const start = app.indexOf(`  func ${name}(`);
      const end = app.indexOf('\n  }', start);
      assert.ok(start > 0 && end > start);
      return app.slice(start, end + 4);
    }
    const discovery = method('findAgents').replace(/probeShell\("\/bin\/(?:zsh|bash)",/g, 'probeShell(shell,');
    assert.equal(discovery.match(/probeShell\(shell,/g).length, 3);
    const path = app.match(/"PATH": \((\[appDir\].+?)\)\.joined/)[1];
    writeFileSync(join(root, 'main.swift'), `import Foundation
struct Files {
  func isExecutableFile(atPath path: String) -> Bool {
    if path == shell { return FileManager.default.isExecutableFile(atPath: path) }
    return ["/A/codex", "/B/codex", "/tools/node", "/tools/claude", "/tools/opencode", "/tools/agy",
            "/late/codex", "/late/claude", "/late/node"].contains(path)
  }
  func contentsOfDirectory(atPath: String) throws -> [String] { [] }
  func fileExists(atPath: String) -> Bool { false }
  func createDirectory(atPath: String, withIntermediateDirectories: Bool) throws { fatalError() }
  func removeItem(atPath: String) throws { fatalError() }
  func createSymbolicLink(atPath: String, withDestinationPath: String) throws { fatalError() }
}
final class Fixture {
  let fm = Files(), home = "/virtual", appDir = "/virtual/app"
  var lastDetectDiag = ""
${app.match(/^  var agentDirs.*$/m)[0]}
  func findClaudeExtraDirs() -> [String] { [] }
${method('probeShell')}
${discovery}
  func daemonPath() -> [String] {
    let dirs = agentDirs
    return ${path}
  }
}
let args = CommandLine.arguments
let shell = args[1]
if args[2] == "priority" {
  let app = Fixture()
  let found = app.findAgents(dryRun: true)
  let path = app.daemonPath()
  print(String(data: try JSONSerialization.data(withJSONObject: [found, path]), encoding: .utf8)!)
  exit(0)
}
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
  -lc|-lic) exec /bin/cat "$HOME/priority" ;;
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
  pressure-held)
    /bin/cat "$HOME/pressure"; printf '\\n/unfinished'
    (/bin/sleep 0.4; printf '\\377\\n') & ;;
  pressure-malformed)
    /bin/cat "$HOME/pressure"; printf '\\n\\377\\n'; exec /bin/sleep 0.1 ;;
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
    // Both Codex installs work. Crossing the original 512 KiB cap by one byte
    // must not let a later alias or installation replace the original winner.
    for (const [first, last] of [['/A', '/B'], ['/B', '/A']]) {
      for (const over of [0, 1]) {
        const head = `/tools/node\n${first}/codex\n`;
        const tail = `${last}/codex\n`;
        const filler = ('/tmp/' + 'x'.repeat(82) + '\n').repeat(5957);
        const gap = 512 * 1024 + over - head.length - tail.length - filler.length;
        const banner = head + filler + '/tmp/' + 'x'.repeat(gap - 6) + '\n' + tail;
        assert.equal(Buffer.byteLength(banner), 512 * 1024 + over);
        for (const suffix of ['', `alias codex='${first}/codex'\n`]) {
          writeFileSync(join(root, 'priority'), banner + suffix);
          const [found, dirs] = run('priority', 4);
          assert.deepEqual(found, ['codex', 'claude', 'opencode', 'agy']);
          assert.equal(dirs.find(dir => dir === first || dir === last), over ? first : last);
        }
      }
    }
    writeFileSync(join(root, 'priority'), '/tools/node\n' + ('/tmp/' + 'x'.repeat(82) + '\n').repeat(6000) + '/late/codex\n');
    const [found, dirs] = run('priority', 4);
    assert.deepEqual(found, ['codex', 'claude', 'opencode', 'agy']);
    assert.deepEqual(dirs.slice(1), ['/tools', '/virtual/.local/bin', '/opt/homebrew/bin',
      '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/late']);
    // After overflow the old detector never waited for this malformed suffix.
    assert.deepEqual(run('pressure-held', 0.9), pressure);
    assert.deepEqual(run('pressure-malformed', 0.9), { timeout: false, paths: [] });
    assert.deepEqual(run('slow', 0.75), { timeout: false, paths: ['/first/codex', '/second/claude'] });
    assert.deepEqual(run('closed', 0.15), { timeout: true, paths: [] });
    assert.deepEqual(run('stalled', 0.15), { timeout: true, paths: ['/early/claude'] });
    assert.deepEqual(run('none', 0.15, join(root, 'absent')), { timeout: false, paths: [] });
  });
