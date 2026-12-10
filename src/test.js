const { describe, it, afterEach } = require('node:test');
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

describe('failClosed', () => {
  const origFetch = global.fetch;
  afterEach(() => { global.fetch = origFetch; });

  function client(failClosed) {
    const c = new AsqavClient({ apiKey: 'sk_test', failClosed });
    c.agentId = 'agent1';
    return c;
  }
  const http500 = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const netErr = async () => { throw new Error('network down'); };

  it('sign HTTP 500 rejects when failClosed', async () => {
    global.fetch = http500;
    await assert.rejects(() => client(true).sign('task:complete', {}), /HTTP 500/);
  });

  it('sign HTTP 500 returns null when fail-open', async () => {
    global.fetch = http500;
    assert.strictEqual(await client(false).sign('task:complete', {}), null);
  });

  it('sign network error rejects when failClosed', async () => {
    global.fetch = netErr;
    await assert.rejects(() => client(true).sign('task:complete', {}), /network down/);
  });

  it('preflight HTTP 500 clears=false when failClosed', async () => {
    global.fetch = http500;
    const r = await client(true).preflight('data:delete');
    assert.strictEqual(r.cleared, false);
  });

  it('preflight HTTP 500 clears=true when fail-open', async () => {
    global.fetch = http500;
    const r = await client(false).preflight('data:delete');
    assert.strictEqual(r.cleared, true);
  });

  it('preflight network error clears=false when failClosed', async () => {
    global.fetch = netErr;
    const r = await client(true).preflight('data:delete');
    assert.strictEqual(r.cleared, false);
  });
});
