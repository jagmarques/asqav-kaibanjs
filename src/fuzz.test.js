const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AsqavClient } = require('./index');
const { TARGETS, fuzz } = require('./fuzz');

const answer = (call, body, more = {}) => ({
  call, failClosed: false, transport: 'answer', status: 200, body: Buffer.from(body).toString('base64'), ...more
});

const nested = (depth) => '['.repeat(depth) + ']'.repeat(depth);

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
  'preflight: decision nested 20000 deep': answer('preflight', '{"cleared":true,"decision":' + nested(20000) + '}'),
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

  const EDGE_KEYS = {
    'a line end': 'sk_test\n',
    'a Windows line end': 'sk_test\r\n',
    'spaces': ' sk_test ',
    'a line end, read as bytes': Buffer.from('sk_test\n')
  };
  for (const [name, apiKey] of Object.entries(EDGE_KEYS)) {
    it('an API key works with an edge of ' + name, async (t) => {
      const keys = [];
      t.mock.method(console, 'warn', () => {});
      t.mock.method(global, 'fetch', async (url, options) => {
        keys.push(new Request(url, options).headers.get('x-api-key'));
        return new Response('{"agent_id":"agent-1","signature_id":"sig","cleared":true,"decision":"deny"}');
      });
      t.after(() => { delete process.env.ASQAV_API_KEY; });
      process.env.ASQAV_API_KEY = String(apiKey);
      for (const options of [{ apiKey }, {}]) {
        const client = new AsqavClient({ ...options, baseUrl: 'http://stub.invalid', failClosed: false });
        assert.strictEqual((await client.init().catch((err) => err)).agentId, 'agent-1');
        assert.strictEqual((await client.sign('task:x'))?.signature_id, 'sig');
        assert.strictEqual((await client.preflight('task:x')).cleared, false);
      }
      assert.deepStrictEqual(keys, Array(6).fill('sk_test'));
    });
  }

  it('a missing or blank API key is refused before any request', async (t) => {
    delete process.env.ASQAV_API_KEY;
    const { mock } = t.mock.method(global, 'fetch', async () => new Response('{"agent_id":"agent-1"}'));
    for (const apiKey of [undefined, '', ' \n']) {
      await assert.rejects(() => new AsqavClient({ apiKey }).init(), /^Error: Asqav API key is missing/);
    }
    assert.strictEqual(mock.callCount(), 0);
  });

  it('a time limit that would end every request at once is refused', () => {
    for (const timeoutMs of [0, -1, 2.5, null, NaN, Infinity, '10', 2 ** 31]) {
      assert.throws(() => new AsqavClient({ apiKey: 'sk_test', timeoutMs }), /^Error: Asqav timeoutMs must be/);
    }
    for (const timeoutMs of [1, 2 ** 31 - 1]) {
      assert.doesNotThrow(() => new AsqavClient({ apiKey: 'sk_test', timeoutMs }));
    }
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
