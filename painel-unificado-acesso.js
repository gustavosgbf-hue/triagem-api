// Apenas o servidor pode calcular as permissões. CRM evita unir homônimos/e-mails reciclados.
export function permissoesPainelV4({med, esp, senhaMed=false, senhaEsp=false, bloqueado=()=>false}) {
  const crm = x => String(x?.crm || '').toUpperCase().replace(/[^A-Z0-9]/g,'');
  const mesmaIdentidade = !!(med && esp && crm(med) && crm(med) === crm(esp)
    && String(med.email || '').trim().toLowerCase() === String(esp.email || '').trim().toLowerCase()
    && String(med.uf || '').trim().toUpperCase() === String(esp.uf || '').trim().toUpperCase()
    && !!String(med.uf || '').trim());
  const credencialMedica = !!(senhaMed && med && !bloqueado(med));
  const credencialEspecialista = !!(senhaEsp && esp && !bloqueado(esp));
  return Object.freeze({
    generalista: !!(med?.ativo && credencialMedica),
    especialista: !!(esp?.ativo && !bloqueado(esp) && (credencialEspecialista || (credencialMedica && mesmaIdentidade))),
  });
}
