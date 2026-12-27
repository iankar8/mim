import test from 'node:test';
import assert from 'node:assert/strict';
import { Home } from '../client/home.mjs';

const retry = {message:'Could not confirm attachment upload. Retry sending the file.'};
function fixture(...responses) {
  let calls = 0;
  const relay = 'http://relay.invalid';
  const home = new Home({relay, state:{home_token:'fixture'}, fetchImpl:async (url, options) => {
    assert.equal(url, relay+'/v2/blob?to=localbench');
    assert.equal(options.method, 'POST');
    return responses[calls++];
  }});
  return {upload:() => home.attach('localbench','small.dat',Buffer.from('abc')), calls:() => calls};
}

test('a broken 200 body yields no attachment and only an explicit retry uploads again', async () => {
  let first = true;
  const broken = new Response(new ReadableStream({pull(controller) {
    if (first) controller.enqueue(Buffer.from('{"blo'));
    else controller.error(new Error('private response detail'));
    first = false;
  }}));
  const f = fixture(broken, Response.json({blob:'local-blob'}));
  await assert.rejects(f.upload(), retry);
  assert.equal(f.calls(), 1);
  const attachment = await f.upload();
  assert.equal(attachment.blob, 'local-blob');
  assert.equal(attachment.name, 'small.dat');
  assert.equal(attachment.size, 3);
  assert.equal(f.calls(), 2);
});

test('an upload needs a usable blob ID even when the HTTP body ended normally', async () => {
  const invalid = [null, 0, {}, [], '', ' ', 'a b', 'a\tb', 'a\n', 'a\0b', 'a\x7fb',
    '.', '..', '%2e', '.%2E', '%2e%2E', 'a/b', 'a\\b', 'a?b', 'a#b'];
  for (const body of ['', '{"blo', 'null', '{}', ...invalid.map(blob => JSON.stringify({blob}))]) {
    const f = fixture(new Response(body));
    await assert.rejects(f.upload(), retry);
    assert.equal(f.calls(), 1);
  }
});

test('a relay ID is returned unchanged without probing the file', async () => {
  for (const blob of ['b_1234567890abcdef1234567890abcdef', 'file.v2~a_1', 'part+end', 'part=end',
    'v2:abc', 'safe@host', 'part;version', 'part!c', 'a&b', "a$'()*,b"]) {
    const f = fixture(Response.json({blob,size:19}));
    assert.equal((await f.upload()).blob, blob);
    assert.equal(f.calls(), 1);
  }
});

test('upload HTTP failures keep their status and relay error when present', async () => {
  for (const [body,message] of [['{"error":"busy"}','busy'], ['{"err','HTTP 503'], ['null','HTTP 503']]) {
    const f = fixture(new Response(body,{status:503}));
    await assert.rejects(f.upload(), {status:503,message});
    assert.equal(f.calls(), 1);
  }
});
