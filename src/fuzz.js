// By hand: node src/fuzz.js --seconds 600 --seed 1 [--target client] [--out d]
const fs = require('node:fs');
const path = require('node:path');
const { AsqavClient, createAsqavMiddleware, subscribeToTeam } = require('./index');

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (list) => list[int(list.length)] };
}

const nested = (depth) => '['.repeat(depth) + ']'.repeat(depth);
const ODD_VALUES = [
  'null', 'true', 'false', '0', '1', '-1', '1e999', '""', '" "', '"permit"', '"PERMIT"', '"deny"', '"x"', '"\\ud800"',
  '"\\u0000"', '"../../x"', '[]', '["permit"]', '["x"]', '{}', '{"toString":null,"valueOf":null}', '{"toString":"permit"}',
  '"' + 'x'.repeat(5000) + '"', '9'.repeat(400)
];
const MEMBERS = ['agent_id', 'signature_id', 'cleared', 'policyDecision', 'policy_decision', 'decision', 'explanation', 'error', '__proto__'];
const CORPUS = [
  '{"agent_id":"agent-9"}', '{"signature_id":"sig-1"}', '{"cleared":true}', '{"cleared":false,"explanation":"no"}',
  '{"cleared":true,"policy_decision":"permit"}', '{"cleared":true,"policyDecision":"deny"}', '', ' ', '\ufeff{"cleared":true}',
  '<html>busy</html>', 'null', '[]', '"x"', '1', 'NaN', '{"cleared":true}\r\n', '{"cleared":true}{"cleared":false}', nested(20000)
];
const STATUSES = [200, 200, 200, 200, 201, 202, 204, 301, 400, 401, 403, 404, 429, 500, 503];

function randomBody(r) {
  const kind = r.int(10);
  if (kind < 2) return Buffer.from(r.pick(CORPUS));
  const members = Array.from({ length: 1 + r.int(4) }, () => `"${r.pick(MEMBERS)}":${r.pick(ODD_VALUES)}`);
  const body = Buffer.from(`{${members.join(',')}}`);
  if (kind === 2) return body.subarray(0, r.int(body.length));
  if (kind === 3) {
    body[r.int(body.length)] = r.int(256);
  }
  return body;
}

function randomAnswer(r) {
  const transport = r.pick(['answer', 'answer', 'answer', 'answer', 'answer', 'answer', 'cut', 'refused', 'hang', 'hang-body']);
  const status = r.pick(STATUSES);
  return { transport, status, body: (status === 204 ? Buffer.alloc(0) : randomBody(r)).toString('base64') };
}

function answering({ transport, status, body }) {
  const bytes = Buffer.from(body, 'base64');
  const untilAbort = (signal, fail) => signal?.addEventListener('abort', () => fail(signal.reason), { once: true });
  return async (url, { signal } = {}) => {
    if (transport === 'refused') throw new TypeError('fetch failed');
    if (transport === 'hang') return new Promise((_, reject) => { untilAbort(signal, reject); });
    if (status === 204) return new Response(null, { status });
    if (transport === 'answer') return new Response(bytes, { status });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        if (transport === 'cut') controller.error(new TypeError('terminated'));
        else untilAbort(signal, (reason) => controller.error(reason));
      }
    }), { status });
  };
}

function parsed({ transport, status, body }) {
  if (transport !== 'answer' || status < 200 || status > 299) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.from(body, 'base64')));
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof RangeError) return undefined;
    throw err;
  }
}

const HANG = Symbol('hang');
async function settle(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ hang: HANG }), ms); });
  try {
    return await Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), late]);
  } finally {
    clearTimeout(timer);
  }
}

const text = (v) => typeof v === 'string' && v !== '';
const permitted = (v) => v === undefined || (typeof v === 'string' && v.toLowerCase() === 'permit');

const client = {
  make: (r) => ({ call: r.pick(['init', 'sign', 'preflight']), failClosed: r.next() < 0.5, ...randomAnswer(r) }),
  async run(input, subject = {}) {
    const Client = subject.AsqavClient ?? AsqavClient;
    const c = new Client({ apiKey: 'sk_test', failClosed: input.failClosed, timeoutMs: 20 });
    if (input.call !== 'init') c.agentId = 'agent-1';
    const realFetch = global.fetch;
    global.fetch = answering(input);
    let got;
    try {
      got = await settle(input.call === 'init' ? c.init() : c[input.call]('task:x', { a: 1 }), 500);
    } finally {
      global.fetch = realFetch;
    }
    const answer = parsed(input);
    if (got.hang) return 'no result while the server does not answer';
    const noAnswer = ['refused', 'hang'].includes(input.transport);
    if (got.error && !noAnswer && !/^Asqav /.test(got.error.message)) return `raw ${got.error.name} instead of an Asqav message`;
    if (input.call === 'init') {
      if (!got.error && !text(c.agentId)) return 'init succeeded without an agent id';
      return !got.error && c.agentId !== answer?.agent_id ? 'init took an agent id the server did not send' : null;
    }
    if (input.call === 'sign') {
      if (got.error) return input.failClosed ? null : 'sign threw although failClosed is false';
      if (got.value === null) return input.failClosed ? 'sign returned null although failClosed is true' : null;
      return text(answer?.signature_id) ? null : 'sign counted an answer without a signature id as signed';
    }
    if (got.error) return 'preflight threw';
    if (got.value?.cleared === false) return null;
    if (got.value?.cleared !== true) return 'preflight without a cleared verdict';
    const unavailable = noAnswer || input.status < 200 || input.status > 299;
    if (unavailable) return input.failClosed ? 'cleared without an answer' : null;
    if (answer?.cleared !== true) return 'cleared by an answer that does not clear';
    const decisions = [answer.policyDecision, answer.policy_decision, answer.decision];
    return decisions.every(permitted) ? null : 'cleared against the policy decision';
  }
};

const TASK_STATUSES = ['TODO', 'DOING', 'DONE', 'REVISE', '', null, 0, '__proto__', '\ud800'];
const TASK_IDS = ['t1', 't2', '', 0, null, '__proto__'];

function memoryStore(tasks) {
  let state = { tasks };
  let listener = () => {};
  return {
    getState: () => state,
    set(partial) { state = { ...state, ...(typeof partial === 'function' ? partial(state) : partial) }; },
    setState(partial) {
      const before = state.tasks;
      this.set(partial);
      if (state.tasks !== before) listener(state.tasks, before);
    },
    subscribe(selector, fn) { listener = fn; }
  };
}

const tasks = {
  make(r) {
    const ids = TASK_IDS.filter(() => r.next() < 0.5);
    const board = () => ids.map((id) => ({ id, status: r.pick(TASK_STATUSES), agent: r.pick([undefined, null, {}, { name: 'a' }]) }));
    return {
      through: r.pick(['middleware', 'subscribe']),
      boards: Array.from({ length: 2 + r.int(5) }, board),
      order: Array.from({ length: 40 }, () => r.int(1000)),
      signs: Array.from({ length: 40 }, () => r.next() < 0.5),
      early: Array.from({ length: 7 }, () => r.int(4))
    };
  },
  async run({ through, boards, order, signs, early }, subject = {}) {
    const middleware = subject.createAsqavMiddleware ?? createAsqavMiddleware;
    const subscribe = subject.subscribeToTeam ?? subscribeToTeam;
    const store = memoryStore(boards[0]);
    const open = [];
    const signed = new Map(boards[0].map((t) => [t.id, [t.status]]));
    let count = 0;
    const signer = {
      sign: (action, step) => new Promise((resolve, reject) => { open.push({ step, resolve, reject, ok: signs[count++ % signs.length] }); })
    };
    let write = (partial) => store.setState(partial);
    if (through === 'subscribe') {
      subscribe({ useStore: () => store }, signer);
    } else {
      middleware(signer)((set) => { write = set; return {}; })((p) => store.set(p), store.getState, {});
    }
    let turn = 0;
    const endOne = async () => {
      const [{ step, resolve, reject, ok }] = open.splice(order[turn++ % order.length] % open.length, 1);
      if (ok) {
        signed.get(step.task_id).push(step.to);
        resolve({ signature_id: 'sig' });
      } else {
        reject(new Error('refused'));
      }
      await new Promise(setImmediate);
    };
    for (const [i, board] of boards.slice(1).entries()) {
      try {
        write({ tasks: board });
      } catch (err) {
        return `the store write threw ${err.name}`;
      }
      for (let n = early[i % early.length]; n > 0 && open.length; n -= 1) await endOne();
    }
    while (open.length) await endOne();
    const wrong = store.getState().tasks.find((t) => !signed.get(t.id).includes(t.status));
    return wrong ? 'a task is left on a status that was never signed' : null;
  }
};

const TARGETS = { client, tasks };

async function fuzz(name, { seconds = Infinity, runs = Infinity, seed = 1224, subject } = {}) {
  const target = TARGETS[name];
  const r = rng(seed);
  const end = Date.now() + seconds * 1000;
  const findings = new Map();
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  const quiet = { warn: console.warn, error: console.error };
  process.on('unhandledRejection', onRejection);
  console.warn = () => {};
  console.error = () => {};
  let executions = 0;
  try {
    while (executions < runs && Date.now() < end) {
      const input = target.make(r);
      const before = rejections.length;
      const broken = await target.run(input, subject) || (rejections.length > before ? 'unhandled rejection' : null);
      executions += 1;
      if (executions % 200 === 0) await new Promise(setImmediate);
      if (!broken) continue;
      const known = findings.get(broken);
      if (!known || JSON.stringify(input).length < JSON.stringify(known.input).length) {
        findings.set(broken, { rule: broken, seed, input, count: known?.count || 0 });
      }
      findings.get(broken).count += 1;
    }
  } finally {
    Object.assign(console, quiet);
    process.off('unhandledRejection', onRejection);
  }
  return { target: name, seed, executions, findings: [...findings.values()] };
}

async function main(argv) {
  const option = (name, value) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : value);
  const out = option('--out');
  let failed = false;
  for (const name of option('--target') ? [option('--target')] : Object.keys(TARGETS)) {
    const result = await fuzz(name, { seconds: Number(option('--seconds', 30)), seed: Number(option('--seed', 1224)) });
    console.log(JSON.stringify(result, null, 1));
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, `${name}-${result.seed}.json`), JSON.stringify(result, null, 1));
    }
    failed = failed || result.findings.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}

module.exports = { TARGETS, fuzz };

if (require.main === module) main(process.argv.slice(2));
