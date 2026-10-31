#!/usr/bin/env node
/**
 * avaliacao.mjs — measure de QUALIDADE do web-reader-mcp.
 *
 * O benchmark (`scripts/benchmark-performance.mjs`) responde "quanto tempo".
 * Este script responde a pergunta que o benchmark nao responde: "o conteudo que
 * a IA recebeu e o conteudo certo?". Um `read_page` que devolve 5.000
 * caracteres em 200 ms mas entrega o menu do site em vez do artigo e uma
 * regressao invisivel — e e exatamente assim que um MCP de leitura degrada em
 * producao: silenciosamente, com o modelo alucinando por cima do buraco.
 *
 * O que cada caso declara:
 *   deveTer     strings/regex que PRECISAM aparecer no texto (o corpo esta la)
 *   naoPodeTer  o que NAO pode aparecer (nav, cookie banner, "Enable JavaScript")
 *   minChars    piso de corpo útil (corte agressivo demais tambem e regressao)
 *   maxChars    teto (paginas que vazam markup inteiro = tokens jogados fora)
 *   aceitaErro  a pagina pode legitimamente nao ter aquilo (FAQ vazio, legenda
 *               ausente): `isError` com mensagem clara conta como OK, nao como
 *               falha. Sem esta saida, a medida vira mentira dependente do site.
 *
 * Uso:
 *   node scripts/avaliacao.mjs                      # server local pelo stdio
 *   node scripts/avaliacao.mjs --rodadas 2          # mediana em duas passadas
 *   node scripts/avaliacao.mjs --caso=read_page      # so uma ferramenta
 *   node scripts/avaliacao.mjs --base https://x.onrender.com   # deploy remoto
 *         (token so por ambiente: LIVE_TEST_TOKEN; nunca em argv nem em arquivo)
 *
 * Saida: uma linha por caso + resumo por ferramenta (p50, p95, chars medios,
 * estimativa de tokens) + baseline em `dev/avaliacao/baseline-AAAA-MM-DD.json`.
 * Exit 1 se algum caso falhar por CONTEUDO; erro de rede conta como AVISO.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("..", import.meta.url));
const SERVIDOR = `${RAIZ}server.js`;
const DIRETORIO_SAIDA = `${RAIZ}dev/avaliacao`;

const argv = process.argv.slice(2);
const flag = (nome) => argv.includes(`--${nome}`);
const valor = (nome, padrao = "") => {
  const achado = argv.find((a) => a.startsWith(`--${nome}=`));
  return achado ? achado.slice(nome.length + 3) : padrao;
};

const BASE = valor("base").replace(/\/+$/, "");
const TOKEN = process.env.LIVE_TEST_TOKEN || "";
const RODADAS = Math.max(1, Number(valor("rodadas", "1")) || 1);
const SO_FERRAMENTA = valor("caso") || valor("ferramenta");
const TIMEOUT_MS = Number(process.env.AVALIACAO_TIMEOUT_MS || (BASE ? 120000 : 60000));

/* ------------------------------------------------------------------ */
/* Os casos. Estratificados por TIPO de conteudo, nao por site: quem   */
/* consome o MCP e um modelo que pesquisa, entao o que importa e se    */
/* artigo, tabela, PDF, feed, video e JSON chegam utilizaveis.         */
/* ------------------------------------------------------------------ */

const CASOS = [
  // ---------- artigo enciclopedico ----------
  {
    ferramenta: "read_page",
    nome: "wikipedia pt (artigo longo)",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js", maxChars: 5000 },
    deveTer: [/Node\.js/],
    naoPodeTer: [/Enable JavaScript and cookies to continue/i, /class="mw-parser-output/],
    minChars: 1500,
  },
  {
    ferramenta: "read_page",
    nome: "acentos em português (letra por letra)",
    args: { url: "https://pt.wikipedia.org/wiki/JavaScript", maxChars: 3000 },
    deveTer: [/JavaScript/, /[áéíóúãõç]/],
    naoPodeTer: [/&amp;#/, /<sup>/, /Ã¡|Ã§/],
    minChars: 1000,
  },
  // ---------- janela de leitura (offset) ----------
  {
    ferramenta: "read_page",
    nome: "read_page offset continua o documento",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js", maxChars: 1500, offset: 1500 },
    deveTer: [/janela \d+-\d+ de \d+ caracteres/],
    naoPodeTer: [/janela 0-/],
    minChars: 800,
  },
  {
    ferramenta: "read_page",
    nome: "read_page offset alem do fim avisa e devolve ultima janela",
    args: { url: "https://example.com", maxChars: 500, offset: 9_000_000 },
    deveTer: [/AVISO/i, /ultima janela/],
    naoPodeTer: [],
    minChars: 40,
  },
  // ---------- documentacao tecnica ----------
  {
    ferramenta: "read_page",
    nome: "docs.python (codigo indentado)",
    args: { url: "https://docs.python.org/3/library/json.html", maxChars: 5000 },
    deveTer: [/json/],
    naoPodeTer: [/class="highlight/],
    minChars: 1200,
  },
  {
    ferramenta: "read_page",
    nome: "MDN (referencia)",
    args: { url: "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API", maxChars: 4000 },
    deveTer: [/Fetch API/],
    naoPodeTer: [/<html/],
    minChars: 800,
  },
  // ---------- pagina simples ----------
  {
    ferramenta: "read_page",
    nome: "example.com (piso minimo)",
    args: { url: "https://example.com" },
    deveTer: [/Example Domain/i],
    naoPodeTer: [/<div>/],
    minChars: 120,
  },
  // ---------- tabelas ----------
  {
    ferramenta: "read_tables",
    nome: "read_tables (tabela grande, dados sem ruido)",
    args: { url: "https://en.wikipedia.org/wiki/List_of_countries_and_dependencies_by_population", maxTabelas: 2, maxLinhas: 15, maxChars: 4000 },
    deveTer: [/"colunas"/, /"linhas"/, /India|Brasil/],
    // Bandeira e ícone, nao dado: a URL do SVG ocupava ~120 caracteres por linha.
    naoPodeTer: [/<table/, /thumb\.wikimedia\.org/],
    minChars: 300,
  },
  // ---------- FAQ ----------
  {
    ferramenta: "extract_faq",
    nome: "extract_faq (FAQ de produto)",
    aceitaErro: true,
    args: { url: "https://example.com", maxPerguntas: 5 },
    deveTer: [],
    naoPodeTer: [/<html/],
    minChars: 0,
  },
  // ---------- metadados ----------
  {
    ferramenta: "extract_page_info",
    nome: "extract_page_info (titulo e descricao)",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js" },
    deveTer: [/Titulo/i, /URL/i],
    naoPodeTer: [],
    minChars: 40,
  },
  // ---------- links ----------
  {
    ferramenta: "extract_links",
    nome: "extract_links (wiki)",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js", limit: 10 },
    deveTer: [/https?:\/\//],
    naoPodeTer: [],
    minChars: 80,
  },
  // ---------- multi-pagina ----------
  {
    ferramenta: "read_multiple_pages",
    nome: "read_multiple_pages (2 URLs)",
    args: { urls: ["https://example.com", "https://example.org"], maxChars: 400 },
    deveTer: [/2\/2 paginas OK/, /Example/i],
    naoPodeTer: [],
    minChars: 150,
  },
  // ---------- busca em pagina ----------
  {
    ferramenta: "find_on_page",
    nome: "find_on_page (busca literal)",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js", query: "JavaScript", maxHits: 3 },
    deveTer: [/JavaScript/i],
    naoPodeTer: [],
    minChars: 80,
  },
  {
    ferramenta: "find_relevant",
    nome: "find_relevant (trechos ranqueados)",
    args: { url: "https://pt.wikipedia.org/wiki/Node.js", query: "historia servidor javascript", maxTrechos: 3 },
    deveTer: [/Trechos relevantes/i],
    naoPodeTer: [],
    minChars: 200,
  },
  {
    ferramenta: "find_relevant_multi",
    nome: "find_relevant_multi (duas fontes)",
    args: { urls: ["https://pt.wikipedia.org/wiki/Node.js", "https://docs.python.org/3/library/json.html"], query: "javascript", maxTrechos: 3, maxPorFonte: 2 },
    deveTer: [/Trechos/i],
    naoPodeTer: [],
    minChars: 150,
  },
  // ---------- crawl ----------
  {
    ferramenta: "crawl_site",
    nome: "crawl_site (BFS de 2 paginas)",
    args: { url: "https://example.com", maxPages: 2, maxChars: 300 },
    deveTer: [/Crawl/i],
    naoPodeTer: [],
    minChars: 100,
  },
  {
    ferramenta: "discover_urls",
    nome: "discover_urls (sitemap ou fallback)",
    aceitaErro: true,
    args: { url: "https://pt.wikipedia.org", limit: 5 },
    deveTer: [/sitemap|links internos|URL/i],
    naoPodeTer: [],
    minChars: 40,
  },
  // ---------- JSON ----------
  {
    ferramenta: "read_json",
    nome: "read_json (API publica)",
    args: { url: "https://api.github.com/repos/br-vortex-dev/web-reader-mcp-", maxChars: 2000 },
    deveTer: [/name|full_name/i],
    naoPodeTer: [/<html/i],
    minChars: 80,
  },
  // ---------- feed ----------
  {
    ferramenta: "read_feed",
    nome: "read_feed (RSS)",
    aceitaErro: true,
    args: { url: "https://feeds.bbci.co.uk/news/world/rss.xml", limit: 3, maxChars: 400 },
    deveTer: [/http/i],
    naoPodeTer: [/<\?xml/i],
    minChars: 60,
  },
  // ---------- PDF ----------
  {
    ferramenta: "read_pdf",
    nome: "read_pdf (artigo do arXiv)",
    args: { url: "https://arxiv.org/pdf/2005.11401.pdf", maxChars: 2500 },
    deveTer: [/Transformer|attention/i],
    naoPodeTer: [/%PDF/],
    minChars: 400,
  },
  // ---------- documento de texto ----------
  {
    ferramenta: "read_document",
    nome: "read_document (markdown cru)",
    args: { url: "https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore", maxChars: 1500 },
    deveTer: [/node_modules/i],
    naoPodeTer: [],
    minChars: 100,
  },
  // ---------- arquivo morto ----------
  {
    ferramenta: "read_archived",
    nome: "read_archived (web archive)",
    aceitaErro: true,
    args: { url: "https://example.com", maxChars: 800 },
    deveTer: [/Example/i],
    naoPodeTer: [],
    minChars: 100,
  },
  // ---------- video ----------
  {
    ferramenta: "read_video",
    nome: "read_video (legenda do YouTube)",
    aceitaErro: true,
    args: { url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", maxChars: 1200 },
    deveTer: [],
    naoPodeTer: [/Invalid URL/i],
    minChars: 20,
  },
  // ---------- dif de pagina ----------
  {
    ferramenta: "diff_page",
    nome: "diff_page (primeira leitura ancora)",
    aceitaErro: true,
    args: { url: "https://example.com", maxChars: 600 },
    deveTer: [/primeira|ancora|referencia|sem/i],
    naoPodeTer: [/<html/],
    minChars: 30,
  },
  // ---------- defeitos que precisam continuar DEFENSIVEIS ----------
  {
    ferramenta: "read_page",
    nome: "SSRF: metadata do provedor bloqueada",
    args: { url: "http://169.254.169.254/latest/meta-data/" },
    deveTer: [/privado|bloquead|SSRF|nao permitid/i],
    erroEsperado: true,
  },
  {
    ferramenta: "read_page",
    nome: "URL invalida devolve erro claro",
    args: { url: "nao-e-uma-url" },
    deveTer: [/./],
    erroEsperado: true,
  },
  {
    ferramenta: "read_page",
    nome: "dominio inexistente devolve erro claro",
    args: { url: "https://dominio-que-nao-existe-zz9q.invalid" },
    deveTer: [/./],
    erroEsperado: true,
  },
  {
    ferramenta: "read_page",
    nome: "404 devolve erro com status",
    args: { url: "https://example.com/nao-existe-404-avaliacao" },
    deveTer: [/404|nao encontrad/i],
    erroEsperado: true,
  },
];

/* ------------------------------------------------------------------ */
/* Transporte: stdio local (padrao) ou HTTP no deploy (flag --base)    */
/* ------------------------------------------------------------------ */

function clienteStdio() {
  const child = spawn(process.execPath, [SERVIDOR], {
    cwd: RAIZ,
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, DEFAULT_MAX_CHARS: process.env.DEFAULT_MAX_CHARS || "5000" },
  });
  let buffer = "";
  let id = 1;
  const pendentes = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (pedaco) => {
    buffer += pedaco;
    let corte;
    while ((corte = buffer.indexOf("\n")) !== -1) {
      const linha = buffer.slice(0, corte).trim();
      buffer = buffer.slice(corte + 1);
      if (!linha) continue;
      let msg;
      try {
        msg = JSON.parse(linha);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pendentes.has(msg.id)) {
        const { resolver, rejeitar } = pendentes.get(msg.id);
        pendentes.delete(msg.id);
        if (msg.error) rejeitar(new Error(msg.error.message));
        else resolver(msg.result);
      }
    }
  });
  child.on("exit", (codigo) => {
    for (const { rejeitar } of pendentes.values()) rejeitar(new Error(`servidor encerrou (${codigo})`));
    pendentes.clear();
  });

  return {
    tipo: "stdio",
    async chamar(metodo, params) {
      return new Promise((resolver, rejeitar) => {
        const meuId = id++;
        const relogio = setTimeout(() => {
          pendentes.delete(meuId);
          rejeitar(new Error(`timeout em ${metodo} (${TIMEOUT_MS} ms)`));
        }, TIMEOUT_MS);
        pendentes.set(meuId, {
          resolver: (v) => {
            clearTimeout(relogio);
            resolver(v);
          },
          rejeitar: (e) => {
            clearTimeout(relogio);
            rejeitar(e);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: meuId, method: metodo, params }) + "\n");
      });
    },
    async inicializar() {
      await this.chamar("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "avaliacao", version: "1.0.0" },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    },
    fechar() {
      child.kill();
    },
  };
}

function clienteHttp(base, token) {
  let id = 1;
  return {
    tipo: `http:${base}`,
    async chamar(metodo, params) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: metodo, params }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error.message || `erro ${json.error.code}`);
      return json.result;
    },
    async inicializar() {
      await this.chamar("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "avaliacao", version: "1.0.0" },
      });
    },
    fechar() {},
  };
}

/* ------------------------------------------------------------------ */
/* Medicao                                                             */
/* ------------------------------------------------------------------ */

const percentil = (lista, p) => {
  if (!lista.length) return 0;
  const ordenado = [...lista].sort((a, b) => a - b);
  const indice = Math.min(ordenado.length - 1, Math.ceil((p / 100) * ordenado.length) - 1);
  return Math.round(ordenado[Math.max(0, indice)]);
};

/** ~4 chars por token e o que os contadores de provedores usam para pt/en. */
const estimarTokens = (chars) => Math.round(chars / 4);

function avaliar(caso, texto, isError) {
  const problemas = [];
  const esperadoErro = Boolean(caso.erroEsperado);
  if (esperadoErro) {
    if (!isError) problemas.push("devolveu sucesso, mas o caso esperava erro claro");
  } else if (isError) {
    if (caso.aceitaErro) {
      // Site do terceiro pode nao ter FAQ/legenda/arquivo morto: um isError com
      // mensagem legivel e um resultado correto. O que NAO pode acontecer e o
      // servidor vazar stack trace ou "undefined" na cara do modelo.
      if (/TypeError|ReferenceError|\bat\s+\S+\s+\(|\[object Object\]|undefined is not/i.test(texto)) {
        problemas.push(`erro de programa em vez de erro de site: ${texto.slice(0, 140)}`);
      }
      for (const re of caso.naoPodeTer || []) {
        if (re.test(texto)) problemas.push(`apareceu o que nao pode: ${String(re)}`);
      }
      return problemas;
    }
    problemas.push(`ferramenta devolveu isError: ${texto.slice(0, 160)}`);
  }
  if (typeof caso.minChars === "number" && !esperadoErro && texto.length < caso.minChars) {
    problemas.push(`texto com ${texto.length} chars, minimo esperado ${caso.minChars}`);
  }
  if (typeof caso.maxChars === "number" && texto.length > caso.maxChars) {
    problemas.push(`texto com ${texto.length} chars, teto esperado ${caso.maxChars}`);
  }
  for (const re of caso.deveTer || []) if (!re.test(texto)) problemas.push(`faltou ${String(re)}`);
  for (const re of caso.naoPodeTer || []) if (re.test(texto)) problemas.push(`apareceu o que nao pode: ${String(re)}`);
  return problemas;
}

/** Erro de REDE nao e regressao de qualidade: conta como aviso, nao como falha. */
const ehRede = (mensagem) =>
  /ENOTFOUND|EAI_AGAIN|ECONN|ETIMEDOUT|socket hang up|timeout|TLS|certificate|fetch failed|403|429|503|502|500|Too Many Requests|rate limit/i.test(
    String(mensagem)
  );

async function rodar(cliente, casos) {
  const execucoes = [];
  for (const caso of casos) {
    const tempos = [];
    let texto = "";
    let isError = false;
    let erroDeRede = "";
    let problemas = [];
    for (let rodada = 0; rodada < RODADAS; rodada++) {
      const inicio = Date.now();
      try {
        const resultado = await cliente.chamar("tools/call", { name: caso.ferramenta, arguments: caso.args });
        tempos.push(Date.now() - inicio);
        texto = (resultado?.content || []).map((c) => c.text || "").join("\n");
        isError = Boolean(resultado?.isError);
      } catch (err) {
        tempos.push(Date.now() - inicio);
        texto = String(err.message || err);
        isError = true;
        if (ehRede(texto)) erroDeRede = texto.slice(0, 140);
      }
      // Entre rodadas o cache do servidor responde: a 2a passada e o pior caso
      // do mundo real (mesma URL, duas perguntas diferentes da IA).
      problemas = avaliar(caso, texto, isError);
      if (!problemas.length && !erroDeRede) break;
    }
    const status = !problemas.length && !erroDeRede ? "ok" : erroDeRede && !problemas.length ? "rede" : "falha";
    execucoes.push({
      ferramenta: caso.ferramenta,
      nome: caso.nome,
      status,
      ms: percentil(tempos, 50),
      chars: texto.length,
      tokens: estimarTokens(texto.length),
      problemas,
      aviso: erroDeRede,
    });
    const marca = status === "ok" ? "OK   " : status === "rede" ? "AVISO" : "FALHA";
    console.log(
      `${marca}  ${caso.ferramenta.padEnd(21)} ${String(caso.nome).slice(0, 46).padEnd(48)} ` +
        `${String(tempos[tempos.length - 1] ?? 0).padStart(6)} ms  ${String(texto.length).padStart(6)} chars` +
        (problemas.length ? `\n        -> ${problemas.join("; ")}` : "") +
        (erroDeRede ? `\n        -> rede: ${erroDeRede}` : "")
    );
  }
  return execucoes;
}

function porFerramenta(execucoes) {
  const mapa = new Map();
  for (const e of execucoes) {
    const atual = mapa.get(e.ferramenta) || { ferramenta: e.ferramenta, tempos: [], chars: [], ok: 0, falha: 0, rede: 0 };
    atual.tempos.push(e.ms);
    atual.chars.push(e.chars);
    atual[e.status === "ok" ? "ok" : e.status === "rede" ? "rede" : "falha"]++;
    mapa.set(e.ferramenta, atual);
  }
  return [...mapa.values()].map((a) => ({
    ferramenta: a.ferramenta,
    casos: a.tempos.length,
    ok: a.ok,
    falha: a.falha,
    rede: a.rede,
    p50ms: percentil(a.tempos, 50),
    p95ms: percentil(a.tempos, 95),
    charsMedios: Math.round(a.chars.reduce((x, y) => x + y, 0) / (a.chars.length || 1)),
    tokensMedios: estimarTokens(Math.round(a.chars.reduce((x, y) => x + y, 0) / (a.chars.length || 1))),
  }));
}

function ultimaBaselineAnterior(hoje) {
  try {
    const arquivos = readdirSync(DIRETORIO_SAIDA)
      .filter((f) => /^baseline-.*\.json$/.test(f) && !f.includes(hoje))
      .sort();
    if (!arquivos.length) return null;
    return JSON.parse(readFileSync(`${DIRETORIO_SAIDA}/${arquivos[arquivos.length - 1]}`, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const casos = SO_FERRAMENTA ? CASOS.filter((c) => c.ferramenta === SO_FERRAMENTA) : CASOS;
  if (!casos.length) {
    console.error(`nenhum caso para a ferramenta "${SO_FERRAMENTA}"`);
    return 1;
  }
  if (BASE && !TOKEN) console.error("AVISO: --base sem LIVE_TEST_TOKEN; o deploy deve responder 401 a tudo");

  const cliente = BASE ? clienteHttp(BASE, TOKEN) : clienteStdio();
  console.log(`alvo: ${BASE ? `HTTP ${BASE}` : "server local pelo stdio"} | ${casos.length} casos | ${RODADAS} rodada(s)\n`);
  await cliente.inicializar();

  const inicio = Date.now();
  const execucoes = await rodar(cliente, casos);
  const duracao = Date.now() - inicio;
  cliente.fechar();

  const resumo = porFerramenta(execucoes);
  const falhas = execucoes.filter((e) => e.status === "falha");
  const avisos = execucoes.filter((e) => e.status === "rede");

  console.log("\n----- por ferramenta -----");
  console.log("ferramenta             casos   p50ms   p95ms  chars  tokens  ok/falha/rede");
  for (const r of resumo) {
    console.log(
      `${r.ferramenta.padEnd(22)} ${String(r.casos).padStart(4)}  ${String(r.p50ms).padStart(6)} ` +
        `${String(r.p95ms).padStart(6)} ${String(r.charsMedios).padStart(6)} ${String(r.tokensMedios).padStart(7)}  ` +
        `${r.ok}/${r.falha}/${r.rede}`
    );
  }
  console.log(
    `\ntotal: ${execucoes.length} casos em ${(duracao / 1000).toFixed(1)} s | ` +
      `${execucoes.length - falhas.length - avisos.length} ok | ${falhas.length} falha(s) | ${avisos.length} aviso(s) de rede`
  );
  const charsTotal = execucoes.reduce((a, e) => a + e.chars, 0);
  console.log(`texto devolvido: ${charsTotal} caracteres (~${estimarTokens(charsTotal)} tokens) para ${execucoes.length} perguntas`);

  const hoje = new Date().toISOString().slice(0, 10);
  const corpo = {
    geradoEm: new Date().toISOString(),
    alvo: BASE ? `HTTP ${BASE}` : "stdio local",
    rodadas: RODADAS,
    duracaoMs: duracao,
    ferramentas: resumo,
    casos: execucoes,
  };
  try {
    mkdirSync(DIRETORIO_SAIDA, { recursive: true });
    const caminho = `${DIRETORIO_SAIDA}/baseline-${hoje}.json`;
    writeFileSync(caminho, JSON.stringify(corpo, null, 2) + "\n", "utf8");
    console.log(`\nbaseline escrita em dev/avaliacao/baseline-${hoje}.json`);
  } catch (err) {
    console.log(`\nao consegui gravar a baseline: ${err.message}`);
  }

  const anterior = ultimaBaselineAnterior(hoje);
  if (anterior) {
    console.log(`\n----- comparando com a baseline ${anterior.geradoEm?.slice(0, 10)} -----`);
    for (const r of resumo) {
      const velho = anterior.ferramentas?.find((f) => f.ferramenta === r.ferramenta);
      if (!velho) continue;
      const delta = r.p50ms - velho.p50ms;
      const seta = delta > 0 ? "▲ mais lento" : delta < 0 ? "▼ mais rapido" : "= mesmo";
      console.log(
        `${r.ferramenta.padEnd(22)} p50 ${String(velho.p50ms).padStart(6)} -> ${String(r.p50ms).padStart(6)} ms (${delta >= 0 ? "+" : ""}${delta}) ${seta}`
      );
    }
  }

  if (falhas.length) {
    console.error(`\nFALHAS de conteudo (${falhas.length}):`);
    for (const f of falhas) console.error(`  ${f.ferramenta} ${f.nome}: ${f.problemas.join("; ")}`);
    return 1;
  }
  return 0;
}

main()
  .then((codigo) => {
    process.exitCode = codigo;
    setTimeout(() => process.exit(process.exitCode || 0), 100);
  })
  .catch((err) => {
    console.error("erro na avaliacao:", err);
    process.exitCode = 1;
  });
