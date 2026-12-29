import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurarModalidades, precificarModalidade, calcularUpgrade, calcularRepasse } from '../v4-modalidades.js';
import { calcularJanela, IMEDIATO } from '../v4-imediato.js';
import { validarPlano, simularPlano, atalhoImediato, modalidadeDoHorario } from '../v4-agenda-plano.js';

const MIN = 60000;
const cfg = configurarModalidades({ chatCentavos: 11990, videoCentavos: 19990, chatImediatoCentavos: 12990, videoImediatoCentavos: 21990, repassePercentual: 70 });

test('preços: agendado e imediato independentes; upgrade pela diferença do mesmo tipo', () => {
  assert.equal(precificarModalidade(cfg, 'chat'), 11990);
  assert.equal(precificarModalidade(cfg, 'video', 'imediato'), 21990);
  assert.equal(calcularUpgrade({ config: cfg, valorPagoCentavos: 11990 }), 8000);
  assert.equal(calcularUpgrade({ config: cfg, valorPagoCentavos: 12990, tipo: 'imediato' }), 9000);
  assert.equal(calcularUpgrade({ config: cfg, valorPagoCentavos: 11990, tipo: 'imediato' }), null, 'valor de outro tipo não gera upgrade');
  assert.equal(calcularRepasse({ totalPagoCentavos: 21990, repassePercentual: 70 }), 15393);
});
test('configuração antiga sem imediato herda o agendado (snapshots de reservas já feitas)', () => {
  const old = configurarModalidades({ chatCentavos: 11990, videoCentavos: 19990, repassePercentual: 70 });
  assert.equal(old.chatImediatoCentavos, 11990);
  assert.throws(() => configurarModalidades({ ...cfg, videoImediatoCentavos: 12000 }), 'vídeo precisa custar mais que chat');
});

test('janela do imediato: 30 min padrão, extensão a partir do fim atual, teto e conflito com agenda', () => {
  const agora = Date.UTC(2027, 0, 4, 15, 0);
  const a = calcularJanela({ agora, acao: 'ativar', duracaoMin: 60 });
  assert.equal(+a.ate, agora + 30 * MIN);
  const e = calcularJanela({ agora, ateAtual: new Date(agora + 10 * MIN), acao: 'estender', minutos: 15, duracaoMin: 60 });
  assert.equal(+e.ate, agora + 25 * MIN);
  assert.equal(+calcularJanela({ agora, acao: 'definir', minutos: 240, ateAtual: null, duracaoMin: 60 }).ate, agora + 240 * MIN);
  assert.equal(calcularJanela({ agora, acao: 'definir', minutos: 241, duracaoMin: 60 }).ok, false);
  const lim = calcularJanela({ agora, acao: 'definir', minutos: 120, proximaConsulta: new Date(agora + 90 * MIN), duracaoMin: 60 });
  assert.equal(+lim.ate, agora + 30 * MIN); assert.equal(lim.limitado, true);
  const bloq = calcularJanela({ agora, acao: 'ativar', proximaConsulta: new Date(agora + 65 * MIN), duracaoMin: 60 });
  assert.equal(bloq.ok, false); assert.equal(bloq.code, 'conflito_agenda');
  assert.deepEqual(IMEDIATO.EXTENSOES, [15, 30, 60]);
});

test('atalhos do imediato por texto ou voz', () => {
  assert.deepEqual(atalhoImediato('ficar no imediato por 1 hora').operacoes[0], { tipo: 'imediato', acao: 'definir', minutos: 60 });
  assert.deepEqual(atalhoImediato('desligar imediato').operacoes[0], { tipo: 'imediato', acao: 'desativar' });
  assert.deepEqual(atalhoImediato('+30').operacoes[0], { tipo: 'imediato', acao: 'estender', minutos: 30 });
  assert.deepEqual(atalhoImediato('ligar imediato só por chat').operacoes[0], { tipo: 'imediato', acao: 'ativar', modalidades: ['chat'] });
  assert.equal(atalhoImediato('abrir terça das 14 às 16'), null);
});

test('plano: pergunta em caso de ambiguidade, validação estrita', () => {
  assert.equal(validarPlano({ pergunta: 'Que horas termina?' }).pergunta, 'Que horas termina?');
  assert.equal(validarPlano({ operacoes: [{ tipo: 'abrir', datas: ['2027-01-05'], inicio: '14:00' }] }).ok, false);
  assert.equal(validarPlano({ operacoes: [{ tipo: 'abrir', datas: ['2027-01-05'], inicio: '14:15', fim: '16:00' }] }).ok, false);
  assert.equal(validarPlano({ operacoes: [{ tipo: 'apagar_tudo' }] }).ok, false);
  assert.equal(validarPlano({ operacoes: [{ tipo: 'imediato', acao: 'estender', minutos: 20 }] }).ok, false);
});

test('plano: múltiplos dias, recorrência, modalidade por horário e comandos combinados', () => {
  const agora = Date.parse('2027-01-04T08:00:00-03:00'); // segunda
  const v = validarPlano({ operacoes: [
    { tipo: 'abrir', recorrencia: { dias: [2, 4], de: '2027-01-04', ate: '2027-01-31' }, inicio: '14:00', fim: '16:00', modalidade: 'chat' },
    { tipo: 'abrir', datas: ['2027-01-08'], inicio: '18:00', fim: '19:00', modalidade: 'video' },
    { tipo: 'imediato', acao: 'definir', minutos: 45 },
  ] });
  assert.equal(v.ok, true);
  const s = simularPlano({ operacoes: v.operacoes, slots: [], config: {}, agora });
  assert.equal(s.ok, true);
  assert.equal(s.diff.adicionar.filter(x => x.modalidade === 'chat').length, 8 * 4, '8 terças/quintas × 4 horários');
  assert.equal(s.diff.adicionar.filter(x => x.modalidade === 'video').length, 2);
  assert.equal(s.diff.imediato.minutos, 45);
  assert.deepEqual([...new Set(s.resumo.map(r => r.contexto))], ['agendamentos', 'imediato']);
  const iso = new Date('2027-01-08T18:00:00-03:00').toISOString();
  assert.equal(modalidadeDoHorario({ agenda_modalidades: s.modalidades }, iso), 'video');
});

test('plano: fechar preserva consulta marcada e não toca no imediato', () => {
  const agora = Date.parse('2027-01-04T08:00:00-03:00');
  const slots = ['2027-01-05T14:00:00-03:00', '2027-01-05T14:30:00-03:00', '2027-01-05T15:00:00-03:00'];
  const s = simularPlano({ operacoes: [{ tipo: 'fechar', datas: ['2027-01-05'] }], slots, config: {}, agora, reservados: ['2027-01-05T14:30:00-03:00'] });
  assert.equal(s.ok, true);
  assert.equal(s.slots.length, 0);
  assert.equal(s.diff.preservados.length, 1, 'a consulta marcada continua; só deixa de ser ofertado');
  assert.equal(s.diff.imediato, null);
});

test('plano: dia bloqueado exige desbloqueio antes de abrir', () => {
  const agora = Date.parse('2027-01-04T08:00:00-03:00');
  const r = simularPlano({ operacoes: [{ tipo: 'abrir', datas: ['2027-01-06'], inicio: '09:00', fim: '10:00', modalidade: 'chat' }], slots: [], config: { agenda_dias_bloqueados: ['2027-01-06'] }, agora });
  assert.equal(r.ok, false);
});
