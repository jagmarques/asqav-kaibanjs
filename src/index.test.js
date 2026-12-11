const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AsqavClient, createAsqavMiddleware, subscribeToTeam } = require('./index');

const origFetch = global.fetch;
const client = (opts = {}) => {
  const c = new AsqavClient({ apiKey: 'sk_test', ...opts });
  c.agentId = 'agent-1';
  return c;
};
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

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

  it('negctl: missing signature_id blocks sign when failClosed', async () => {
    global.fetch = async () => jsonRes(200, { ok: true });
    try {
      await assert.rejects(() => client().sign('task:complete', {}), /missing signature_id/);
    } finally { global.fetch = origFetch; }
  });

  it('sign returns signature_id on success', async () => {
    global.fetch = async () => jsonRes(200, { signature_id: 'sig_1', signature: 'abc' });
    try {
      const data = await client().sign('task:complete', {});
      assert.strictEqual(data.signature_id, 'sig_1');
    } finally { global.fetch = origFetch; }
  });

  it('explicit failClosed=false keeps sign fail-open on HTTP 500', async () => {
    global.fetch = async () => jsonRes(500, { error: 'boom' });
    try {
      assert.strictEqual(await client({ failClosed: false }).sign('task:complete', {}), null);
    } finally { global.fetch = origFetch; }
  });

  it('cleared:false blocks preflight', async () => {
    global.fetch = async () => jsonRes(200, { cleared: false, explanation: 'Blocked: action not permitted' });
    try {
      const result = await client().preflight('task:complete');
      assert.strictEqual(result.cleared, false);
    } finally { global.fetch = origFetch; }
  });

  it('cleared:true passes preflight', async () => {
    global.fetch = async () => jsonRes(200, { cleared: true, explanation: 'Allowed' });
    try {
      const result = await client().preflight('task:complete');
      assert.strictEqual(result.cleared, true);
    } finally { global.fetch = origFetch; }
  });

  it('missing cleared verdict blocks preflight', async () => {
    global.fetch = async () => jsonRes(200, { explanation: 'no verdict here' });
    try {
      const result = await client().preflight('task:complete');
      assert.strictEqual(result.cleared, false);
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

describe('fail-closed integration paths', () => {
  const todo = [{ id: 't1', status: 'todo', agent: { name: 'a' } }];
  const done = [{ id: 't1', status: 'done', agent: { name: 'a' } }];

  const middlewareStore = (c, initial = todo) => {
    let state = { tasks: initial.map(t => ({ ...t })) };
    const rawSet = (partial, replace) => {
      const nxt = typeof partial === 'function' ? partial(state) : partial;
      state = replace ? nxt : { ...state, ...nxt };
    };
    let wrappedSet;
    createAsqavMiddleware(c)((set) => { wrappedSet = set; return {}; })(rawSet, () => state, {});
    return {
      set: (tasks) => wrappedSet({ tasks }),
      setTasks: (tasks) => wrappedSet({ tasks }),
      status: () => state.tasks[0].status,
      tasks: () => state.tasks.map(t => ({ ...t }))
    };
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
    global.fetch = async () => jsonRes(200, { signature_id: 'sig_1', signature: 'abc' });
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

  const subscribeStore = (c, initial = todo) => {
    let state = { tasks: initial.map(t => ({ ...t })) };
    let listener;
    const store = {
      subscribe(sel, cb) { listener = cb; },
      getState: () => state,
      setState(p) {
        const prev = state.tasks;
        const partial = typeof p === 'function' ? p(state) : p;
        state = { ...state, ...partial };
        if (listener && state.tasks !== prev) return listener(state.tasks, prev);
        return undefined;
      }
    };
    subscribeToTeam({ useStore: () => store }, c);
    return {
      setState: (tasks) => store.setState({ tasks }),
      status: () => state.tasks[0].status,
      tasks: () => state.tasks.map(t => ({ ...t }))
    };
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
    global.fetch = async () => jsonRes(200, { signature_id: 'sig_1', signature: 'abc' });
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

  it('middleware rollback preserves a second task changed while the first sign was in flight', async () => {
    const twoTodo = [
      { id: 't1', status: 'todo', agent: { name: 'a' } },
      { id: 't2', status: 'todo', agent: { name: 'a' } }
    ];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.context.task_id === 't1') {
        await firstGate;
        return jsonRes(500, {});
      }
      return jsonRes(200, { signature_id: 'sig_2', signature: 'abc' });
    };
    try {
      const store = middlewareStore(client(), twoTodo);
      const first = store.set([
        { id: 't1', status: 'done', agent: { name: 'a' } },
        { id: 't2', status: 'todo', agent: { name: 'a' } }
      ]);
      const second = store.set([
        { id: 't1', status: 'done', agent: { name: 'a' } },
        { id: 't2', status: 'done', agent: { name: 'a' } }
      ]);
      await second;
      releaseFirst();
      await first;
      const byId = Object.fromEntries(store.tasks().map(t => [t.id, t.status]));
      assert.strictEqual(byId.t1, 'todo');
      assert.strictEqual(byId.t2, 'done');
    } finally { global.fetch = origFetch; }
  });

  it('subscribe rollback preserves a second task changed while the first sign was in flight', async () => {
    const twoTodo = [
      { id: 't1', status: 'todo', agent: { name: 'a' } },
      { id: 't2', status: 'todo', agent: { name: 'a' } }
    ];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let calls = 0;
    global.fetch = async (url, opts) => {
      calls += 1;
      const body = JSON.parse(opts.body);
      if (body.context.task_id === 't1') {
        await firstGate;
        return jsonRes(500, {});
      }
      return jsonRes(200, { signature_id: 'sig_2', signature: 'abc' });
    };
    try {
      const store = subscribeStore(client(), twoTodo);
      const first = store.setState([
        { id: 't1', status: 'done', agent: { name: 'a' } },
        { id: 't2', status: 'todo', agent: { name: 'a' } }
      ]);
      const second = store.setState([
        { id: 't1', status: 'done', agent: { name: 'a' } },
        { id: 't2', status: 'done', agent: { name: 'a' } }
      ]);
      await second;
      releaseFirst();
      await first;
      const byId = Object.fromEntries(store.tasks().map(t => [t.id, t.status]));
      assert.strictEqual(byId.t1, 'todo');
      assert.strictEqual(byId.t2, 'done');
      assert.strictEqual(calls, 2);
    } finally { global.fetch = origFetch; }
  });
});
