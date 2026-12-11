// Conversa com a API da Pluggy (Open Finance). Só leitura de dados: item, contas e transações.
// Cada pessoa tem a própria aplicação na Pluggy: cliente(app) devolve as funções já com as chaves dela
// (app = {clientId, clientSecret}, vindo de _conta.js).
//
// Transações: usa GET /v2/transactions, paginado por cursor (campo "next"). O GET /transactions
// paginado por page e pageSize foi descontinuado pela Pluggy e sai do ar em 31/12/2026.

const URL_PLUGGY = "https://api.pluggy.ai";

function erroPluggy(status, corpo) {
  const e = new Error("pluggy " + status);
  e.status = status;
  // só o código e a mensagem curta da Pluggy; nunca o corpo inteiro, que pode trazer dado de conta
  e.detalhe = String((corpo && (corpo.codeDescription || corpo.message)) || "http " + status).slice(0, 120);
  return e;
}

// uma chave por aplicação: {clientId: {chave, ate}}
const chaves = {};

async function pegarChave(app, forcar) {
  const c = chaves[app.clientId];
  if (c && !forcar && Date.now() < c.ate) return c.chave;
  const r = await fetch(URL_PLUGGY + "/auth", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({clientId: app.clientId, clientSecret: app.clientSecret})
  });
  const d = await r.json().catch(function () { return null; });
  if (!r.ok || !d || !d.apiKey) throw erroPluggy(r.status, d);
  // a chave da Pluggy dura mais que isso; meia hora evita pedir uma nova a cada chamada
  chaves[app.clientId] = {chave: d.apiKey, ate: Date.now() + 30 * 60 * 1000};
  return d.apiKey;
}

async function chamar(app, metodo, caminho, corpo) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const r = await fetch(URL_PLUGGY + caminho, {
      method: metodo,
      headers: {"Content-Type": "application/json", "X-API-KEY": await pegarChave(app, tentativa > 0)},
      body: corpo ? JSON.stringify(corpo) : undefined
    });
    // chave vencida: pede outra e tenta mais uma vez
    if ((r.status === 401 || r.status === 403) && tentativa === 0) continue;
    const d = await r.json().catch(function () { return null; });
    if (!r.ok || !d) throw erroPluggy(r.status, d);
    return d;
  }
}

function cliente(app) {
  function item(id) { return chamar(app, "GET", "/items/" + encodeURIComponent(id)); }

  async function contas(itemId) {
    const d = await chamar(app, "GET", "/accounts?itemId=" + encodeURIComponent(itemId));
    return d.results || [];
  }

  // Transações da conta entre duas datas (aaaa-mm-dd, as duas incluídas), seguindo o cursor.
  // A Pluggy manda 500 por página. Devolve {lista, cortado}: cortado = ainda tinha página depois do limite.
  async function transacoes(contaId, de, ate, maxPaginas) {
    let caminho = "/v2/transactions?accountId=" + encodeURIComponent(contaId) +
                  "&dateFrom=" + encodeURIComponent(de) + "&dateTo=" + encodeURIComponent(ate);
    const lista = [];
    for (let p = 0; p < (maxPaginas || 3) && caminho; p++) {
      const d = await chamar(app, "GET", caminho);
      (d.results || []).forEach(function (t) { lista.push(t); });
      // "next" já vem pronto pra colar no fim do endereço ("?accountId=...&after=...")
      caminho = d.next ? "/v2/transactions" + d.next : null;
    }
    return {lista: lista, cortado: !!caminho};
  }

  async function listarWebhooks() {
    const d = await chamar(app, "GET", "/webhooks");
    return d.results || [];
  }

  function criarWebhook(url, cabecalhos) {
    return chamar(app, "POST", "/webhooks", {url: url, event: "all", headers: cabecalhos});
  }

  return {item, contas, transacoes, listarWebhooks, criarWebhook};
}

module.exports = {cliente};
