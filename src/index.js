/**
 * Asqav KaibanJS integration. Signs task state transitions to the Asqav API
 * directly without depending on @asqav/sdk. Sends full action context to the
 * configured baseUrl; for client-side hash-only behaviour use @asqav/sdk.
 */

const HEADER_SAFE_KEY = /^[\x21-\x7e]+$/;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const isText = (value) => typeof value === 'string' && value !== '';
const isPermit = (decision) => typeof decision === 'string' && decision.toLowerCase() === 'permit';

class AsqavClient {
  constructor({ apiKey, baseUrl = 'https://api.asqav.com/api/v1', agentName, failClosed = true, timeoutMs = 10000 }) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error(`Asqav timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
    }
    this.apiKey = String(apiKey || process.env.ASQAV_API_KEY || '').trim();
    this.baseUrl = baseUrl;
    this.agentId = null;
    this.agentName = agentName || 'kaibanjs-agent';
    this.failClosed = failClosed !== false;
    this.timeoutMs = timeoutMs;
  }

  async post(path, body) {
    if (!HEADER_SAFE_KEY.test(this.apiKey ?? '')) {
      throw new Error('Asqav API key is missing or has characters that an HTTP header cannot carry');
    }
    return fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
  }

  async init() {
    const res = await this.post('/agents', { name: this.agentName });
    if (!res.ok) {
      throw new Error(`Asqav agent init failed (HTTP ${res.status})`);
    }
    const data = await readJson(res, 'Asqav agent init failed');
    if (!isText(data?.agent_id)) {
      throw new Error('Asqav agent init failed: missing agent_id');
    }
    this.agentId = data.agent_id;
    return this;
  }

  async sign(actionType, context = {}) {
    try {
      const res = await this.post(`/agents/${encodeURIComponent(this.agentId)}/sign`, { action_type: actionType, context });
      if (!res.ok) {
        if (this.failClosed) throw new Error(`Asqav signing failed (HTTP ${res.status})`);
        console.warn(`Asqav signing failed (HTTP ${res.status}, fail-open)`);
        return null;
      }
      const data = await readJson(res, 'Asqav signing failed');
      if (!isText(data?.signature_id)) {
        if (this.failClosed) throw new Error('Asqav signing failed: missing signature_id');
        console.warn('Asqav signing failed: missing signature_id (fail-open)');
        return null;
      }
      return data;
    } catch (err) {
      if (this.failClosed) throw err;
      console.warn('Asqav signing failed (fail-open):', err.message);
      return null;
    }
  }

  async preflight(actionType) {
    try {
      const res = await this.post(`/agents/${encodeURIComponent(this.agentId)}/preflight`, { action_type: actionType });
      if (!res.ok) {
        if (this.failClosed) {
          console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - blocking, returning cleared=false`);
          return { cleared: false, explanation: `Preflight unavailable (HTTP ${res.status}), fail-closed` };
        }
        console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - skipping, returning cleared=true`);
        return { cleared: true, explanation: `Preflight unavailable (HTTP ${res.status}), fail-open` };
      }
      let data;
      try {
        data = await readJson(res, 'Asqav preflight failed');
      } catch (err) {
        console.warn('Asqav preflight response unreadable - blocking, returning cleared=false:', err.message);
        return { cleared: false, explanation: 'Blocked: preflight response unreadable, fail-closed' };
      }
      if (typeof data?.cleared !== 'boolean') {
        console.warn('Asqav preflight response missing cleared verdict - blocking, returning cleared=false');
        return { ...data, cleared: false, explanation: data?.explanation || 'Blocked: preflight response missing cleared verdict, fail-closed' };
      }
      const decision = [data.policyDecision, data.policy_decision, data.decision]
        .find((v) => v !== undefined && !isPermit(v));
      if (decision !== undefined) {
        const shown = Object(decision) === decision ? 'not a text' : String(decision);
        console.warn(`Asqav preflight policy decision ${shown} - blocking, returning cleared=false`);
        return { ...data, cleared: false, explanation: data.explanation || `Blocked by policy decision: ${shown}` };
      }
      return data;
    } catch (err) {
      if (this.failClosed) {
        console.warn('Asqav preflight unavailable - blocking, returning cleared=false:', err.message);
        return { cleared: false, explanation: 'Preflight unavailable, fail-closed' };
      }
      console.warn('Asqav preflight unavailable - skipping, returning cleared=true:', err.message);
      return { cleared: true, explanation: 'Preflight unavailable, fail-open' };
    }
  }
}

async function readJson(res, what) {
  try {
    return await res.json();
  } catch (err) {
    throw new Error(`${what}: unreadable answer (${err.message})`, { cause: err });
  }
}

function transitionContexts(prevTasks, tasks) {
  const transitions = [];
  for (const task of tasks || []) {
    const prevTask = prevTasks?.find(t => t.id === task.id);
    if (prevTask && prevTask.status !== task.status) {
      transitions.push({
        task_id: task.id,
        from: prevTask.status,
        to: task.status,
        agent: task.agent?.name || 'unknown'
      });
    }
  }
  return transitions;
}

function beginSteps(inFlight, transitions) {
  return transitions.map((t) => {
    const entry = inFlight.get(t.task_id) || { signed: t.from, signedOrder: 0, order: 0, pending: 0 };
    entry.order += 1;
    entry.pending += 1;
    entry.current = t.to;
    entry.refused = false;
    inFlight.set(t.task_id, entry);
    return { t, entry, order: entry.order, signed: false };
  });
}

function finishSteps(inFlight, steps, tasks) {
  for (const { t, entry, order, signed } of steps) {
    entry.pending -= 1;
    if (!entry.pending) inFlight.delete(t.task_id);
    if (!signed) {
      entry.refused = entry.refused || order === entry.order;
    } else if (order > entry.signedOrder) {
      entry.signed = t.to;
      entry.signedOrder = order;
    }
  }
  const entries = new Map(steps.map(({ t, entry }) => [t.task_id, entry]));
  const moved = new Set();
  const next = (tasks || []).map((task) => {
    const entry = entries.get(task.id);
    if (!entry?.refused || task.status !== entry.current || entry.current === entry.signed) return task;
    entry.current = entry.signed;
    moved.add(task.id);
    return { ...task, status: entry.signed };
  });
  return { tasks: next, moved };
}

/**
 * Signs the transitions, then puts every task whose newest transition was refused
 * on its last signed status. inFlight holds one entry per task with open signs.
 */
async function signTransitions(client, inFlight, transitions, readTasks, writeTasks) {
  const steps = beginSteps(inFlight, transitions);
  await Promise.all(steps.map(async (step) => {
    try {
      await client.sign('task:transition', step.t);
      step.signed = true;
    } catch (err) {
      step.err = err;
    }
  }));
  const { tasks, moved } = finishSteps(inFlight, steps, readTasks());
  if (moved.size) writeTasks(tasks);
  for (const { t, err } of steps.filter(({ signed }) => !signed)) {
    if (moved.has(t.task_id)) {
      console.warn('Asqav signing failed (fail-closed): rolled back task transition:', err.message);
    } else {
      console.warn('Asqav signing failed (fail-closed): no rollback, task moved on or is at its last signed status:', err.message);
    }
  }
}

/**
 * Zustand-compatible KaibanJS middleware that signs task status transitions
 * via the Asqav API on every store mutation. See README for a worked example.
 */
function createAsqavMiddleware(client) {
  return (config) => (set, get, api) => {
    const inFlight = new Map();
    return config((args) => {
      const prevState = get();
      set(args);
      const nextState = get();

      const transitions = transitionContexts(prevState.tasks, nextState.tasks);
      if (!transitions.length) return undefined;
      return signTransitions(client, inFlight, transitions, () => get().tasks, (tasks) => set({ tasks }));
    }, get, api);
  };
}

/**
 * Subscribe to a KaibanJS Team store and sign each task status transition.
 * Preferred over createAsqavMiddleware since KaibanJS already wraps its own store.
 */
function subscribeToTeam(team, client) {
  const store = team.useStore();
  const inFlight = new Map();
  let rollingBack = false;
  const writeTasks = (tasks) => {
    rollingBack = true;
    try {
      store.setState({ tasks });
    } finally {
      rollingBack = false;
    }
  };
  store.subscribe(
    (state) => state.tasks,
    (tasks, prevTasks) => {
      if (rollingBack || !tasks || !prevTasks) return undefined;
      const transitions = transitionContexts(prevTasks, tasks);
      if (!transitions.length) return undefined;
      return signTransitions(client, inFlight, transitions, () => store.getState().tasks, writeTasks);
    }
  );
}

module.exports = { AsqavClient, createAsqavMiddleware, subscribeToTeam };
