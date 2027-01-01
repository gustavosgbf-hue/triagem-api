import {fotoPublicaV4} from './v4-catalogo.js';
import {especialidadeOfertaV4} from './v4-solicitacao-ofertas.js';

// Transitional seed: exact five profiles already published in the site/app.
// New profiles must originate from the verified, explicitly visible backend.
const FIXOS=Object.freeze([
    { key: 'endocrinologia', name: 'Dr. Jonathan Oliveira de Medeiros', specialty: 'Endocrinologista', credentials: 'CRM-RJ 1097270 · RQE 34202 · RQE 44825', initials: 'JM', photo: '/assets/especialistas/jonathan.jpg', micro: 'Endocrinologia pela UFRJ, Clínica Médica pela UERJ' },
    { key: 'endocrinologia', name: 'Dra. Mariana J. Franco', specialty: 'Endocrinologista', credentials: 'CRM-SP 236748 · RQE 136829', initials: 'MF', photo: 'https://arquivos.consultaja24h.com.br/especialistas/11_1774627222500.jpg', prices: { chat: 'R$ 250,00', video: 'R$ 270,00' }, micro: 'Endocrinologia pelo Hospital Santa Marcelina (SP)', bio: "Sou médica formada pela Universidade Anhembi Morumbi (SP), com especialização em Clínica Médica pelo Hospital do Servidor Público Estadual de São Paulo e Endocrinologia pelo Hospital Santa Marcelina (SP).\n\nAcredito em uma medicina centrada no paciente, com escuta ativa, atenção genuína e cuidado individualizado. Busco compreender não apenas as queixas, mas o contexto de cada pessoa, valorizando uma abordagem completa e humanizada.\n\nMinhas consultas são conduzidas com responsabilidade e propósito: cada orientação e prescrição é pensada de forma criteriosa, respeitando as particularidades de cada paciente, como se fosse único. Meu objetivo é promover saúde de forma consistente, acolhedora e baseada em evidências." },
    { key: 'psiquiatria', name: 'Dr. Augusto Cézar de Carvalho Souza', specialty: 'Psiquiatra', credentials: 'CRM-MA 5409 · RQE 2351', initials: 'AS', photo: '/assets/especialistas/augusto.jpg' },
    { key: 'ginecologia', name: 'Dra. Margareth Menezes Siqueira', specialty: 'Ginecologista e obstetra', credentials: 'CRM-SP 55650 · RQE 138824', initials: 'MS' },
    { key: 'ortopedia', name: 'Dr. Jetro da Silva Torquato Costa', specialty: 'Ortopedista e traumatologista', credentials: 'CRM-SC 42892 · RQE 29148', initials: 'JC', photo: '/assets/especialistas/jetro.jpg' },
  ]);
const AREA={
 endocrinologia:'Endocrinologia',psiquiatria:'Psiquiatria',ginecologia:'Ginecologia',ortopedia:'Ortopedia',
 cardiologia:'Cardiologia',pediatria:'Pediatria',dermatologia:'Dermatologia',gastroenterologia:'Gastroenterologia','cirurgia-geral':'Cirurgia Geral',
 neurologia:'Neurologia',urologia:'Urologia',geriatria:'Geriatria',oftalmologia:'Oftalmologia',
 otorrinolaringologia:'Otorrinolaringologia','clinica-medica':'Clínica Médica',
 'medicina-de-familia-e-comunidade':'Medicina de Família e Comunidade','medicina-do-trabalho':'Medicina do Trabalho'
};
const TITLE={
 endocrinologia:'Endocrinologista',psiquiatria:'Psiquiatra',ginecologia:'Ginecologia e obstetrícia',
 ortopedia:'Ortopedia e traumatologia',cardiologia:'Cardiologia',pediatria:'Pediatria'
};
const aliases={
 'endocrinologia-e-metabologia':'endocrinologia','ginecologia-e-obstetricia':'ginecologia',
 'ortopedia-e-traumatologia':'ortopedia','medicina-de-familia-e-comunidade':'medicina-de-familia-e-comunidade'
};
const BRL=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const clean=(v,n=300)=>typeof v==='string'?v.trim().slice(0,n):'';
const slug=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,90);
export function chaveVitrine(v){const s=slug(v);return aliases[s]||s;}
const digits=v=>/^\d{1,12}$/.test(String(v||''))?String(v).replace(/^0+(?=\d)/,''):null;
const uf=v=>/^[A-Z]{2}$/.test(String(v||'').toUpperCase())?String(v).toUpperCase():null;
const identity=(state,crm)=>uf(state)&&digits(crm)?uf(state)+':'+digits(crm):null;
const identitySeed=p=>{const m=p.credentials.match(/CRM-([A-Z]{2})\s+(\d+)/);return m?identity(m[1],m[2]):null;};
const initials=n=>n.replace(/^dr[.a]*\s+/i,'').split(/\s+/).filter(Boolean).slice(0,2).map(s=>s[0]?.toUpperCase()||'').join('');
const area=(k,raw)=>AREA[k]||clean(raw,90).split(/\s+/).map((x,i)=>i&&['de','da','do','das','dos','e'].includes(x.toLowerCase())?x.toLowerCase():x.charAt(0).toUpperCase()+x.slice(1)).join(' ');
function seedProfile(p){
 return {...p,area:AREA[p.key],...(p.photo?{photo:new URL(p.photo,'https://consultaja24h.com.br').href}:{}),agendavel:false,modalidades:[],horarios:[]};
}
function realProfile(r,{config,canBook,slots,emBreve}){
 const key=chaveVitrine(r.especialidade),crm=digits(r.crm),rqe=digits(r.rqe),state=uf(r.uf),name=clean(r.nome_exibicao,180);
 if(r.ativo!==true||r.visivel!==true||!r.v4_rqe_verificado_em||!crm||!rqe||!state||!name||!/^[a-z][a-z0-9-]{2,89}$/.test(key))return null;
 // New specialty: never publish the profile during first access, even if the site flag is set prematurely.
 if(key==='cirurgia-geral'&&(!r.acesso_criado||!r.v4_config?.onboardingConcluidoEm))return null;
 const label=area(key,r.especialidade),videoOnly=r.v4_config?.somenteVideoAgendado===true;
 // Do not promise a modality or time the payment/offer path cannot handle.
 const times=(slots.get(Number(r.id))||[]).filter(x=>Number.isFinite(Date.parse(x))&&Date.parse(x)>Date.now()).sort();
 const operational=!videoOnly&&!emBreve(r.especialidade)&&canBook&&r.acesso_criado===true&&!!especialidadeOfertaV4(r.especialidade);
 let prices,modalidades=[],agendavel=false;
 try{
  const c=config(r),toMoney=x=>Number.isSafeInteger(x)&&x>0?BRL.format(x/100):undefined;
  prices=videoOnly?{video:toMoney(c.videoCentavos)}:{chat:toMoney(c.chatCentavos),video:toMoney(c.videoCentavos)};
  prices=Object.fromEntries(Object.entries(prices).filter(([,v])=>v));
  agendavel=operational&&!!prices.chat;
  // When not bookable, modalities are permitted interest options, not a payment/booking offer.
  // The caller must honor agendavel=false. A video-only contract must not advertise chat.
  modalidades=(agendavel?['chat']:videoOnly?['video']:['chat','video']).filter(m=>prices[m]).map(m=>({id:m,valor_centavos:m==='chat'?c.chatCentavos:c.videoCentavos}));
 }catch{return null;}
 if(!modalidades.length)return null;
 const photo=fotoPublicaV4(r.foto_url,r.id);
 return {key,area:label,name,specialty:TITLE[key]||label,credentials:'CRM-'+state+' '+crm+' · RQE '+rqe,initials:initials(name),
  ...(clean(r.bio,4000)?{bio:clean(r.bio,4000)}:{}),...(photo?{photo}:{}),...(prices&&Object.keys(prices).length?{prices}:{}),
  ...(agendavel?{id:Number(r.id)}:{}),agendavel,modalidades,horarios:agendavel?times.slice(0,3):[]};
}
export function montarVitrineEspecialistas(rows,{config,canBook=false,slots=new Map(),emBreve=()=>false}={}){
 const profiles=[];
 const matching=new Map();
 // Only verified rows can override a fixed profile. Explicit unpublishing (ocultoNoSite) wins over seed.
 for(const r of rows){
  const i=identity(r.uf,r.crm);
  if(i&&r.v4_rqe_verificado_em)matching.set(i,r);
 }
 const used=new Set();
 for(const seed of FIXOS){
  const i=identitySeed(seed),r=matching.get(i);
  if(!r){profiles.push(seedProfile(seed));continue;}
  used.add(i);
  const current=realProfile(r,{config,canBook,slots,emBreve});
  if(current)profiles.push({...seedProfile(seed),...current,photo:current.photo||seedProfile(seed).photo,bio:current.bio||seed.bio,micro:seed.micro});
  // Cadastro em andamento (convite enviado, senha ainda não criada) não tira do site quem já estava publicado.
  // Só some quando o admin ocultar de propósito ("No site" desligado).
  else if(r.v4_config?.ocultoNoSite!==true)profiles.push(seedProfile(seed));
 }
 for(const r of rows){
  const i=identity(r.uf,r.crm);
  if(!i||used.has(i))continue;
  const p=realProfile(r,{config,canBook,slots,emBreve});
  if(p){used.add(i);profiles.push(p);}
 }
 return profiles;
}
export async function consultarVitrineEspecialistas(pool,{config,canBook=()=>false,slotsFor=async()=>new Map(),emBreve=()=>false}){
 // Read only public-profile fields; no login identifiers, contacts, patient info, or raw internal config in response.
 const {rows}=await pool.query("SELECT id,nome_exibicao,especialidade,crm,uf,rqe,bio,foto_url,ativo,visivel,v4_config,v4_rqe_verificado_em,(senha_hash IS NOT NULL) AS acesso_criado,disponibilidade FROM especialistas WHERE v4_rqe_verificado_em IS NOT NULL ORDER BY id LIMIT 500");
 const open=!!canBook();
 const ready=rows.filter(r=>r.ativo===true&&r.visivel===true&&r.acesso_criado===true&&!r.v4_config?.somenteVideoAgendado&&especialidadeOfertaV4(r.especialidade)&&!emBreve(r.especialidade));
 const slots=open?await slotsFor(ready):new Map();
 return montarVitrineEspecialistas(rows,{config,canBook:open,slots,emBreve});
}
export function registrarVitrineEspecialistas(app,{lookup,limiter=(req,res,next)=>next()}){
 app.get('/api/especialistas/vitrine',limiter,async(_req,res)=>{
  res.set('Cache-Control','no-store');
  try{return res.json({ok:true,especialistas:await lookup()});}
  catch{return res.status(503).json({ok:false,error:'Vitrine temporariamente indisponível.'});}
 });
}
