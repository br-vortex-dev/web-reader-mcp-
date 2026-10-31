#!/usr/bin/env node
/**
 * _diag-fases.mjs — onde o tempo vai numa leitura lenta: espera do site (TTFB),
 * corpo e conversão nossa.
 *
 * Mede daqui (não do Render): os valores absolutos mudam, a PROPORÇÃO mostra
 * o que é física do site e o que é nosso.
 */
import { USER_AGENT } from "../src/config.mjs";
import { htmlToMarkdown, extractLinks } from "../src/html-parser.mjs";

const CAP = 1536 * 1024;

async function baixar(url, maxBytes = CAP) {
  const t0 = performance.now();
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, "accept-encoding": "gzip, br" },
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  const ttfb = performance.now() - t0;
  const t1 = performance.now();
  const buf = Buffer.from(await res.arrayBuffer());
  const corpo = performance.now() - t1;
  return { status: res.status, bytes: buf.length, ttfb, corpo, texto: buf.toString("utf8") };
}

const alvos = [
  ["whatwg multipage", "https://html.spec.whatwg.org/multipage/", "md"],
  ["washingtonpost", "https://www.washingtonpost.com/", "md"],
  ["wikipedia/Brasil", "https://pt.wikipedia.org/wiki/Brasil", "links"],
  ["arxiv PDF", "https://arxiv.org/pdf/1706.03762", "pdf"],
  ["hnrss feed", "https://hnrss.org/frontpage", "fetch"],
  ["iana/domains", "https://www.iana.org/domains", "md"],
  ["nodejs all.html", "https://nodejs.org/docs/latest/api/all.html", "md"],
];

for (const [nome, url, tipo] of alvos) {
  try {
    const r = await baixar(url);
    let msNossa = 0;
    let saida = 0;
    if (tipo === "md") {
      const t = performance.now();
      const md = htmlToMarkdown(r.texto, url, { minCharsEntregaveis: 25000 });
      msNossa = performance.now() - t;
      saida = md.length;
    } else if (tipo === "links") {
      const t = performance.now();
      const links = extractLinks(r.texto, url);
      msNossa = performance.now() - t;
      saida = links.length;
    }
    console.log(
      `${nome.padEnd(18)} HTTP ${r.status} | ${(r.bytes / 1024).toFixed(0)} KB | ` +
        `espera ${r.ttfb.toFixed(0)} ms + corpo ${r.corpo.toFixed(0)} ms = ${(r.ttfb + r.corpo).toFixed(0)} ms | nosso ${msNossa.toFixed(1)} ms` +
        (saida ? ` (${saida} ${tipo === "links" ? "links" : "chars"})` : "")
    );
  } catch (e) {
    console.log(`${nome.padEnd(18)} ERRO: ${String(e.message).slice(0, 100)}`);
  }
}
