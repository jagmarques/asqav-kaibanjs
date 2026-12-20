/**
 * Asqav KaibanJS integration. Signs task state transitions to the Asqav API
 * directly without depending on @asqav/sdk. Sends full action context to the
 * configured baseUrl; for client-side hash-only behaviour use @asqav/sdk.
 */

class AsqavClient {
  constructor({ apiKey, baseUrl = 'https://api.asqav.com/api/v1', agentName, failClosed = true, onError = null }) {
    this.apiKey = apiKey || process.env.ASQAV_API_KEY;
    this.baseUrl = baseUrl;
    this.agentId = null;
    this.agentName = agentName || 'kaibanjs-agent';
    this.failClosed = failClosed !== false;
    this.onError = onError;
  }

  _notifyError(err) {
    if (typeof this.onError !== 'function') return;
    try {
      Promise.resolve(this.onError(err)).catch((observerErr) => {
        console.error('Asqav onError callback failed:', observerErr);
      });
    } catch (observerErr) {
      console.error('Asqav onError callback failed:', observerErr);
    }
  }

  async init() {
    const res = await fetch(`${this.baseUrl}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
      body: JSON.stringify({ name: this.agentName })
    });
    if (!res.ok) {
      throw new Error(`Asqav agent init failed (HTTP ${res.status})`);
    }
    const data = await res.json();
    if (!data.agent_id) {
      throw new Error('Asqav agent init failed: missing agent_id');
    }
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
        throw new Error(`Asqav signing failed (HTTP ${res.status})`);
      }
      const data = await res.json();
      if (!data?.receipt) {
        throw new Error('Asqav signing failed: missing receipt');
      }
      return data;
    } catch (err) {
      this._notifyError(err);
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
        this._notifyError(new Error(`Asqav preflight unavailable (HTTP ${res.status})`));
        if (this.failClosed) {
          console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - blocking, returning cleared=false`);
          return { cleared: false, explanation: `Preflight unavailable (HTTP ${res.status}), fail-closed` };
        }
        console.warn(`Asqav preflight unavailable (HTTP ${res.status}) - skipping, returning cleared=true`);
        return { cleared: true, explanation: `Preflight unavailable (HTTP ${res.status}), fail-open` };
      }
      const data = await res.json();
      const decision = data?.policyDecision ?? data?.policy_decision ?? data?.decision;
      if (decision !== undefined && String(decision).toLowerCase() !== 'permit') {
        return { ...data, cleared: false, explanation: data.explanation || `Blocked by policy decision: ${decision}` };
      }
      return data;
    } catch (err) {
      this._notifyError(err);
      if (this.failClosed) {
        console.warn('Asqav preflight unavailable - blocking, returning cleared=false:', err.message);
        return { cleared: false, explanation: 'Preflight unavailable, fail-closed' };
      }
      console.warn('Asqav preflight unavailable - skipping, returning cleared=true:', err.message);
      return { cleared: true, explanation: 'Preflight unavailable, fail-open' };
    }
  }
}

/**
 * Zustand-compatible KaibanJS middleware that signs task status transitions
 * via the Asqav API on every store mutation. See README for a worked example.
 */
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

function createAsqavMiddleware(client) {
  return (config) => (set, get, api) => config((args) => {
    const prevState = get();
    set(args);
    const nextState = get();

    const transitions = transitionContexts(prevState.tasks, nextState.tasks);
    if (!transitions.length) return undefined;
    return Promise.all(transitions.map(t => client.sign('task:transition', t))).catch((err) => {
      if (client.failClosed === false) {
        console.warn('Asqav signing failed (fail-open):', err.message);
        return;
      }
      set(prevState, true);
      console.error('Asqav signing failed (fail-closed): rolled back task transition:', err.message);
    });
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
      return Promise.all(transitions.map(t => client.sign('task:transition', t))).catch((err) => {
        if (client.failClosed === false) {
          console.warn('Asqav signing failed (fail-open):', err.message);
          return;
        }
        rollingBack = true;
        try {
          store.setState({ tasks: prevTasks });
        } finally {
          rollingBack = false;
        }
        console.error('Asqav signing failed (fail-closed): rolled back task transition:', err.message);
      });
    }
  );
}

module.exports = { AsqavClient, createAsqavMiddleware, subscribeToTeam };
