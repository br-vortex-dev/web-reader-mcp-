// Testes do read_multiple_pages.
//
// O que se quer garantir:
// - o mesmo endereco com rastreio ou fragmento e UMA leitura so (antes virava
//   outra secao e consumia o teto de saida); a ordem dos parametros tambem e
//   normalizada pela chave canonica, coberta em tests/chave-canonica.test.mjs;
// - URL que nem pode ser pedida recebe o erro exato, mesmo quando o prazo da
//   chamada corta a fila antes de um trabalhador chegar nela;
// - o corte pelo teto TOTAL usa o aviso certo (nao manda aumentar maxChars,
//   que e um limite por pagina);
// - o resumo separa secoes truncadas das totalmente omitidas.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFixture, startMcp } from "./helpers.mjs";

let fixture;

before(async () => {
  fixture = await startFixture();
});

after(async () => {
  await fixture.close();
});

test("mesmo endereco com rastreio ou fragmento e lido uma vez so", async () => {
  const mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1" });
  try {
    const base = `${fixture.url}/page/dedupe`;
    const r = await mcp.call("read_multiple_pages", {
      urls: [
        `${base}?utm_source=a`,
        base,
        `${base}#topo`,
        `${base}?utm_medium=x`,
        `${base}?utm_campaign=y&gclid=z`,
      ],
      maxChars: 500,
      timeoutMs: 20000,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal((r.text.match(/REQ-dedupe-1/g) || []).length, 1, r.text.slice(0, 600));
    assert.doesNotMatch(r.text, /REQ-dedupe-2/);
    assert.equal((r.text.match(/URL repetida/g) || []).length, 4);
    assert.match(r.text, /Leitura concluida: 1\/1 paginas OK/);
    assert.match(r.text, /4 URL\(s\) repetida\(s\)/);
  } finally {
    mcp.close();
  }
});

test("URL invalida recebe erro exato mesmo quando o prazo corta a fila", { timeout: 60000 }, async () => {
  // Concorrencia 1 e prazo de 1 s: as duas primeiras paginas terminam, a
  // terceira fica EM VOO quando o prazo estoura e a quarta nem e alcancada.
  // A quarta e invalida de proposito (credenciais na URL) e tem de sair como
  // erro dela — nao como "nao lida: o prazo terminou".
  const mcp = await startMcp({
    ALLOW_PRIVATE_HOSTS: "1",
    FETCH_CONCURRENCY: "1",
    PRAZO_MINIMO_MULTI_MS: "1000",
  });
  try {
    const comCredenciais = `${fixture.url}/pagina`.replace("http://", "http://usuario:senha-secreta@");
    const r = await mcp.call("read_multiple_pages", {
      urls: [
        `${fixture.url}/lento?ms=300&id=1`,
        `${fixture.url}/lento?ms=300&id=2`,
        `${fixture.url}/lento?ms=9000&id=3`,
        comCredenciais,
      ],
      maxChars: 300,
      timeoutMs: 1000,
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /# Erro ao ler http:\/\/127\.0\.0\.1:\d+\/pagina/);
    assert.match(r.text, /credenciais/i);
    assert.doesNotMatch(r.text, /senha-secreta/);
    assert.match(r.text, /não lida: o prazo/);
    assert.match(r.text, /Leitura concluida: 2\/4 paginas OK/);
  } finally {
    mcp.close();
  }
});

test("corte pelo teto total usa o aviso certo e o resumo separa truncadas de omitidas", async () => {
  const mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1", MULTI_MAX_TOTAL_CHARS: "3000" });
  try {
    const r = await mcp.call("read_multiple_pages", {
      urls: [
        `${fixture.url}/page/t1?kb=4`,
        `${fixture.url}/page/t2?kb=4`,
        `${fixture.url}/page/t3?kb=4`,
      ],
      maxChars: 50000,
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /secao truncada pelo teto total/);
    assert.match(r.text, /1 secao\(oes\) truncada\(s\)/);
    assert.match(r.text, /2 secao\(oes\) omitida\(s\)/);
    assert.doesNotMatch(
      r.text,
      /conteudo truncado em/,
      "o aviso do maxChars (por pagina) nao pode ser usado no corte total"
    );
    assert.doesNotMatch(r.text, /REQ-t3-1/, "a terceira pagina deveria estar omitida");
  } finally {
    mcp.close();
  }
});
