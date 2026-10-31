// Testes da read_page: o texto que chega, o cabecalho e o aviso de corte.
//
// Cada caso nasceu de um defeito real de auditoria:
//
//  - pagina curta com JSON-LD: a extracao de dados embutidos disparava para
//    QUALQUER pagina abaixo de 300 caracteres, e o dump do JSON substituia o
//    texto real quando era maior;
//  - URL que nao e HTML: a recusa nao dizia qual ferramenta usar no lugar;
//  - corte do texto: o aviso mandava pedir "maxChars maior" mesmo com o pedido
//    ja no teto de 25000, sem apontar as buscas que leem a pagina inteira;
//  - pagina em ISO-8859-1 com o charset so no <meta>: chegava quebrada.
//
// Uso: node --test tests/read-page.test.mjs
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

test("pagina curta com JSON-LD mantem o texto real", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/curta-jsonld` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Misture o polvilho com o queijo e o ovo/);
  assert.doesNotMatch(r.text, /## JSON-LD/, "o dump de JSON nao pode substituir o texto da pagina");
});

test("pagina curta COM sinal de casca ainda usa os dados embutidos", async () => {
  // A correcao nao pode desligar o fallback das paginas dinamicas: esta tem
  // <div id="root"></div> e __NEXT_DATA__, entao a extracao continua valendo.
  const r = await mcp.call("read_page", { url: `${fixture.url}/dinamica` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Produto X/);
});

test("URL que nao e HTML diz qual ferramenta usar", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/info/json` });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /não é HTML/);
  assert.match(r.text, /read_json/);
});

test("corte avisa o total e aponta as buscas que leem a pagina inteira", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/longa`, maxChars: 500 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /conteudo truncado em 500 caracteres \(de \d+\)/);
  assert.match(r.text, /find_on_page/);
  assert.match(r.text, /find_relevant/);
});

test("pagina em ISO-8859-1 com charset so no meta e decodificada", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/latin1` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Café da manhã/);
  assert.match(r.text, /Pão, queijo e café com leite/);
  assert.doesNotMatch(r.text, /\uFFFD/, "nao pode sobrar caractere quebrado");
});

test("formato antigo http-equiv tambem e respeitado", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/latin1-antigo` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Pão e café/);
});

test("um 'charset=' no texto da description nao engana a decodificacao", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/utf8-falso` });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Ação e coração/);
  assert.doesNotMatch(r.text, /Ã/);
});
