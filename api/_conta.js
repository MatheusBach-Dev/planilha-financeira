// Porta de entrada das funções de banco: só passa quem tem uma aplicação da Pluggy cadastrada.
// Cada pessoa usa as chaves da própria aplicação (o Meu Pluggy só lê as contas de quem é dono da
// aplicação), então as chaves e as conexões são buscadas pelo uid do Firebase de quem pediu.
//
// Variáveis de ambiente:
//   PLUGGY_APPS  JSON de uid pra chaves:
//                {"<uid>": {"clientId": "...", "clientSecret": "...", "itens": ["<itemId>", "..."]}}
//   Sem PLUGGY_APPS, valem as variáveis antigas de uma pessoa só:
//   DONO_UID, PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET e PLUGGY_ITEM_IDS (ids separados por vírgula)

const {conferirLogin} = require("./_comum.js");

function lista(v) {
  if (Array.isArray(v)) return v.map(function (s) { return String(s).trim(); }).filter(Boolean);
  return String(v || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
}

// {uid: {clientId, clientSecret, itens}}; null se não tiver nada configurado; {erro} se o JSON estiver quebrado
function aplicacoes() {
  const bruto = (process.env.PLUGGY_APPS || "").trim();
  if (bruto) {
    let d;
    try { d = JSON.parse(bruto); } catch (e) { return {erro: "PLUGGY_APPS não é um JSON válido"}; }
    if (!d || typeof d !== "object" || Array.isArray(d)) return {erro: "PLUGGY_APPS precisa ser um objeto de uid pra chaves"};
    const out = {};
    Object.keys(d).forEach(function (uid) {
      const a = d[uid] || {};
      out[uid.trim()] = {
        clientId: String(a.clientId || "").trim(),
        clientSecret: String(a.clientSecret || "").trim(),
        itens: lista(a.itens || a.itemIds).slice(0, 8)
      };
    });
    return out;
  }
  const dono = (process.env.DONO_UID || "").trim();
  if (!dono || !process.env.PLUGGY_CLIENT_ID || !process.env.PLUGGY_CLIENT_SECRET) return null;
  const out = {};
  out[dono] = {
    clientId: process.env.PLUGGY_CLIENT_ID.trim(),
    clientSecret: process.env.PLUGGY_CLIENT_SECRET.trim(),
    itens: lista(process.env.PLUGGY_ITEM_IDS).slice(0, 8)
  };
  return out;
}

// todos os clientId configurados (o webhook confere o aviso contra eles)
function clientIds() {
  const apps = aplicacoes();
  if (!apps || apps.erro) return [];
  return Object.keys(apps).map(function (u) { return apps[u].clientId; }).filter(Boolean);
}

// Se algo não passar, já responde e devolve null. Se passar, devolve {usuario, app}.
// O uid volta só pra própria pessoa nos erros, pra ela saber o que pôr na Vercel.
async function exigirConta(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({erro: "metodo"});
    return null;
  }
  let usuario;
  try {
    usuario = await conferirLogin(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  } catch (e) {
    console.error("[bancos] não deu pra conferir o login:", e.message);
    res.status(502).json({erro: "login_indisponivel"});
    return null;
  }
  if (!usuario) { res.status(401).json({erro: "login"}); return null; }
  const apps = aplicacoes();
  if (apps && apps.erro) { res.status(503).json({erro: "config_invalida", detalhe: apps.erro}); return null; }
  if (!apps) { res.status(503).json({erro: "sem_config", falta: ["PLUGGY_APPS"], seuUid: usuario.sub}); return null; }
  const app = apps[usuario.sub];
  if (!app) { res.status(403).json({erro: "sem_acesso", seuUid: usuario.sub}); return null; }
  const falta = [];
  if (!app.clientId) falta.push("clientId");
  if (!app.clientSecret) falta.push("clientSecret");
  if (falta.length) { res.status(503).json({erro: "sem_config", falta: falta.map(function (c) { return "PLUGGY_APPS." + c; })}); return null; }
  return {usuario, app};
}

module.exports = {exigirConta, aplicacoes, clientIds};
