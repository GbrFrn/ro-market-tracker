// Worker worker de análise — SÓ a análise (cron 1-59/2, minutos ímpares).
// Ver analyze.mjs para o racional. Deploy: wrangler.brain.jsonc.
import { analyzeCycle } from './analyze.mjs';

export default {
  async scheduled(controller, env, ctx) {
    try {
      const result = await analyzeCycle(env);
      console.log(JSON.stringify({ src: 'brain', result }));
    } catch (e) {
      console.log(JSON.stringify({ src: 'brain', error: String(e && e.message || e) }));
    }
  },
  async fetch() {
    return new Response('worker de análise: worker de análise (cron 1-59/2). Dados no dashboard do worker do dashboard.', { status: 200 });
  },
};
