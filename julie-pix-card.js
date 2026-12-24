import QRCode from 'qrcode';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
let Resvg;
import {fileURLToPath} from 'node:url';

const fontPaths=['Regular','Medium','SemiBold'].map(x=>fileURLToPath(new URL('./assets/fonts/Outfit-'+x+'.ttf',import.meta.url)));
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
export function pixDisplayName(name) {
  const first=String(name||'').trim().split(/\s+/)[0]||'';
  return /^[\p{L}\p{M}'’-]{1,32}$/u.test(first)? first:'';
}
const LABELS={consulta:'Consulta médica',renovacao:'Renovação de receita'};
export function juliePixCardSvg({code,firstName,kind,amount,expiresAt,demo=false}){
  if(typeof code!=='string'||!code.length||code.length>900||!Number.isSafeInteger(amount)||amount<=0||!LABELS[kind])throw Error('invalid_card');
  const expiry=new Date(expiresAt);
  if(!Number.isFinite(expiry.getTime()))throw Error('invalid_expiry');
  const qr=QRCode.create(code,{errorCorrectionLevel:'M'});
  const n=qr.modules.size,scale=Math.floor(444/(n+8)),size=n*scale;
  if(scale<3)throw Error('qr_too_dense');
  const ox=Math.floor((640-size)/2),oy=293+Math.floor((444-size)/2);
  let path='';
  for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(qr.modules.get(y,x))path+='M'+(ox+x*scale)+' '+(oy+y*scale)+'h'+scale+'v'+scale+'h-'+scale+'z';
  const name=pixDisplayName(firstName);
  const value='R$ '+(amount/100).toFixed(2).replace('.',',');
  const time=new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Fortaleza',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(expiry);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="842" viewBox="0 0 640 842">
    <rect width="640" height="842" rx="28" fill="#f2f6f3"/>
    <rect x="24" y="24" width="592" height="794" rx="24" fill="#ffffff" stroke="#e0ebe3"/>
    <g font-family="Outfit" fill="#14201d">
      <text x="54" y="77" font-weight="600" font-size="26">Consulta<tspan fill="#16a66e">Já</tspan><tspan fill="#677c72" font-weight="400" font-size="19">24h</tspan></text>
      <rect x="498" y="48" width="85" height="38" rx="19" fill="#eaf8ef"/>
      <text x="540.5" y="73" text-anchor="middle" font-size="18" font-weight="600" fill="#147a51">PIX</text>
      <path d="M54 110H586" stroke="#e6eee8"/>
      <text x="320" y="151" text-anchor="middle" font-size="19" fill="#53675b">${esc(name||'Seu pagamento')}</text>
      <text x="320" y="183" text-anchor="middle" font-size="23" font-weight="500">${esc(LABELS[kind])}</text>
      <text x="320" y="242" text-anchor="middle" font-size="49" font-weight="600">${esc(value)}</text>
      <rect x="88" y="277" width="464" height="464" rx="18" fill="#fff" stroke="#e8eeea"/>
      <path d="${path}" fill="#000" shape-rendering="crispEdges"/>
      <text x="320" y="766" text-anchor="middle" font-size="18" font-weight="500" fill="#344f40">${demo?'PRÉVIA • NÃO PAGÁVEL':'Escaneie no aplicativo do seu banco'}</text>
      <text x="320" y="791" text-anchor="middle" font-size="16" fill="#76877c">${demo?'Modelo demonstrativo':'Válido até '+esc(time)}</text>
    </g>
  </svg>`;
}
export function renderJuliePixCard(details){
  Resvg ??= require('@resvg/resvg-js').Resvg;
  return new Resvg(juliePixCardSvg(details),{font:{fontFiles:fontPaths,loadSystemFonts:false,defaultFontFamily:'Outfit'}}).render().asPng();
}
