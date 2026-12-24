const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AsqavClient } = require('./index');
const { TARGETS, fuzz } = require('./fuzz');

const answer = (call, body, more = {}) => ({
  call, failClosed: false, transport: 'answer', status: 200, body: Buffer.from(body).toString('base64'), ...more
});

const FOUND = {
  'init: the server never answers': answer('init', '', { transport: 'hang' }),
  'init: the body never ends': answer('init', '{', { transport: 'hang-body' }),
  'init: no agent id': answer('init', '1'),
  'init: null': answer('init', 'null'),
  'init: HTML': answer('init', '<html>'),
  'init: cut-off body': answer('init', '{"agent_id":"a', { transport: 'cut' }),
  'init: agent id in an HTTP 503 answer': answer('init', '{"agent_id":"agent-9"}', { status: 503 }),
  'init: agent id is a list': answer('init', '{"agent_id":["x"]}'),
  'sign: signature id is true': answer('sign', '{"signature_id":true}', { failClosed: true }),
  'sign: signature id is an object': answer('sign', '{"signature_id":{}}'),
  'sign: the server never answers': answer('sign', '', { transport: 'hang', failClosed: true }),
  'preflight: empty HTTP 204 answer': answer('preflight', '', { status: 204 }),
  'preflight: truncated JSON': answer('preflight', '{"cleared":fal'),
  'preflight: cut-off body': answer('preflight', '{"cleared":false', { transport: 'cut' }),
  'preflight: the body never ends': answer('preflight', '{"cleared":false', { transport: 'hang-body' }),
  'preflight: decision is a list': answer('preflight', '{"cleared":true,"decision":["permit"]}'),
  'preflight: decision without a text form': answer('preflight', '{"cleared":true,"decision":{"toString":null,"valueOf":null}}')
};

describe('answers found by the fuzz targets', () => {
  for (const [name, input] of Object.entries(FOUND)) {
    it(name, async (t) => {
      t.mock.method(console, 'warn', () => {});
      assert.strictEqual(await TARGETS.client.run(input), null);
    });
  }

  it('an API key that no header can carry is refused without showing it', async () => {
    const client = new AsqavClient({ apiKey: 'sk_stub\nkey' });
    client.agentId = 'agent-1';
    await assert.rejects(() => client.sign('task:x'), (err) => /^Asqav API key/.test(err.message) && !err.message.includes('sk_stub'));
  });

  it('an agent id stays one part of the path', async (t) => {
    const urls = [];
    t.mock.method(global, 'fetch', async (url) => {
      urls.push(url);
      return new Response('{"cleared":true,"signature_id":"sig"}');
    });
    const client = new AsqavClient({ apiKey: 'sk_test', baseUrl: 'http://stub' });
    client.agentId = '../a?b';
    await client.sign('task:x');
    await client.preflight('task:x');
    assert.deepStrictEqual(urls, ['http://stub/agents/..%2Fa%3Fb/sign', 'http://stub/agents/..%2Fa%3Fb/preflight']);
  });
});

describe('short fuzz run', () => {
  for (const [name, runs] of [['client', 1500], ['tasks', 5000]]) {
    it(name, async () => {
      const { executions, findings } = await fuzz(name, { runs });
      assert.strictEqual(executions, runs);
      assert.deepStrictEqual(findings, []);
    });
  }
});
