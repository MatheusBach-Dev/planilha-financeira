import {contasDoMes, diaDoFixo, fixoAtivo, pedeCheckin, serieDoFixo} from "../core/calculo.js";
import {cent, isoData, key, parseKey, somaMes} from "../core/datas.js";
import {mesDoc, mesLeitura, state} from "../core/estado.js";
import {diaPagamento, regraPagamento} from "../core/pagamento.js";

// Conciliação: acha na planilha o que corresponde a uma movimentação do banco.
// A mesma regra vale pra busca do dia a dia e pra importação de um período.
//
// "Alvo" é o que pode ser ligado a uma movimentação:
//   lanc   lançamento do mês                  (ligar marca bk no lançamento)
//   pag    salário pela regra de recebimento  (ligar grava pagos.pag = {data, valor, bk})
//   conta  conta fixa ou parcela com check-in (ligar marca "paguei" com a data e o valor do banco)
//   fixo   conta fixa sem check-in (entrada fixa ou gasto do dia a dia fixo): só guarda o vínculo
//
// Liga sozinho quando o valor é igual, a data tem até 1 dia de diferença e o alvo não está ligado a
// outra movimentação. "É o mesmo?" fica pra valor até 5% diferente.

var DIA=86400000;
var TOLERANCIA=0.05;

export function dataDe(iso){var p=String(iso).split("-");return new Date(+p[0],+p[1]-1,+p[2])}

function dias(a,b){return Math.abs(Math.round((dataDe(a)-dataDe(b))/DIA))}

// chave dos pagos pra conta fixa sem check-in (não pode cair na chave de uma conta com check-in)
export function chaveFixo(serie){return "fixo:"+serie}

export function chaveAlvo(a){return a.tipo+"|"+a.k+"|"+a.id}

function alvosDoMes(k){
  var out=[],pk=parseKey(k),d=mesLeitura(k);
  d.lancamentos.forEach(function(l){
    if(l.acerto)return;   // acerto com o banco não é movimentação de banco nenhum
    out.push({tipo:"lanc",k:k,id:l.id,desc:l.desc||"",iso:isoData(pk.y,pk.m,+l.dia||1),valor:+l.valor||0,
              entrada:l.tipo==="entrada",bk:l.bk||""});
  });
  var p=regraPagamento(pk.y,pk.m);
  if(p&&d.pulados.indexOf("pag")<0){
    var pg=d.pagos&&d.pagos.pag;
    out.push({tipo:"pag",k:k,id:"pag",desc:p.desc||"salário",iso:isoData(pk.y,pk.m,diaPagamento(pk.y,pk.m)),
              valor:+p.valor||0,entrada:true,bk:(pg&&pg.bk)||""});
  }
  contasDoMes(k).forEach(function(c){
    if(c.status==="pulada")return;
    var pago=c.status==="pago";
    out.push({tipo:"conta",k:k,id:c.chave,desc:c.desc||"",iso:pago?c.pago.data:c.vencIso,
              valor:pago?(+c.pago.valor||0):c.valor,entrada:false,bk:(c.pago&&c.pago.bk)||"",status:c.status,venc:c.venc});
  });
  (state.config.fixos||[]).forEach(function(f){
    if(pedeCheckin(f)||!fixoAtivo(f,k))return;
    if(d.pulados.indexOf(f.id)>=0||(f.serie&&d.pulados.indexOf(f.serie)>=0))return;
    var serie=serieDoFixo(f),lig=d.pagos&&d.pagos[chaveFixo(serie)];
    out.push({tipo:"fixo",k:k,id:serie,desc:f.desc||"",iso:isoData(pk.y,pk.m,diaDoFixo(f,pk.y,pk.m)),
              valor:+f.valor||0,entrada:f.tipo==="entrada",bk:(lig&&lig.bk)||""});
  });
  return out;
}

// A lista "a revisar" pergunta por dezenas de movimentações a cada redesenho: os alvos de cada mês
// ficam guardados até o fim da tarefa atual (ou até uma ligação mudar a planilha)
var cache=null;
function alvosGuardados(k){
  if(!cache){cache={};setTimeout(esquecerAlvos,0)}
  return cache[k]||(cache[k]=alvosDoMes(k));
}
export function esquecerAlvos(){cache=null}

// alvos que podem corresponder à movimentação p ({id, d, v, s}): mês dela, os dois antes (conta paga
// atrasada) e o seguinte (diferença de um dia na virada do mês)
function alvosPerto(p){
  var pk=parseKey(p.d.slice(0,7)),out=[];
  [-2,-1,0,1].forEach(function(n){var m=somaMes(pk,n);out=out.concat(alvosGuardados(key(m.y,m.m)))});
  return out;
}

function livre(a,p,usados){
  if(a.bk&&a.bk!==p.id)return false;
  if(usados&&usados[chaveAlvo(a)]&&usados[chaveAlvo(a)]!==p.id)return false;
  if(p.nao&&p.nao.indexOf(chaveAlvo(a))>=0)return false;
  return (a.entrada)===(p.s==="entrada");
}

var ORDEM={lanc:0,conta:1,pag:2,fixo:3};

// alvo com o mesmo valor e até 1 dia de diferença, ou null
export function alvoIgual(p,usados){
  var achados=alvosPerto(p).filter(function(a){
    return livre(a,p,usados)&&Math.abs(a.valor-p.v)<0.005&&dias(a.iso,p.d)<=1;
  });
  achados.sort(function(a,b){return dias(a.iso,p.d)-dias(b.iso,p.d)||ORDEM[a.tipo]-ORDEM[b.tipo]});
  return achados[0]||null;
}

// alvo com valor até 5% diferente, pra perguntar "é o mesmo?". Lançamento: até 1 dia de diferença.
// Salário e contas fixas: no mesmo mês da movimentação (conta vencida: até 2 meses antes).
export function alvoParecido(p,usados){
  var mes=p.d.slice(0,7);
  var achados=alvosPerto(p).filter(function(a){
    if(!livre(a,p,usados))return false;
    if(Math.abs(a.valor-p.v)>a.valor*TOLERANCIA+0.005)return false;
    var perto=dias(a.iso,p.d)<=1;
    if(a.tipo==="lanc")return perto;
    if(a.tipo==="conta"&&a.status==="vencida")return perto||a.k<=mes;
    return perto||a.iso.slice(0,7)===mes;
  });
  achados.sort(function(a,b){
    return Math.abs(a.valor-p.v)-Math.abs(b.valor-p.v)||dias(a.iso,p.d)-dias(b.iso,p.d)||ORDEM[a.tipo]-ORDEM[b.tipo];
  });
  return achados[0]||null;
}

export function acharAlvo(chave){
  var partes=String(chave).split("|");
  if(partes.length<3)return null;
  var k=partes[1],id=partes.slice(2).join("|");
  return alvosDoMes(k).filter(function(a){return a.tipo===partes[0]&&a.id===id})[0]||null;
}

// Liga a movimentação p ao alvo, mexendo só no estado em memória (quem chama salva os meses tocados).
// Devolve {l, antes}: l = {tipo, k, id} e antes = o que precisa voltar no "desfazer ligação".
export function aplicarLigacao(p,a){
  esquecerAlvos();
  var d=mesDoc(a.k),antes=null;
  if(a.tipo==="lanc"){
    var l=d.lancamentos.filter(function(x){return x.id===a.id})[0];
    if(!l)return null;
    // ligado, o valor passa a ser o do banco; o antigo fica guardado pro desfazer
    if(Math.abs((+l.valor||0)-p.v)>=0.005){antes={valor:+l.valor||0};l.valor=p.v}
    l.bk=p.id;
  }else if(a.tipo==="pag"){
    if(d.pagos.pag)antes={pago:Object.assign({},d.pagos.pag)};
    d.pagos.pag={data:p.d,valor:p.v,bk:p.id};
  }else if(a.tipo==="conta"){
    if(d.pagos[a.id])antes={pago:Object.assign({},d.pagos[a.id])};
    // pagamento antes do mês da conta não entra em mês nenhum: fica no dia 1
    var data=p.d<a.k+"-01"?a.k+"-01":p.d;
    d.pagos[a.id]={data:data,valor:p.v,bk:p.id};
  }else if(a.tipo==="fixo"){
    d.pagos[chaveFixo(a.id)]={data:p.d,valor:p.v,bk:p.id};
  }else return null;
  return {l:{tipo:a.tipo,k:a.k,id:a.id},antes:antes};
}

// Desfaz o que aplicarLigacao fez (rec = registro da movimentação). Devolve o mês tocado ou null.
export function desfazerNoMes(rec){
  esquecerAlvos();
  var l=rec&&rec.l;
  if(!l||!l.k)return null;
  var d=mesDoc(l.k),tipo=l.tipo||"lanc",antes=rec.antes||null;
  if(tipo==="lanc"){
    var x=d.lancamentos.filter(function(y){return y.id===l.id})[0];
    if(!x)return null;
    if(x.bk===rec.id)delete x.bk;
    delete x.doBanco;
    if(antes&&antes.valor!=null)x.valor=antes.valor;
  }else{
    var chave=tipo==="pag"?"pag":tipo==="fixo"?chaveFixo(l.id):l.id;
    var atual=d.pagos[chave];
    if(atual&&atual.bk&&atual.bk!==rec.id)return null;
    if(antes&&antes.pago)d.pagos[chave]=antes.pago;else delete d.pagos[chave];
  }
  return l.k;
}

// ————— lote de movimentações (busca do dia a dia e importação) —————

var ISO=/^\d{4}-\d{2}-\d{2}$/;

export function entreContas(p){return /same person transfer/i.test(p.c||"")}

// movimentação como o servidor manda → registro guardado em users/{uid}/movimentos/{id}
export function paraRegistro(m){
  return {d:m.data,v:cent(+m.valor),s:m.sentido==="entrada"?"entrada":"saida",t:String(m.descricao||""),
          e:String(m.estabelecimento||""),c:String(m.categoria||""),b:String(m.banco||""),m:String(m.meio||""),
          st:"novo"};
}

// Decide o destino de cada movimentação de [de, ate], sem gravar nada.
// existentes: registros já guardados no período ({id: registro}); naLista: os que esperam na lista "a revisar".
// Devolve {novos: {id: registro (com .alvo se liga sozinho)}, atualizar: {id: {rec, alvo}}, cont}.
// Cada movimentação cai em uma conta só do resumo:
//   anotadas    já estavam na planilha (ligadas agora, ou ligadas/lançadas numa busca anterior)
//   novas       vão pra lista "a revisar"
//   naRevisao   já estavam na lista "a revisar" de uma busca anterior
//   ignoradas   Pix entre as suas contas (ou ignoradas antes)
//   pendentes   o banco ainda não confirmou: entram numa próxima busca
//   antes       anteriores ao piso (mês do saldo inicial, ou início da revisão): ficam de fora
// ligadasAgora conta as que ligam nesta vez (inclusive as que já esperavam na lista).
export function planejarLote(movs,existentes,de,ate,piso,naLista){
  var cont={encontradas:0,anotadas:0,ligadasAgora:0,novas:0,naRevisao:0,ignoradas:0,pendentes:0,antes:0};
  var novos={},atualizar={},usados={},vistos={};
  (movs||[]).forEach(function(m){
    if(!m||!m.id||vistos[m.id])return;
    if(!ISO.test(m.data||"")||m.data<de||m.data>ate||!(+m.valor>0))return;
    vistos[m.id]=1;cont.encontradas++;
    var ex=existentes[m.id];
    if(ex){
      if(ex.st==="ignorado")cont.ignoradas++;
      else if(ex.st!=="novo")cont.anotadas++;
      else{
        var ae=alvoIgual(ex,usados);
        if(ae){usados[chaveAlvo(ae)]=ex.id;atualizar[ex.id]={rec:ex,alvo:ae};cont.anotadas++;cont.ligadasAgora++}
        else cont.naRevisao++;
      }
      return;
    }
    if(m.data<piso){cont.antes++;return}
    if(m.status==="PENDING"){cont.pendentes++;return}      // espera o banco confirmar
    var p=paraRegistro(m);
    if(entreContas(p)){p.st="ignorado";p.mot="entre suas contas";cont.ignoradas++}
    else{
      var a=alvoIgual(Object.assign({id:m.id},p),usados);
      if(a){usados[chaveAlvo(a)]=m.id;p.alvo=a;cont.anotadas++;cont.ligadasAgora++}
      else cont.novas++;
    }
    novos[m.id]=p;
  });
  // o que já esperava na lista "a revisar" e agora foi anotado à mão também liga sozinho
  Object.keys(naLista||{}).forEach(function(id){
    if(atualizar[id]||vistos[id])return;
    var rec=naLista[id],a=alvoIgual(rec,usados);
    if(a){usados[chaveAlvo(a)]=id;atualizar[id]={rec:rec,alvo:a};cont.ligadasAgora++}
  });
  return {novos:novos,atualizar:atualizar,cont:cont};
}
