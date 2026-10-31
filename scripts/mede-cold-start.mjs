#!/usr/bin/env node
/**
 * mede-cold-start.mjs — quanto o usuario espera para a primeira resposta.
 *
 * Por que este medidor existe: o cold start e o numero mais importante de um
 * MCP no plano free do Render (a instancia dorme depois de ~15 min) e e o unico
 * que NUNCA foi medido. As fontes deste repositorio dao numeros diferentes e
 * nenhuma mediu nada: ~1 min (`docs/PLANO-ESCALA-30K.md:73`), "~50 s" como
 * tolerancia de timeout (`scripts/live-test.mjs:24`), tentativas de 15 s no
 * `keep-alive.yml` e ~30-50 s na nota de memoria do projeto. Quem nao mede isso
 * escolhe entre plano free e starter no escuro — e a decisao custa US$ 7/mes.
 *
 * Como medir de verdade, sem estragar a propria medicao:
 *   1. para de chamar o servico por IDLE_MS (padrao 16 min, >15 min de sono);
 *   2. no escuro, a PRIMEIRA chamada e um read_page de verdade (boot + DNS +
 *      TLS + fetch + parse, sem cache). NAO se chama /health antes disso: um
 *      /health acordaria a instancia e o numero da leitura sairia mentiroso;
 *   3. read_page de OUTRA URL: instancia ja acordada, cache frio. A diferenca
 *      para o passo 2 e o preco do boot, separ do preco da leitura;
 *   4. read_page da MESMA URL do passo 2: instancia e cache quentes. Esse e o
 *      piso do servico, e o que a segunda pergunta da mesma conversa sente;
 *   5. /health so depois, para registrar que a instancia esta viva;
 *   6. N amostras, p50/p95, JSON em `dev/avaliacao/cold-start-AAAA-MM-DD.json`.
 *
 * Validade: se a primeira leitura responder em menos de SUSPEITO_MS a instancia
 * provavelmente NAO estava dormindo (keep-alive, outra aba, outro teste). A
 * amostra entra marcada como suspeita em vez de contaminar a mediana calada.
 *
 * Uso:
 *   LIVE_TEST_TOKEN=... node scripts/mede-cold-start.mjs https://x.onrender.com
 *   ... --amostras 5 --idle 1000        # idle em ms; sem idle = pressuposto frio
 *   ... --sem-idle                      # so avisa: voce precisa garantir o idle
 *
 * Custos: cada amostra acorda a instancia. N=5 com idle de 16 min sao ~85 min
 * de parede e 5 boots de CPU no saldo mensal do free.
 */
const argv = process.argv.slice(2);
const base = (argv.find((a) => /^https?:\/\//.test(a)) || process.env.RENDER_URL || "").replace(/\/+$/, "");
const token = process.env.LIVE_TEST_TOKEN || "";
const amostras = Math.max(1, Number(valorDe("amostras") || 5));
const idleMs = Number(valorDe("idle") || 16 * 60 * 1000);
const semIdle = argv.includes("--sem-idle");
const URL_FRIA = "https://pt.wikipedia.org/wiki/Node.js";
const URL_OUTRA = "https://en.wikipedia.org/wiki/Model_Context_Protocol";
// Uma leitura fria de verdade custa segundos (boot do container). Responder em
// menos de 2 s so acontece se a instancia ja estava de pe.
const SUSPEITO_MS = 2000;

function valorDe(nome) {
  const a = argv.find((x) => x.startsWith(`--${nome}=`));
  return a ? a.slice(nome.length + 3) : "";
}

if (!base) {
  console.error("uso: LIVE_TEST_TOKEN=... node scripts/mede-cold-start.mjs <https://sua-url.onrender.com>");
  process.exit(1);
}
if (!token) console.error("AVISO: sem LIVE_TEST_TOKEN — o /health continua medindo o boot, mas o read_page vai bater 401");

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

async function ateResponder(url, opcoes = {}) {
  const inicio = Date.now();
  try {
    const res = await fetch(url, { ...opcoes, signal: AbortSignal.timeout(180000) });
    const texto = await res.text();
    return { ms: Date.now() - inicio, status: res.status, texto };
  } catch (err) {
    return { ms: Date.now() - inicio, status: 0, erro: String(err.message || err) };
  }
}

function chamar(url, maxChars = 5000) {
  return ateResponder(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: "read_page", arguments: { url, maxChars } },
    }),
  });
}

/** chars da resposta, ou "" quando o pedido nao virou conteudo. */
function charsDaResposta(res) {
  if (!res || res.erro || res.status !== 200) return "";
  try {
    return JSON.parse(res.texto)?.result?.content?.[0]?.text || "";
  } catch {
    return "";
  }
}

const percentil = (lista, p) => {
  if (!lista.length) return 0;
  const o = [...lista].sort((a, b) => a - b);
  return o[Math.max(0, Math.min(o.length - 1, Math.ceil((p / 100) * o.length) - 1))];
};

const resultado = [];
console.log(`alvo: ${base}`);
console.log(`amostras: ${amostras} | idle entre amostras: ${semIdle ? "NAO ESPERADO (--sem-idle)" : `${(idleMs / 60000).toFixed(1)} min`}`);
console.log(`tempo total estimado: ~${((amostras * (idleMs + 20000)) / 60000).toFixed(0)} min de parede\n`);

for (let n = 1; n <= amostras; n++) {
  if (n > 1 && !semIdle) {
    console.log(`  amostra ${n}: dormindo por ${(idleMs / 60000).toFixed(1)} min...`);
    await espera(idleMs);
  } else if (semIdle) {
    console.log(`  amostra ${n}: sem espera — so vale se a instancia esteve 15+ min sem trafego`);
  }

  const fria = await chamar(URL_FRIA);
  const textoFria = charsDaResposta(fria);
  const cacheFrio = await chamar(URL_OUTRA);
  const quente = await chamar(URL_FRIA);
  const saude = await ateResponder(`${base}/health`);
  const amostra = {
    n,
    primeiraLeituraMs: fria.ms,
    primeiraLeituraStatus: fria.status,
    primeiraLeituraChars: textoFria.length,
    instanciaAcordadaCacheFrioMs: cacheFrio.ms,
    leituraQuenteMs: quente.ms,
    leituraQuenteChars: charsDaResposta(quente).length,
    healthMs: saude.ms,
    healthStatus: saude.status,
    // Abaixo disso nao era frio: keep-alive ou outro trafego acordou antes.
    instanciaDormia: fria.ms > SUSPEITO_MS,
    erro: fria.erro || cacheFrio.erro || quente.erro || saude.erro || "",
  };
  resultado.push(amostra);
  console.log(
    `  amostra ${n}: fria ${amostra.primeiraLeituraMs} ms (${amostra.primeiraLeituraChars} chars, HTTP ${amostra.primeiraLeituraStatus}) | ` +
      `acordada+cache frio ${amostra.instanciaAcordadaCacheFrioMs} ms | quente ${amostra.leituraQuenteMs} ms | ` +
      `health ${saude.ms} ms` +
      `${amostra.instanciaDormia ? "" : " | SUSPEITA: respondeu rapido demais, provavelmente nao dormia"} ` +
      `${amostra.erro ? `| erro: ${amostra.erro}` : ""}`
  );
}

const validas = resultado.filter((a) => a.instanciaDormia && !a.erro && a.primeiraLeituraStatus === 200);
const frios = validas.map((a) => a.primeiraLeituraMs);
const acordadas = validas.map((a) => a.instanciaAcordadaCacheFrioMs);
const quentes = validas.map((a) => a.leituraQuenteMs);

console.log("\n----- resultado -----");
console.log(`amostras uteis: ${validas.length} de ${resultado.length}`);
if (frios.length) {
  console.log(`primeira chamada depois do sono: p50 ${percentil(frios, 50)} ms | p95 ${percentil(frios, 95)} ms`);
  console.log(`instancia acordada, cache frio:    p50 ${percentil(acordadas, 50)} ms | p95 ${percentil(acordadas, 95)} ms`);
  console.log(`mesma URL logo depois (quente):  p50 ${percentil(quentes, 50)} ms | p95 ${percentil(quentes, 95)} ms`);
  const custoDoBoot = percentil(frios, 50) - percentil(acordadas, 50);
  console.log(`custo do boot sozinho: ~${custoDoBoot} ms por conversa que chegou depois de 15 min de silencio`);
  const porHora = Math.round(3600000 / Math.max(1, percentil(frios, 50)));
  console.log(`teto pratico de conversas frias por hora se cada uma acordar a instancia: ~${porHora}`);
} else {
  console.log("nenhuma amostra valida — a instancia nao dormiu (ou os pedidos falharam).");
  console.log("Garanta 16+ min sem trafego: nada de keep-alive, nada de outra aba, nada de teste rodando.");
}

const hoje = new Date().toISOString().slice(0, 10);
const corpo = {
  geradoEm: new Date().toISOString(),
  alvo: base,
  idleMs: semIdle ? 0 : idleMs,
  amostras: resultado,
  resumo: {
    uteis: validas.length,
    primeiraChamadaP50: percentil(frios, 50),
    primeiraChamadaP95: percentil(frios, 95),
    acordadaCacheFrioP50: percentil(acordadas, 50),
    quenteP50: percentil(quentes, 50),
    quenteP95: percentil(quentes, 95),
  },
};
try {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const raiz = fileURLToPath(new URL("..", import.meta.url));
  mkdirSync(`${raiz}dev/avaliacao`, { recursive: true });
  writeFileSync(`${raiz}dev/avaliacao/cold-start-${hoje}.json`, JSON.stringify(corpo, null, 2) + "\n", "utf8");
  console.log(`\nbaseline escrita em dev/avaliacao/cold-start-${hoje}.json`);
} catch (err) {
  console.log(`nao consegui gravar: ${err.message}`);
}
