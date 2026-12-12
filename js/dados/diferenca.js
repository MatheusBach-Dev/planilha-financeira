import {calcular, inicialDe, pendencias, serieDoFixo} from "../core/calculo.js";
import {HOJE_DIA, HOJE_ISO, HOJE_KEY, cent, isoData, key, parseKey, somaMes} from "../core/datas.js";
import {mesDoc, state} from "../core/estado.js";
import {adicionarLancamento, removerLancamento} from "../core/lancamentos.js";
import {money} from "../core/formato.js";
import {bancos, pendentes} from "./bancos.js";
import {alvoParecido, chaveAlvo} from "./conciliacao.js";
import {salvarMes} from "./persistencia.js";
import {sessao} from "./sessao.js";

// Por que o saldo do app não bate com o do banco (topo da aba Bancos).
//
//   banco  soma das contas correntes e poupanças, como o Meu Pluggy mandou (até 24 h de atraso)
//   app    saldo da planilha no fim de hoje (a mesma linha de hoje da aba saldos)
//   dif    app − banco: positivo quando o app está acima do banco
//
// dif se divide em três partes, que somam dif:
//   revisar  o que o banco já tem e espera na lista "a revisar": some quando a pessoa lança ou liga
//   recente  o que o app tem desde o dia em que o banco atualizou e ainda não foi conferido com ele:
//            deve aparecer no banco na próxima atualização
//   resto    o que o app não sabe explicar. É o que "acertar com o banco" lança.

export var DESC_ACERTO="acerto com o banco";

function contasComSaldo(){
  return Object.keys(bancos.contas).map(function(id){return bancos.contas[id]})
    .filter(function(c){return c.tipo!=="cartao"&&typeof c.saldo==="number"});
}

// saldo da planilha no fim do dia de hoje
export function saldoAppHoje(){
  var r=calcular(HOJE_KEY,inicialDe(HOJE_KEY)),l=r.linhas[HOJE_DIA-1];
  return l?l.saldo:r.final;
}

// dia da atualização mais antiga entre as contas: o que o app tem desde esse dia pode não ter chegado no banco
function diaDoBanco(contas){
  var menor=null;
  contas.forEach(function(c){
    var t=c.atualizadoEm?new Date(c.atualizadoEm).getTime():NaN;
    if(!isNaN(t)&&(menor===null||t<menor))menor=t;
  });
  if(menor===null)return HOJE_ISO;
  var d=new Date(menor),iso=isoData(d.getFullYear(),d.getMonth(),d.getDate());
  return iso>HOJE_ISO?HOJE_ISO:iso;
}

// Quanto o saldo do app de hoje muda quando a movimentação p sai da lista do jeito que a lista sugere:
// "é o mesmo" quando a planilha tem algo parecido, "lançar" quando não tem.
// usados: alvos já tomados por outra movimentação (cada item da planilha liga com uma só).
function efeitoRevisar(p,usados){
  var s=p.s==="entrada"?1:-1,a=alvoParecido(p,usados);
  if(!a)return s*p.v;
  usados[chaveAlvo(a)]=p.id;
  var jaConta=a.iso<=HOJE_ISO;
  // lançamento e salário ficam com o valor do banco, no mesmo dia
  if(a.tipo==="lanc"||a.tipo==="pag")return jaConta?s*(p.v-a.valor):0;
  // conta fixa ligada fica paga na data do banco; vencida (ou que vence depois de hoje) ainda não saía do saldo
  if(a.tipo==="conta"&&a.status!=="auto"){
    var antes=(a.status==="pago"||a.status==="aberta")&&jaConta?a.valor:0;
    return s*(p.v-antes);
  }
  return 0;   // conta fixa sem check-in só guarda o vínculo
}

// a mesma chave que conciliacao.js dá ao item, pra saber se ele já está esperando uma movimentação da lista
function chaveDoItem(it,k){
  if(it.pagamento)return "pag|"+k+"|pag";
  if(it.chave)return "conta|"+(it.mesConta||k)+"|"+it.chave;
  if(it.fixo){
    var f=(state.config.fixos||[]).filter(function(x){return "fix:"+x.id===it.id})[0];
    return f?"fixo|"+k+"|"+serieDoFixo(f):"";
  }
  return "lanc|"+k+"|"+it.id;
}

// soma (entrada +, o resto −) do que o app tem de desde até hoje sem ligação com o banco
function semConferir(desde,usados){
  var tot=0,pk=parseKey(desde.slice(0,7)),k=desde.slice(0,7),g=0;
  while(k<=HOJE_KEY&&g++<24){
    var r=calcular(k,inicialDe(k)),mes=k;
    r.linhas.forEach(function(l){
      var iso=isoData(pk.y,pk.m,l.dia);
      if(iso<desde||iso>HOJE_ISO)return;
      l.itens.forEach(function(it){
        if(it.bk||it.acerto||usados[chaveDoItem(it,mes)])return;
        tot+=(it.tipo==="entrada"?1:-1)*(+it.valor||0);
      });
    });
    pk=somaMes(pk,1);k=key(pk.y,pk.m);
  }
  return tot;
}

// null quando nenhuma conta corrente ou poupança tem saldo
export function diferencaBanco(){
  var contas=contasComSaldo();
  if(!contas.length)return null;
  var banco=cent(contas.reduce(function(s,c){return s+c.saldo},0));
  var app=cent(saldoAppHoje()),dif=cent(app-banco);
  var desde=diaDoBanco(contas),usados={},revisar=0;
  var lista=pendentes("novo");
  // cada parte é quanto ela empurra o app pra cima do banco
  lista.forEach(function(p){revisar-=efeitoRevisar(p,usados)});
  revisar=cent(revisar);
  var recente=cent(semConferir(desde,usados));
  return {banco:banco,app:app,dif:dif,desde:desde,
          revisar:{n:lista.length,valor:revisar},recente:recente,resto:cent(dif-revisar-recente),
          vencidas:cent(pendencias().total)};
}

// Lança hoje a parte sem explicação: saída quando o app está acima do banco, entrada quando está abaixo.
// Se já tem um acerto hoje, soma nele. esperado = o resto que a pessoa viu na tela: se mudou nesse
// meio-tempo (chegou movimentação, o banco atualizou), não lança.
export function acertarComBanco(esperado){
  if(sessao.readOnly)return {ok:false,msg:"Você tem acesso só de leitura aqui."};
  var d=diferencaBanco();
  if(!d)return {ok:false,msg:"Nenhuma conta com saldo pra comparar."};
  if(Math.abs(d.resto-esperado)>=0.01)return {ok:false,msg:"A diferença mudou. Confira de novo antes de acertar."};
  var v=cent(-d.resto);   // quanto o saldo do app muda
  if(Math.abs(v)<0.01)return {ok:false,msg:"Já está batendo com o banco."};
  var doc=mesDoc(HOJE_KEY);
  var ex=doc.lancamentos.filter(function(l){return l.acerto&&+l.dia===HOJE_DIA})[0];
  if(ex){
    var total=cent((ex.tipo==="entrada"?1:-1)*(+ex.valor||0)+v);
    if(Math.abs(total)<0.01)removerLancamento(HOJE_KEY,ex.id);
    else{ex.tipo=total>0?"entrada":"saida";ex.valor=Math.abs(total)}
  }else{
    adicionarLancamento(HOJE_KEY,{desc:DESC_ACERTO,dia:HOJE_DIA,tipo:v>0?"entrada":"saida",valor:Math.abs(v),acerto:true});
  }
  salvarMes(HOJE_KEY);
  return {ok:true,msg:"Acerto lançado: "+(v>0?"entrada":"saída")+" de "+money(Math.abs(v))+" hoje."};
}
