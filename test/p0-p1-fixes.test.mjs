import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAgentError } from '../home/adapters.mjs';

test('classifyAgentError classifies Codex bad_model, OpenCode 403, and SIGKILL accurately', () => {
  const badModel = classifyAgentError(
    'codex',
    new Error('ERROR: {"type":"error","status":400,"error":{"type":"invalid_request_error","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}')
  );
  assert.equal(badModel.code, 'bad_model');
  assert.equal(badModel.retryable, false);

  const oc403 = classifyAgentError(
    'opencode',
    new Error('exit 1 Please ensure your API Key is valid.","statusCode":403,"isRetryable":false')
  );
  assert.equal(oc403.code, 'not_signed_in');
  assert.equal(oc403.retryable, false);

  const sigkill = classifyAgentError(
    'codex',
    new Error('exit ? signal SIGKILL | Command failed: codex exec --skip-git-repo-check')
  );
  assert.equal(sigkill.code, 'timeout');
  assert.equal(sigkill.retryable, true);

  const claudeJsonAuth = classifyAgentError(
    'claude',
    new Error('exit 1 {"type":"result","is_error":true,"result":"Failed to authenticate: OAuth token expired"}')
  );
  assert.equal(claudeJsonAuth.code, 'not_signed_in');
  assert.equal(claudeJsonAuth.retryable, false);
});
