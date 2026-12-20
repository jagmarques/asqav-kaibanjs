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

  it('init throws on HTTP error and leaves agentId unset', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
    try {
      const client = new AsqavClient({ apiKey: 'sk_test' });
      await assert.rejects(() => client.init(), /Asqav agent init failed \(HTTP 500\)/);
      assert.strictEqual(client.agentId, null);
    } finally { global.fetch = origFetch; }
  });

  it('init throws when agent_id is missing', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ name: 'kaibanjs-agent' }) });
    try {
      const client = new AsqavClient({ apiKey: 'sk_test' });
      await assert.rejects(() => client.init(), /missing agent_id/);
      assert.strictEqual(client.agentId, null);
    } finally { global.fetch = origFetch; }
  });

  it('init throws on HTTP error even when failClosed is false', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    try {
      const client = new AsqavClient({ apiKey: 'sk_test', failClosed: false });
      await assert.rejects(() => client.init(), /Asqav agent init failed \(HTTP 500\)/);
      assert.strictEqual(client.agentId, null);
    } finally { global.fetch = origFetch; }
  });

  it('init sets agentId on success', async () => {
    const origFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ agent_id: 'agent-9' }) });
    try {
      const client = new AsqavClient({ apiKey: 'sk_test' });
      assert.strictEqual(await client.init(), client);
      assert.strictEqual(client.agentId, 'agent-9');
    } finally { global.fetch = origFetch; }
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

describe('onError reporting', () => {
  const origFetch = global.fetch;
  const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const tracked = (opts = {}) => {
    const errors = [];
    const c = new AsqavClient({ apiKey: 'sk_test', onError: (err) => { errors.push(err); }, ...opts });
    c.agentId = 'agent-1';
    return { client: c, errors };
  };

  it('sign HTTP error reports once in fail-closed and fail-open modes', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const closed = tracked();
      await assert.rejects(() => closed.client.sign('task:complete', {}), /HTTP 500/);
      assert.strictEqual(closed.errors.length, 1);
      assert.match(closed.errors[0].message, /HTTP 500/);

      const open = tracked({ failClosed: false });
      assert.strictEqual(await open.client.sign('task:complete', {}), null);
      assert.strictEqual(open.errors.length, 1);
      assert.match(open.errors[0].message, /HTTP 500/);
    } finally { global.fetch = origFetch; }
  });

  it('sign missing receipt reports once in fail-open mode', async () => {
    global.fetch = async () => jsonRes(200, { ok: true });
    try {
      const open = tracked({ failClosed: false });
      assert.strictEqual(await open.client.sign('task:complete', {}), null);
      assert.strictEqual(open.errors.length, 1);
      assert.match(open.errors[0].message, /missing receipt/);
    } finally { global.fetch = origFetch; }
  });

  it('sign network throw reports once in fail-open mode', async () => {
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      const open = tracked({ failClosed: false });
      assert.strictEqual(await open.client.sign('task:complete', {}), null);
      assert.strictEqual(open.errors.length, 1);
      assert.match(open.errors[0].message, /ECONNREFUSED/);
    } finally { global.fetch = origFetch; }
  });

  it('preflight HTTP error reports once in both modes', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const closed = tracked();
      assert.strictEqual((await closed.client.preflight('task:complete')).cleared, false);
      assert.strictEqual(closed.errors.length, 1);
      assert.match(closed.errors[0].message, /HTTP 500/);

      const open = tracked({ failClosed: false });
      assert.strictEqual((await open.client.preflight('task:complete')).cleared, true);
      assert.strictEqual(open.errors.length, 1);
      assert.match(open.errors[0].message, /HTTP 500/);
    } finally { global.fetch = origFetch; }
  });

  it('preflight network throw reports once in both modes', async () => {
    global.fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      const closed = tracked();
      assert.strictEqual((await closed.client.preflight('task:complete')).cleared, false);
      assert.strictEqual(closed.errors.length, 1);

      const open = tracked({ failClosed: false });
      assert.strictEqual((await open.client.preflight('task:complete')).cleared, true);
      assert.strictEqual(open.errors.length, 1);
    } finally { global.fetch = origFetch; }
  });

  it('throwing onError is logged and does not replace the sign error in fail-closed mode', async () => {
    global.fetch = async () => jsonRes(500, {});
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      let observed = 0;
      const c = new AsqavClient({ apiKey: 'sk_test', onError: () => { observed += 1; throw new Error('observer boom'); } });
      c.agentId = 'agent-1';
      await assert.rejects(() => c.sign('task:complete', {}), /HTTP 500/);
      assert.strictEqual(observed, 1);
      assert.ok(logged.some(line => line.includes('onError callback failed')));
    } finally { console.error = origError; global.fetch = origFetch; }
  });

  it('throwing onError leaves fail-open sign returning null', async () => {
    global.fetch = async () => jsonRes(500, {});
    const origError = console.error;
    console.error = () => {};
    try {
      let observed = 0;
      const c = new AsqavClient({ apiKey: 'sk_test', failClosed: false, onError: () => { observed += 1; throw new Error('observer boom'); } });
      c.agentId = 'agent-1';
      assert.strictEqual(await c.sign('task:complete', {}), null);
      assert.strictEqual(observed, 1);
    } finally { console.error = origError; global.fetch = origFetch; }
  });
});

describe('fail-closed integration paths', () => {
  const origFetch = global.fetch;
  const todo = [{ id: 't1', status: 'todo', agent: { name: 'a' } }];
  const done = [{ id: 't1', status: 'done', agent: { name: 'a' } }];
  const client = (opts = {}) => {
    const c = new AsqavClient({ apiKey: 'sk_test', ...opts });
    c.agentId = 'agent-1';
    return c;
  };
  const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  const middlewareStore = (c) => {
    let state = { tasks: todo.map(t => ({ ...t })) };
    const rawSet = (partial, replace) => {
      const nxt = typeof partial === 'function' ? partial(state) : partial;
      state = replace ? nxt : { ...state, ...nxt };
    };
    let wrappedSet;
    createAsqavMiddleware(c)((set) => { wrappedSet = set; return {}; })(rawSet, () => state, {});
    return { set: (tasks) => wrappedSet({ tasks }), status: () => state.tasks[0].status };
  };

  it('middleware rolls back transition when sign fails fail-closed', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const store = middlewareStore(client());
      await store.set(done);
      assert.strictEqual(store.status(), 'todo');
    } finally { global.fetch = origFetch; }
  });

  it('middleware keeps transition when sign succeeds', async () => {
    global.fetch = async () => jsonRes(200, { receipt: { id: 'r1' } });
    try {
      const store = middlewareStore(client());
      await store.set(done);
      assert.strictEqual(store.status(), 'done');
    } finally { global.fetch = origFetch; }
  });

  it('middleware keeps transition when failClosed=false and sign fails', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const store = middlewareStore(client({ failClosed: false }));
      await store.set(done);
      assert.strictEqual(store.status(), 'done');
    } finally { global.fetch = origFetch; }
  });

  const subscribeStore = (c) => {
    let state = { tasks: todo.map(t => ({ ...t })) };
    let listener;
    const store = {
      subscribe(sel, cb) { listener = cb; },
      setState(p) {
        const prev = state.tasks;
        state = { ...state, ...p };
        if (listener && state.tasks !== prev) return listener(state.tasks, prev);
        return undefined;
      }
    };
    subscribeToTeam({ useStore: () => store }, c);
    return { setState: (tasks) => store.setState({ tasks }), status: () => state.tasks[0].status };
  };

  it('subscribe rolls back transition when sign fails fail-closed, without re-signing rollback', async () => {
    let calls = 0;
    global.fetch = async () => { calls += 1; return jsonRes(500, {}); };
    try {
      const store = subscribeStore(client());
      await store.setState(done);
      assert.strictEqual(store.status(), 'todo');
      assert.strictEqual(calls, 1);
    } finally { global.fetch = origFetch; }
  });

  it('subscribe keeps transition when sign succeeds', async () => {
    global.fetch = async () => jsonRes(200, { receipt: { id: 'r1' } });
    try {
      const store = subscribeStore(client());
      await store.setState(done);
      assert.strictEqual(store.status(), 'done');
    } finally { global.fetch = origFetch; }
  });

  it('subscribe keeps transition when failClosed=false and sign fails', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const store = subscribeStore(client({ failClosed: false }));
      await store.setState(done);
      assert.strictEqual(store.status(), 'done');
    } finally { global.fetch = origFetch; }
  });

  it('middleware onError fires once on fail-closed rollback', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const errors = [];
      const store = middlewareStore(client({ onError: (err) => errors.push(err) }));
      await store.set(done);
      assert.strictEqual(store.status(), 'todo');
      assert.strictEqual(errors.length, 1);
      assert.match(errors[0].message, /HTTP 500/);
    } finally { global.fetch = origFetch; }
  });

  it('middleware onError fires once in fail-open mode and transition is kept', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const errors = [];
      const store = middlewareStore(client({ failClosed: false, onError: (err) => errors.push(err) }));
      await store.set(done);
      assert.strictEqual(store.status(), 'done');
      assert.strictEqual(errors.length, 1);
    } finally { global.fetch = origFetch; }
  });

  it('middleware rolls back and logs rollback via console.error when onError throws', async () => {
    global.fetch = async () => jsonRes(500, {});
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      let observed = 0;
      const store = middlewareStore(client({ onError: () => { observed += 1; throw new Error('observer boom'); } }));
      await store.set(done);
      assert.strictEqual(store.status(), 'todo');
      assert.strictEqual(observed, 1);
      assert.ok(logged.some(line => line.includes('onError callback failed')));
      assert.ok(logged.some(line => line.includes('rolled back task transition')));
    } finally { console.error = origError; global.fetch = origFetch; }
  });

  it('subscribe onError fires once on fail-closed rollback', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const errors = [];
      const store = subscribeStore(client({ onError: (err) => errors.push(err) }));
      await store.setState(done);
      assert.strictEqual(store.status(), 'todo');
      assert.strictEqual(errors.length, 1);
      assert.match(errors[0].message, /HTTP 500/);
    } finally { global.fetch = origFetch; }
  });

  it('subscribe onError fires once in fail-open mode and transition is kept', async () => {
    global.fetch = async () => jsonRes(500, {});
    try {
      const errors = [];
      const store = subscribeStore(client({ failClosed: false, onError: (err) => errors.push(err) }));
      await store.setState(done);
      assert.strictEqual(store.status(), 'done');
      assert.strictEqual(errors.length, 1);
    } finally { global.fetch = origFetch; }
  });

  it('subscribe rolls back and logs rollback via console.error when onError throws', async () => {
    global.fetch = async () => jsonRes(500, {});
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      let observed = 0;
      const store = subscribeStore(client({ onError: () => { observed += 1; throw new Error('observer boom'); } }));
      await store.setState(done);
      assert.strictEqual(store.status(), 'todo');
      assert.strictEqual(observed, 1);
      assert.ok(logged.some(line => line.includes('onError callback failed')));
      assert.ok(logged.some(line => line.includes('rolled back task transition')));
    } finally { console.error = origError; global.fetch = origFetch; }
  });

  it('logs async onError rejections on middleware and subscribe paths in both modes', async () => {
    global.fetch = async () => jsonRes(500, {});
    const logged = [];
    const origError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      for (const failClosed of [true, false]) {
        for (const path of ['middleware', 'subscribe']) {
          logged.length = 0;
          let observed = 0;
          const onError = () => {
            observed += 1;
            const rejection = Promise.reject(new Error('async observer boom'));
            rejection.catch(() => {});
            return rejection;
          };
          const store = path === 'middleware'
            ? middlewareStore(client({ failClosed, onError }))
            : subscribeStore(client({ failClosed, onError }));
          await (path === 'middleware' ? store.set(done) : store.setState(done));
          await new Promise((resolve) => setImmediate(resolve));
          assert.strictEqual(store.status(), failClosed ? 'todo' : 'done');
          assert.strictEqual(observed, 1);
          const label = `${path} failClosed=${failClosed}: ${logged.join(' | ')}`;
          assert.ok(logged.some((line) => line.includes('onError callback failed')), label);
          assert.ok(logged.some((line) => line.includes('async observer boom')), label);
        }
      }
    } finally { console.error = origError; global.fetch = origFetch; }
  });
});
