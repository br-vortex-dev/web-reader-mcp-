// Testes do discover_urls.
//
// O que se quer garantir:
// - sitemap index é expandido além dos 5 primeiros filhos e o cabeçalho diz
//   quantos foram analisados quando o index é maior;
// - sitemap .gz (e filho .gz) é descompactado e as URLs aparecem;
// - <loc> em CDATA vale e entrada que não é http(s) absoluto fica de fora;
// - index que não abre nenhum filho cai nos links da home, sem listar XML;
// - o content-type da home é respeitado (página não-HTML não vira lista vazia);
// - limit é normalizado (0 vira 1) e a lista cortada avisa como ver mais.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { startMcp } from "./helpers.mjs";

let mcp;

before(async () => {
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1", DEFAULT_TIMEOUT_MS: "3000" });
});

after(async () => {
  mcp?.close();
});

/**
 * Servidor de mentira: cada rota devolve { tipo, corpo } ou 404. As rotas
 * recebem a URL do próprio servidor para montar sitemaps com endereços
 * absolutos, como na vida real.
 */
async function subirSite(montarRotas) {
  let rotas = {};
  const servidor = http.createServer((req, res) => {
    const caminho = new URL(req.url, "http://local").pathname;
    const rota = rotas[caminho]?.();
    if (!rota) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("404");
      return;
    }
    res.writeHead(200, {
      "content-type": rota.tipo || "text/html; charset=utf-8",
      ...(rota.cabecalhos || {}),
    });
    res.end(rota.corpo);
  });
  await new Promise((ok) => servidor.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${servidor.address().port}`;
  rotas = montarRotas(url);
  return {
    url,
    close: () => new Promise((ok) => servidor.close(ok)),
  };
}

function urlset(urls) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => `  <url><loc>${u}</loc></url>\n`).join("") +
    "</urlset>\n"
  );
}

function sitemapIndex(urls) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => `  <sitemap><loc>${u}</loc></sitemap>\n`).join("") +
    "</sitemapindex>\n"
  );
}

test("index de sitemaps é expandido além dos 5 primeiros filhos", async () => {
  const site = await subirSite((origin) => {
    const rotas = {
      "/sitemap.xml": () => ({
        tipo: "application/xml",
        corpo: sitemapIndex(Array.from({ length: 8 }, (_, i) => `${origin}/sitemap-${i + 1}.xml`)),
      }),
    };
    for (let i = 1; i <= 8; i++) {
      rotas[`/sitemap-${i}.xml`] = () => ({
        tipo: "application/xml",
        corpo: urlset(Array.from({ length: 3 }, (_, j) => `https://exemplo.org/c${i}/p${j + 1}`)),
      });
    }
    return rotas;
  });
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 100, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    // O 8º filho só aparece se a expansão passar dos 5 primeiros.
    assert.match(r.text, /https:\/\/exemplo\.org\/c8\/p3/);
    assert.match(r.text, /Encontradas 24 URLs/);
    assert.doesNotMatch(r.text, /index com/, "com todos os filhos lidos não há ressalva");
  } finally {
    await site.close();
  }
});

test("index maior que o necessário declara quantos filhos foram analisados", async () => {
  const site = await subirSite((origin) => {
    const rotas = {
      "/sitemap.xml": () => ({
        tipo: "application/xml",
        corpo: sitemapIndex(Array.from({ length: 8 }, (_, i) => `${origin}/sitemap-${i + 1}.xml`)),
      }),
    };
    for (let i = 1; i <= 8; i++) {
      // O 4º filho não existe: o lote tem de seguir com os outros e o
      // cabeçalho precisa dizer que um sitemap não abriu.
      if (i === 4) continue;
      rotas[`/sitemap-${i}.xml`] = () => ({
        tipo: "application/xml",
        corpo: urlset(Array.from({ length: 3 }, (_, j) => `https://exemplo.org/c${i}/p${j + 1}`)),
      });
    }
    return rotas;
  });
  try {
    // 6 URLs já enchem o pedido no primeiro lote de 5 filhos (12 válidas).
    const r = await mcp.call("discover_urls", { url: site.url, limit: 6, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /exibindo 6/);
    assert.match(r.text, /index com 8 sitemaps filhos, analisei os 5 primeiros/);
    assert.match(r.text, /1 sitemap\(s\) filho\(s\) nao abriram/);
    assert.match(r.text, /Para ver mais, repita com limit maior/);
    assert.doesNotMatch(r.text, /c8\/p1/, "parou no primeiro lote");
  } finally {
    await site.close();
  }
});

test("sitemap .gz é descompactado", async () => {
  const site = await subirSite((origin) => ({
    // /sitemap.xml, /sitemap_index.xml etc. ficam 404 de propósito.
    "/sitemap.xml.gz": () => ({
      tipo: "application/gzip",
      corpo: gzipSync(Buffer.from(urlset(["https://exemplo.org/gz-1", "https://exemplo.org/gz-2"]))),
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Encontradas 2 URLs/);
    assert.match(r.text, /https:\/\/exemplo\.org\/gz-1/);
    assert.match(r.text, /https:\/\/exemplo\.org\/gz-2/);
  } finally {
    await site.close();
  }
});

test(".gz servido com content-encoding é descompactado só uma vez", async () => {
  // A MDN serve o .gz com `content-encoding: gzip`: o transporte já desfaz uma
  // camada e o buffer chega em XML puro. Descompactar de novo estourava.
  const site = await subirSite(() => ({
    "/sitemap.xml.gz": () => ({
      tipo: "application/xml",
      cabecalhos: { "content-encoding": "gzip" },
      corpo: gzipSync(Buffer.from(urlset(["https://exemplo.org/uma-camada"]))),
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /https:\/\/exemplo\.org\/uma-camada/);
  } finally {
    await site.close();
  }
});

test("filho .gz dentro do index também é lido", async () => {
  const site = await subirSite((origin) => ({
    "/sitemap.xml": () => ({
      tipo: "application/xml",
      corpo: sitemapIndex([`${origin}/sitemap-1.xml.gz`]),
    }),
    "/sitemap-1.xml.gz": () => ({
      tipo: "application/gzip",
      corpo: gzipSync(Buffer.from(urlset(["https://exemplo.org/filho-gz"]))),
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /https:\/\/exemplo\.org\/filho-gz/);
  } finally {
    await site.close();
  }
});

test("CDATA vale e entradas relativas ou javascript ficam de fora", async () => {
  const site = await subirSite(() => ({
    "/sitemap.xml": () => ({
      tipo: "application/xml",
      corpo: urlset([
        "<![CDATA[https://exemplo.org/cdata]]>",
        "/relativa",
        "javascript:alert(1)",
        "https://exemplo.org/cdata",
      ]),
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Encontrada 1 URL /);
    assert.match(r.text, /https:\/\/exemplo\.org\/cdata/);
    assert.doesNotMatch(r.text, /relativa/);
    assert.doesNotMatch(r.text, /javascript/);
  } finally {
    await site.close();
  }
});

test("index sem filho legível cai nos links da home, sem listar XML", async () => {
  const site = await subirSite((origin) => ({
    "/sitemap.xml": () => ({
      tipo: "application/xml",
      corpo: sitemapIndex([`${origin}/sumiu-1.xml`, `${origin}/sumiu-2.xml`]),
    }),
    "/": () => ({
      corpo:
        '<!DOCTYPE html><html><body><h1>Home</h1>' +
        '<a href="/a">Pagina A</a><a href="/b">Pagina B</a>' +
        '<a href="https://exemplo.org/fora">Fora</a></body></html>',
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /index de sitemaps em/);
    assert.match(r.text, /nenhum sitemap filho trouxe URLs/);
    assert.match(r.text, /2 links internos/);
    assert.match(r.text, /\/a/);
    assert.doesNotMatch(r.text, /sumiu-1\.xml/, "sitemap filho não pode aparecer como página");
  } finally {
    await site.close();
  }
});

test("content-type da home é respeitado: página não-HTML é erro", async () => {
  const site = await subirSite(() => ({
    "/": () => ({
      tipo: "application/octet-stream",
      // Começa com "<" de propósito: sem o content-type, pareceria HTML.
      corpo: '<html><body><a href="/x">X</a></body></html>',
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 10, timeoutMs: 3000 });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /não é HTML/);
    assert.match(r.text, /application\/octet-stream/);
  } finally {
    await site.close();
  }
});

test("limit 0 vira 1 e a lista cortada ensina a ver mais", async () => {
  const site = await subirSite(() => ({
    "/sitemap.xml": () => ({
      tipo: "application/xml",
      corpo: urlset(["https://exemplo.org/1", "https://exemplo.org/2", "https://exemplo.org/3"]),
    }),
  }));
  try {
    const r = await mcp.call("discover_urls", { url: site.url, limit: 0, timeoutMs: 3000 });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /exibindo 1/);
    assert.match(r.text, /Para ver mais, repita com limit maior \(máximo 300\)/);
    assert.doesNotMatch(r.text, /exemplo\.org\/2/);
  } finally {
    await site.close();
  }
});
