# Ligação com os bancos (Open Finance via Meu Pluggy)

As movimentações do banco chegam ao app pela Pluggy. O Meu Pluggy é gratuito e só serve pra ler as
contas da própria pessoa (até 5 conexões do mesmo titular, atualizadas uma vez por dia). Por isso
cada pessoa precisa da própria aplicação na Pluggy; quem não tem continua lançando à mão.

## Fase (a): prova de conceito

Só lê e mostra. Nada é lançado nem gravado no Firestore.

- `api/pluggy-teste.js` lê item, contas e transações na Pluggy e devolve pra tela de teste.
- `api/pluggy-webhook.js` recebe os avisos da Pluggy e só registra no log da Vercel qual evento chegou.
- `api/_conta.js` confere o login do Firebase e acha as chaves da Pluggy de quem pediu (veja "Chaves de cada pessoa").
- `api/_pluggy.js` fala com a API da Pluggy.
- A tela de teste fica no fim da aba bancos, só quando o endereço termina em `?bancos`.

### Como ligar

1. Em https://meu.pluggy.ai, crie a conta e conecte Itaú, Mercado Pago e Inter.
2. Em https://dashboard.pluggy.ai, crie a conta de desenvolvedor.
3. No menu **Customization**, aba **Connectors**, ative **MeuPluggy** (e **Sandbox**, se quiser testar com dados de mentira).
4. Em **Applications**, crie a aplicação. Copie o **Client ID** e o **Client Secret** (o secret aparece uma vez só).
5. Na página **Demo** da aplicação, clique em **Connect Account**, escolha **MeuPluggy** e autorize. Repita uma vez pra cada banco.
6. Ainda no Demo, em **Connected Items**, clique em cada item e copie o **itemId**.
7. Na Vercel, em Settings > Environment Variables, crie:

| Variável | Valor |
|---|---|
| `DONO_UID` | o uid do Firebase da conta dona (a tela de teste mostra qual é) |
| `PLUGGY_CLIENT_ID` | Client ID da aplicação |
| `PLUGGY_CLIENT_SECRET` | Client Secret da aplicação |
| `PLUGGY_ITEM_IDS` | os itemIds, separados por vírgula |
| `PLUGGY_WEBHOOK_SEGREDO` | um texto longo e aleatório, inventado por você |

No lugar de `DONO_UID`, `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` e `PLUGGY_ITEM_IDS` dá pra usar uma variável só,
`PLUGGY_APPS`, que aceita mais de uma pessoa (veja "Chaves de cada pessoa", mais abaixo).

8. Faça um novo deploy (as variáveis só valem em deploy novo) e abra o site com `?bancos` no fim do endereço. A seção "bancos (teste)" aparece no fim da aba bancos.

### O que a fase (a) precisa responder

- Os três bancos aparecem com contas e transações?
- As transações vêm com estabelecimento, sentido (entrada ou saída) e status (pendente ou confirmada)?
- Depois de "Registrar aviso automático", o aviso chega quando o Meu Pluggy atualiza? (painel da Pluggy, em Webhooks, e log da Vercel)
- Continua funcionando depois dos 15 dias de trial da conta de desenvolvedor?

## Fase (b): revisar o que veio do banco

- `api/pluggy-movimentos.js` lê as movimentações das conexões de quem pediu (só leitura). As movimentações do cartão de
  crédito ficam de fora por enquanto (o saldo e a fatura do cartão aparecem na aba bancos).
- O app grava com o login da pessoa, na pasta dela. Nenhuma função do servidor grava no Firestore, então não precisa de conta de serviço.
- Movimentação ainda pendente no banco espera virar confirmada antes de aparecer.
- Pix entre as suas próprias contas é ignorado sozinho (dá pra trazer de volta em "ignoradas").
- Ao lançar, o app guarda o tipo, o nome e a categoria escolhidos pra aquela loja ou pessoa e sugere igual da próxima vez.
- Ligar: aba bancos, "busca automática", escolher a data de início e "Ligar busca automática".
  Depois disso o cartão "do banco" aparece no topo da aba saldos quando tem algo pra revisar.
- O app busca no banco quando é aberto, no máximo a cada 30 minutos, olhando os últimos 30 dias. O Meu Pluggy atualiza uma vez por dia.

### Onde fica guardado

- `users/{uid}/movimentos/{id da transação no banco}`: um documento por movimentação, guardado pra sempre com o status
  (`novo` = a revisar, `lancado`, `ligado` ou `ignorado`). Como o id do banco é o id do documento, buscar o mesmo
  período de novo nunca duplica nem traz de volta o que já foi revisado.
- `users/{uid}/config/bancos`: se está ligado, a data de início, a última busca, as conexões e as escolhas aprendidas.
- `users/{uid}/contas/{id da conta na Pluggy}`: o retrato de cada conta, regravado a cada busca (veja "Aba bancos").
- Na planilha, o item ligado guarda o id do banco em `bk`: no lançamento, ou em `pagos` do mês (salário em `pagos.pag`,
  conta fixa com check-in em `pagos[chave da conta]`, conta fixa sem check-in em `pagos["fixo:<série>"]`).
- O formato antigo (tudo num mapa `pend` dentro de `config/bancos`) é passado pra `movimentos/` sozinho na primeira vez que o app abre.

### Conciliação (busca do dia a dia e importação usam a mesma)

Cada movimentação é comparada com os lançamentos, o salário da regra de recebimento e as contas fixas e parcelas do mês.

- **Liga sozinho** quando o valor é igual, a data tem até 1 dia de diferença e o item ainda não está ligado a outra movimentação.
  Conta fixa ligada fica paga com a data e o valor do banco.
- **"É o mesmo?"** aparece na lista a revisar quando o valor é até 5% diferente: lançamento com até 1 dia de diferença;
  salário e contas fixas no mesmo mês (conta vencida: até 2 meses antes). Confirmando, o item fica com o valor do banco
  (o salário daquele mês passa a valer o que caiu de verdade).
- Na janela do dia, item ligado mostra "conferido com o banco" e tem "desfazer ligação": volta o valor de antes e a
  movimentação volta pra lista. Aquele item não é ligado nem sugerido de novo pra ela. Apagar um lançamento ligado,
  desfazer o "paguei" ou "não vou pagar" numa conta ligada também devolvem a movimentação pra lista, do mesmo jeito.
- O que já esperava na lista e depois foi anotado à mão com o mesmo valor liga sozinho na próxima busca.
- Nada anterior ao mês do saldo inicial entra: mudaria o ponto de partida de todos os saldos.

### Importar histórico

Aba bancos, "importar do banco": data inicial (no máximo 12 meses atrás e nunca antes do mês do saldo
inicial) e final (no máximo hoje). O app chama o servidor um mês por vez, em sequência, mostrando o progresso, e antes de
gravar mostra quantas foram encontradas, quantas já estavam anotadas e quantas são novas. As novas vão pra lista a revisar.

### Chaves de cada pessoa

Cada pessoa usa a própria aplicação da Pluggy, achada pelo uid do Firebase de quem está logado. Na Vercel, a variável
`PLUGGY_APPS` guarda um JSON de uid pra chaves e conexões:

```
{"<uid>": {"clientId": "...", "clientSecret": "...", "itens": ["<itemId>", "<itemId>"]}}
```

Pra ligar mais uma pessoa, acrescente o uid dela (a aba bancos mostra o uid de quem ainda não tem chave) e faça um novo deploy.
Sem `PLUGGY_APPS`, valem as variáveis antigas de uma pessoa só: `DONO_UID`, `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` e `PLUGGY_ITEM_IDS`.

### Regra do Firestore

Se a aba bancos disser que o Firestore não deixou ler ou gravar, a regra atual só libera
documentos específicos. No console do Firebase, em Firestore > Regras, garanta que existe este bloco
(acrescente, sem apagar o resto). Ele já cobre `movimentos/` e `contas/`:

```
match /users/{uid}/{document=**} {
  allow read, write: if request.auth != null && request.auth.uid == uid;
}
```

## Aba bancos

Saldos | Mês | Investir | Bancos | Perfil. Tudo que é de banco fica nela: os saldos, as conexões e a renovação da
autorização, ligar a busca automática e importar histórico.

- A aba lê só do Firestore (`contas/` e `config/bancos`), então abre na hora, sem esperar a Pluggy.
- Em cada busca (ao abrir o app, no máximo a cada 30 min, ou em "atualizar agora"), o servidor lê as contas de cada
  conexão e o app regrava `users/{uid}/contas/{id}` com: `banco`, `tipo` (`corrente`, `poupanca` ou `cartao`), `nome`,
  `final` (só os 4 últimos dígitos), `saldo`, `atualizadoEm` (o `updatedAt` da Pluggy), `conexao` e `gravadoEm`.
  Cartão também: `limiteDisponivel`, `limite` e `vencimento`. Número completo da conta, CPF e nome do titular nunca são
  gravados: o servidor nem manda.
- Conta corrente e poupança mostram o saldo disponível. Cartão mostra fatura aberta, limite disponível e vencimento.
- Um card por banco, com "atualizado há X" (a hora mais antiga entre as contas dele). Passou de 24 h, fica em vermelho.
- No topo: a soma das contas correntes e poupanças e a diferença pro saldo do app no fim de hoje. Dinheiro em espécie
  e investimentos não entram na soma.

### De onde vem a diferença e "acertar com o banco"

O app não lê o saldo do banco: ele calcula a partir do saldo inicial e do que foi lançado. Quando não bate, o topo da
aba divide a diferença (app − banco) em três partes que somam ela (`js/dados/diferenca.js`):

- **a revisar**: o que o banco já tem e espera na lista. Pra cada movimentação, conta o que a lista sugere: com algo
  parecido na planilha, "é o mesmo" (só a diferença de valor; conta vencida passa a sair do saldo inteira); sem, "lançar".
- **lançado desde o dia em que o banco atualizou** (a atualização mais antiga entre as contas): o que o app tem desse
  dia até hoje sem ligação com o banco, nem esperando uma movimentação da lista. Deve aparecer na próxima atualização.
- **sem explicação**: o resto.

"Acertar os R$ X com o banco" lança só a parte sem explicação, hoje: saída quando o app está acima do banco, entrada
quando está abaixo. É um lançamento comum com `acerto: true` (nome "acerto com o banco"), que dá pra editar ou apagar.
Acertar de novo no mesmo dia soma no acerto que já existe. O acerto não entra na conciliação (nunca liga com uma
movimentação). Antes de lançar, a tela pede confirmação e lembra que dinheiro em espécie ou numa caixinha não deve ser
acertado, e quanto há em contas vencidas sem "paguei". Com uma conexão com problema, o botão não aparece: o banco
pode ter sido lido pela metade.
- Conta que some de uma conexão lida sem erro (encerrada) ou de conexão que saiu da configuração é apagada de `contas/`.
  Conexão com erro mantém o último retrato.
- A validade da autorização só aparece quando é uma data futura: o Meu Pluggy às vezes manda uma data já passada e
  continua atualizando. Aviso de vencimento só nos últimos 30 dias.

### Pluggy: endpoint de transações

O servidor usa `GET /v2/transactions`, paginado por cursor (campo `next`, 500 por página, com `dateFrom` e `dateTo`).
O `GET /transactions` paginado por `page` e `pageSize` foi descontinuado pela Pluggy e sai do ar em 31/12/2026.

## Segurança

- Client Secret, segredo do webhook e qualquer chave ficam só nas variáveis de ambiente da Vercel, nunca no git.
- A Pluggy não assina os avisos. O webhook confere o cabeçalho com o segredo e o `clientId`, e trata o aviso só como sinal: os dados são buscados na Pluggy.
- Nenhuma senha de banco passa pelo app: a autorização é feita no Meu Pluggy.
