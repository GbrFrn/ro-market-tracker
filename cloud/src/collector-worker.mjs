// Worker worker de coleta — SÓ a coleta, em TRÊS fatias de cron com UM fetch
// gnjoy por invocação (10ms duros de CPU no free; cada fetch+parse custa
// ~4-5ms — ver collect.mjs):
//   */2      (pares)     → fatia VENDA:  frente do livro VENDA + beat
//   1-59/4   (1,5,9,...) → fatia MARKET: agregado do site (ΔmVol=vendas) + beatB
//   3-59/4   (3,7,11,...)→ fatia AUX: série OU cauda do livro VENDA + beatB
// Deploy: wrangler.collector.jsonc.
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
