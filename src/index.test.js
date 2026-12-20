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

// Keeps each sign open until the test ends it; the first open sign of a key ends first.
function heldSigns(t) {
  const held = {};
  const { client, warnings } = connect(t, ({ context }) => new Promise((resolve, reject) => {
    (held[`${context.task_id}:${context.to}`] ??= []).push({ resolve, reject });
  }));
  const end = (sign, ok) => {
    const { resolve, reject } = held[sign].shift();
    if (ok) resolve(reply({ signature_id: `sig_${sign}` }));
    else reject(new Error(`refused ${sign}`));
    return new Promise((settled) => { setImmediate(settled); });
  };
  return { client, warnings, end };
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
const rolledBack = (reason) => `Asqav signing failed (fail-closed): rolled back task transition: ${reason}`;
const notRolledBack = (reason) =>
  `Asqav signing failed (fail-closed): no rollback, task moved on or is at its last signed status: ${reason}`;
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

  it('NEGCTL: a fail-open client whose request throws keeps every transition and warns for each', async (t) => {
    const { client, warnings } = connect(t, ({ context }) => { throw new Error(`no key for ${context.task_id}`); }, { failClosed: false });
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
    const { client, warnings } = connect(t, firstStepFails);
    const { store, write } = throughMiddleware(client, start);
    await Promise.all([write({ tasks: doing }), write({ tasks: done })]);
    assert.deepStrictEqual(statuses(store), { t1: 'done' });
    assert.strictEqual(store.getState().tasks, done);
    assert.deepStrictEqual(rollbackWarnings(warnings), []);
    assert.deepStrictEqual(warnings, [notRolledBack('Asqav signing failed (HTTP 503)')]);
  });

  it('team subscription leaves the newer status alone and writes nothing back', async (t) => {
    const { client, warnings } = connect(t, firstStepFails);
    const { store, write } = throughTeam(client, start);
    await Promise.all([write({ tasks: doing }), write({ tasks: done })]);
    assert.deepStrictEqual(statuses(store), { t1: 'done' });
    assert.strictEqual(store.writes, 2);
    assert.deepStrictEqual(rollbackWarnings(warnings), []);
    assert.deepStrictEqual(warnings, [notRolledBack('Asqav signing failed (HTTP 503)')]);
  });

  it('middleware leaves a status alone that was written past it', async (t) => {
    const { client, warnings } = connect(t, firstStepFails);
    const { store, write } = throughMiddleware(client, start);
    const signing = write({ tasks: doing });
    store.setState({ tasks: done });
    await signing;
    assert.strictEqual(store.getState().tasks, done);
    assert.deepStrictEqual(warnings, [notRolledBack('Asqav signing failed (HTTP 503)')]);
  });

  it('middleware does not bring back a task list that was cleared', async (t) => {
    const { client, warnings } = connect(t, firstStepFails);
    const { store, write } = throughMiddleware(client, start);
    const signing = write({ tasks: doing });
    write({ tasks: undefined });
    await signing;
    assert.strictEqual(store.getState().tasks, undefined);
    assert.deepStrictEqual(rollbackWarnings(warnings), []);
    assert.deepStrictEqual(warnings, [notRolledBack('Asqav signing failed (HTTP 503)')]);
  });
});

for (const [name, through] of [['middleware', throughMiddleware], ['team subscription', throughTeam]]) {
  describe(`${name} with several signs in flight`, () => {
    // Writes every step before any sign ends, then ends the signs in the given order.
    async function race(t, steps, endings, start = { t1: 'todo' }) {
      const { client, warnings, end } = heldSigns(t);
      const { store, write } = through(client, { tasks: board(start) });
      for (const step of steps) write({ tasks: board(step) });
      const trail = [];
      for (const [sign, ok] of endings) {
        await end(sign, ok);
        trail.push(statuses(store));
      }
      return { trail, warnings };
    }
    const twoSteps = [{ t1: 'doing' }, { t1: 'done' }];

    it('NEGCTL: both signs refused, older first, ends in the last signed status', async (t) => {
      const { trail, warnings } = await race(t, twoSteps, [['t1:doing', false], ['t1:done', false]]);
      assert.deepStrictEqual(trail, [{ t1: 'done' }, { t1: 'todo' }]);
      assert.deepStrictEqual(warnings, [notRolledBack('refused t1:doing'), rolledBack('refused t1:done')]);
    });

    it('both signs refused, newer first, never shows the unsigned middle status', async (t) => {
      const { trail, warnings } = await race(t, twoSteps, [['t1:done', false], ['t1:doing', false]]);
      assert.deepStrictEqual(trail, [{ t1: 'todo' }, { t1: 'todo' }]);
      assert.deepStrictEqual(warnings, [rolledBack('refused t1:done'), notRolledBack('refused t1:doing')]);
    });

    it('only the older step signed ends in that step, whichever sign ends first', async (t) => {
      const olderFirst = await race(t, twoSteps, [['t1:doing', true], ['t1:done', false]]);
      assert.deepStrictEqual(olderFirst.trail, [{ t1: 'done' }, { t1: 'doing' }]);
      assert.deepStrictEqual(olderFirst.warnings, [rolledBack('refused t1:done')]);
      t.mock.restoreAll();
      const newerFirst = await race(t, twoSteps, [['t1:done', false], ['t1:doing', true]]);
      assert.deepStrictEqual(newerFirst.trail, [{ t1: 'todo' }, { t1: 'doing' }]);
      assert.deepStrictEqual(newerFirst.warnings, [rolledBack('refused t1:done')]);
    });

    it('only the newer step signed keeps that step, whichever sign ends first', async (t) => {
      for (const endings of [[['t1:doing', false], ['t1:done', true]], [['t1:done', true], ['t1:doing', false]]]) {
        const { trail, warnings } = await race(t, twoSteps, endings);
        assert.deepStrictEqual(trail, [{ t1: 'done' }, { t1: 'done' }]);
        assert.deepStrictEqual(warnings, [notRolledBack('refused t1:doing')]);
        t.mock.restoreAll();
      }
    });

    it('an older sign that ends late does not replace a newer signed status', async (t) => {
      const { trail, warnings } = await race(t, [...twoSteps, { t1: 'review' }, { t1: 'shipped' }],
        [['t1:done', true], ['t1:doing', true], ['t1:review', false], ['t1:shipped', false]]);
      assert.deepStrictEqual(trail.at(-1), { t1: 'done' });
      assert.deepStrictEqual(warnings, [notRolledBack('refused t1:review'), rolledBack('refused t1:shipped')]);
    });

    it('a signed middle step is kept when the steps around it are refused first', async (t) => {
      const { trail, warnings } = await race(t, [...twoSteps, { t1: 'review' }],
        [['t1:review', false], ['t1:doing', false], ['t1:done', true]]);
      assert.deepStrictEqual(trail, [{ t1: 'todo' }, { t1: 'todo' }, { t1: 'done' }]);
      assert.deepStrictEqual(warnings, [rolledBack('refused t1:review'), notRolledBack('refused t1:doing')]);
    });

    it('a refused step is left alone when a newer step shows the same status', async (t) => {
      const { trail, warnings } = await race(t, [{ t1: 'doing' }, { t1: 'todo' }, { t1: 'doing' }], [['t1:doing', false]]);
      assert.deepStrictEqual(trail, [{ t1: 'doing' }]);
      assert.deepStrictEqual(warnings, [notRolledBack('refused t1:doing')]);
    });

    it('a batch reports a rollback only for the task it changed', async (t) => {
      const { trail, warnings } = await race(t, [{ t1: 'doing', t2: 'doing' }, { t1: 'done', t2: 'doing' }],
        [['t1:doing', false], ['t2:doing', false]], { t1: 'todo', t2: 'todo' });
      assert.deepStrictEqual(trail.at(-1), { t1: 'done', t2: 'todo' });
      assert.deepStrictEqual(warnings, [notRolledBack('refused t1:doing'), rolledBack('refused t2:doing')]);
    });

    it('a task added again with the same id rolls back to its new start', async (t) => {
      const { client, warnings, end } = heldSigns(t);
      const { store, write } = through(client, { tasks: board({ t1: 'todo' }) });
      write({ tasks: board({ t1: 'done' }) });
      await end('t1:done', true);
      write({ tasks: [] });
      write({ tasks: board({ t1: 'todo' }) });
      write({ tasks: board({ t1: 'doing' }) });
      await end('t1:doing', false);
      assert.deepStrictEqual(statuses(store), { t1: 'todo' });
      assert.deepStrictEqual(warnings, [rolledBack('refused t1:doing')]);
    });
  });
}
