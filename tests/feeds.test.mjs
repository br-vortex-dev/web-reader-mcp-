// Testes do read_feed e read_json com fixtures locais.
//
// O que se quer garantir:
// - RSS 2.0 e Atom: titulo, link, data, autor e resumo de cada item no markdown;
// - CDATA nao vaza a marcação nem perde o texto (o erro caro seria engolir o item);
// - JSON Feed tambem e reconhecido (nao so XML);
// - pagina HTML nao vira "feed vazio": recusa explicando e aponta o read_page;
// - read_json formata, declara a forma e respeita o `path`;
// - JSON invalido devolve motivo, nao stack trace.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFixture, startMcp } from "./helpers.mjs";
import { analisarFeed, conteudoDasTags, formatarSaidaFeed, limparTextoXml } from "../src/feeds.mjs";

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

test("RSS: devolve cabecalho do canal e os itens com link e data", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss.xml` });
  assert.equal(r.isError, false);
  assert.match(r.text, /# Blog de Teste/);
  assert.match(r.text, /Formato: RSS 2\.0/);
  assert.match(r.text, /Itens: 2/);
  assert.match(r.text, /Primeiro post/);
  assert.match(r.text, /Link: https:\/\/exemplo\.com\/primeiro/);
  assert.match(r.text, /Publicado: 2026-10-14T12:00:00Z/);
  assert.match(r.text, /Resumo do primeiro post\./);
});

test("RSS: CDATA entrega o texto e descarta a marcação", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss.xml` });
  assert.equal(r.isError, false);
  // O titulo vinha como CDATA com <b> dentro: a marcação some, o texto fica.
  assert.match(r.text, /Segundo post/);
  assert.doesNotMatch(r.text, /<b>/);
  assert.doesNotMatch(r.text, /CDATA/);
  // O resumo tambem vinha em CDATA com HTML.
  assert.match(r.text, /Resumo com HTML dentro\./);
});

test("Atom: usa o link do atributo href e o autor aninhado", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/atom.xml` });
  assert.equal(r.isError, false);
  assert.match(r.text, /# Atom de Teste/);
  assert.match(r.text, /Formato: Atom/);
  assert.match(r.text, /Link: https:\/\/exemplo\.com\/um/);
  assert.match(r.text, /Autor: Beltrano/);
  assert.match(r.text, /Resumo da entrada um\./);
});

test("JSON Feed tambem e reconhecido", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/jsonfeed.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Formato: JSON Feed/);
  assert.match(r.text, /Item do JSON Feed/);
  assert.match(r.text, /https:\/\/exemplo\.com\/j1/);
});

test("pagina HTML nao vira feed vazio: recusa e aponta o feed anunciado", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/pagina.html` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Feed nao reconhecido/);
  assert.match(r.text, /https:\/\/exemplo\.com\/feed\.xml/);
  assert.match(r.text, /read_feed/);
});

test("limit corta a lista de itens", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss.xml`, limit: 1 });
  assert.equal(r.isError, false);
  // O cabecalho declara o total do feed E quantos foram exibidos.
  assert.match(r.text, /Itens: 2 \(exibindo 1\)/);
  assert.match(r.text, /Primeiro post/);
  assert.doesNotMatch(r.text, /Segundo post/);
});

/* ------------------- leitura fina de RSS/Atom/JSON Feed ----------------- */

test("RSS: content:encoded vira resumo quando nao ha description", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss-completo.xml` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Resumo: Texto completo do item\./);
});

test("RSS: HTML escapado vira texto limpo e comparacao continua inteira", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss-completo.xml` });
  assert.match(r.text, /Resumo: Resumo forte e 5 < 10\./);
  assert.doesNotMatch(r.text, /<b>|<p>/);
  assert.match(r.text, /Descricao: Canal & testes/);
});

test("RSS: guid permalink substitui link ausente e data sem hora nao ganha meia-noite", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss-completo.xml` });
  assert.match(r.text, /Link: https:\/\/exemplo\.com\/guid-item/);
  assert.match(r.text, /^Publicado: 2026-10-14$/m);
});

test("RSS: media:description vira resumo quando e o unico texto", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss-completo.xml` });
  assert.match(r.text, /Resumo: Descricao de midia\./);
});

test("RSS: quebra de linha no href nao forja um campo novo", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/rss-completo.xml` });
  assert.doesNotMatch(r.text, /^Autor: Falso$/m);
});

test("Atom: feed sem titulo proprio nao herda o da entrada; autor herda e link resolve", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/atom-relativo.xml` });
  assert.equal(r.isError, false);
  assert.match(r.text, /^# \(feed sem título\)$/m);
  assert.match(r.text, /Descricao: Sem titulo proprio/);
  assert.match(r.text, /^Autor: Autor do Feed$/m);
  assert.ok(r.text.includes(`Link: ${fixture.url}/artigo/1`), r.text);
  assert.match(r.text, /Resumo: Resumo escapado\./);
});

test("JSON Feed: content_html e authors (v1.1) entram no resumo e no autor", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/jsonfeed-rico.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Resumo: Texto rico\./);
  assert.match(r.text, /^Autor: Ana$/m);
  assert.ok(r.text.includes(`Link: ${fixture.url}/relativo/j1`), r.text);
  assert.match(r.text, /^Autor: Beto$/m);
  assert.match(r.text, /^Autor: Carla$/m);
});

test("feed reconhecido e vazio avisa em vez de fingir lista", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/vazio.xml` });
  assert.match(r.text, /Itens: 0/);
  assert.match(r.text, /Aviso: o feed foi reconhecido, mas nao tem itens\./);
});

test("sitemap XML aponta discover_urls, nao read_page", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/sitemap.xml` });
  assert.match(r.text, /Feed nao reconhecido/);
  assert.match(r.text, /discover_urls/);
  assert.doesNotMatch(r.text, /read_page/);
});

test("anuncio relativo de feed na pagina HTML sai absoluto", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/relativo.html` });
  assert.ok(r.text.includes(`${fixture.url}/feed/rss.xml`), r.text);
});

test("feed em ISO-8859-1 sem charset no cabecalho e decodificado pelo prologo", async () => {
  const r = await mcp.call("read_feed", { url: `${fixture.url}/feed/latin1.xml` });
  assert.equal(r.isError, false);
  assert.match(r.text, /# Ação & Notícias/);
  assert.match(r.text, /## 1\. Café/);
});

test("corte do read_feed nao promete find_on_page", async () => {
  const r = await mcp.call("read_feed", {
    url: `${fixture.url}/feed/rss-completo.xml`,
    maxChars: 200,
  });
  assert.match(r.text, /conteudo truncado em 200 caracteres/);
  assert.match(r.text, /repita com maxChars maior/);
  assert.doesNotMatch(r.text, /find_on_page/);
});

test("<title/> autofechado nao puxa o fechamento de uma tag posterior", () => {
  assert.deepEqual(conteudoDasTags("<title/><title>Segundo</title>", "title"), ["Segundo"]);
});

test("limparTextoXml tira HTML escapado e preserva comparacao", () => {
  assert.equal(limparTextoXml("&lt;p&gt;5 &lt; 10&lt;/p&gt;"), "5 < 10");
  assert.equal(limparTextoXml("&lt;b&gt;forte&lt;/b&gt;"), "forte");
});

test("comentario HTML com '>' dentro nao vaza o resto do comentario", () => {
  assert.equal(limparTextoXml("Antes <!-- <b>x</b> > fim --> depois"), "Antes depois");
});

test("caractere de controle no texto vira espaco", () => {
  assert.equal(limparTextoXml("a\u0000b"), "a b");
});

test("guid permalink relativo vira link; guid opaco ou isPermaLink=false nao", () => {
  const feed = analisarFeed(
    '<rss version="2.0"><channel><title>F</title>' +
      '<item><title>A</title><guid isPermaLink="true">/post/1</guid></item>' +
      '<item><title>B</title><guid>post-2</guid></item>' +
      '<item><title>C</title><guid isPermaLink="false">https://exemplo.com/c</guid></item>' +
      "</channel></rss>"
  );
  assert.equal(feed.itens[0].link, "/post/1");
  assert.equal(feed.itens[1].link, "");
  assert.equal(feed.itens[2].link, "");
});

test("corte de resumo no limite nao parte um emoji", () => {
  const resumo = "a".repeat(299) + "😀" + "b";
  const saida = formatarSaidaFeed({
    finalUrl: "https://exemplo.com/feed",
    feed: {
      formato: "rss",
      titulo: "T",
      descricao: "",
      itens: [{ titulo: "I", link: "", data: "", autor: "", resumo }],
    },
  });
  assert.ok(saida.includes("a".repeat(299) + "…"), saida);
});

test("read_json devolve formatado e declara a forma", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/simples.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Forma: objeto com 3 chave\(s\)/);
  assert.match(r.text, /```json/);
  assert.match(r.text, /"nome": "Teste"/);
});

test("read_json com path entrega so o ramo pedido", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/simples.json`, path: "data.items" });
  assert.equal(r.isError, false);
  assert.match(r.text, /Caminho: data\.items/);
  assert.match(r.text, /array de 2 item\(ns\)/);
  assert.doesNotMatch(r.text, /"nome": "Teste"/);
});

test("read_json com path inexistente explica em vez de devolver undefined", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/simples.json`, path: "nao.existe" });
  assert.equal(r.isError, false);
  assert.match(r.text, /caminho nao encontrado/i);
  assert.match(r.text, /objeto com 3 chave/);
  // A mensagem aponta a PARTE que falhou, nao so a raiz.
  assert.match(r.text, /nao achei 'nao'/);
});

test("read_json: nome herdado do Object no path nao derruba nem vaza funcao", async () => {
  // Antes, path "constructor" devolvia a funcao Object, o JSON.stringify saia
  // undefined e a ferramenta quebrava com erro interno; "__proto__" devolvia
  // o prototipo em vez de "nao existe".
  for (const path of ["constructor", "data.items.constructor", "__proto__"]) {
    const r = await mcp.call("read_json", { url: `${fixture.url}/json/simples.json`, path });
    assert.equal(r.isError, false, `path ${path}`);
    assert.match(r.text, /caminho nao encontrado/i, `path ${path}`);
    assert.doesNotMatch(r.text, /native code/, `path ${path}`);
  }
});

test("read_json: espaco em volta e indice entre colchetes funcionam", async () => {
  const url = `${fixture.url}/json/simples.json`;
  const espaco = await mcp.call("read_json", { url, path: " data.items " });
  assert.equal(espaco.isError, false);
  assert.match(espaco.text, /array de 2 item\(ns\); item 1: objeto com 1 chave/);

  const indice = await mcp.call("read_json", { url, path: "data.items[0]" });
  assert.equal(indice.isError, false);
  assert.match(indice.text, /"id": 1/);
  assert.doesNotMatch(indice.text, /"id": 2/);

  const aspas = await mcp.call("read_json", { url, path: 'data["items"]' });
  assert.equal(aspas.isError, false);
  assert.match(aspas.text, /array de 2 item\(ns\)/);

  const vazio = await mcp.call("read_json", { url, path: "..." });
  assert.equal(vazio.isError, false);
  assert.match(vazio.text, /nenhuma parte para navegar/);
});

test("read_json em corpo vazio diz que veio vazio, nao que o JSON e invalido", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/vazio.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /JSON vazio/);
  assert.match(r.text, /sem corpo/);
  assert.doesNotMatch(r.text, /JSON invalido/);
});

test("read_json: crase dentro do JSON nao fecha o bloco antes do fim", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/com-crases.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /````json/);
  assert.match(r.text, /antes ``` depois/);
  // O ultimo bloco so pode fechar na cerca de quatro crases.
  const linhas = r.text.split("\n");
  assert.equal(linhas[linhas.length - 1], "````");
});

test("read_json: quebra de linha na chave nao forja um campo novo", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/chave-suja.json` });
  assert.equal(r.isError, false);
  const linhasForma = r.text.split("\n").filter((l) => l.startsWith("Forma:"));
  assert.equal(linhasForma.length, 1);
  assert.match(linhasForma[0], /a Forma: falsa/);
});

test("read_json: titulo usa o nome do arquivo sem a query", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/simples.json?x=1` });
  assert.equal(r.isError, false);
  assert.match(r.text, /^# JSON: simples\.json$/m);
});

test("read_json: corte sugere path e nao promete find_on_page", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/grande.json`, maxChars: 200 });
  assert.equal(r.isError, false);
  assert.match(r.text, /exibidos 200/);
  assert.match(r.text, /repita com maxChars maior/);
  assert.doesNotMatch(r.text, /find_on_page/);
  assert.match(r.text, /parametro path/);
});

test("read_json: aninhamento profundo demais nao vira erro interno", async () => {
  // 20 mil niveis: o JSON.parse aceita e o JSON.stringify nao. Antes era uma
  // excecao nao tratada; agora a forma resumida sai com o aviso.
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/profundo.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Forma: array de 1 item\(ns\)/);
  assert.match(r.text, /profunda demais/);
  assert.match(r.text, /parametro path/);
});

test("JSON invalido devolve o motivo, sem stack trace", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/json/invalido.json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /JSON invalido/);
  assert.doesNotMatch(r.text, /at JSON\.parse/);
});

test("read_json em HTML aponta o read_page", async () => {
  const r = await mcp.call("read_json", { url: `${fixture.url}/` });
  assert.equal(r.isError, false);
  assert.match(r.text, /HTML, nao JSON/);
  assert.match(r.text, /read_page/);
});
