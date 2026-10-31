// Trava os PADROES de leitura da web real (DEFAULT_MAX_CHARS, MAX_REDIRECTS e
// DEFAULT_TIMEOUT_MS) — valores que mudaram de proposito e nao podem voltar
// para tras sem alguem perceber.
//
// Uso: node --test tests/defaults.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_REDIRECTS,
  DEFAULT_TIMEOUT_MS,
} from "../src/config.mjs";
import { truncate } from "../src/fetch.mjs";
import { startFixture, startMcp } from "./helpers.mjs";

let fixture;
let mcp;

before(async () => {
  fixture = await startFixture();
  // O timeout baixo aqui nao e o padrao de producao: e a variavel de ambiente
  // que deixa a suite rodar rapido sem depender do valor padrao.
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1", DEFAULT_TIMEOUT_MS: "1500" });
});

after(async () => {
  mcp?.close();
  await fixture?.close();
});

test("o padrao de maxChars e 5000 e vale tambem no argumento omitido", async () => {
  // 5000 (era 8000): quem le a resposta e um modelo, e texto alem do corpo nao
  // e conhecimento — sao tokens, tempo de decode e dinheiro. O resto do
  // documento deixou de ser perda: `offset` continua a leitura.
  assert.equal(DEFAULT_MAX_CHARS, 5000, "DEFAULT_MAX_CHARS deve ser 5000");

  // O texto do fixture tem mais de 5000 caracteres: sem maxChars, o corte tem
  // de acontecer exatamente em 5000. "exibidos" conta so o texto da pagina —
  // o aviso de truncamento vem depois e nao entra na conta.
  const r = await mcp.call("read_page", { url: `${fixture.url}/longa` });
  assert.equal(r.isError, false, r.text);
  const m = r.text.match(/Conteudo: (\d+) caracteres \(exibidos (\d+)\)/);
  assert.ok(m, `cabecalho inesperado: ${r.text.slice(0, 200)}`);
  assert.ok(Number(m[1]) > 5000, `a pagina deveria passar de 5000 caracteres: ${m[1]}`);
  assert.equal(Number(m[2]), 5000, `exibidos deve ser o corte exato, sem o aviso: ${m[2]}`);
  assert.match(r.text, /conteudo truncado em 5000 caracteres/);
});

test("DEFAULT_MAX_CHARS nao pode passar do teto absoluto", () => {
  assert.ok(DEFAULT_MAX_CHARS >= 200, "o piso de maxChars e 200");
  assert.ok(DEFAULT_MAX_CHARS <= HARD_MAX_CHARS, "o padrao nao pode exceder HARD_MAX_CHARS");
});

test("MAX_REDIRECTS e 5", () => {
  assert.equal(MAX_REDIRECTS, 5, "MAX_REDIRECTS deve ser 5");
});

test("DEFAULT_TIMEOUT_MS e 8000 no padrao de producao", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 8000, "DEFAULT_TIMEOUT_MS deve ser 8000");
});

test("o truncamento usa a constante exportada, nao um numero fixo", () => {
  const texto = "a".repeat(9000);
  const { text, truncated, shown } = truncate(texto, DEFAULT_MAX_CHARS);
  assert.equal(truncated, true);
  assert.ok(text.length > DEFAULT_MAX_CHARS, "o aviso de truncamento entra no final");
  assert.equal(shown, DEFAULT_MAX_CHARS, "shown conta so o texto original entregue");
  assert.match(text, /conteudo truncado em 5000 caracteres/);
});

test("texto que cabe inteiro tambem informa shown", () => {
  const { truncated, shown } = truncate("curto", 200);
  assert.equal(truncated, false);
  assert.equal(shown, 5);
});

test("o corte nao parte um emoji ao meio", () => {
  // O emoji ocupa duas posicoes e comeca na 199: cortar em 200 deixaria só a
  // metade de cima, que o cliente mostra como caractere quebrado.
  const texto = "a".repeat(199) + "😀" + "b".repeat(100);
  const { text } = truncate(texto, 200);
  const corpo = text.slice(0, text.indexOf("\n\n[..."));
  assert.equal(corpo.length, 199, "o par surrogado inteiro fica de fora");
  assert.ok(!/[\uD800-\uDFFF]/.test(corpo));
  assert.match(text, /conteudo truncado em 199 caracteres/);
});
