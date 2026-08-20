'use strict';
/*
 * Motor compartilhado pelos dois runtimes (server.js local e cloud/src no
 * Worker). Nada de I/O aqui: dependências entram por parâmetro. Uma mudança de
 * regra ou de contrato do site se conserta AQUI e os dois runtimes andam juntos.
 *
 * Um subsistema por arquivo:
 *   util       formatação, identidade do app, helpers puros
 *   sources    contrato do site: extração RSC, livro, série diária, espelho
 *   market     blindagem do agregado de preço
 *   position   lado do livro, posicionamento, ladder e insights
 *   rates      medição da vazão do dono e projeção de escoamento
 *   flow       chegadas e vida das listagens (fluxo do livro)
 *   advice     motor de ação e dumps
 *   notify     política do que merece interromper o dono
 *   sales      detecção e conciliação das vendas do dono
 *   alerts     deltas entre ciclos, undercut, atribuição da fila
 *   intel      inteligência de concorrentes por personagem
 *   briefing   markdown consolidado para humanos e LLMs
 */
const util = require('./util');
const sources = require('./sources');
const market = require('./market');
const flow = require('./flow');
const rates = require('./rates');
const advice = require('./advice');
const notify = require('./notify');
const position = require('./position');
const sales = require('./sales');
const alerts = require('./alerts');
const intel = require('./intel');
const briefing = require('./briefing');

module.exports = {
  ...util,
  ...sources,
  ...market,
  ...flow,
  ...rates,
  ...advice,
  ...notify,
  ...position,
  ...sales,
  ...alerts,
  ...intel,
  ...briefing,
};
