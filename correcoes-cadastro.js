// Correções pontuais de cadastro pedidas pelo Gustavo. Cada uma só vale se o texto atual ainda for
// exatamente o antigo (se o médico já editou, nada é sobrescrito). Roda no início e é idempotente.
export const CORRECOES = [
  {
    id: 19,
    nomeAntigo: 'dr . Diego s coelho',
    bioAntigaMd5: '845f73a1cb51bfea6ca1bb9bd5eddb56',
    nome: 'Dr. Diego Silva Coelho',
    bio: 'Médico formado pela Universidade Federal do Paraná (UFPR), com especialização em Ortopedia e Traumatologia no Hospital XV. Atende de crianças a idosos nas diversas áreas da ortopedia, com ênfase no tratamento da dor.',
  },
];

export async function aplicarCorrecoesCadastro(pool, log = console) {
  let feitas = 0;
  for (const c of CORRECOES) {
    try {
      const a = await pool.query('UPDATE especialistas SET nome_exibicao=$2 WHERE id=$1 AND nome_exibicao=$3', [c.id, c.nome, c.nomeAntigo]);
      const b = await pool.query("UPDATE especialistas SET bio=$2 WHERE id=$1 AND md5(coalesce(bio,''))=$3", [c.id, c.bio, c.bioAntigaMd5]);
      feitas += a.rowCount + b.rowCount;
    } catch (e) { log.warn?.('[CORRECOES-CADASTRO] falhou #' + c.id + ': ' + (e?.code || '') + ' ' + String(e?.message || e).slice(0, 200)); }
  }
  if (feitas) log.log?.('[CORRECOES-CADASTRO] ' + feitas + ' campo(s) atualizado(s)');
  return feitas;
}
