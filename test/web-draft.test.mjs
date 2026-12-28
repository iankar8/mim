import test from 'node:test';
import assert from 'node:assert/strict';
import html from '../relay/web-app.mjs';

// Exercise the shipped form and logout handlers with delivery held at the boundary.
const logout = html.slice(html.indexOf("$('btnLogout').onclick"), html.indexOf("$('customForm').onsubmit"));
const send = html.slice(html.indexOf("$('sendForm').onsubmit"), html.indexOf("$('taskForm').onsubmit"));
const mount = new Function('$', 'sendEncrypted', `
  let state = { handle: 'first' }, selectedTarget = '@codex', vmTimer, activePanel, relayTasks;
  let confirmed = false;
  const confirm = () => confirmed, saveState = () => {}, renderAll = () => {}, clearTaskDraft = () => {};
  ${logout}
  ${send}
  return {
    select(next) { selectedTarget = next; },
    logout(ok) { confirmed = ok; $('btnLogout').onclick(); },
    login() { state = { handle: 'second' }; },
  };
`);

function page() {
  const input = Object.assign(new EventTarget(), { value: '  Original  ' });
  const fields = { sendText: input, btnSend: {}, sendErr: {}, btnLogout: {}, sendForm: { reset() { input.value = ''; } } };
  const sent = [];
  const ui = mount(id => fields[id], (target, text) => {
    const delivery = Promise.withResolvers();
    sent.push({ target, text, ...delivery });
    return delivery.promise;
  });
  return {
    ...ui, ...fields, sent,
    edit(value) { input.value = value; input.dispatchEvent(new Event('input')); },
    submit() { return fields.sendForm.onsubmit({ preventDefault() {} }); },
  };
}

test('send clears only the untouched draft, even when the target changes while pending', async () => {
  for (const target of ['@codex', '@claude']) {
    for (const replacement of [null, 'New draft 📝', '  Original  ', ' Original ', '']) {
      const p = page();
      const first = p.submit();
      p.select(target);
      if (replacement !== null) { p.edit(''); p.edit(replacement); }
      assert.equal(p.btnSend.disabled, true);
      const pendingEnter = p.submit();
      for (const call of p.sent) call.resolve();
      await Promise.all([first, pendingEnter]);
      assert.equal(p.sent.length, 1);
      assert.equal(p.sent[0].target, '@codex');
      assert.equal(p.sent[0].text, 'Original');
      assert.equal(p.sendText.value, replacement ?? '');
      assert.equal(p.btnSend.disabled, false);
      const next = p.submit();
      assert.equal(p.sent.length, replacement ? 2 : 1);
      if (replacement) {
        assert.equal(p.sent[1].target, target);
        assert.equal(p.sent[1].text, replacement.trim());
        p.sent[1].resolve();
      }
      await next;
      assert.equal(p.sendText.value, '');
    }
  }
});

test('a failed send keeps the current text and never retries on its own', async () => {
  const p = page();
  const first = p.submit();
  p.edit('New draft');
  p.sent[0].reject(Error('Disconnected'));
  await first;
  assert.equal(p.sendText.value, 'New draft');
  assert.equal(p.sendErr.textContent, 'Disconnected');
  assert.equal(p.sendErr.hidden, false);
  assert.equal(p.btnSend.disabled, false);
  assert.equal(p.sent.length, 1);
  p.logout(false);
  assert.equal(p.sendErr.hidden, false);
  p.logout(true);
  assert.equal(p.sendErr.hidden, true);
  assert.equal(p.sendErr.textContent, '');
});

test('confirmed logout clears private text and a late result cannot overwrite the next login', async () => {
  for (const failed of [false, true]) {
    const p = page();
    const pending = p.submit();
    p.sendText.value = 'Private text';
    p.logout(false);
    assert.equal(p.sendText.value, 'Private text');
    p.logout(true);
    assert.equal(p.sendText.value, '');
    p.login();
    p.sendText.value = '  Original  ';
    if (failed) p.sent[0].reject(Error('Previous account'));
    else p.sent[0].resolve();
    await pending;
    assert.equal(p.sendText.value, '  Original  ');
    assert.equal(p.sendErr.hidden, true);
    assert.equal(p.btnSend.disabled, false);
  }
});
