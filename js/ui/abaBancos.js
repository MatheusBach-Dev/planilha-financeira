import {calcular, inicialDe} from "../core/calculo.js";
import {HOJE_DIA, HOJE_ISO, HOJE_KEY, hoje, isoData, maisDias, parseKey} from "../core/datas.js";
import {state} from "../core/estado.js";
import {$, MESES, esc, money} from "../core/formato.js";
import {bancos, buscarPeriodo, confirmarImportacao, desligarBancos, ligarBancos, limitesImportacao, pendentes,
        sincronizarBancos} from "../dados/bancos.js";
import {sessao} from "../dados/sessao.js";
import {secaoBancosTeste} from "./bancos.js";
import {render} from "./render.js";
import {toast} from "./toast.js";

// Aba Bancos: saldos de cada banco, conexões, ligar a revisão automática e importar histórico.
// Tudo lido do Firestore (users/{uid}/contas e config/bancos), então abre na hora; a Pluggy só é
// chamada quando a busca roda (ao abrir o app, no máximo a cada 30 min, ou em "atualizar agora").

var MEU_PLUGGY="https://meu.pluggy.ai";
var ROTULO={corrente:"conta corrente",poupanca:"poupança",cartao:"cartão de crédito"};
var ORDEM={corrente:0,poupanca:1,cartao:2};
var SITUACAO={UPDATED:"ok",UPDATING:"atualizando",LOGIN_ERROR:"reconectar",OUTDATED:"desatualizada",
  WAITING_USER_INPUT:"esperando você",WAITING_USER_ACTION:"esperando você"};
var HORA=3600000,DIA=24*HORA;

var tela={imp:{de:"",ate:"",fase:"",prog:null,res:null,msg:"",erro:false}};

// olho do topo: esconde os valores, igual nos apps de banco. Fica guardado só neste aparelho.
var CHAVE_OLHO="bach.saldosBancos";
var escondidos=false;
try{escondidos=localStorage.getItem(CHAVE_OLHO)==="escondidos"}catch(e){}

var OCULTO="R$ ••••";
function valor(n){return escondidos?OCULTO:money(n)}

var OLHO='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+
  '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>';
var OLHO_FECHADO='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+
  '<path d="M9.9 5.7A9.7 9.7 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.6 3.4M6.6 6.6C4 8.3 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.8 0 3.4-.6 4.7-1.4"/>'+
  '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3.5 3.5l17 17"/></svg>';

function htmlOlho(){
  var t=escondidos?"Mostrar os saldos":"Esconder os saldos";
  return '<button type="button" class="bk-olho" id="bkOlho" aria-pressed="'+escondidos+'" aria-label="'+t+'" title="'+t+'">'+
    (escondidos?OLHO_FECHADO:OLHO)+'</button>';
}

function trocarOlho(){
  escondidos=!escondidos;
  try{localStorage.setItem(CHAVE_OLHO,escondidos?"escondidos":"visiveis")}catch(e){}
  render();
}

function dataBR(iso){return String(iso||"").slice(0,10).split("-").reverse().join("/")}
function diaMes(iso){var p=String(iso||"").split("-");return p.length>=3?p[2].slice(0,2)+"/"+p[1]:""}
function nomeMes(k){var pk=parseKey(k);return MESES[pk.m]+" de "+pk.y}
function plural(n,um,varios){return n+" "+(n===1?um:varios)}

function ms(iso){var t=iso?new Date(iso).getTime():NaN;return isNaN(t)?null:t}

// "há 6 h": os saldos do Meu Pluggy podem ter até um dia de atraso, então a hora tem que ficar clara
function haQuanto(t){
  var d=Date.now()-t;
  if(d<2*60000)return "agora há pouco";
  if(d<HORA)return "há "+Math.round(d/60000)+" min";
  if(d<48*HORA)return "há "+Math.round(d/HORA)+" h";
  return "há "+Math.round(d/DIA)+" dias";
}

// saldo da planilha no fim do dia de hoje (a mesma linha de hoje da aba saldos)
function saldoAppHoje(){
  var r=calcular(HOJE_KEY,inicialDe(HOJE_KEY)),l=r.linhas[HOJE_DIA-1];
  return l?l.saldo:r.final;
}

function contasPorBanco(){
  var grupos={};
  Object.keys(bancos.contas).forEach(function(id){
    var c=Object.assign({id:id},bancos.contas[id]);
    (grupos[c.banco||"banco"]=grupos[c.banco||"banco"]||[]).push(c);
  });
  return Object.keys(grupos).sort(function(a,b){return a.localeCompare(b,"pt-BR")}).map(function(b){
    return {banco:b,contas:grupos[b].sort(function(x,y){return (ORDEM[x.tipo]||0)-(ORDEM[y.tipo]||0)||String(x.nome).localeCompare(String(y.nome))})};
  });
}

function conexaoDe(id){
  return (((bancos.cfg&&bancos.cfg.conexoes)||[]).filter(function(x){return x&&x.id===id})[0])||null;
}

function problema(x){return !!(x&&(x.erro||(x.status&&x.status!=="UPDATED"&&x.status!=="UPDATING")))}

// ————— topo: soma das contas e diferença pro app —————

function htmlTopo(grupos){
  var soma=0,n=0;
  grupos.forEach(function(g){g.contas.forEach(function(c){
    if(c.tipo!=="cartao"&&typeof c.saldo==="number"){soma+=c.saldo;n++}
  })});
  if(!n)return "";
  var app=saldoAppHoje(),dif=Math.round((soma-app)*100)/100;
  var txt=Math.abs(dif)<0.005?"bate com o app":
    dif<0?"o app está <b>"+money(-dif)+"</b> acima do banco":"o banco tem <b>"+money(dif)+"</b> a mais que o app";
  return '<div class="bk-soma">'+
      '<span>nas contas correntes e poupanças</span><b>'+valor(soma)+'</b>'+
      '<p class="bk-dif'+(Math.abs(dif)<0.005?' ok':'')+'">'+(escondidos?"Os saldos estão escondidos. Toque no olho pra ver.":'O app mostra '+money(app)+' hoje: '+txt+'.')+'</p>'+
    '</div>'+
    '<p class="hint">Dinheiro em espécie e investimentos não entram nessa soma. Os saldos vêm do Meu Pluggy, que atualiza uma vez por dia: '+
      'podem ter até 24 h de atraso, e o que você gastou hoje pode ainda não ter chegado.</p>';
}

// ————— um card por banco —————

function htmlConta(c){
  var info=[ROTULO[c.tipo]||"conta"];
  if(c.final)info.push("final "+esc(c.final));
  var nome=esc(c.nome||ROTULO[c.tipo]||"conta");
  if(c.tipo!=="cartao"){
    return '<div class="fixo"><div class="d">'+nome+'<small>'+info.join(" · ")+'</small></div>'+
      '<b class="'+(c.saldo<0&&!escondidos?'neg':'')+'">'+(typeof c.saldo==="number"?valor(c.saldo):"—")+'</b></div>';
  }
  return '<div class="fixo bk-cartao"><div class="d">'+nome+'<small>'+info.join(" · ")+'</small></div></div>'+
    '<div class="bk-fatura">'+
      '<div><span>fatura aberta</span><b>'+(typeof c.saldo==="number"?valor(c.saldo):"—")+'</b></div>'+
      '<div><span>limite disponível</span><b>'+(typeof c.limiteDisponivel==="number"?valor(c.limiteDisponivel):"—")+'</b></div>'+
      '<div><span>vencimento</span><b>'+(c.vencimento?diaMes(c.vencimento):"—")+'</b></div>'+
    '</div>';
}

// status da conexão e validade da autorização (as duas coisas se resolvem no Meu Pluggy)
function htmlConexao(x){
  if(!x)return "";
  var h="";
  if(problema(x)){
    h+='<div class="note alerta bk-nota">A conexão está com problema'+(x.erro?" ("+esc(x.erro)+")":"")+
      '. <a href="'+MEU_PLUGGY+'" target="_blank" rel="noopener">Abra o Meu Pluggy</a> e reconecte o banco.</div>';
  }
  // o Meu Pluggy às vezes manda a validade no passado e continua atualizando: só conta data futura
  var ate=ms(x.consentimentoAte);
  if(ate&&ate>Date.now()){
    var dias=Math.ceil((ate-Date.now())/DIA);
    h+=dias<=30
      ?'<div class="note alerta bk-nota">A autorização vence em '+plural(dias,"dia","dias")+' ('+dataBR(x.consentimentoAte)+
        '). <a href="'+MEU_PLUGGY+'" target="_blank" rel="noopener">Renove no Meu Pluggy</a>.</div>'
      :'<p class="bk-mini">autorização válida até '+dataBR(x.consentimentoAte)+'</p>';
  }
  return h;
}

function htmlBanco(g){
  var tempos=g.contas.map(function(c){return ms(c.atualizadoEm)}).filter(Boolean);
  var mais=tempos.length?Math.min.apply(null,tempos):null;
  var velho=mais&&Date.now()-mais>DIA;
  var cx={};g.contas.forEach(function(c){if(c.conexao)cx[c.conexao]=1});
  var x=conexaoDe(Object.keys(cx)[0]);
  return '<section class="bk-banco">'+
    '<div class="bk-cab"><h3>'+esc(g.banco)+'</h3>'+
      '<span class="bk-hora'+(velho?' velho':'')+'">'+(mais?"atualizado "+haQuanto(mais):"sem hora de atualização")+'</span>'+
      (x&&x.status?'<span class="bk-status'+(problema(x)?' ruim':'')+'">'+esc(SITUACAO[x.status]||x.status)+'</span>':'')+
    '</div>'+
    (velho?'<p class="bk-mini velho">Faz mais de um dia: o saldo pode estar desatualizado.</p>':'')+
    g.contas.map(htmlConta).join("")+
    Object.keys(cx).map(function(id){return htmlConexao(conexaoDe(id))}).join("")+
  '</section>';
}

// conexão sem nenhuma conta gravada (com erro, ou antes da primeira busca)
function htmlConexaoSolta(x){
  var nome=(x.bancos&&x.bancos.length?x.bancos.join(" e "):"conexão");
  return '<section class="bk-banco">'+
    '<div class="bk-cab"><h3>'+esc(nome)+'</h3>'+
      (x.status?'<span class="bk-status'+(problema(x)?' ruim':'')+'">'+esc(SITUACAO[x.status]||x.status)+'</span>':'')+'</div>'+
    (problema(x)?'':'<p class="bk-mini">Nenhuma conta lida ainda.</p>')+htmlConexao(x)+
  '</section>';
}

// ————— ligar / status da busca —————

function padraoDesde(){var d=maisDias(hoje,-7);return isoData(d.getFullYear(),d.getMonth(),d.getDate())}

function htmlBusca(){
  var c=bancos.cfg,nov=pendentes("novo").length;
  var h='<section class="bloco"><h2>busca automática</h2>';
  if(!(c&&c.ativo)){
    return h+'<p class="hint">Liga a busca no Itaú, no Inter e no Mercado Pago. O que entrar ou sair aparece no topo da aba saldos e você aprova ou ignora: nada é lançado sem você tocar em “lançar”. Pix entre as suas contas é ignorado sozinho. Os saldos dos bancos aparecem aqui.</p>'+
      '<label class="fld"><span>Trazer movimentações a partir de</span><input type="date" id="bkDesde" max="'+HOJE_ISO+'" value="'+esc((c&&c.desde)||padraoDesde())+'"></label>'+
      '<p class="hint" style="margin-top:-6px">O que já estiver lançado com o mesmo valor, com até 1 dia de diferença, é conferido sozinho, pra não contar duas vezes.</p>'+
      (bancos.erro?'<div class="note alerta" style="margin:0 0 12px">'+esc(bancos.erro)+'</div>':'')+
      '<button class="btn w" id="bkLigar"'+(bancos.buscando?' disabled':'')+'>'+(bancos.buscando?"Buscando…":"Ligar busca automática")+'</button></section>';
  }
  h+='<p class="hint">Ligada desde '+esc(dataBR(c.desde))+'. O app busca quando você abre (no máximo a cada 30 min); '+
      'o Meu Pluggy atualiza os bancos uma vez por dia. As autorizações ficam no '+
      '<a href="'+MEU_PLUGGY+'" target="_blank" rel="noopener">Meu Pluggy</a>: é lá que você reconecta ou renova.</p>'+
    (bancos.erro?'<div class="note alerta" style="margin:0 0 12px">'+esc(bancos.erro)+'</div>':'')+
    '<p class="hint">'+(nov?plural(nov,"movimentação","movimentações")+" pra revisar na aba saldos.":"Nada pra revisar.")+
      (c.buscaEm?" Última busca "+haQuanto(c.buscaEm)+".":"")+'</p>'+
    '<button class="btn ghost w" id="bkAtualizar"'+(bancos.buscando?' disabled':'')+'>'+(bancos.buscando?"Buscando…":"Atualizar agora")+'</button>'+
    '<button class="linkish" id="bkDesligar">desligar busca automática</button>';
  return h+'</section>';
}

// ————— importar histórico —————

function htmlResumo(r,avisos){
  var miudos=[];
  if(r.naRevisao)miudos.push(plural(r.naRevisao,"já estava","já estavam")+" na lista a revisar");
  if(r.ignoradas)miudos.push(plural(r.ignoradas,"ignorada","ignoradas")+" (Pix entre as suas contas)");
  if(r.pendentes)miudos.push(plural(r.pendentes,"ainda pendente","ainda pendentes")+" no banco: entram quando o banco confirmar");
  if(r.antes)miudos.push(plural(r.antes,"de antes","de antes")+" do mês do saldo inicial: ficam de fora");
  return '<div class="imp-resumo">'+
      '<div><b>'+r.encontradas+'</b><span>'+(r.encontradas===1?"encontrada":"encontradas")+'</span></div>'+
      '<div><b>'+r.anotadas+'</b><span>já '+(r.anotadas===1?"estava anotada":"estavam anotadas")+'</span></div>'+
      '<div><b>'+r.novas+'</b><span>'+(r.novas===1?"nova":"novas")+'</span></div>'+
    '</div>'+
    (r.ligadasAgora?'<p class="hint">'+plural(r.ligadasAgora,"vai ser ligada","vão ser ligadas")+
      ' ao que você já anotou (mesmo valor, até 1 dia de diferença) e '+(r.ligadasAgora===1?"aparece":"aparecem")+' como “conferido com o banco”.</p>':'')+
    (miudos.length?'<p class="hint">'+miudos.join(" · ")+'.</p>':'')+
    (avisos||[]).map(function(a){return '<div class="note alerta" style="margin:0 0 12px">'+esc(a)+'</div>'}).join("");
}

function htmlImportar(){
  var lim=limitesImportacao(),im=tela.imp;
  if(!im.de||im.de<lim.min)im.de=lim.min;
  if(!im.ate||im.ate>lim.max)im.ate=lim.max;
  var ocupado=im.fase==="buscando"||im.fase==="gravando";
  var h='<section class="bloco"><h2>importar do banco</h2>'+
    '<p class="hint">Traz as movimentações de um período: até 12 meses atrás e nunca antes de '+
      esc(nomeMes(state.config.saldoInicialMes||lim.piso.slice(0,7)))+', o mês do seu saldo inicial. '+
      'O que já está anotado com o mesmo valor é conferido sozinho; o resto vai pra lista a revisar. Buscar o mesmo período de novo não duplica nada.</p>'+
    '<div class="row2">'+
      '<label class="fld"><span>De</span><input type="date" id="impDe" min="'+lim.min+'" max="'+lim.max+'" value="'+esc(im.de)+'"'+(ocupado?' disabled':'')+'></label>'+
      '<label class="fld"><span>Até</span><input type="date" id="impAte" min="'+lim.min+'" max="'+lim.max+'" value="'+esc(im.ate)+'"'+(ocupado?' disabled':'')+'></label>'+
    '</div>';
  if(im.fase==="buscando"&&im.prog){
    var pct=im.prog.total?Math.round(im.prog.feito/im.prog.total*100):0;
    h+='<div class="imp-prog" role="progressbar" aria-valuemin="0" aria-valuemax="'+im.prog.total+'" aria-valuenow="'+im.prog.feito+'">'+
        '<i style="width:'+pct+'%"></i></div>'+
      '<p class="hint">'+(im.prog.mes?"Buscando "+esc(nomeMes(im.prog.mes))+"… ("+(im.prog.feito+1)+" de "+im.prog.total+")":"Comparando com a planilha…")+'</p>';
  }
  if((im.fase==="resumo"||im.fase==="gravando")&&im.res){
    var r=im.res.resumo;
    h+='<p class="hint" style="margin-bottom:8px">De '+dataBR(im.res.dados.de)+' a '+dataBR(im.res.dados.ate)+':</p>'+htmlResumo(r,im.res.avisos)+
      '<div class="rv-acoes"><button class="btn" id="impConfirmar"'+(ocupado?' disabled':'')+'>'+
        (im.fase==="gravando"?"Gravando…":r.novas?"Mandar "+plural(r.novas,"nova","novas")+" pra revisão":"Confirmar")+'</button>'+
      '<button class="btn ghost" id="impCancelar"'+(ocupado?' disabled':'')+'>cancelar</button></div>';
  }
  if(im.msg)h+='<div class="note'+(im.erro?' alerta':'')+'" style="margin:12px 0 0">'+esc(im.msg)+'</div>';
  if(im.fase!=="resumo"&&im.fase!=="gravando")
    h+='<button class="btn ghost w" id="impBuscar"'+(ocupado?' disabled':'')+'>'+(ocupado?"Buscando…":"Buscar")+'</button>';
  return h+'</section>';
}

// ————— a aba —————

export function renderAbaBancos(){
  var v=$("viewBancos");
  if(!v)return;
  var foco=document.activeElement,fid=foco&&v.contains(foco)?foco.id:"";
  var h;
  if(!sessao.user)h='<section class="bloco"><h2>bancos</h2><p class="hint">Entre com a sua conta Google pra ligar os seus bancos.</p></section>';
  else if(!bancos.carregado)h='<section class="bloco"><h2>bancos</h2><p class="hint">Carregando…</p></section>';
  else if(bancos.erroRegra)h='<section class="bloco"><h2>bancos</h2><div class="note alerta">O Firestore não deixou ler os dados do banco. Atualize a regra no console do Firebase (está em docs/bancos.md).</div></section>';
  else{
    var grupos=contasPorBanco(),comConta={};
    grupos.forEach(function(g){g.contas.forEach(function(c){if(c.conexao)comConta[c.conexao]=1})});
    var soltas=((bancos.cfg&&bancos.cfg.conexoes)||[]).filter(function(x){return x&&x.id&&!comConta[x.id]});
    h='<section class="bloco bk-resumo">'+
        (grupos.length?'<div class="bk-titulo"><h2>bancos</h2>'+htmlOlho()+'</div>':'<h2>bancos</h2>')+htmlTopo(grupos)+
        (!grupos.length&&bancos.cfg&&bancos.cfg.ativo?'<p class="hint">Os saldos aparecem aqui depois da próxima busca.</p>':'')+
      '</section>'+
      (grupos.length||soltas.length?'<div class="bk-bancos">'+grupos.map(htmlBanco).join("")+soltas.map(htmlConexaoSolta).join("")+'</div>':'')+
      htmlBusca()+htmlImportar()+secaoBancosTeste();
  }
  v.innerHTML='<div class="blocos">'+h+'</div>';
  if(fid){var volta=document.getElementById(fid);if(volta&&!volta.disabled)volta.focus({preventScroll:true})}
}

// ————— eventos —————

function lerDatasImportar(){
  var de=$("impDe"),ate=$("impAte");
  if(de)tela.imp.de=de.value;
  if(ate)tela.imp.ate=ate.value;
}

function importarBuscar(){
  var im=tela.imp;
  lerDatasImportar();
  im.fase="buscando";im.prog={feito:0,total:1,mes:""};im.res=null;im.msg="";im.erro=false;
  render();
  buscarPeriodo(im.de,im.ate,function(pg){im.prog=pg;render()}).then(function(r){
    if(!r.ok){im.fase="";im.msg=r.msg;im.erro=true}
    else{im.fase="resumo";im.res=r}
    render();
  });
}

function importarConfirmar(){
  var im=tela.imp;
  if(!im.res)return;
  im.fase="gravando";render();
  confirmarImportacao(im.res.dados).then(function(r){
    im.fase="";im.res=null;
    if(!r.ok){im.msg=r.msg;im.erro=true}
    else{
      var x=r.resumo,partes=[];
      if(x.novas)partes.push(plural(x.novas,"nova está","novas estão")+" na lista a revisar, no topo da aba saldos");
      if(x.ligadasAgora)partes.push(plural(x.ligadasAgora,"foi conferida","foram conferidas")+" com o que você já tinha anotado");
      im.msg=partes.length?"Pronto: "+partes.join("; ")+".":"Pronto. Nada novo nesse período.";
      im.erro=false;
    }
    render();toast(r.ok?"Importação concluída.":r.msg);
  });
}

function atualizar(){
  sincronizarBancos(true,render).then(function(r){
    if(r.ok){
      var t=r.novos?plural(r.novos,"nova movimentação","novas movimentações")+".":"Saldos atualizados. Nada novo pra revisar.";
      if(r.ligadas)t+=" "+plural(r.ligadas,"conferida","conferidas")+" com o que você já anotou.";
      toast(t);
    }else if(r.msg)toast(r.msg);
  });
}

export function cliqueAbaBancos(e){
  var t=e.target;
  if(!t.closest||!t.closest("#viewBancos"))return false;
  if(t.closest("#bkOlho")){trocarOlho();return true}
  if(t.closest("#bkAtualizar")){atualizar();return true}
  if(t.closest("#bkLigar")){
    var d=$("bkDesde");
    ligarBancos(d?d.value:"",render).then(function(r){toast(r.msg)});
    return true;
  }
  if(t.closest("#bkDesligar")){
    desligarBancos().then(function(r){toast(r.msg);render()});
    return true;
  }
  if(t.closest("#impBuscar")){importarBuscar();return true}
  if(t.closest("#impConfirmar")){importarConfirmar();return true}
  if(t.closest("#impCancelar")){tela.imp.fase="";tela.imp.res=null;tela.imp.msg="";render();return true}
  return false;
}

export function mudancaAbaBancos(e){
  var t=e.target;
  if(t&&(t.id==="impDe"||t.id==="impAte")){lerDatasImportar();return true}
  return false;
}
