// Janela de leitura (offset) no read_page: ler alem do teto de uma chamada sem
// perder nem duplicar caractere.
//
// O problema que isto fecha: HARD_MAX_CHARS (25.000) e o teto do que UMA
// chamada devolve. Antes, pagina maior que isso era intravesgavel — o aviso
// dizia "truncado em 25000 de 180000" e nao havia o que fazer depois.
//
// Uso: node --test tests/janela.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { janelaTexto } from "../src/fetch.mjs";
import { startFixture, startMcp } from "./helpers.mjs";

let fixture;
let mcp;

before(async () => {
  fixture = await startFixture();
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1", DEFAULT_TIMEOUT_MS: "1500" });
});

after(async () => {
  mcp?.close();
  await fixture?.close();
});

/** Cabecalho `Conteudo: N caracteres (janela A-B)`. */
function cabecalhoDeConteudo(texto) {
  const m = texto.match(/Conteudo: (\S+) caracteres(?: \(([^)]*)\))?/);
  assert.ok(m, `cabecalho inesperado:\n${texto.slice(0, 300)}`);
  return { total: m[1], parenteses: m[2] || "" };
}

/** So o corpo da resposta: sem cabecalho de metadata e sem o aviso do corte. */
function corpoDaResposta(texto) {
  const i = texto.indexOf("\n\n", texto.indexOf("Conteudo:"));
  assert.ok(i > 0, "corpo nao separado do cabecalho");
  return texto.slice(i + 2).replace(/\n\n\[... (?:janela|conteudo truncado)[^\]]*\]\s*$/, "");
}

/* ------------------------------- unidade ------------------------------- */

test("janelas consecutivas se encaixam: sem buraco e sem duplicar", () => {
  const texto = "0123456789".repeat(50); // 500 caracteres
  let unido = "";
  let offset = 0;
  let rodadas = 0;
  for (;;) {
    const j = janelaTexto(texto, offset, 77);
    unido += texto.slice(j.inicio, j.fim);
    if (!j.truncated) break;
    offset = j.proximo;
    assert.ok(++rodadas < 50, "a janela precisa avancar (sem laco infinito)");
  }
  assert.equal(unido, texto, "concatenar as janelas tem de dar o texto inteiro");
});

test("offset caindo no meio de um emoji nao parte o par nas duas pontas", () => {
  const texto = "a".repeat(5) + "😀" + "b".repeat(5); // par em 5-6
  const j = janelaTexto(texto, 6, 2);
  assert.ok(!/[\uD800-\uDFFF]$/.test(j.text), "nao corta no meio: o corpo nao termina em metade de um par");
  assert.ok(j.text.indexOf("\uD83D") === -1 || j.text.includes("😀"), "ou o emoji inteiro, ou nada dele");
  // A janela anterior termina exatamente onde esta comeca: sem buraco.
  const anterior = janelaTexto(texto, 0, j.inicio);
  assert.equal(anterior.fim, j.inicio);
});

test("offset alem do fim nao inventa corpo nem esconde o total", () => {
  const j = janelaTexto("curto", 999, 10);
  assert.equal(j.truncated, false);
  assert.equal(j.proximo, null);
  assert.equal(j.total, 5);
});

test("o aviso ensina o offset seguinte", () => {
  const j = janelaTexto("x".repeat(1000), 0, 100);
  assert.match(j.text, /Para continuar a leitura, repita com offset=100/);
});

/* ------------------------------ integracao ----------------------------- */

test("read_page com offset devolve a janela pedida no cabecalho", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/longa`, maxChars: 200, offset: 0 });
  assert.equal(r.isError, false, r.text);
  const r2 = await mcp.call("read_page", { url: `${fixture.url}/longa`, maxChars: 200, offset: 200 });
  assert.equal(r2.isError, false, r2.text);
  const h = cabecalhoDeConteudo(r2.text);
  assert.match(h.parenteses, /^janela \d+-\d+$/, `esperava janela no cabecalho: ${h.parenteses}`);
});

test("duas janelas seguidas == uma janela do tamanho da soma (pipa a pipa)", async () => {
  const url = `${fixture.url}/longa`;
  const a = await mcp.call("read_page", { url, maxChars: 200 });
  const fa = cabecalhoDeConteudo(a.text);
  // offset=0 nao abre janela (comportamento historico): usa "exibidos".
  assert.match(fa.parenteses, /^exibidos 200$/, `offset 0 nao mudou: ${fa.parenteses}`);
  const corpoA = corpoDaResposta(a.text);

  const b = await mcp.call("read_page", { url, maxChars: 200, offset: 200 });
  const corpoB = corpoDaResposta(b.text);

  const c = await mcp.call("read_page", { url, maxChars: 400 });
  const corpoC = corpoDaResposta(c.text);

  assert.equal(corpoA.length, 200, `primeira janela com 200 caracteres, nao ${corpoA.length}`);
  assert.equal(corpoA + corpoB, corpoC, "janelas consecutivas tem de reproduzir a leitura maior");
});

test("offset profundo numa pagina gigante alcanca o rabo (conversao completa)", async () => {
  // /gigante passa de 250 mil caracteres de texto: a parada antecipada so
  // converte ate o teto entregavel, e era ahi que a janela ia bater num "fim"
  // que nao era o fim. Ler no fundo prova que a conversao inteira aconteceu.
  const url = `${fixture.url}/gigante`;
  const fundo = await mcp.call("read_page", { url, maxChars: 1200, offset: 200000 });
  assert.equal(fundo.isError, false, fundo.text.slice(0, 400));
  const h = cabecalhoDeConteudo(fundo.text);
  assert.ok(!String(h.total).endsWith("+"), `total nao pode ser aproximado aqui: ${h.total}`);
  assert.ok(Number(h.total) > 201200, `a pagina tem de passar de 201200: ${h.total}`);
  assert.ok(corpoDaResposta(fundo.text).length > 800, "a janela do fundo tem corpo de verdade");
});

test("offset depois do fim diz o total e a ultima janela valida", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/longa`, offset: 5_000_000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /offset=5000000 esta alem do conteudo/);
  assert.match(r.text, /ultima janela valida comeca em offset=\d+/);
});

test("sem offset, a resposta e exatamente a de antes (nenhuma regressao)", async () => {
  const url = `${fixture.url}/longa`;
  const semOffset = await mcp.call("read_page", { url, maxChars: 300 });
  const zero = await mcp.call("read_page", { url, maxChars: 300, offset: 0 });
  assert.equal(zero.text, semOffset.text, "offset=0 nao pode alterar uma virgula da saida");
});
