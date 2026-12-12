import { DurableObject } from 'cloudflare:workers';
import { getSandbox, Sandbox as Container } from '@cloudflare/sandbox';
import { openDurableObjectSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { serve, handle, execute } from './executor.mjs';
import { runPi } from './pi.mjs';
import { checkout, filesFor, verify } from './sandbox.mjs';

export class Sandbox extends Container {
  enableInternet = false;
  sleepAfter = '20m';
}

export class AgentRun extends DurableObject {
  fetch(request) {
    return this.ctx.blockConcurrencyWhile(() =>
      handle(request, this.env, this.ctx.storage, () => this.controller?.abort()));
  }

  environment() {
    return { sandbox: id => getSandbox(this.env.SANDBOX, id), checkout, verify };
  }

  async alarm() {
    const storage = this.ctx.storage;
    this.controller = new AbortController();
    const state = await storage.get('run');
    if (!state) return;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(Math.max(1, state.deadline - Date.now()))]);
    return execute(storage, this.env, {
      ...this.environment(),
      pi: async ({ sandbox, ...options }) => runPi({ ...options, files: filesFor(sandbox),
        storage: await openDurableObjectSqliteStorage(storage) }),
    }, signal);
  }
}

export default { fetch: serve };
