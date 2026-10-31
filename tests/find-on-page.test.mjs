// Testes do find_on_page.
//
// O que se quer garantir:
// - encontra o termo e devolve SÓ os trechos, com numero de linha;
// - acha texto literal (inclusive com caracteres de regex, sem explodir);
// - regex de verdade funciona quando pedida;
// - termo ausente devolve aviso, nao pagina vazia silenciosa;
// - maxHits respeita o teto;
// - a busca reaproveita a conversao (nao reconverte a pagina a cada chamada).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFixture, startMcp } from "./helpers.mjs";

let fixture;
let mcp;

before(async () => {
  fixture = await startFixture();
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1" });
});

after(async () => {
  await mcp.close();
  await fixture.close();
});

test("acha a ocorrencia e devolve a linha com contexto", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "CASO 9" });
  assert.equal(r.isError, false);
  assert.match(r.text, /Ocorrencias: 1/);
  assert.match(r.text, /> *\d+\| .*CASO 9/);
});

test("termo literal com caractere de regex ('3 < 5') nao quebra", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "3 < 5" });
  assert.equal(r.isError, false);
  // Deve ser tratado como texto, nao como regex (que lancaria ou casaria errado).
  assert.match(r.text, /Ocorrencias: [1-9]/);
});

test("regex de verdade quando regex:true", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "CASO \\d+", regex: true });
  assert.equal(r.isError, false);
  const m = r.text.match(/Ocorrencias: (\d+)/);
  assert.ok(Number(m[1]) >= 3, `esperava varias ocorrencias, achou ${m[1]}`);
});

test("regex invalida devolve erro de parametro claro", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "([", regex: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /regex inválida|regex invalida/);
});

test("termo ausente avisa em vez de devolver vazio", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "zzz-nao-existe-zzz" });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nenhuma ocorrencia/);
});

test("contexto 0 devolve so a linha do acerto", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "CASO 9", contexto: 0 });
  assert.equal(r.isError, false);
  assert.match(r.text, /Ocorrencias: 1/);
  // A linha do acerto vem marcada com ">"; nenhuma linha de contexto (" ") pode aparecer.
  assert.match(r.text, /^> *\d+\| .*CASO 9/m);
  assert.doesNotMatch(r.text, /^ +\d+\|/m);
});

test("maxHits limita os blocos e sinaliza o que ficou de fora", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "CASO", maxHits: 2 });
  assert.equal(r.isError, false);
  assert.match(r.text, /exibindo 2/);
  assert.match(r.text, /alem do limite/);
});

test("sem query devolve erro de parametro", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/` });
  assert.equal(r.isError, true);
  assert.match(r.text, /query/);
});

test("query so com espacos devolve erro claro", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "   " });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /informe o termo/);
});

test("termo maior que 500 caracteres e recusado", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "x".repeat(600) });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /500/);
});

test("quebra de linha na query nao forja campo na resposta", async () => {
  // Termo literal com "\nURL: falsa" nao casa com nada; a resposta e negativa,
  // mas a query ecoada tem de vir numa linha so — nunca uma linha "URL: falsa".
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/`, query: "CASO 9\nURL: falsa" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /"CASO 9 URL: falsa"/);
  assert.doesNotMatch(r.text, /^URL: falsa/m);
});

test("pagina vazia conta zero linhas, nao uma linha fantasma", async () => {
  const r = await mcp.call("find_on_page", { url: `${fixture.url}/vazia`, query: "qualquer" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /0 linha\(s\) e 0 caracteres/);
});

test(
  "regex catastrofica e interrompida pelo prazo e nao trava o servidor",
  { timeout: 30000 },
  async () => {
    const inicio = Date.now();
    const trava = mcp.call("find_on_page", {
      url: `${fixture.url}/regex/longa`,
      query: "(a|aa)+$",
      regex: true,
      timeoutMs: 5000,
    });
    // Enquanto a regex patologica queima o worker, outra chamada tem de
    // responder: o processo principal esta livre.
    await new Promise((r) => setTimeout(r, 200));
    const inicioParalela = Date.now();
    const paralela = await mcp.call("read_page", { url: `${fixture.url}/`, timeoutMs: 5000 });
    const msParalela = Date.now() - inicioParalela;
    const r = await trava;
    const gasto = Date.now() - inicio;
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /demorou|patologico|simplifique/i);
    assert.ok(gasto < 10000, `deveria desistir no prazo, gastou ${gasto} ms`);
    assert.equal(paralela.isError, false, paralela.text);
    assert.ok(msParalela < 2000, `a chamada paralela demorou ${msParalela} ms — o worker nao isolou`);
    // A regex travou um worker, nao o processo: a proxima busca responde normal.
    const seguinte = await mcp.call("find_on_page", {
      url: `${fixture.url}/regex/longa`,
      query: "aaab",
    });
    assert.equal(seguinte.isError, false, seguinte.text);
    assert.match(seguinte.text, /Ocorrencias: 1/);
  }
);

test("maxChars trunca a resposta e nao sugere a propria busca", async () => {
  const r = await mcp.call("find_on_page", {
    url: `${fixture.url}/`,
    query: "CASO",
    maxHits: 100,
    contexto: 5,
    maxChars: 200,
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /conteudo truncado em 200 caracteres/);
  assert.match(r.text, /maxChars maior/);
  assert.doesNotMatch(r.text, /find_on_page e find_relevant/);
});

test("regex de comprimento zero nao trava a busca no worker", { timeout: 30000 }, async () => {
  // "^" casa em toda linha com comprimento zero: sem o avanço manual do
  // lastIndex o laco nunca terminaria — e agora isso roda dentro do worker.
  const r = await mcp.call("find_on_page", {
    url: `${fixture.url}/`,
    query: "^",
    regex: true,
    maxHits: 2,
    timeoutMs: 5000,
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Ocorrencias: [1-9]\d*/);
});
