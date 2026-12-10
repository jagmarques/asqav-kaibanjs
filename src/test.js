const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AsqavClient, createAsqavMiddleware, subscribeToTeam } = require('./index');

describe('AsqavClient', () => {
  it('should initialize with defaults', () => {
    const client = new AsqavClient({ apiKey: 'sk_test' });
    assert.strictEqual(client.apiKey, 'sk_test');
    assert.strictEqual(client.baseUrl, 'https://api.asqav.com/api/v1');
    assert.strictEqual(client.agentName, 'kaibanjs-agent');
    assert.strictEqual(client.agentId, null);
  });

  it('should accept custom baseUrl and agentName', () => {
    const client = new AsqavClient({
      apiKey: 'sk_test',
      baseUrl: 'http://localhost:8000/api/v1',
      agentName: 'my-crew'
    });
    assert.strictEqual(client.baseUrl, 'http://localhost:8000/api/v1');
    assert.strictEqual(client.agentName, 'my-crew');
  });

  it('should fall back to ASQAV_API_KEY env var', () => {
    process.env.ASQAV_API_KEY = 'sk_env_test';
    const client = new AsqavClient({});
    assert.strictEqual(client.apiKey, 'sk_env_test');
    delete process.env.ASQAV_API_KEY;
  });
});

describe('createAsqavMiddleware', () => {
  it('should return a function', () => {
    const client = new AsqavClient({ apiKey: 'sk_test' });
    const middleware = createAsqavMiddleware(client);
    assert.strictEqual(typeof middleware, 'function');
  });
});

describe('subscribeToTeam', () => {
  it('should be a function', () => {
    assert.strictEqual(typeof subscribeToTeam, 'function');
  });
});

describe('fail-closed behaviour', () => {
  const origFetch = global.fetch;
  const client = (opts = {}) => {
    const c = new AsqavClient({ apiKey: 'sk_test', ...opts });
    c.agentId = 'agent-1';
    return c;
  };
  const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  it('defaults failClosed to true and respects explicit false only', () => {
    assert.strictEqual(client().failClosed, true);
    assert.strictEqual(client({ failClosed: false }).failClosed, false);
  });

  it('HTTP 500 sign blocks', async () => {
    global.fetch = async () => jsonRes(500, { error: 'boom' });
    try {
      await assert.rejects(() => client().sign('task:complete', {}), /HTTP 500/);
    } finally { global.fetch = origFetch; }
  });

  it('network throw with failClosed blocks sign', async () => {
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      await assert.rejects(() => client().sign('task:complete', {}), /ECONNREFUSED/);
    } finally { global.fetch = origFetch; }
  });

  it('missing receipt blocks sign when failClosed', async () => {
    global.fetch = async () => jsonRes(200, { ok: true });
    try {
      await assert.rejects(() => client().sign('task:complete', {}), /missing receipt/);
    } finally { global.fetch = origFetch; }
  });

  it('sign returns receipt on success', async () => {
    global.fetch = async () => jsonRes(200, { receipt: { id: 'r1' } });
    try {
      const data = await client().sign('task:complete', {});
      assert.strictEqual(data.receipt.id, 'r1');
    } finally { global.fetch = origFetch; }
  });

  it('explicit failClosed=false keeps sign fail-open on HTTP 500', async () => {
    global.fetch = async () => jsonRes(500, { error: 'boom' });
    try {
      assert.strictEqual(await client({ failClosed: false }).sign('task:complete', {}), null);
    } finally { global.fetch = origFetch; }
  });

  it('deny policyDecision blocks preflight', async () => {
    global.fetch = async () => jsonRes(200, { cleared: true, policyDecision: 'deny' });
    try {
      const result = await client().preflight('task:complete');
      assert.strictEqual(result.cleared, false);
    } finally { global.fetch = origFetch; }
  });

  it('permit policyDecision passes preflight', async () => {
    global.fetch = async () => jsonRes(200, { cleared: true, policyDecision: 'permit' });
    try {
      const result = await client().preflight('task:complete');
      assert.strictEqual(result.cleared, true);
    } finally { global.fetch = origFetch; }
  });

  it('preflight HTTP 500 blocks when failClosed, clears when failClosed=false', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      assert.strictEqual((await client().preflight('task:complete')).cleared, false);
      assert.strictEqual((await client({ failClosed: false }).preflight('task:complete')).cleared, true);
    } finally { global.fetch = origFetch; }
  });

  it('preflight network throw blocks when failClosed', async () => {
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      assert.strictEqual((await client().preflight('task:complete')).cleared, false);
    } finally { global.fetch = origFetch; }
  });
});
