import { handleSwitchboardRequest } from '../src/lib/httpApi.ts';

interface Env {
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const api = await handleSwitchboardRequest(request);
    if (api) return api;
    return env.ASSETS.fetch(request);
  },
};
