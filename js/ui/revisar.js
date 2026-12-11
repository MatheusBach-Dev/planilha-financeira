import {DOW, $, esc, money} from "../core/formato.js";
import {bancos, carregarIgnoradas, chaveRegra, desfazerLigacao, ignorarPendente, lancarPendente, ligarPendente,
        parecido, pendentes, sincronizarBancos, sugestao, voltarPendente} from "../dados/bancos.js";
import {chaveAlvo} from "../dados/conciliacao.js";
import {sessao} from "../dados/sessao.js";
import {abrirDia, fe, opcoesCat, rotuloTipo} from "./folhas.js";
import {render} from "./render.js";
import {toast} from "./toast.js";

// Movimentações que chegaram do banco e esperam a pessoa dizer o que são: cartão no topo da aba saldos.
// O resto do que é de banco (saldos, conexões, ligar, importar) fica na aba Bancos (abaBancos.js).

var tela={escolha:{},todos:false,ignoradas:false,ultimoHtml:""};
var MOSTRAR=6;

function escolhaDe(p){
  var e=tela.escolha[p.id];
  if(!e){var s=sugestao(p);e=tela.escolha[p.id]={tipo:s.tipo,desc:s.desc,cat:s.cat,aprendida:!!s.aprendida}}
  return e;
}

function dataCurta(iso){
  var p=String(iso).split("-"),dt=new Date(+p[0],+p[1]-1,+p[2]);
  return DOW[dt.getDay()]+" "+p[2]+"/"+p[1];
}

function diaMes(iso){var p=String(iso).split("-");return p[2]+"/"+p[1]}

function plural(n,um,varios){return n+" "+(n===1?um:varios)}

function horaDe(ms){
  if(!ms)return "";
  var d=new Date(ms),hj=new Date();
  var h=d.toLocaleTimeString("pt-BR",{hour:"2-digit",minute:"2-digit"});
  return d.toDateString()===hj.toDateString()?"hoje às "+h:d.toLocaleDateString("pt-BR",{day:"2-digit",month:"2-digit"})+" às "+h;
}

// conexão com erro, pedindo ação ou parada há mais de 3 dias
function avisosConexao(){
  var c=bancos.cfg,out=[];
  ((c&&c.conexoes)||[]).forEach(function(x){
    var nome=(x.bancos&&x.bancos.length?x.bancos.join(" e "):"uma conexão");
    var velha=x.atualizadoEm&&(Date.now()-new Date(x.atualizadoEm).getTime()>3*86400000);
    if(x.erro||(x.status&&x.status!=="UPDATED"&&x.status!=="UPDATING"))
      out.push("A conexão com "+esc(nome)+" está com problema"+(x.erro?" ("+esc(x.erro)+")":"")+". Abra o Meu Pluggy e reconecte.");
    else if(velha)out.push(esc(nome)+" não atualiza desde "+new Date(x.atualizadoEm).toLocaleDateString("pt-BR")+". Confira no Meu Pluggy.");
  });
  return out;
}

// o que a planilha tem que parece ser esta movimentação (valor até 5% diferente)
function textoAlvo(a,p){
  var dif=Math.abs(a.valor-p.v)>=0.005;
  var valor=dif?" com "+money(a.valor)+" (no banco veio "+money(p.v)+")":" com esse valor";
  if(a.tipo==="lanc")return "Você já lançou “"+esc(a.desc||"sem nome")+"” dia "+diaMes(a.iso)+valor+"."+
    (dif?" Se for o mesmo, o lançamento fica com o valor do banco.":"");
  if(a.tipo==="pag")return "Parece o seu salário, que já entra sozinho pela regra de recebimento ("+money(a.valor)+")."+
    (dif?" Se for, o salário deste mês fica com o valor que caiu no banco.":"");
  if(a.tipo==="conta")return "Parece a conta fixa “"+esc(a.desc||"conta")+"” ("+
    (a.status==="pago"?"paga dia "+diaMes(a.iso):"vence dia "+diaMes(a.iso))+", "+money(a.valor)+")."+
    (a.status==="pago"?"":" Se for, ela fica paga"+(dif?" com o valor do banco.":"."));
  return "Parece “"+esc(a.desc||"conta fixa")+"”, que entra sozinho todo mês ("+money(a.valor)+").";
}

function htmlItem(p){
  var e=escolhaDe(p),ent=p.s==="entrada",par=parecido(p);
  var tipos=ent?["entrada"]:["diario","saida","economia"];
  var acoes;
  if(par){
    var sal=par.tipo==="pag";
    acoes='<p class="rv-aviso">'+textoAlvo(par,p)+'</p>'+
      '<div class="rv-acoes"><button class="btn" data-rvligar="'+esc(p.id)+'" data-alvo="'+esc(chaveAlvo(par))+'">'+(sal?"é o salário":"é o mesmo")+'</button>'+
      '<button class="btn ghost" data-rvlancar="'+esc(p.id)+'">'+(sal?"lançar mesmo assim":"é outro, lançar")+'</button></div>';
  }else{
    acoes='<div class="rv-acoes"><button class="btn" data-rvlancar="'+esc(p.id)+'">lançar</button>'+
      '<button class="btn ghost" data-rvignorar="'+esc(p.id)+'">ignorar</button></div>';
  }
  return '<div class="rv-item'+(par?' duvida':'')+'">'+
    '<div class="rv-linha"><input type="text" class="rv-desc" data-rvdesc="'+esc(p.id)+'" value="'+esc(e.desc)+'" maxlength="60" aria-label="Nome do lançamento">'+
      '<b class="rv-valor '+(ent?'entrada':'saida')+'">'+(ent?"+":"−")+money(p.v)+'</b></div>'+
    '<small class="rv-info">'+dataCurta(p.d)+' · '+esc(p.b||"banco")+' · '+esc(p.t||p.e||"")+
      (e.aprendida?' · <span class="rv-aprendi">como da última vez</span>':'')+'</small>'+
    '<div class="rv-escolha">'+
      (tipos.length>1?'<div class="seg rv-tipos" role="group" aria-label="Tipo">'+tipos.map(function(t){
        return '<button type="button" data-rvtipo="'+esc(p.id+"|"+t)+'" aria-pressed="'+(e.tipo===t)+'">'+rotuloTipo(t)+'</button>';
      }).join("")+'</div>':'')+
      '<select class="rv-cat" data-rvcat="'+esc(p.id)+'" aria-label="Categoria">'+opcoesCat(e.tipo,e.cat)+'</select>'+
    '</div>'+acoes+'</div>';
}

function htmlIgnoradas(){
  if(bancos.ignoradas===null)return '<p class="hint">Carregando…</p>';
  var lista=pendentes("ignorado");
  if(!lista.length)return '<p class="hint">Nenhuma ignorada.</p>';
  return lista.slice(0,40).map(function(p){
    return '<div class="fixo rv-ign"><div class="d">'+esc(sugestao(p).desc)+'<small>'+dataCurta(p.d)+' · '+esc(p.b||"banco")+
      (p.mot?' · '+esc(p.mot):'')+'</small></div><b>'+(p.s==="entrada"?"+":"−")+money(p.v)+'</b>'+
      '<button class="ed" data-rvvoltar="'+esc(p.id)+'">trazer de volta</button></div>';
  }).join("")+(lista.length>40?'<p class="hint">Mostrando as 40 mais recentes de '+lista.length+'.</p>':'');
}

function htmlCartao(){
  var c=bancos.cfg;
  if(!sessao.user)return "";
  var ativo=!!(c&&c.ativo),novos=pendentes("novo"),avisos=ativo?avisosConexao():[];
  if(ativo&&bancos.erro)avisos.unshift(esc(bancos.erro));
  if(!novos.length&&!avisos.length&&!tela.ignoradas)return "";
  var lista=tela.todos?novos:novos.slice(0,MOSTRAR);
  var semDuvida=novos.filter(function(p){return !parecido(p)});
  var h='<section class="revisar" aria-label="Movimentações do banco pra revisar">'+
    '<div class="rv-topo"><div><h2>do banco</h2><p>'+
      (novos.length?novos.length+" pra revisar":"tudo revisado")+
      (ativo&&c.buscaEm?" · buscado "+horaDe(c.buscaEm):"")+'</p></div>'+
      (ativo?'<button class="ed" id="rvBuscar"'+(bancos.buscando?' disabled':'')+'>'+(bancos.buscando?"buscando…":"buscar agora")+'</button>':'')+'</div>'+
    avisos.map(function(a){return '<div class="note alerta rv-nota">'+a+'</div>'}).join("")+
    lista.map(htmlItem).join("");
  if(novos.length>lista.length)h+='<button class="linkish" id="rvTodos">mostrar mais '+(novos.length-lista.length)+'</button>';
  h+='<div class="rv-pe">';
  if(semDuvida.length>1)h+='<button class="btn ghost" id="rvLancarTodos">lançar as '+semDuvida.length+' sem dúvida como estão</button>';
  var nIgn=bancos.ignoradas?bancos.ignoradas.length:null;
  h+='<button class="linkish" id="rvIgnoradas">'+(tela.ignoradas?"esconder ignoradas":"ver ignoradas"+(nIgn!==null?" ("+nIgn+")":""))+'</button>';
  h+='</div>';
  if(tela.ignoradas)h+='<div class="rv-ignoradas">'+htmlIgnoradas()+'</div>';
  return h+'</section>';
}

export function renderRevisar(){
  var el=$("revisar");
  if(!el)return;
  var h=htmlCartao();
  if(h===tela.ultimoHtml)return;      // não redesenha à toa: não perde o que está sendo digitado
  var foco=document.activeElement,fid=foco&&foco.dataset?foco.dataset.rvdesc:null,pos=fid?foco.selectionStart:0;
  tela.ultimoHtml=h;
  el.innerHTML=h;
  if(fid){
    var volta=el.querySelector('[data-rvdesc="'+CSS.escape(fid)+'"]');
    if(volta){volta.focus({preventScroll:true});try{volta.setSelectionRange(pos,pos)}catch(e){}}
  }
}

// ————— eventos —————

function lerEscolha(id){
  var e=tela.escolha[id]||{};
  var inp=document.querySelector('[data-rvdesc="'+CSS.escape(id)+'"]');
  if(inp)e.desc=inp.value;
  return e;
}

// depois de lançar, as outras da mesma loja passam a sugerir o que a pessoa acabou de escolher
function esquecerSugestoes(p){
  if(!p)return;
  var ch=chaveRegra(p);
  pendentes("novo").forEach(function(x){var e=tela.escolha[x.id];if(chaveRegra(x)===ch&&!(e&&e.editada))delete tela.escolha[x.id]});
}

function lancar(id){
  var p=bancos.novos[id];
  var r=lancarPendente(id,lerEscolha(id));
  if(r.ok)esquecerSugestoes(p);
  return r;
}

function depois(r){
  if(!r.ok)return toast(r.msg);
  render();toast(r.msg);
  if(r.gravado)r.gravado.catch(function(e){
    toast(e&&e.code==="permission-denied"?"Mudei a planilha, mas o Firestore não deixou marcar a movimentação. Confira a regra.":"Não deu pra marcar a movimentação como revisada. Tente de novo.");
  });
}

function buscar(){
  sincronizarBancos(true,render).then(function(r){
    if(r.ok){
      var t=r.novos?plural(r.novos,"nova movimentação","novas movimentações")+".":"Nada novo no banco.";
      if(r.ligadas)t+=" "+plural(r.ligadas,"conferida","conferidas")+" com o que você já anotou.";
      toast(t);
    }else if(r.msg)toast(r.msg);
  });
}

export function cliqueRevisar(e){
  var t=e.target;
  if(!t.closest)return false;
  if(t.closest("#rvBuscar")){buscar();return true}
  if(t.closest("#rvTodos")){tela.todos=true;render();return true}
  if(t.closest("#rvIgnoradas")){
    tela.ignoradas=!tela.ignoradas;
    if(tela.ignoradas&&bancos.ignoradas===null)carregarIgnoradas(render);
    render();return true;
  }
  // "desfazer ligação" na janela do dia
  var dl=t.closest("[data-desligar]");
  if(dl){
    var volta=fe.diaAberto;
    dl.disabled=true;
    desfazerLigacao(dl.dataset.desligar).then(function(r){
      render();
      if(volta)abrirDia(volta.dia,volta.k);
      toast(r.msg);
    });
    return true;
  }
  var tp=t.closest("[data-rvtipo]");
  if(tp){
    var a=tp.dataset.rvtipo.split("|"),es=lerEscolha(a[0]);
    if(es.tipo!==a[1]){es.tipo=a[1];es.cat="";es.aprendida=false;es.editada=true}
    render();return true;
  }
  var la=t.closest("[data-rvlancar]");
  if(la){depois(lancar(la.dataset.rvlancar));return true}
  var ig=t.closest("[data-rvignorar]");
  if(ig){depois(ignorarPendente(ig.dataset.rvignorar,ig.dataset.mot||""));return true}
  var lg=t.closest("[data-rvligar]");
  if(lg){depois(ligarPendente(lg.dataset.rvligar,lg.dataset.alvo));return true}
  var vt=t.closest("[data-rvvoltar]");
  if(vt){depois(voltarPendente(vt.dataset.rvvoltar));return true}
  if(t.closest("#rvLancarTodos")){
    var lista=pendentes("novo").filter(function(p){return !parecido(p)}),n=0,proms=[];
    lista.forEach(function(p){
      escolhaDe(p);
      var r=lancar(p.id);
      if(r.ok){n++;if(r.gravado)proms.push(r.gravado)}
    });
    if(n)depois({ok:true,msg:n+(n===1?" lançada.":" lançadas."),gravado:Promise.all(proms)});
    return true;
  }
  return false;
}

// nome e categoria escolhidos ficam guardados até lançar, mesmo se a tela redesenhar
export function mudancaRevisar(e){
  var t=e.target;
  if(!t||!t.dataset)return false;
  if(t.dataset.rvdesc!==undefined){var es=tela.escolha[t.dataset.rvdesc];if(es){es.desc=t.value;es.editada=true}return true}
  if(t.dataset.rvcat!==undefined){var ec=tela.escolha[t.dataset.rvcat];if(ec){ec.cat=t.value;ec.editada=true}return true}
  return false;
}
