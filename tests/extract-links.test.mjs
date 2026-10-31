// Testes do extract_links.
//
// O que se quer garantir:
// - menu/cabecalho/rodape entram na lista, mas DEPOIS do conteudo;
// - <base href> vale para links e imagens (e base invalida e ignorada);
// - texto e URL gigantes saem cortados, nao inteiros;
// - link duplicado comeca como "(sem texto)" e melhora quando o texto aparece;
// - aria-hidden em maiusculas continua escondendo;
// - <a> sem fechamento nao engole os seguintes;
// - pagina sem links / dinamica orienta o proximo passo;
// - limit fracionario vira inteiro e o teto real e 200;
// - documento cortado avisa que a lista veio so da parte baixada.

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

test("traz conteudo primeiro e depois menu e rodape, com contagem por origem", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-nav` });
  assert.equal(r.isError, false);
  assert.match(r.text, /4 encontrados \(3 internos, 1 externo\), exibindo 4\./);
  const posArtigo = r.text.indexOf("Artigo completo");
  const posMenu = r.text.indexOf("Menu do site");
  const posRodape = r.text.indexOf("Rodape");
  const posFora = r.text.indexOf("Fora do site");
  assert.ok(
    posArtigo >= 0 && posMenu > posArtigo && posRodape > posMenu && posFora > posRodape,
    `os links do conteudo devem vir antes dos de moldura:\n${r.text}`
  );
});

test("<base href> muda o endereco dos links relativos", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-base` });
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(`${fixture.url}/sub/pagina`), r.text);
  assert.ok(r.text.includes(`${fixture.url}/sub/foto`), r.text);
  assert.ok(r.text.includes(`${fixture.url}/absoluta`), r.text);
});

test("read_page tambem resolve imagem e link contra o <base href>", async () => {
  const r = await mcp.call("read_page", { url: `${fixture.url}/links-base` });
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(`![Foto](${fixture.url}/sub/foto.png)`), r.text);
  assert.ok(r.text.includes(`](${fixture.url}/sub/pagina)`), r.text);
});

test("base que nao e http(s) e ignorada, sem quebrar os relativos", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-base-invalida` });
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(`${fixture.url}/pagina`), r.text);
  assert.ok(!r.text.includes("/sub/pagina"), r.text);
});

test("<base> vale para a pagina inteira, inclusive para links anteriores a ele", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-base-depois` });
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(`${fixture.url}/sub/pagina`), r.text);
});

test("<base> escrito dentro de <script> e texto e nao muda os links", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-base-script` });
  assert.equal(r.isError, false);
  assert.ok(r.text.includes(`${fixture.url}/bom/pagina`), r.text);
  assert.ok(!r.text.includes("mal.example"), r.text);
});

test("marcacao dentro de <textarea> nao vira link", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-textarea` });
  assert.match(r.text, /1 encontrado/);
  assert.ok(r.text.includes(`${fixture.url}/sim`), r.text);
  assert.ok(!r.text.includes("/nao"), r.text);
});

test("texto e URL gigantes saem cortados, nao inteiros", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-grande` });
  const linhas = r.text.split("\n");
  const linhaTexto = linhas[2];
  const linhaUrl = linhas[3];
  assert.ok(linhaTexto.endsWith("…"), `texto sem marca de corte: ${linhaTexto}`);
  assert.ok(linhaTexto.length <= 205, `texto grande demais: ${linhaTexto.length}`);
  assert.ok(linhaUrl.includes("…"), `URL sem marca de corte: ${linhaUrl}`);
  assert.ok(r.text.length < 5000, `saida grande demais: ${r.text.length}`);
  assert.ok(!r.text.includes("a".repeat(2100)), "a URL de 3 KB vazou inteira");
});

test("link repetido melhora o texto quando a segunda aparicao tem conteudo", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-duplicado` });
  assert.match(r.text, /1 encontrado/);
  assert.ok(r.text.includes("Texto real"), r.text);
  assert.ok(!r.text.includes("sem texto"), r.text);
  assert.equal(r.text.split(`${fixture.url}/x`).length - 1, 1, "o mesmo href nao pode repetir");
});

test("aria-hidden em maiusculas continua escondendo", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-aria-maiusculo` });
  assert.match(r.text, /1 encontrado/);
  assert.ok(!r.text.includes("/oculto"), r.text);
  assert.ok(r.text.includes("/visivel"), r.text);
});

test("<a> sem fechamento nao engole os links seguintes", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-implicitos` });
  assert.match(r.text, /3 encontrados/);
  for (const alvo of ["/um", "/dois", "/sem-fecha"]) {
    assert.ok(r.text.includes(`${fixture.url}${alvo}`), `faltou ${alvo}:\n${r.text}`);
  }
});

test("pagina sem links e pagina dinamica orientam o proximo passo", async () => {
  const estatica = await mcp.call("extract_links", { url: `${fixture.url}/sem-links` });
  assert.equal(estatica.isError, false);
  assert.match(estatica.text, /0 encontrados/);
  assert.match(estatica.text, /discover_urls/);

  const dinamica = await mcp.call("extract_links", { url: `${fixture.url}/dinamica` });
  assert.equal(dinamica.isError, false);
  assert.match(dinamica.text, /read_dynamic_page/);
});

test("limit fracionario vira inteiro e avisa como ver mais", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-nav`, limit: 1.9 });
  assert.match(r.text, /exibindo 1\./);
  assert.match(r.text, /Para ver mais, repita com limit maior/);
});

test("limit acima de 200 e limitado ao maximo publicado", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/links-muitos`, limit: 500 });
  assert.match(r.text, /250 encontrados/);
  assert.match(r.text, /exibindo 200\./);
  assert.match(r.text, /maximo de 200/);
});

test("tipo nao-HTML orienta a ferramenta certa", async () => {
  const r = await mcp.call("extract_links", { url: `${fixture.url}/info/json` });
  assert.equal(r.isError, true);
  assert.match(r.text, /read_json/);
});

test("documento cortado avisa quantos bytes foram baixados do total declarado", async () => {
  const limitado = await startMcp({
    ALLOW_PRIVATE_HOSTS: "1",
    MAX_RESPONSE_BYTES: "65536",
    MAX_RESPONSE_BYTES_DOCUMENTO: "65536",
  });
  try {
    const r = await limitado.call("extract_links", { url: `${fixture.url}/declarada?kb=200` });
    assert.equal(r.isError, false);
    assert.match(r.text, /AVISO: documento maior que o teto de download/);
    assert.match(r.text, /primeiros 65536 de \d+ bytes \(~\d+%\)/);
    assert.ok(r.text.includes(`${fixture.url}/alvo`), "o link do comeco da pagina nao pode se perder");
  } finally {
    await limitado.close();
  }
});
