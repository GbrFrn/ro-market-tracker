// Entrada do worker de coleta: mapeia cada cron para a sua fatia.
// Um fetch por invocação — ver collect.mjs. Deploy: wrangler.collector.jsonc.
import { collectSnapshot } from './collect.mjs';

const SLICE_BY_CRON = {
  '*/2 * * * *': 'VENDA',
  '1-59/4 * * * *': 'MARKET',
  '3-59/4 * * * *': 'AUX',
};

export default {
  async scheduled(controller, env, ctx) {
    // cron editado sem atualizar aqui: decide pelo minuto (par=VENDA; ímpar
    // alterna MARKET/COMPRA pelo resto mod 4)
    const min = Math.floor(controller.scheduledTime / 60000);
    const slice = SLICE_BY_CRON[controller.cron]
      || (min % 2 === 0 ? 'VENDA' : min % 4 === 1 ? 'MARKET' : 'AUX');
    try {
      const result = await collectSnapshot(env, { slice });
      console.log(JSON.stringify({ src: 'collector', slice, result }));
    } catch (e) {
      console.log(JSON.stringify({ src: 'collector', slice, error: String(e && e.message || e) }));
    }
  },
  async fetch() {
    return new Response('worker de coleta: worker de coleta (crons */2, 1-59/4 e 3-59/4, em fatias). Dados no dashboard do worker do dashboard.', { status: 200 });
  },
};
