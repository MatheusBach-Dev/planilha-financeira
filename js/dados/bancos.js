import {HOJE_ISO, HOJE_KEY, hoje, isoData, key, maisDias} from "../core/datas.js";
import {state} from "../core/estado.js";
import {adicionarLancamento} from "../core/lancamentos.js";
import {acharAlvo, alvoParecido, aplicarLigacao, chaveAlvo, dataDe, desfazerNoMes, entreContas, planejarLote} from "./conciliacao.js";
import {salvarMes} from "./persistencia.js";
import {sessao} from "./sessao.js";

// Ligação com os bancos (Meu Pluggy). O servidor só LÊ as movimentações (api/pluggy-movimentos.js);
// quem guarda é o app, com o login da pessoa, na pasta dela no Firestore.
//
// users/{uid}/config/bancos
//   ativo, desde ("aaaa-mm-dd": a busca do dia a dia não traz nada antes), buscaEm (ms da última busca),
//   conexoes: [...], regras: {chave do estabelecimento: {tipo, desc, cat}}  (o que a pessoa escolheu da última vez)
// users/{uid}/movimentos/{id da transação no banco}   um documento por movimentação, pra sempre:
//   buscar o mesmo período de novo nunca duplica nem traz de volta o que já foi revisado.
//   d (data), v (valor), s ("entrada"|"saida"), t (descrição do banco), e (estabelecimento),
//   c (categoria da Pluggy), b (banco), m (meio), em (ms da última mudança),
//   st: "novo" (a revisar) | "lancado" (virou lançamento) | "ligado" (já estava na planilha) | "ignorado",
//   mot (por que foi ignorado), l ({tipo, k, id} do que ela está ligada; ver conciliacao.js),
//   antes (o que volta no "desfazer ligação"), nao (alvos que a pessoa desligou: não liga de novo neles)
// users/{uid}/contas/{id da conta na Pluggy}   retrato de cada conta, regravado a cada busca (aba Bancos):
//   banco, tipo ("corrente"|"poupanca"|"cartao"), nome, final (4 últimos dígitos: nunca o número todo nem CPF),
//   saldo (corrente e poupança: disponível; cartão: fatura aberta), atualizadoEm (updatedAt da Pluggy),
//   conexao (id do item), gravadoEm; cartão também: limiteDisponivel, limite, vencimento ("aaaa-mm-dd")
//
// Na planilha, o que está ligado guarda o id do banco em "bk": no lançamento, ou em pagos[...] do mês
// (salário, contas fixas).

export var bancos={cfg:null,carregado:false,buscando:false,erro:null,erroRegra:false,
                   novos:{},ignoradas:null,carregandoIgn:false,contas:{}};

var INTERVALO=30*60000;      // ao abrir o app, busca de novo se a última busca foi há mais de 30 min
var JANELA=30;               // dias pra trás que cada busca do dia a dia olha
var LOTE=200;                // registros por transação do Firestore (o limite é 500)
var SO_LEITURA={ok:false,msg:"Você tem acesso só de leitura aqui."};
var ISO=/^\d{4}-\d{2}-\d{2}$/;

function fs(){return sessao.api.fs}
function ref(){return fs().doc(sessao.fsdb,"users",sessao.usuarioId,"config","bancos")}
function colMov(){return fs().collection(sessao.fsdb,"users",sessao.usuarioId,"movimentos")}
function refMov(id){return fs().doc(sessao.fsdb,"users",sessao.usuarioId,"movimentos",id)}
function colContas(){return fs().collection(sessao.fsdb,"users",sessao.usuarioId,"contas")}
function refConta(id){return fs().doc(sessao.fsdb,"users",sessao.usuarioId,"contas",id)}

function isoDe(dt){return isoData(dt.getFullYear(),dt.getMonth(),dt.getDate())}

// nada do banco entra antes do mês do saldo inicial: mudaria o ponto de partida de todos os saldos
export function pisoSaldo(){return (state.config.saldoInicialMes||HOJE_KEY)+"-01"}

// ————— servidor —————

function pedirServidor(caminho,corpo){
  if(!sessao.user)return Promise.resolve({ok:false,status:0,dados:{erro:"login"}});
  return sessao.user.getIdToken().then(function(token){
    return fetch(caminho,{
      method:"POST",
      headers:{"Content-Type":"application/json","Authorization":"Bearer "+token},
      body:JSON.stringify(corpo)
    });
  }).then(function(r){
    return r.json().catch(function(){return null}).then(function(d){
      return {ok:r.ok&&!!d,status:r.status,dados:d||{erro:"sem_servidor"}};
    });
  }).catch(function(){return {ok:false,status:0,dados:{erro:"rede"}}});
}

// tela de teste da fase (a): devolve sempre {ok, status, dados}
export function testarBancos(corpo){return pedirServidor("/api/pluggy-teste",corpo)}

// ————— sugestão: tipo, nome e categoria —————

var PREFIXO=/^(compra\s+(no\s+)?d[eé]bito|compra\s+no\s+cr[eé]dito|pagamento\s+de\s+pix(\s+qr\s+code)?|pix\s+(enviado|recebido)|pagamento\s+de\s+boleto|pagamento|transfer[eê]ncia\s+(enviada|recebida)|ted\s+(enviada|recebida)|ted|doc)\b\s*[-:–]?\s*/i;
var SUFIXO=/[\s,]+(ltda|s\.?\s?a|me|eireli|epp|tecnologia|servicos|serviços|comercio|comércio)\.?$/i;
var MINUSCULAS={de:1,da:1,do:1,das:1,dos:1,e:1};

export function limparDesc(t){
  var s=String(t||"").replace(PREFIXO,"").trim();
  for(var i=0;i<3;i++)s=s.replace(SUFIXO,"").trim();
  if(s&&s===s.toUpperCase()){
    s=s.toLowerCase().split(/\s+/).map(function(p,i){
      return i&&MINUSCULAS[p]?p:p.charAt(0).toUpperCase()+p.slice(1);
    }).join(" ");
  }
  return (s||String(t||"").trim()||"banco").slice(0,60);
}

// mesma loja ou mesma pessoa do Pix dá a mesma chave, independente de número de pedido ou data
export function chaveRegra(p){
  var base=p.e||String(p.t||"").replace(PREFIXO,"");
  return base.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"")
    .replace(/[^a-z]+/g," ").replace(/\b(ltda|sa|s a|me|eireli|epp)\b/g," ").replace(/\s+/g," ").trim().slice(0,40);
}

// categoria da Pluggy (em inglês) → tipo e categoria do app. A ordem importa: "taxi" antes de "tax".
var MAPA=[
  [/groceries|supermarket/i,"diario","Mercado"],
  [/eating out|restaurant|food delivery|bakery|coffee|\bbars?\b/i,"diario","Comida"],
  [/taxi|ride.hailing|transport|fuel|gas station|parking|toll|mobility/i,"diario","Transporte"],
  [/pharmacy|drugstore|health|hospital|doctor|dentist|clinic/i,"diario","Saúde"],
  [/clothing|apparel/i,"diario","Roupa"],
  [/gym|sport|fitness/i,"diario","Esporte"],
  [/\bpets?\b/i,"diario","Pet"],
  [/beauty|salon|barber/i,"diario","Beleza"],
  [/education|university|school|course|tuition/i,"saida","Educação"],
  [/\brent\b|housing|condominium/i,"saida","Aluguel"],
  [/electricity|water|utilities|\bgas\b/i,"saida","Contas de casa"],
  [/telecom|internet|mobile|phone|cable/i,"saida","Internet e telefone"],
  [/streaming|subscription|digital services|software/i,"saida","Assinaturas"],
  [/insurance/i,"saida","Seguro"],
  [/\btax(es)?\b|government/i,"saida","Impostos"],
  [/credit card/i,"saida","Fatura do cartão"],
  [/loan|financing|installment/i,"saida","Parcela ou empréstimo"],
  [/investment|savings/i,"economia","Renda fixa"]
];

export {entreContas};

export function sugestao(p){
  var regra=bancos.cfg&&bancos.cfg.regras&&bancos.cfg.regras[chaveRegra(p)];
  if(regra&&regra.tipo&&((regra.tipo==="entrada")===(p.s==="entrada")))
    return {tipo:regra.tipo,desc:regra.desc||limparDesc(p.e||p.t),cat:regra.cat||"",aprendida:true};
  // no Pix o "estabelecimento" costuma ser só a razão social; a descrição traz o nome que a pessoa reconhece
  var desc=limparDesc(p.e&&!/pix/i.test(p.m||"")?p.e:p.t);
  if(p.s==="entrada"){
    if(/salary|payroll/i.test(p.c||""))return {tipo:"entrada",desc:desc,cat:"Salário"};
    if(/investment/i.test(p.c||""))return {tipo:"entrada",desc:desc,cat:"Outros"};
    return {tipo:"entrada",desc:desc,cat:""};
  }
  for(var i=0;i<MAPA.length;i++){
    if(MAPA[i][0].test(p.c||""))return {tipo:MAPA[i][1],desc:desc,cat:MAPA[i][2]};
  }
  return {tipo:"diario",desc:desc,cat:""};
}

// o que talvez já esteja na planilha, com valor até 5% diferente: pergunta "é o mesmo?"
export function parecido(p){return alvoParecido(p)}

// ————— leitura —————

function lerSnap(snap){
  var out={};
  snap.forEach(function(x){out[x.id]=Object.assign({id:x.id},x.data())});
  return out;
}

// a conciliação mexe nos meses e salva o mês inteiro: só roda depois que os meses e as configurações
// chegaram do Firestore, senão gravaria uma cópia velha por cima
function dadosProntos(){return !!(sessao.syncMeses&&sessao.syncConfig)}

var aoPronto=null;

// firebase.js avisa quando os meses ou as configurações chegam
export function mesesCarregados(){if(aoPronto)aoPronto()}

export function assinarBancos(aoMudar){
  var F=fs();
  bancos.cfg=null;bancos.carregado=false;bancos.erroRegra=false;bancos.erro=null;
  bancos.novos={};bancos.ignoradas=null;bancos.contas={};migrando=false;
  var cfgPronto=false,novosProntos=false;
  function pronto(){
    if(!cfgPronto||!novosProntos)return;
    bancos.carregado=true;
    if(!dadosProntos())return;
    if(bancos.cfg&&bancos.cfg.pend&&Object.keys(bancos.cfg.pend).length)migrar(bancos.cfg.pend,aoMudar);
    else if(bancos.cfg&&bancos.cfg.ativo)sincronizarBancos(false,aoMudar);
  }
  aoPronto=pronto;
  function falhou(e){
    bancos.carregado=true;
    bancos.erroRegra=!!(e&&e.code==="permission-denied");
    aoMudar();
  }
  var a=F.onSnapshot(ref(),function(snap){
    bancos.cfg=snap.exists()?snap.data():null;
    bancos.erroRegra=false;cfgPronto=true;
    pronto();aoMudar();
  },falhou);
  var b=F.onSnapshot(F.query(colMov(),F.where("st","==","novo")),function(snap){
    bancos.novos=lerSnap(snap);novosProntos=true;
    pronto();aoMudar();
  },falhou);
  // a aba Bancos lê daqui: abre na hora, sem esperar a Pluggy
  var c=F.onSnapshot(colContas(),function(snap){
    bancos.contas=lerSnap(snap);
    aoMudar();
  },falhou);
  return function(){a();b();c();aoPronto=null};
}

// ————— formato antigo: tudo num mapa "pend" dentro de config/bancos —————
// Passa cada item pra um documento em movimentos/ e marca "bk" nos lançamentos que já estavam ligados.

var migrando=false;

function migrar(pend,aoMudar){
  if(migrando||sessao.readOnly)return;
  migrando=true;
  var escritas=[],tocados={};
  Object.keys(pend).forEach(function(id){
    var p=Object.assign({},pend[id]);
    if(p.l&&!p.l.tipo)p.l=Object.assign({tipo:"lanc"},p.l);
    if((p.st==="lancado"||p.st==="ligado")&&p.l&&p.l.k&&p.l.tipo==="lanc"){
      var doc=state.meses[p.l.k],l=doc&&(doc.lancamentos||[]).filter(function(x){return x.id===p.l.id})[0];
      if(l&&!l.bk){l.bk=id;if(p.st==="lancado")l.doBanco=true;tocados[p.l.k]=1}
    }
    escritas.push({id:id,dados:p,criar:true});
  });
  Object.keys(tocados).forEach(salvarMes);
  gravarRegistros(escritas).then(function(){
    return fs().updateDoc(ref(),{pend:fs().deleteField()});
  }).then(function(){
    migrando=false;
    if(bancos.cfg&&bancos.cfg.ativo)sincronizarBancos(false,aoMudar);
  }).catch(function(e){
    migrando=false;
    bancos.erro=erroGravar(e);aoMudar();
  });
}

// ————— conciliação e gravação —————

function lerExistentes(de,ate){
  var F=fs();
  return F.getDocs(F.query(colMov(),F.where("d",">=",de),F.where("d","<=",ate))).then(lerSnap);
}

function planejar(movs,existentes,de,ate,piso){
  return planejarLote(movs,existentes,de,ate,piso,bancos.novos);
}

// grava em lotes; cada registro novo só é criado se ainda não existe, e só muda o que ainda está "a revisar"
function gravarRegistros(escritas){
  var F=fs(),lotes=[];
  for(var i=0;i<escritas.length;i+=LOTE)lotes.push(escritas.slice(i,i+LOTE));
  return lotes.reduce(function(prom,lote){
    return prom.then(function(){
      return F.runTransaction(sessao.fsdb,function(tx){
        return Promise.all(lote.map(function(w){return tx.get(refMov(w.id))})).then(function(snaps){
          snaps.forEach(function(s,j){
            var w=lote[j];
            if(w.criar){if(!s.exists())tx.set(refMov(w.id),w.dados)}
            else if(s.exists()&&s.data().st==="novo")tx.update(refMov(w.id),w.dados);
          });
        });
      });
    });
  },Promise.resolve());
}

// liga na planilha o que o plano achou, salva os meses tocados e grava os registros
function aplicar(plano){
  var agora=Date.now(),tocados={},escritas=[];
  Object.keys(plano.novos).forEach(function(id){
    var p=plano.novos[id],alvo=p.alvo;
    delete p.alvo;
    if(alvo){
      var r=aplicarLigacao(Object.assign({id:id},p),alvo);
      if(r){p.st="ligado";p.l=r.l;if(r.antes)p.antes=r.antes;tocados[r.l.k]=1}
    }
    p.em=agora;
    escritas.push({id:id,dados:p,criar:true});
  });
  Object.keys(plano.atualizar).forEach(function(id){
    var x=plano.atualizar[id],r=aplicarLigacao(x.rec,x.alvo);
    if(!r)return;
    tocados[r.l.k]=1;
    var campos={st:"ligado",l:r.l,em:agora};
    if(r.antes)campos.antes=r.antes;
    escritas.push({id:id,dados:campos,criar:false});
  });
  Object.keys(tocados).forEach(salvarMes);
  return gravarRegistros(escritas);
}

function conciliar(movs,de,ate,piso){
  if(!dadosProntos())return Promise.reject({code:"carregando"});
  return lerExistentes(de,ate).then(function(ex){
    var plano=planejar(movs,ex,de,ate,piso);
    return aplicar(plano).then(function(){return plano.cont});
  });
}

// ————— busca do dia a dia —————

var ERROS={
  login:"Entre na sua conta pra buscar no banco.",
  sem_servidor:"O servidor não respondeu. A busca só funciona no site publicado na Vercel.",
  rede:"Sem conexão agora. Tente de novo.",
  regra:"O Firestore não deixou gravar as movimentações. Confira a regra no console do Firebase (docs/bancos.md).",
  login_indisponivel:"Não deu pra conferir o login agora. Tente de novo.",
  carregando:"Seus dados ainda estão carregando. Tente de novo em alguns segundos."
};

export function textoErro(d){
  d=d||{};
  if(d.erro==="sem_config")return "Falta configurar na Vercel: "+(d.falta||[]).join(", ")+"."+
    (d.seuUid?" O uid desta conta é "+d.seuUid+".":"");
  if(d.erro==="sem_acesso")return "Esta conta ainda não tem banco ligado."+
    (d.seuUid?" Pra ligar, ponha o uid "+d.seuUid+" em PLUGGY_APPS na Vercel.":"");
  if(d.erro==="config_invalida")return "A configuração na Vercel está com problema: "+(d.detalhe||"PLUGGY_APPS")+".";
  if(d.erro==="periodo")return d.detalhe||"Período inválido.";
  if(d.erro==="pluggy")return "A Pluggy recusou o pedido: "+(d.detalhe||"sem detalhe")+".";
  return ERROS[d.erro]||"Não deu certo ("+(d.erro||"erro")+").";
}

function erroGravar(e){
  var c=e&&e.code;
  return textoErro({erro:c==="permission-denied"?"regra":c==="carregando"?"carregando":"rede"});
}

function janela(desde){
  var min=isoDe(maisDias(hoje,-JANELA));
  return desde&&desde>min?desde:min;
}

// ————— retrato das contas (aba Bancos) —————

var TIPOS_CONTA={corrente:1,poupanca:1,cartao:1};

function numOuNulo(v){return typeof v==="number"&&isFinite(v)?Math.round(v*100)/100:null}

// só os campos combinados, mesmo que o servidor mande mais
function limparConta(x){
  var r={conexao:String(x.conexao||""),banco:String(x.banco||"banco").slice(0,40),
         tipo:TIPOS_CONTA[x.tipo]?x.tipo:"corrente",nome:String(x.nome||"").slice(0,60),
         final:String(x.final||"").replace(/\D/g,"").slice(-4),saldo:numOuNulo(x.saldo),
         atualizadoEm:x.atualizadoEm?String(x.atualizadoEm).slice(0,40):null,gravadoEm:Date.now()};
  if(r.tipo==="cartao"){
    r.limiteDisponivel=numOuNulo(x.limiteDisponivel);r.limite=numOuNulo(x.limite);
    r.vencimento=ISO.test(String(x.vencimento||""))?x.vencimento:null;
  }
  return r;
}

// Regrava o retrato de cada conta. Some da aba a conta de uma conexão que não existe mais, ou que a
// conexão leu sem erro e não trouxe (conta encerrada); conexão com erro mantém o último retrato.
function gravarContas(contas,conexoes){
  var F=fs(),novas={},todas={},semErro={};
  (conexoes||[]).forEach(function(x){if(x&&x.id){todas[x.id]=1;if(!x.erro)semErro[x.id]=1}});
  var proms=(contas||[]).filter(function(x){return x&&x.id&&/^[\w-]{1,80}$/.test(String(x.id))}).map(function(x){
    novas[x.id]=1;
    return F.setDoc(refConta(String(x.id)),limparConta(x));
  });
  Object.keys(bancos.contas).forEach(function(id){
    var cx=bancos.contas[id].conexao;
    if(novas[id])return;
    if(!todas[cx]||semErro[cx])proms.push(F.deleteDoc(refConta(id)));
  });
  return Promise.all(proms);
}

function buscarEConciliar(desde){
  return pedirServidor("/api/pluggy-movimentos",{desde:janela(desde)}).then(function(r){
    if(!r.ok)return {ok:false,msg:textoErro(r.dados)};
    var piso=pisoSaldo();
    if(desde>piso)piso=desde;
    return conciliar(r.dados.movimentos,r.dados.de,r.dados.ate,piso).then(function(cont){
      return gravarContas(r.dados.contas,r.dados.conexoes).then(function(){
        return {ok:true,cont:cont,conexoes:r.dados.conexoes||[]};
      });
    });
  });
}

// forcar=true ignora o intervalo de 30 min. Devolve {ok, novos, ligadas, msg}
export function sincronizarBancos(forcar,aoMudar){
  var c=bancos.cfg;
  if(!c||!c.ativo||bancos.buscando||migrando||sessao.readOnly)return Promise.resolve({ok:false,novos:0});
  if(!forcar&&Date.now()-(+c.buscaEm||0)<INTERVALO)return Promise.resolve({ok:true,novos:0});
  bancos.buscando=true;bancos.erro=null;
  if(aoMudar)aoMudar();
  return buscarEConciliar(c.desde).then(function(r){
    if(!r.ok){bancos.erro=r.msg;return {ok:false,novos:0,msg:r.msg}}
    return fs().setDoc(ref(),{buscaEm:Date.now(),conexoes:r.conexoes},{merge:true}).then(function(){
      return {ok:true,novos:r.cont.novas,ligadas:r.cont.ligadasAgora};
    });
  }).catch(function(e){
    bancos.erro=erroGravar(e);
    return {ok:false,novos:0,msg:bancos.erro};
  }).then(function(res){
    bancos.buscando=false;
    if(aoMudar)aoMudar();
    return res;
  });
}

// liga a revisão automática: o servidor confere a conta antes de qualquer gravação
export function ligarBancos(desde,aoMudar){
  if(sessao.readOnly)return Promise.resolve(SO_LEITURA);
  if(!ISO.test(desde||""))return Promise.resolve({ok:false,msg:"Escolha a data de início."});
  if(desde>HOJE_ISO)desde=HOJE_ISO;
  bancos.buscando=true;bancos.erro=null;aoMudar();
  return buscarEConciliar(desde).then(function(r){
    if(!r.ok)return r;
    return fs().setDoc(ref(),{ativo:true,desde:desde,buscaEm:Date.now(),conexoes:r.conexoes},{merge:true}).then(function(){
      var n=r.cont.novas,l=r.cont.ligadasAgora;
      return {ok:true,msg:(n?n+(n===1?" movimentação chegou":" movimentações chegaram")+" pra revisar.":"Ligado. Nada novo pra revisar agora.")+
        (l?" "+l+(l===1?" já estava anotada e foi conferida.":" já estavam anotadas e foram conferidas."):"")};
    });
  }).catch(function(e){
    return {ok:false,msg:erroGravar(e)};
  }).then(function(res){
    bancos.buscando=false;
    if(!res.ok)bancos.erro=res.msg;
    aoMudar();
    return res;
  });
}

export function desligarBancos(){
  if(sessao.readOnly)return Promise.resolve(SO_LEITURA);
  return fs().setDoc(ref(),{ativo:false},{merge:true})
    .then(function(){return {ok:true,msg:"Busca automática desligada."}})
    .catch(function(e){return {ok:false,msg:erroGravar(e)}});
}

// ————— importar histórico —————

// de: no máximo 12 meses atrás e nunca antes do mês do saldo inicial; até: no máximo hoje
export function limitesImportacao(){
  var d12=isoDe(new Date(hoje.getFullYear()-1,hoje.getMonth(),hoje.getDate()));
  var piso=pisoSaldo();
  return {min:piso>d12?piso:d12,max:HOJE_ISO,piso:piso,doze:d12};
}

// um pedaço por mês do calendário: o servidor busca no máximo um mês por chamada
export function mesesDoPeriodo(de,ate){
  var out=[],ini=de;
  while(ini<=ate&&out.length<24){
    var dt=dataDe(ini),fim=isoDe(new Date(dt.getFullYear(),dt.getMonth()+1,0));
    if(fim>ate)fim=ate;
    out.push({de:ini,ate:fim});
    ini=isoDe(new Date(dt.getFullYear(),dt.getMonth()+1,1));
  }
  return out;
}

export function validarPeriodo(de,ate){
  var lim=limitesImportacao();
  if(!ISO.test(de||"")||!ISO.test(ate||""))return "Escolha as duas datas.";
  if(de>ate)return "A data inicial é depois da final.";
  if(ate>lim.max)return "A data final pode ser no máximo hoje.";
  if(de<lim.piso)return "Antes de "+lim.piso.split("-").reverse().join("/")+" não dá: o seu saldo inicial começa nesse mês.";
  if(de<lim.doze)return "A data inicial pode ser no máximo 12 meses atrás.";
  return "";
}

// Busca mês a mês, em sequência, e devolve o resumo sem gravar nada.
// progresso({feito, total, mes}) é chamado antes de cada mês.
// Devolve {ok, msg} ou {ok:true, dados, resumo, avisos}; dados vai pra confirmarImportacao.
export function buscarPeriodo(de,ate,progresso){
  if(sessao.readOnly)return Promise.resolve(SO_LEITURA);
  if(!dadosProntos())return Promise.resolve({ok:false,msg:ERROS.carregando});
  var erro=validarPeriodo(de,ate);
  if(erro)return Promise.resolve({ok:false,msg:erro});
  var partes=mesesDoPeriodo(de,ate),movs=[],avisos=[],cortado=false;
  function aviso(t){if(avisos.indexOf(t)<0)avisos.push(t)}
  function mes(i){
    if(i>=partes.length)return Promise.resolve(null);
    var pt=partes[i];
    if(progresso)progresso({feito:i,total:partes.length,mes:pt.de.slice(0,7)});
    return pedirServidor("/api/pluggy-movimentos",{de:pt.de,ate:pt.ate}).then(function(r){
      if(!r.ok)return {mes:pt.de.slice(0,7),msg:textoErro(r.dados)};
      movs=movs.concat(r.dados.movimentos||[]);
      if(r.dados.cortado)cortado=true;
      (r.dados.conexoes||[]).forEach(function(x){
        if(x.erro)aviso((x.bancos&&x.bancos.length?x.bancos.join(" e "):"Uma conexão")+": "+x.erro);
      });
      return mes(i+1);
    });
  }
  return mes(0).then(function(falha){
    if(falha)return {ok:false,msg:"Parou em "+falha.mes.split("-").reverse().join("/")+": "+falha.msg};
    if(cortado)aviso("Algum mês tinha movimentação demais e veio cortado. Busque um período menor.");
    if(progresso)progresso({feito:partes.length,total:partes.length,mes:""});
    return lerExistentes(de,ate).then(function(ex){
      var plano=planejar(movs,ex,de,ate,pisoSaldo());
      return {ok:true,dados:{de:de,ate:ate,movs:movs},resumo:plano.cont,avisos:avisos};
    });
  }).catch(function(e){return {ok:false,msg:erroGravar(e)}});
}

// grava o que buscarPeriodo achou (refaz a conta com a planilha de agora, que pode ter mudado)
export function confirmarImportacao(dados){
  if(sessao.readOnly)return Promise.resolve(SO_LEITURA);
  return conciliar(dados.movs,dados.de,dados.ate,pisoSaldo())
    .then(function(cont){return {ok:true,resumo:cont}})
    .catch(function(e){return {ok:false,msg:erroGravar(e)}});
}

// ————— revisar —————

function porData(a,b){return a.d<b.d?1:a.d>b.d?-1:a.id<b.id?-1:1}

export function pendentes(st){
  if(st==="ignorado")return (bancos.ignoradas||[]).slice();
  return Object.keys(bancos.novos).map(function(id){return bancos.novos[id]}).sort(porData);
}

export function carregarIgnoradas(aoMudar){
  var F=fs();
  if(bancos.carregandoIgn)return Promise.resolve();
  bancos.carregandoIgn=true;
  return F.getDocs(F.query(colMov(),F.where("st","==","ignorado"))).then(function(snap){
    var m=lerSnap(snap);
    bancos.ignoradas=Object.keys(m).map(function(id){return m[id]}).sort(porData);
  }).catch(function(e){bancos.erro=erroGravar(e)}).then(function(){
    bancos.carregandoIgn=false;
    if(aoMudar)aoMudar();
  });
}

// muda campos de um registro (null apaga o campo) e já mostra mudado; o snapshot confirma em seguida
function mudarRegistro(id,campos){
  var F=fs(),dados={};
  Object.keys(campos).forEach(function(c){dados[c]=campos[c]===null?F.deleteField():campos[c]});
  var p=bancos.novos[id]||(bancos.ignoradas||[]).filter(function(x){return x.id===id})[0];
  if(p){
    var novo=Object.assign({},p);
    Object.keys(campos).forEach(function(c){if(campos[c]===null)delete novo[c];else novo[c]=campos[c]});
    if(novo.st==="novo")bancos.novos[id]=novo;else delete bancos.novos[id];
    if(bancos.ignoradas){
      bancos.ignoradas=bancos.ignoradas.filter(function(x){return x.id!==id});
      if(novo.st==="ignorado"){bancos.ignoradas.push(novo);bancos.ignoradas.sort(porData)}
    }
  }
  return F.updateDoc(refMov(id),dados);
}

function guardarRegra(chave,regra){
  if(!chave)return Promise.resolve();
  if(bancos.cfg){bancos.cfg.regras=bancos.cfg.regras||{};bancos.cfg.regras[chave]=regra}
  var r={};r[chave]=regra;
  return fs().setDoc(ref(),{regras:r},{merge:true});
}

var TIPOS={diario:1,saida:1,entrada:1,economia:1};

// escolha: {tipo, desc, cat}. Lança no mês da data do banco e guarda a escolha pra próxima vez.
// Devolve {ok, msg, gravado}: gravado é a promessa da marcação no Firestore.
export function lancarPendente(id,escolha){
  if(sessao.readOnly)return SO_LEITURA;
  var p=bancos.novos[id];
  if(!p)return {ok:false,msg:"Essa movimentação já foi revisada."};
  var tipo=TIPOS[escolha.tipo]?escolha.tipo:"diario";
  var desc=String(escolha.desc||"").trim().slice(0,60)||limparDesc(p.t);
  var dt=dataDe(p.d),k=key(dt.getFullYear(),dt.getMonth());
  var novo=adicionarLancamento(k,{desc:desc,dia:dt.getDate(),tipo:tipo,valor:p.v,cartao:false,cat:escolha.cat||"",bk:id,doBanco:true});
  salvarMes(k);
  var gravado=Promise.all([
    mudarRegistro(id,{st:"lancado",l:{tipo:"lanc",k:k,id:novo.id},em:Date.now()}),
    guardarRegra(chaveRegra(p),{tipo:tipo,desc:desc,cat:escolha.cat||""})
  ]);
  return {ok:true,msg:"Lançado: "+desc+".",gravado:gravado};
}

// "é o mesmo": a movimentação do banco já está na planilha (alvo = chave de conciliacao.js)
export function ligarPendente(id,chave){
  if(sessao.readOnly)return SO_LEITURA;
  var p=bancos.novos[id];
  if(!p)return {ok:false,msg:"Essa movimentação já foi revisada."};
  var a=acharAlvo(chave);
  if(!a)return {ok:false,msg:"Não achei mais esse item na planilha."};
  if(a.bk&&a.bk!==id)return {ok:false,msg:"Esse item já está ligado a outra movimentação do banco."};
  var r=aplicarLigacao(p,a);
  if(!r)return {ok:false,msg:"Não achei mais esse item na planilha."};
  salvarMes(r.l.k);
  return {ok:true,msg:"Conferido com o banco.",
          gravado:mudarRegistro(id,{st:"ligado",l:r.l,antes:r.antes||null,em:Date.now()})};
}

export function ignorarPendente(id,motivo){
  if(sessao.readOnly)return SO_LEITURA;
  if(!bancos.novos[id])return {ok:false,msg:"Essa movimentação já foi revisada."};
  var campos={st:"ignorado",em:Date.now()};
  if(motivo)campos.mot=motivo;
  return {ok:true,msg:"Ignorada. Dá pra trazer de volta em “ignoradas”.",gravado:mudarRegistro(id,campos)};
}

export function voltarPendente(id){
  if(sessao.readOnly)return SO_LEITURA;
  var p=(bancos.ignoradas||[]).filter(function(x){return x.id===id})[0];
  if(!p)return {ok:false,msg:"Essa movimentação não está nas ignoradas."};
  return {ok:true,msg:"Voltou pra lista a revisar.",gravado:mudarRegistro(id,{st:"novo",mot:null,em:Date.now()})};
}

// ————— desfazer ligação —————

// "desfazer ligação" num item da planilha: volta o que a ligação mudou e a movimentação volta pra
// lista "a revisar". Aquele item não é sugerido de novo pra ela.
export function desfazerLigacao(bk){
  if(sessao.readOnly)return Promise.resolve(SO_LEITURA);
  var F=fs();
  return F.getDoc(refMov(bk)).then(function(snap){
    if(!snap.exists())return {ok:false,msg:"Não achei essa movimentação do banco."};
    var rec=Object.assign({id:bk},snap.data());
    if(rec.st!=="ligado"&&rec.st!=="lancado")return {ok:false,msg:"Essa movimentação não está ligada."};
    var k=desfazerNoMes(rec);
    if(k)salvarMes(k);
    var campos={st:"novo",l:F.deleteField(),antes:F.deleteField(),em:Date.now()};
    if(rec.l&&rec.l.k)campos.nao=F.arrayUnion(chaveAlvo({tipo:rec.l.tipo||"lanc",k:rec.l.k,id:rec.l.id}));
    return F.updateDoc(refMov(bk),campos).then(function(){
      return {ok:true,msg:"Ligação desfeita. A movimentação voltou pra lista a revisar."};
    });
  }).catch(function(e){return {ok:false,msg:erroGravar(e)}});
}

// A pessoa tirou da planilha o item ligado (apagou o lançamento, desfez o "paguei", "não vou pagar"):
// a movimentação volta pra lista "a revisar" e não liga de novo sozinha nesse mesmo item.
// alvo = {tipo, k, id} do item (ver conciliacao.js)
export function soltarDoBanco(bk,alvo){
  if(!bk||sessao.readOnly||!sessao.usuarioId||!sessao.api)return;
  var F=fs(),campos={st:"novo",l:F.deleteField(),antes:F.deleteField(),em:Date.now()};
  if(alvo&&alvo.k)campos.nao=F.arrayUnion(chaveAlvo(alvo));
  F.updateDoc(refMov(bk),campos).catch(function(){});
}
