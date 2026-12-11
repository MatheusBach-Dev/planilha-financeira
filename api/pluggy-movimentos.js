// Entrega as movimentações das conexões de quem pediu, pro app montar a lista "a revisar", e um
// retrato das contas (saldo, fatura do cartão) pra aba Bancos.
// Só LÊ na Pluggy. Quem grava é o próprio app, com o login da pessoa, na pasta dela no Firestore
// (users/{uid}/movimentos e users/{uid}/contas): assim nenhuma função do servidor escreve em pasta de ninguém.
// CPF, nome do titular e número completo da conta nunca saem daqui: da conta vão só os 4 últimos dígitos.
//
// Corpo do pedido, um dos dois:
//   {desde: "aaaa-mm-dd"}                  busca do dia a dia: de "desde" até hoje (no máximo 40 dias; sem data, 7)
//   {de: "aaaa-mm-dd", ate: "aaaa-mm-dd"}  importar histórico: um mês por chamada (no máximo 31 dias),
//                                          começo no máximo 12 meses atrás, fim no máximo hoje
//
// Variáveis de ambiente: as de _conta.js (chaves e conexões de cada pessoa).

const {lerCorpo} = require("./_comum.js");
const {exigirConta} = require("./_conta.js");
const {cliente} = require("./_pluggy.js");

const MAX_DIAS = 40;
const MAX_PERIODO = 31;
const DIA = 86400000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

// o app conta os dias no horário de Brasília; o servidor da Vercel roda em UTC
function hojeBR() { return new Date().toLocaleDateString("en-CA", {timeZone: "America/Sao_Paulo"}); }

function paraData(iso) { return new Date(iso + "T12:00:00Z"); }
function dia(dt) { return dt.toISOString().slice(0, 10); }
function valida(iso) { return ISO.test(String(iso || "")) && dia(paraData(iso)) === iso; }

// mesmo dia, 12 meses antes (29/02 vira 28/02 ou 01/03, tanto faz: a Pluggy só guarda 12 meses)
function dozeMesesAntes(iso) { return (+iso.slice(0, 4) - 1) + iso.slice(4); }

// {de, ate} ou {erro}
function periodo(corpo) {
  const hoje = hojeBR();
  if (corpo.de !== undefined || corpo.ate !== undefined) {
    if (!valida(corpo.de) || !valida(corpo.ate)) return {erro: "Datas inválidas."};
    let de = corpo.de, ate = corpo.ate;
    if (ate > hoje) ate = hoje;
    if (de > ate) return {erro: "A data inicial é depois da final."};
    const min = dozeMesesAntes(hoje);
    if (de < min) return {erro: "A data inicial pode ser no máximo 12 meses atrás (" + min + ")."};
    if ((paraData(ate) - paraData(de)) / DIA + 1 > MAX_PERIODO) return {erro: "Busque no máximo um mês por vez."};
    return {de, ate};
  }
  let de = valida(corpo.desde) ? corpo.desde : dia(new Date(paraData(hoje).getTime() - 7 * DIA));
  const limite = dia(new Date(paraData(hoje).getTime() - MAX_DIAS * DIA));
  if (de < limite) de = limite;
  if (de > hoje) de = hoje;
  return {de, ate: hoje};
}

// o Meu Pluggy chama toda conexão de "MeuPluggy"; o nome do banco vem na conta
function nomeBanco(conta, item) {
  const n = [conta.marketingName, conta.name, item.connector && item.connector.name].join(" ");
  if (/ita[uú]/i.test(n)) return "Itaú";
  if (/\binter\b/i.test(n)) return "Inter";
  if (/mercado\s*pago/i.test(n)) return "Mercado Pago";
  if (/nubank|nu pagamentos/i.test(n)) return "Nubank";
  return String(conta.marketingName || conta.name || "banco").slice(0, 40);
}

function movimento(t, banco, final) {
  return {
    id: String(t.id),
    data: String(t.date || "").slice(0, 10),
    valor: Math.round(Math.abs(+t.amount || 0) * 100) / 100,
    // a Pluggy marca o sentido em type; o sinal do valor muda de banco pra banco
    sentido: t.type === "CREDIT" ? "entrada" : "saida",
    descricao: String(t.description || t.descriptionRaw || "").slice(0, 120),
    estabelecimento: String((t.merchant && (t.merchant.name || t.merchant.businessName)) || "").slice(0, 80),
    categoria: String(t.category || "").slice(0, 60),
    meio: String((t.paymentData && t.paymentData.paymentMethod) || "").slice(0, 20),
    status: t.status || "",
    banco: banco,
    final: final
  };
}

function dinheiro(v) { return v === null || v === undefined || v === "" || isNaN(+v) ? null : Math.round(+v * 100) / 100; }

// retrato da conta pra aba Bancos. Pluggy: em conta corrente e poupança, balance é o saldo disponível;
// no cartão, balance é a fatura aberta e creditData traz o limite disponível e o vencimento.
function retrato(c, banco, final, itemId, itemAtualizado) {
  const cartao = c.type === "CREDIT";
  const r = {
    id: String(c.id), conexao: String(itemId), banco: banco,
    tipo: cartao ? "cartao" : c.subtype === "SAVINGS_ACCOUNT" ? "poupanca" : "corrente",
    nome: String(c.marketingName || c.name || "").slice(0, 60),
    final: final,
    saldo: dinheiro(c.balance),
    atualizadoEm: c.updatedAt || itemAtualizado || null
  };
  if (cartao) {
    const cd = c.creditData || {};
    r.limiteDisponivel = dinheiro(cd.availableCreditLimit);
    r.limite = dinheiro(cd.creditLimit);
    r.vencimento = cd.balanceDueDate ? String(cd.balanceDueDate).slice(0, 10) : null;
  }
  return r;
}

async function lerConexao(pluggy, id, de, ate) {
  let it;
  try { it = await pluggy.item(id); }
  catch (e) { return {conexao: {id: id, erro: e.detalhe || e.message}, movimentos: [], contas: [], cortado: false}; }
  const conexao = {
    id: it.id, bancos: [], status: it.status || "", execucao: it.executionStatus || "",
    atualizadoEm: it.lastUpdatedAt || null,
    // nem toda conexão tem validade (Open Finance, por padrão, não vence); o Meu Pluggy às vezes manda data no passado
    consentimentoAte: it.consentExpiresAt || null,
    erro: it.error ? String(it.error.message || it.error.code || "erro").slice(0, 120) : null
  };
  const movimentos = [], retratos = [];
  let contas, cortado = false;
  try { contas = await pluggy.contas(id); }
  catch (e) { conexao.erro = "contas: " + (e.detalhe || e.message); return {conexao, movimentos, contas: retratos, cortado}; }
  await Promise.all(contas.map(async function (c) {
    const banco = nomeBanco(c, it), final = String(c.number || "").replace(/\D/g, "").slice(-4);
    if (conexao.bancos.indexOf(banco) < 0) conexao.bancos.push(banco);
    retratos.push(retrato(c, banco, final, it.id, it.lastUpdatedAt));
    // movimentações do cartão de crédito ficam de fora por enquanto: a fatura já entra como conta a pagar
    if (c.type === "CREDIT") return;
    try {
      const r = await pluggy.transacoes(c.id, de, ate, 5);
      if (r.cortado) cortado = true;
      r.lista.forEach(function (t) { if (t && t.id) movimentos.push(movimento(t, banco, final)); });
    } catch (e) { conexao.erro = banco + ": " + (e.detalhe || e.message); }
  }));
  return {conexao, movimentos, contas: retratos, cortado};
}

module.exports = async function (req, res) {
  const conta = await exigirConta(req, res);
  if (!conta) return;
  if (!conta.app.itens.length) return res.status(503).json({erro: "sem_config", falta: ["PLUGGY_APPS.itens"]});

  const p = periodo(lerCorpo(req) || {});
  if (p.erro) return res.status(400).json({erro: "periodo", detalhe: p.erro});

  const pluggy = cliente(conta.app);
  try {
    const lidos = await Promise.all(conta.app.itens.map(function (id) { return lerConexao(pluggy, id, p.de, p.ate); }));
    const movimentos = [].concat.apply([], lidos.map(function (x) { return x.movimentos; }));
    movimentos.sort(function (a, b) { return b.data.localeCompare(a.data); });
    return res.status(200).json({
      de: p.de, ate: p.ate,
      conexoes: lidos.map(function (x) { return x.conexao; }),
      movimentos: movimentos,
      contas: [].concat.apply([], lidos.map(function (x) { return x.contas; })),
      cortado: lidos.some(function (x) { return x.cortado; })
    });
  } catch (e) {
    console.error("[bancos] Pluggy respondeu", e.status || "", e.detalhe || e.message);
    return res.status(502).json({erro: "pluggy", detalhe: e.detalhe || "sem resposta"});
  }
};
