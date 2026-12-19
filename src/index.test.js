const { describe, it } = require('node:test');
const assert = require('node:assert');
const { AsqavClient, createAsqavMiddleware, subscribeToTeam } = require('./index');

const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const signUnless = (refused) => ({ context }) =>
  (refused(context) ? reply({}, 503) : reply({ signature_id: `sig_${context.task_id}` }));

function connect(t, respond, options) {
  const sent = [];
  const warnings = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    const payload = JSON.parse(request.body);
    sent.push(payload);
    return respond(payload);
  });
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  const client = new AsqavClient({ apiKey: 'sk_test', ...options });
  client.agentId = 'agent-1';
  return { client, sent, warnings };
}

// Behaves like a zustand store with subscribeWithSelector; keeps what listeners return so a test can await it.
function makeStore(initial) {
  let state = initial;
  const listeners = [];
  const store = {
    writes: 0,
    pending: [],
    getState: () => state,
    setState(update, replace) {
      const before = state;
      const next = typeof update === 'function' ? update(before) : update;
      store.writes += 1;
      state = replace ? next : { ...before, ...next };
      for (const { select, notify } of listeners) {
        if (select(state) !== select(before)) store.pending.push(notify(select(state), select(before)));
      }
    },
    subscribe(select, notify) { listeners.push({ select, notify }); }
  };
  return store;
}

function throughMiddleware(client, initial) {
  const store = makeStore(initial);
  let write;
  createAsqavMiddleware(client)((set) => { write = set; return initial; })(store.setState, store.getState, store);
  return { store, write };
}

function throughTeam(client, initial) {
  const store = makeStore(initial);
  subscribeToTeam({ useStore: () => store }, client);
  return { store, write: (update) => { store.setState(update); return Promise.all(store.pending); } };
}

const board = (statuses) => Object.entries(statuses).map(([id, status]) => ({ id, status }));
const statuses = (store) => Object.fromEntries(store.getState().tasks.map((task) => [task.id, task.status]));
const rollbackWarnings = (warnings) => warnings.filter((line) => line.includes('rolled back task transition'));

describe('preflight verdict', () => {
  it('a later policy field that denies wins over an earlier permit', async (t) => {
    let body;
    const { client } = connect(t, () => reply(body));
    body = { cleared: true, policyDecision: 'PERMIT', policy_decision: 'Permit', decision: 'permit' };
    assert.deepStrictEqual(await client.preflight('task:run'), body);
    body = { cleared: true, policyDecision: 'permit', policy_decision: 'deny', agent: 'a1' };
    assert.deepStrictEqual(await client.preflight('task:run'),
      { ...body, cleared: false, explanation: 'Blocked by policy decision: deny' });
    body = { cleared: true, policyDecision: 'permit', policy_decision: 'permit', decision: 'review', explanation: 'needs a human' };
    assert.deepStrictEqual(await client.preflight('task:run'), { ...body, cleared: false });
  });

  it('a reply without a verdict blocks a fail-open client and keeps the server explanation', async (t) => {
    let body = null;
    const { client } = connect(t, () => reply(body), { failClosed: false });
    assert.deepStrictEqual(await client.preflight('task:run'),
      { cleared: false, explanation: 'Blocked: preflight response missing cleared verdict, fail-closed' });
    body = { explanation: 'policy engine restarting', agent: 'a1' };
    assert.deepStrictEqual(await client.preflight('task:run'), { ...body, cleared: false });
  });

  it('NEGCTL: a truthy verdict that is not a boolean does not clear the action', async (t) => {
    let body;
    const { client } = connect(t, () => reply(body));
    for (const cleared of ['true', 1]) {
      body = { cleared, decision: 'permit' };
      assert.strictEqual((await client.preflight('task:run')).cleared, false);
    }
  });
});

describe('sign result', () => {
  it('a fail-open client gets null when the reply has a receipt but no signature_id', async (t) => {
    const { client, warnings } = connect(t, () => reply({ receipt: 'r1' }), { failClosed: false });
    assert.strictEqual(await client.sign('task:run'), null);
    assert.deepStrictEqual(warnings, ['Asqav signing failed: missing signature_id (fail-open)']);
  });
});

describe('rollback of a batch', () => {
  const before = { tasks: board({ t1: 'todo', t2: 'todo' }), phase: 'planning' };
  const after = board({ t1: 'done', t2: 'done' });

  it('middleware reverts only the task whose sign failed', async (t) => {
    const { client, warnings } = connect(t, signUnless((task) => task.task_id === 't1'));
    const { store, write } = throughMiddleware(client, before);
    await write({ tasks: after });
    assert.deepStrictEqual(statuses(store), { t1: 'todo', t2: 'done' });
    assert.strictEqual(rollbackWarnings(warnings).length, 1);
  });

  it('team subscription reverts only the task whose sign failed, then signs the retry', async (t) => {
    let down = true;
    const { client, sent } = connect(t, signUnless((task) => down && task.task_id === 't1'));
    const { store, write } = throughTeam(client, before);
    await write({ tasks: after });
    assert.deepStrictEqual(statuses(store), { t1: 'todo', t2: 'done' });
    down = false;
    await write({ tasks: after });
    assert.deepStrictEqual(statuses(store), { t1: 'done', t2: 'done' });
    assert.deepStrictEqual(sent.map(({ context }) => context.task_id), ['t1', 't2', 't1']);
  });

  it('NEGCTL: middleware reverts and reports every task when no sign succeeds', async (t) => {
    const { client, warnings } = connect(t, signUnless(() => true));
    const { store, write } = throughMiddleware(client, before);
    await write({ tasks: after });
    assert.deepStrictEqual(statuses(store), { t1: 'todo', t2: 'todo' });
    assert.strictEqual(rollbackWarnings(warnings).length, 2);
  });

  it('a fail-open client whose sign throws keeps every transition and warns for each', async (t) => {
    const { client, warnings } = connect(t, () => reply({}), { failClosed: false });
    client.sign = async (action, task) => { throw new Error(`no key for ${task.task_id}`); };
    const { store, write } = throughMiddleware(client, before);
    await write({ tasks: after });
    assert.deepStrictEqual(statuses(store), { t1: 'done', t2: 'done' });
    assert.deepStrictEqual(warnings,
      ['Asqav signing failed (fail-open): no key for t1', 'Asqav signing failed (fail-open): no key for t2']);
  });

  it('middleware rollback keeps other state written while the sign was in flight', async (t) => {
    const { client } = connect(t, signUnless(() => true));
    const { store, write } = throughMiddleware(client, before);
    const signing = write({ tasks: after });
    write({ phase: 'review' });
    await signing;
    assert.strictEqual(store.getState().phase, 'review');
    assert.deepStrictEqual(statuses(store), { t1: 'todo', t2: 'todo' });
  });
});

describe('task that moved on before its sign failed', () => {
  const start = { tasks: board({ t1: 'todo' }) };
  const doing = board({ t1: 'doing' });
  const done = board({ t1: 'done' });
  const firstStepFails = signUnless((task) => task.to === 'doing');

  it('middleware leaves the newer status and task list alone', async (t) => {
    const { client } = connect(t, firstStepFails);
    const { store, write } = throughMiddleware(client, start);
    await Promise.all([write({ tasks: doing }), write({ tasks: done })]);
    assert.deepStrictEqual(statuses(store), { t1: 'done' });
    assert.strictEqual(store.getState().tasks, done);
  });

  it('team subscription leaves the newer status alone and writes nothing back', async (t) => {
    const { client } = connect(t, firstStepFails);
    const { store, write } = throughTeam(client, start);
    await Promise.all([write({ tasks: doing }), write({ tasks: done })]);
    assert.deepStrictEqual(statuses(store), { t1: 'done' });
    assert.strictEqual(store.writes, 2);
  });

  it('middleware does not bring back a task list that was cleared', async (t) => {
    const { client } = connect(t, firstStepFails);
    const { store, write } = throughMiddleware(client, start);
    const signing = write({ tasks: doing });
    write({ tasks: undefined });
    await signing;
    assert.strictEqual(store.getState().tasks, undefined);
  });
});
