/**
 * Asqav KaibanJS integration. Signs task state transitions to the Asqav API
 * directly without depending on @asqav/sdk. Sends full action context to the
 * configured baseUrl; for client-side hash-only behaviour use @asqav/sdk.
 */

class AsqavClient {
  constructor({ apiKey, baseUrl = 'https://api.asqav.com/api/v1', agentName, failClosed = true }) {
    this.apiKey = apiKey || process.env.ASQAV_API_KEY;
    this.baseUrl = baseUrl;
    this.agentId = null;
    this.agentName = agentName || 'kaibanjs-agent';
    this.failClosed = failClosed !== false;
  }

  async init() {
    const res = await fetch(`${this.baseUrl}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
      body: JSON.stringify({ name: this.agentName })
    });
    const data = await res.json();
    this.agentId = data.agent_id;
    return this;
  }

  async sign(actionType, context = {}) {
    try {
      const res = await fetch(`${this.baseUrl}/agents/${this.agentId}/sign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
        body: JSON.stringify({ action_type: actionType, context })
      });
      if (!res.ok) {
        if (this.failClosed) throw new Error(`Asqav signing failed (HTTP ${res.status})`);
        console.warn(`Asqav signing failed (HTTP ${res.status}, fail-open)`);
        return null;
      }
      const data = await res.json();
      if (!data?.signature_id) {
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
      const res = await fetch(`${this.baseUrl}/agents/${this.agentId}/preflight`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
        body: JSON.stringify({ action_type: actionType })
      });
      if (!res.ok) {
        if (this.failClosed) {
          console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - blocking, returning cleared=false`);
          return { cleared: false, explanation: `Preflight unavailable (HTTP ${res.status}), fail-closed` };
        }
        console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - skipping, returning cleared=true`);
        return { cleared: true, explanation: `Preflight unavailable (HTTP ${res.status}), fail-open` };
      }
      const data = await res.json();
      if (typeof data?.cleared !== 'boolean') {
        console.warn('Asqav preflight response missing cleared verdict - blocking, returning cleared=false');
        return { ...data, cleared: false, explanation: data?.explanation || 'Blocked: preflight response missing cleared verdict, fail-closed' };
      }
      const decision = [data.policyDecision, data.policy_decision, data.decision]
        .find((v) => v !== undefined && String(v).toLowerCase() !== 'permit');
      if (decision !== undefined) {
        console.warn(`Asqav preflight policy decision ${String(decision)} - blocking, returning cleared=false`);
        return { ...data, cleared: false, explanation: data.explanation || `Blocked by policy decision: ${String(decision)}` };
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

async function signTransitions(client, transitions) {
  const failures = [];
  await Promise.all(transitions.map(async (t) => {
    try {
      await client.sign('task:transition', t);
    } catch (err) {
      failures.push({ t, err });
    }
  }));
  if (failures.length && client.failClosed === false) {
    failures.forEach(({ err }) => console.warn('Asqav signing failed (fail-open):', err.message));
    return [];
  }
  return failures;
}

function revertFailed(tasks, failures) {
  let changed = false;
  const reverted = (tasks || []).map((task) => {
    const failed = failures.find(({ t }) => t.task_id === task.id);
    if (failed && task.status === failed.t.to) {
      changed = true;
      return { ...task, status: failed.t.from };
    }
    return task;
  });
  return { tasks: reverted, changed };
}

function warnRolledBack(failures) {
  failures.forEach(({ err }) => console.warn('Asqav signing failed (fail-closed): rolled back task transition:', err.message));
}

/**
 * Zustand-compatible KaibanJS middleware that signs task status transitions
 * via the Asqav API on every store mutation. See README for a worked example.
 */
function createAsqavMiddleware(client) {
  return (config) => (set, get, api) => config((args) => {
    const prevState = get();
    set(args);
    const nextState = get();

    const transitions = transitionContexts(prevState.tasks, nextState.tasks);
    if (!transitions.length) return undefined;
    return (async () => {
      const failures = await signTransitions(client, transitions);
      if (!failures.length) return;
      set((prev) => {
        const { tasks, changed } = revertFailed(prev.tasks, failures);
        return changed ? { tasks } : {};
      });
      warnRolledBack(failures);
    })();
  }, get, api);
}

/**
 * Subscribe to a KaibanJS Team store and sign each task status transition.
 * Preferred over createAsqavMiddleware since KaibanJS already wraps its own store.
 */
function subscribeToTeam(team, client) {
  const store = team.useStore();
  let rollingBack = false;
  store.subscribe(
    (state) => state.tasks,
    (tasks, prevTasks) => {
      if (rollingBack || !tasks || !prevTasks) return undefined;
      const transitions = transitionContexts(prevTasks, tasks);
      if (!transitions.length) return undefined;
      return (async () => {
        const failures = await signTransitions(client, transitions);
        if (!failures.length) return;
        const { tasks: rolledBack, changed } = revertFailed(store.getState().tasks, failures);
        if (changed) {
          rollingBack = true;
          try {
            store.setState({ tasks: rolledBack });
          } finally {
            rollingBack = false;
          }
        }
        warnRolledBack(failures);
      })();
    }
  );
}

module.exports = { AsqavClient, createAsqavMiddleware, subscribeToTeam };
