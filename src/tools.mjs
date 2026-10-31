
/**
 * tools.mjs — as ferramentas do MCP e o pipeline de leitura de uma página.
 *
 * O QUE É
 *   O arquivo que liga o nome da ferramenta (`read_page`, `crawl_site`,
 *   `read_video`...) à função que faz o trabalho. E, principalmente, o dono de
 *   `lerPaginaCompleta`: o caminho ÚNICO de "baixar → converter → responder"
 *   compartilhado por read_page, read_multiple_pages, crawl_site e as demais.
 *   Ter um caminho só é o que garante que o teto de caracteres, o cache, o
 *   robots e o aviso de truncamento valham igual em todas as ferramentas.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: o nome da ferramenta e os argumentos que o cliente MCP mandou.
 *   Sai:   o resultado no formato MCP (conteúdo + isError quando falhou).
 *
 * QUEM USA
 *   Usado por: server.mjs (stdio) e http-transport.mjs (HTTP).
 *   Importa de: busca-linhas, config, conversao, errors, feeds, fetch,
 *   html-parser, pdf, regex-seguro, snapshot, utils, video.
 */

import {
  MAX_PAGES_PER_CALL,
  MAX_PRAZO_MULTI_MS,
  PRAZO_MINIMO_MULTI_MS,
  API_MAX_CANDIDATES,
  API_TOTAL_BUDGET_MS,
  MULTI_MAX_TOTAL_CHARS,
  FETCH_CONCURRENCY,
  DEFAULT_MAX_CHARS,
  MAX_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES_DOCUMENTO,
  CHECKPOINT_ANTECIPADO_BYTES,
  MARGEM_PARADA_DOWNLOAD,
  tetoDownloadPara,
} from "./config.mjs";
import { gunzipSync } from "node:zlib";
import {
  fetchTextCached,
  fetchTextComTeto,
  fetchTextDocumentoCached,
  fetchBinarioCached,
  validateHttpUrl,
  clampMaxChars,
  clampTimeoutMs,
  truncate,
  janelaTexto,
  formatReadResult,
  ensureHtml,
  isConteudoBruto,
  conteudoBrutoResult,
} from "./fetch.mjs";
import { hostOf, decodeEntities } from "./html-parser.mjs";
import { registrarPedidoQuente } from "./warmer.mjs";
import {
  memoDoPayload,
  conversoesMemo,
  metaMemo,
  markdownMemo,
  markdownDeTexto,
  markdownCompleto,
  linksMemo,
  markdownELinksMemo,
  markdownInterrompida,
  fullLengthDe,
} from "./conversao.mjs";
import { toolReadVideo } from "./video.mjs";
import { toolReadPdf } from "./pdf.mjs";
import { toolReadFeed, toolReadJson } from "./feeds.mjs";
import { toolFindRelevant, toolFindRelevantMulti } from "./busca-relevante.mjs";
import { toolExtractPageInfo } from "./page-info.mjs";
import { toolReadTables } from "./tabelas.mjs";
import { toolExtractFaq } from "./faq.mjs";
import { toolReadArchived } from "./archive.mjs";
import { toolReadDocument } from "./documentos.mjs";
import {
  buscarMarca,
  guardarMarca,
  chaveSnapshot,
  hashConteudo,
  normalizarParaDiff,
  diffDeLinhas,
  formatarSaidaDiff,
  tamanhoDaMarca,
  TEXTO_DA_MARCA,
} from "./snapshot.mjs";
import { urlSemCredenciais, chaveCanonica, inteiroOuPadrao, emLinha } from "./utils.mjs";
import { buscarNasLinhas } from "./busca-linhas.mjs";
import { buscarRegexComLimite, LIMITE_REGEX_MS } from "./regex-seguro.mjs";
import {
  ParametroInvalidoError,
  LimiteExcedidoError,
  FerramentaDesconhecidaError,
  CrawlError,
  RespostaMuitoGrandeError,
} from "./errors.mjs";

// As ferramentas em módulo próprio continuam exportadas daqui: é daqui que o
// teste de contrato de entrada importa, como faz com as ferramentas locais.
export {
  toolFindRelevant,
  toolFindRelevantMulti,
  toolExtractPageInfo,
  toolReadTables,
  toolExtractFaq,
  toolReadArchived,
  toolReadDocument,
};

/**
 * O conteúdo embutido (__NEXT_DATA__, JSON-LD, API interna) memoizado por
 * payload.
 *
 * Existe porque essa etapa é a MAIS CARA do read_page numa página dinâmica e
 * ela rodava de novo a cada leitura do MESMO HTML. Medido no washingtonpost
 * (dev/_diag-quente.mjs): com o HTML no cache, o fetch custa 1 ms, o meta 7 e
 * o markdown 33 — mas a chamada inteira levava 561 ms, e 10 chamadas seguidas
 * levavam 3.567 ms. Todo esse tempo era esta função refazendo o trabalho:
 * varrer 4,4 MB de HTML em busca de candidatos e depois esperar a API interna
 * (orçamento de API_TOTAL_BUDGET_MS) para devolver exatamente o mesmo texto.
 *
 * A chave `null` é um resultado válido ("esta página não tem conteúdo
 * embutido") e por isso é testada com `in`, não com comparação de valor.
 */
async function embeddedMemo(payload, timeoutMs) {
  const memo = memoDoPayload(payload);
  if (!memo) return await extractEmbeddedData(payload.text, payload.finalUrl, timeoutMs);
  if (!("embedded" in memo)) {
    memo.embedded = await extractEmbeddedData(payload.text, payload.finalUrl, timeoutMs);
    conversoesMemo.realizadas++;
  } else {
    conversoesMemo.caronas++;
  }
  return memo.embedded;
}

/**
 * Extrai JSON de uma tag <script> pelo id.
 */
function extractJsonById(html, id) {
  const re = new RegExp(`<script[^>]+id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`, "i");
  const m = html.match(re);
  if (!m) return null;
  try {
    return JSON.parse(m[1].trim());
  } catch {
    return null;
  }
}

/**
 * Extrai JSON-LD (application/ld+json).
 */
function extractJsonLd(html) {
  const results = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[1].trim());
      results.push(data);
    } catch {
      // ignora JSON inválido
    }
  }
  return results;
}

/**
 * Extrai dados de scripts com window.__INITIAL_STATE__ ou similar.
 */
function extractWindowState(html) {
  const patterns = [
    /window\.__INITIAL_STATE__\s*=\s*({[\s\S]*?});?\s*<\/script>/i,
    /window\.__data\s*=\s*({[\s\S]*?});?\s*<\/script>/i,
    /window\.__PRELOADED_STATE__\s*=\s*({[\s\S]*?});?\s*<\/script>/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) {
      try {
        return JSON.parse(m[1].trim());
      } catch {
        // tenta o próximo padrão
      }
    }
  }
  return null;
}

/**
 * Extrai primitivos de um bloco JS (sem eval).
 */
function extractPrimitives(jsCode) {
  const result = {};
  const re = /(\w+)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|null|true|false|-?\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(jsCode)) !== null) {
    const key = m[1];
    let value = m[2];
    if (value.startsWith('"') || value.startsWith("'")) {
      value = value.slice(1, -1).replace(/\\(.)/g, "$1");
    } else if (value === "null") value = null;
    else if (value === "true") value = true;
    else if (value === "false") value = false;
    else value = Number(value);
    result[key] = value;
  }
  return result;
}

/**
 * Converte um objeto JSON extraído em markdown legível.
 *
 * `estado.chars` é o orçamento compartilhado da conversão: um __NEXT_DATA__ ou
 * uma resposta de API grande montava a string inteira em memória antes de
 * qualquer truncate (o read_page só corta no fim). Ao estourar o teto, a
 * conversão para e a saída diz que parou.
 */
const LIMITE_MD_JSON = 200_000;
// Teto do JSON de API que vale a pena PARSEAR: acima disto o custo de CPU não
// paga a estrutura, e o texto cru (5.000 caracteres) ainda informa.
const LIMITE_PARSE_API = 100_000;

function jsonToMarkdown(data, depth = 0, seen = new Set(), estado = { chars: 0 }) {
  if (estado.chars >= LIMITE_MD_JSON) return "(limite de dados embutidos atingido)";
  if (data === null || data === undefined) return "";
  if (typeof data === "string") {
    // Texto enorme (campo de artigo dentro do __NEXT_DATA__) não pode ser
    // copiado inteiro para depois ser truncado no fim: corta no orçamento.
    const restante = Math.max(0, LIMITE_MD_JSON - estado.chars);
    const texto =
      data.length > restante ? data.slice(0, restante) + "(limite de dados embutidos atingido)" : data;
    estado.chars += texto.length;
    return texto;
  }
  if (typeof data === "number" || typeof data === "boolean") return String(data);
  if (depth > 10) return "(profundidade máxima atingida)";
  if (typeof data === "object") {
    if (seen.has(data)) return "(referência circular)";
    seen.add(data);
    try {
      if (Array.isArray(data)) {
        const itens = [];
        for (const item of data) {
          if (estado.chars >= LIMITE_MD_JSON) break;
          const md = jsonToMarkdown(item, depth + 1, seen, estado);
          if (!md) continue;
          // Objeto dentro de lista já começa com item ("- **campo**..."):
          // prefixar outro marcador produzia "- - **campo**". A primeira linha
          // vira o item e as demais ficam aninhadas sob ela.
          const linha =
            typeof item === "object" && !Array.isArray(item)
              ? md.replace(/\n/g, "\n  ")
              : `- ${md.replace(/\n/g, "\n  ")}`;
          estado.chars += linha.length;
          itens.push(linha);
        }
        return itens.join("\n");
      }
      const lines = [];
      for (const [key, value] of Object.entries(data)) {
        if (estado.chars >= LIMITE_MD_JSON) break;
        if (value === null || value === undefined) continue;
        const formatted = jsonToMarkdown(value, depth + 1, seen, estado);
        if (!formatted) continue;
        // A hierarquia vem da indentação das linhas do filho sob o campo. Antes
        // o filho já vinha indentado pela profundidade e uma lista no campo
        // saía colada no rótulo ("- **tags**: - a").
        const cabecalho = `- **${key}**:`;
        if (typeof value === "object") {
          lines.push(cabecalho);
          lines.push("  " + formatted.replace(/\n/g, "\n  "));
          // O conteúdo de `formatted` já contou lá dentro. Aninhamento faz
          // parte do texto aparecer duas vezes na conta — de propósito: o
          // teto é uma trava de memória, e parar um pouco antes é melhor que
          // montar centenas de KB antes de parar.
          estado.chars += cabecalho.length;
        } else {
          const linha = `${cabecalho} ${formatted}`;
          lines.push(linha);
          estado.chars += linha.length;
        }
      }
      return lines.join("\n");
    } finally {
      seen.delete(data);
    }
  }
  return "";
}

/**
 * Pontua um candidato a API interna.
 */
function scoreApiCandidate(url) {
  const u = new URL(url);
  const caminho = u.pathname.toLowerCase();
  if (/\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|woff2?|ttf|eot|mp4|webm|pdf|zip)$/.test(caminho)) return -5;
  let score = 0;
  if (caminho.includes("graphql")) score += 4;
  if (caminho.includes("json")) score += 3;
  if (caminho.startsWith("/api/")) score += 3;
  if (caminho.startsWith("/wp-json/")) score += 3;
  if (caminho.startsWith("/data/")) score += 2;
  if (u.search) score += 1;
  return score;
}

/**
 * Tenta achar APIs internas comuns em sites dinâmicos.
 */
async function tryInternalApi(html, baseUrl, timeoutMs) {
  if (API_MAX_CANDIDATES === 0) return [];
  const baseHost = hostOf(baseUrl);
  const apiPatterns = [
    /["'](\/api\/[^"']+)["']/g,
    /["'](\/graphql[^"']*)["']/g,
    /["'](\/data\/[^"']+)["']/g,
    /["'](\/wp-json\/[^"']+)["']/g,
  ];

  const vistos = new Set();
  const candidatos = [];
  for (const re of apiPatterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      const bruto = m[1];
      // O padrão não fecha aspas, então um literal de JS malformado pode
      // capturar um trecho enorme: candidato gigante não é caminho de API.
      if (bruto.length >= 100) continue;
      let url;
      try {
        url = new URL(bruto, baseUrl).href;
      } catch {
        continue;
      }
      if (vistos.has(url)) continue;
      vistos.add(url);
      if (hostOf(url) !== baseHost) continue;
      candidatos.push({ url, score: scoreApiCandidate(url) });
    }
  }
  if (candidatos.length === 0) return [];

  candidatos.sort((a, b) => b.score - a.score);
  const alvos = candidatos.slice(0, API_MAX_CANDIDATES);

  const controller = new AbortController();
  const orcamento = setTimeout(() => controller.abort(), API_TOTAL_BUDGET_MS);
  const prazo = Date.now() + API_TOTAL_BUDGET_MS;
  try {
    const promises = alvos.map(async (alvo) => {
      try {
        const restante = Math.max(1000, Math.min(timeoutMs, prazo - Date.now()));
        const { text, contentType } = await fetchTextCached(alvo.url, {
          timeoutMs: restante,
          signal: controller.signal,
          retries: 0,
        });
        const ct = String(contentType || "").toLowerCase();
        // API interna costuma anunciar application/json, mas parte delas manda
        // text/plain ou nenhum cabeçalho. O começo do corpo desempata: JSON
        // começa com { ou [ (HTML e XML começam com <).
        const pareceJson = /json/.test(ct) || /^\s*[{[]/.test(text);
        if (pareceJson) {
          // JSON vira estrutura (chaves e listas), que a IA lê; despejado como
          // string minificada seria uma linha só. O parse tem teto próprio:
          // resposta gigante ou cortada cai no texto cru, que ainda informa.
          if (text.length <= LIMITE_PARSE_API) {
            try {
              return { url: alvo.url, data: JSON.parse(text) };
            } catch {
              // JSON inválido: despejo cru abaixo
            }
          }
          return { url: alvo.url, data: text.slice(0, 5000) };
        }
      } catch {
        // candidato que falha ou é cortado pelo orçamento
      }
      return null;
    });
    const results = await Promise.allSettled(promises);
    return results
      .filter((r) => r.status === "fulfilled" && r.value !== null)
      .map((r) => r.value);
  } finally {
    clearTimeout(orcamento);
  }
}

/**
 * Extrai dados embutidos de páginas dinâmicas.
 */
async function extractEmbeddedData(html, baseUrl, timeoutMs) {
  const sources = [];
  const nextData = extractJsonById(html, "__NEXT_DATA__");
  if (nextData) sources.push({ nome: "__NEXT_DATA__", dados: nextData });
  const nuxtMatch = html.match(/window\.__NUXT__\s*=\s*([\s\S]*?);?\s*<\/script>/i);
  if (nuxtMatch) {
    const nuxtData = extractPrimitives(nuxtMatch[1]);
    if (Object.keys(nuxtData).length > 0) {
      sources.push({ nome: "__NUXT__", dados: nuxtData });
    }
  }
  const windowState = extractWindowState(html);
  if (windowState) sources.push({ nome: "__INITIAL_STATE__", dados: windowState });
  const jsonLd = extractJsonLd(html);
  if (jsonLd.length > 0) {
    // A extração devolve a lista de BLOCOS; quando os blocos já são listas (o
    // formato normal), aninhar mais um nível criava um degrau de lista à toa.
    sources.push({ nome: "JSON-LD", dados: jsonLd.every(Array.isArray) ? jsonLd.flat() : jsonLd });
  }
  const apiResults = await tryInternalApi(html, baseUrl, timeoutMs);
  for (const api of apiResults) {
    sources.push({ nome: `API: ${api.url}`, dados: api.data });
  }
  if (sources.length === 0) return null;
  // Um orçamento SÓ para todas as fontes: antes cada fonte tinha o próprio
  // teto de 200 mil e a soma passava de um milhão de caracteres montados em
  // memória antes do truncate. Também poupa trabalho quando a primeira fonte
  // já enche o orçamento.
  const estado = { chars: 0 };
  const parts = [];
  for (const source of sources) {
    if (estado.chars >= LIMITE_MD_JSON) break;
    const md = jsonToMarkdown(source.dados, 0, new Set(), estado);
    if (md) parts.push(`## ${source.nome}\n${md}`);
  }
  return parts.join("\n\n");
}

// Marcas de framework e casca vazia: a pagina monta o conteudo em JavaScript.
const MARCA_FRAMEWORK =
  /__NEXT_DATA__|__NUXT__|__INITIAL_STATE__|window\.__data|data-reactroot|data-reactid|ng-app|vue-app/i;
const RAIZ_VAZIA =
  /<div[^>]+id=["']root["'][^>]*>\s*<\/div>|<div[^>]+id=["']app["'][^>]*>\s*<\/div>/;
// Ter <script> nao basta para chamar a pagina de dinamica (quase toda pagina
// estatica tem um, ate o example.com) — por isso isto NAO entra no
// htmlIndicaDinamico. Nem o tamanho absoluto basta: o que separa os dois casos
// reais que ja apareceram e a DESPROPORCAO. O example.com entrega 156
// caracteres num documento de 620 bytes (a pagina toda); o
// quotes.toscrape.com/js entrega 95 num documento de 5,8 KB de jQuery e
// scripts que montam a lista. Um documento que gasta muitos bytes para dizer
// quase nada e uma casca; um documento minusculo que diz tudo o que tem e uma
// pagina curta. O piso de bytes evita que um beacon em pagina minuscula entre
// so pela proporcao.
const TEM_SCRIPT = /<script[\s>]/i;
const CASCA_PISO_BYTES = 4096;
const CASCA_PROPORCAO = 16;

/**
 * O HTML carrega sinais de que o conteudo vem de JavaScript?
 * Comum a read_page e read_dynamic_page: as duas ferramentas tem de concordar
 * sobre o que e "pagina dinamica", senao uma manda extrair e a outra nao.
 */
function htmlIndicaDinamico(html) {
  return MARCA_FRAMEWORK.test(html) || RAIZ_VAZIA.test(html);
}

/**
 * A página parece uma casca de JavaScript — o conteúdo só nasce depois que o
 * navegador executa scripts?
 *
 * read_page e read_dynamic_page precisam da MESMA resposta: quando o read_page
 * vê casca ele manda o cliente para o read_dynamic_page; se este não
 * reconhecesse a mesma casca, responderia "página estática (não precisa de
 * JavaScript)" para o mesmo HTML. Foi o que aconteceu com
 * quotes.toscrape.com/js: 95 caracteres visíveis num documento de 5,8 KB de
 * jQuery, entregues como "estática" pelo read_dynamic_page.
 */
function pareceCascaDeJavaScript(html, textoVisivel) {
  if (htmlIndicaDinamico(html)) return true;
  // Desproporção entre bytes e texto: um beacon numa página curta de verdade
  // não passa do piso nem da proporção (ver CASCA_PROPORCAO).
  return (
    TEM_SCRIPT.test(html) &&
    html.length >= CASCA_PISO_BYTES &&
    html.length > CASCA_PROPORCAO * (textoVisivel + 1)
  );
}

/**
 * Quanto texto visível já basta para considerar a página "lida".
 *
 * Abaixo disto a página PODE ser uma casca de JavaScript, mas texto curto
 * sozinho não prova nada: o example.com entrega 156 caracteres num documento
 * de 620 bytes, que é a página inteira. Por isso o read_page só aciona os
 * dados embutidos quando o HTML também traz sinal de casca (marca de
 * framework, raiz vazia, ou a desproporção medida em CASCA_PROPORCAO). Sem
 * esse sinal, página curta legítima costumava ser trocada pelo dump do
 * JSON-LD que quase toda página de produto/notícia carrega.
 */
const TEXTO_MINIMO_UTIL = 300;

function comprimentoVisivel(markdown) {
  return markdown.replace(/\s+/g, " ").trim().length;
}

/**
 * Verifica se uma URL é de navegação (login, privacidade, termos, etc.).
 */
const NAVIGATION_SEGMENTS = new Set([
  "login", "signin", "signup", "register", "logout",
  "privacy", "terms", "about", "contact", "help", "faq", "support",
  "search", "cart", "checkout", "account", "profile", "settings", "admin",
  "wp-admin", "wp-login", "wp-content", "wp-json",
  "feed", "rss", "atom", "sitemap", "robots",
  "archive", "archives", "print", "share", "bookmark",
  "javascript", "mailto", "tag", "category", "author", "api",
  "comment", "comments",
]);

function isNavigationUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const segmentos = parsed.pathname.split("/").filter(Boolean);
  for (let i = 0; i < segmentos.length; i++) {
    const s = segmentos[i].toLowerCase();
    if ((s === "page" || s === "p") && /^\d+$/.test(segmentos[i + 1] || "")) return true;
  }
  // decodeURIComponent LANÇA com percent-encoding malformado ("100%",
  // "%zz" — URLs que existem na web real). Sem a guarda, UMA URL assim
  // derrubava a extração inteira (extract_links, crawl e discover_urls).
  if (segmentos.some((s) => NAVIGATION_SEGMENTS.has(decodificarSegmento(s)))) return true;
  return url.includes("#");
}

/**
 * Arquivo que NUNCA é uma página legível: folha de estilo, script, imagem,
 * fonte, mídia, pacote, documento (PDF/Office), sitemap/feed XML ou JSON.
 * O crawl medido em dev/_probe-crawl-fases.mjs gastava 93% do tempo baixando,
 * e uma página inicial típica tem dezenas destes links — baixar um .css de
 * 300 KB para concluir que não tem texto é download jogado fora em cada
 * rodada do BFS. Documento e XML também não são páginas: ler_pdf/read_document
 * e extract_links/discover_urls são as ferramentas para eles, e tentar lê-los
 * como página só gastava uma tentativa do maxPages e sujava o resumo de falhas.
 */
const EXTENSOES_ASSET = new Set([
  "css", "js", "mjs", "map",
  "ico", "png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "bmp",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "m4a", "webm", "ogg", "wav",
  "zip", "gz", "tar", "rar", "7z",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "xml", "json",
]);

function ehArquivoEstatico(href) {
  let parsed;
  try {
    parsed = new URL(href);
  } catch {
    return false;
  }
  const ponto = parsed.pathname.lastIndexOf(".");
  if (ponto < 0) return false;
  return EXTENSOES_ASSET.has(parsed.pathname.slice(ponto + 1).toLowerCase());
}

/** Decodifica um segmento de URL sem lançar: % malformado fica como veio. */
function decodificarSegmento(segmento) {
  const minúsculo = segmento.toLowerCase();
  try {
    return decodeURIComponent(minúsculo);
  } catch {
    return minúsculo;
  }
}

/**
 * Classifica a falha de uma leitura para o resumo do crawl.
 */
function classifyFetchError(err) {
  const msg = String((err && err.message) || "");
  const code = String((err && err.cause && err.cause.code) || "");
  const texto = `${msg} ${code}`;
  // "com ..." em TODOS os motivos: o resumo os prefixa com a contagem
  // ("1 com timeout"), e "1 bloqueadas por..." fazia o número concordar com
  // um adjetivo no plural.
  if (/Host bloqueado/.test(msg)) return "com host bloqueado (endereço privado/interno)";
  if (/Redirect inválido: excesso de saltos/.test(msg)) return "com redirects em excesso";
  if (/Resposta muito grande/.test(msg)) return "com resposta grande demais";
  if (/Timeout após|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|TimeoutError|timeout/i.test(texto)) return "com timeout";
  if (/ENOTFOUND|EAI_AGAIN|não foi possível resolver o host/i.test(texto)) return "com host não resolvido (DNS)";
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET/i.test(texto)) {
    return "com conexão recusada/interrompida";
  }
  const http = msg.match(/HTTP (\d{3})/);
  if (http) return `com HTTP ${http[1]}`;
  if (/não é HTML|não parece ser HTML/.test(msg)) return "com conteúdo não-HTML";
  return "com outros erros";
}

/* ===================================================================== *
 * Ferramentas exportadas                                                   *
 * ===================================================================== */

/**
 * Busca uma página com o teto de download proporcional — agora um MARCO de
 * conferência, não o fim do download.
 *
 * O desenho anterior baixava até o teto apertado e, quando o texto convertido
 * não cobria o pedido, pagava uma SEGUNDA conexão no teto largo. A pergunta (o
 * texto que chegou já cobre o pedido?) sempre foi a certa; o desperdício era
 * fechar a conexão para fazê-la de novo.
 *
 * Agora o download PAUSA no teto apertado e no marco antecipado, converte o
 * que já chegou e decide:
 *
 *   - o texto cobre o `maxChars` com folga -> para AQUI, na mesma conexão, e
 *     reaproveita a conversão recém-feita no resultado;
 *   - ainda não cobre -> a MESMA conexão continua até o próximo marco (ou o
 *     teto largo). Existe UMA leitura por página, sempre.
 *
 * A folga (MARGEM_PARADA_DOWNLOAD) garante o contrato: o parser só pode
 * divergir no rabo do documento cortado, que fica DEPOIS da margem — os
 * caracteres entregues são idênticos aos de uma conversão completa.
 */
async function buscarComTetoInteligente(parsed, { maxChars, timeoutMs, largoBytes = MAX_RESPONSE_BYTES }) {
  // O teto largo NUNCA passa do teto duro declarado pelo servidor. Tentar
  // abrir até MAX_RESPONSE_BYTES_DOCUMENTO aqui parecia um ganho (lia a
  // documentação de 8 MB do nodejs), mas quebrava o contrato que
  // tests/parada-antecipada.test.mjs trava: com MAX_RESPONSE_BYTES baixo, o
  // read_page TEM de falhar com "Resposta muito grande" em vez de baixar
  // tudo. Ferramenta que precisa do documento inteiro tem caminho próprio
  // (fetchTextDocumentoCached), e é lá que esse teto vale.
  const largo = Math.max(largoBytes, MAX_RESPONSE_BYTES);
  const apertado = tetoDownloadPara(maxChars, largo);
  // Marcos em ordem: o teto proporcional (o ponto onde o desenho antigo
  // cortava) e o marco antecipado. Sem nenhum marco abaixo do largo — é o que
  // acontece quando o teto proporcional está desligado — o comportamento é o
  // de sempre: baixar até o largo e falhar se passar.
  const marcos = [...new Set([apertado, CHECKPOINT_ANTECIPADO_BYTES])]
    .filter((n) => n < largo)
    .sort((a, b) => a - b);
  const sabor = `p${largo > MAX_RESPONSE_BYTES ? "d" : ""}${maxChars}`;
  if (!marcos.length) {
    return fetchTextComTeto(parsed.href, { timeoutMs, largoBytes: largo, sabor });
  }
  const limiar = maxChars + MARGEM_PARADA_DOWNLOAD;
  let markdownPronto = null;
  let textoPronto = null;
  const aoCheckpoint = (texto, { contentType, finalUrl }) => {
    // Texto puro/XML não passa por conversão e o cabeçalho dele não marca
    // parcial — parar cedo aqui economizaria download, mas subnotificaria a
    // página. Fica de fora.
    if (isConteudoBruto(contentType, texto)) return false;
    // Fora do que o ensureHtml aceita (JSON, binário disfarçado): não vale
    // converter agora, a chamada vai recusar logo depois.
    if (contentType ? !/html|xml|text\//.test(contentType) : !/^\s*</.test(texto)) return false;
    const markdown = markdownDeTexto(texto, finalUrl);
    if (markdown.length < limiar) return false;
    markdownPronto = markdown;
    textoPronto = texto;
    return true;
  };
  const payload = await fetchTextComTeto(parsed.href, {
    timeoutMs,
    largoBytes: largo,
    checkpoints: marcos,
    aoCheckpoint,
    sabor,
  });
  if (markdownPronto === null) return payload;
  return { ...payload, text: textoPronto, markdownPronto };
}

/** Markdown da página: o da conferência do download, quando houve parada. */
function markdownDaPagina(payload) {
  return payload.markdownPronto === undefined ? markdownMemo(payload) : payload.markdownPronto;
}

/**
 * Lê uma página web e devolve o conteúdo extraído em markdown.
 *
 * `offset` abre uma JANELA de leitura: `[offset, offset + maxChars)`. Existe por
 * causa de um teto que era um beco sem saida: `HARD_MAX_CHARS` (25.000) e o
 * maximo que uma chamada devolve, entao uma pagina de 180.000 caracteres ficava
 * intravesgavel depois do teto -- o aviso dizia "truncado" e nao havia o que
 * fazer. Com a janela, a resposta traz o `offset` seguinte e a leitura de um
 * documento grande vira um laco.
 */
export async function toolReadPage(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  // O offset e em caracteres do TEXTO convertido (a mesma conta do cabecalho
  // `Conteudo:`), nao de bytes. Teto: 10 milhoes -- ninguem le pagina maior que
  // isso, e um lixo aqui nao pode virar pedido absurdo de download.
  const offset = inteiroOuPadrao(args.offset, 0, 0, 10_000_000);
  // O que a leitura precisa ter em texto e a janela inteira, nao so maxChars:
  // baixar/converter ate offset+maxChars e o que faz o offset pedir a pagina
  // certa em vez de chegar cortado no meio do caminho.
  const alcance = offset + maxChars;
  // `largoBytes` NÃO recebe MAX_RESPONSE_BYTES_DOCUMENTO: o read_page respeita
  // o teto duro do servidor (é o contrato que tests/parada-antecipada.mjs
  // trava). O read_dynamic_page, sim — ver abaixo.
  const payload = await buscarComTetoInteligente(parsed, { maxChars: alcance, timeoutMs });
  const { text: html, finalUrl, contentType } = payload;
  ensureHtml(contentType, html, finalUrl);
  // O placar do aquecedor só aceita página que ele consegue baixar inteira —
  // daí a checagem de tamanho lá dentro. Leitura cortada sem tamanho declarado
  // fica de fora: não dá para saber se aquecer seria baixar para descartar.
  registrarPedidoQuente(parsed.href, payload);
  if (isConteudoBruto(contentType, html)) {
    return conteudoBrutoResult(html, finalUrl, maxChars, offset);
  }
  const meta = metaMemo(payload);
  let markdown = markdownDaPagina(payload);
  let textoVisivel = comprimentoVisivel(markdown);
  // As duas marcas de casca varrem o documento INTEIRO (megabytes nas paginas
  // grandes) e o resultado so e usado quando o texto e curto — numa pagina
  // cheia de conteudo ele era jogado fora depois da varredura completa.
  const cascaDeJavaScript = textoVisivel < TEXTO_MINIMO_UTIL && pareceCascaDeJavaScript(html, textoVisivel);
  if (cascaDeJavaScript) {
    const dynamicMarkdown = await embeddedMemo(payload, timeoutMs);
    if (dynamicMarkdown && dynamicMarkdown.length > markdown.length) {
      markdown = dynamicMarkdown;
      textoVisivel = comprimentoVisivel(markdown);
    }
  }
  // O aviso de "casca de JavaScript" disparava so com 0 caracteres, mas uma
  // pagina renderizada por JS quase sempre deixa migalhas — o <h1>, o link de
  // login. Medido em producao: 95 caracteres entregues como se fossem a pagina
  // toda, sem nada que dissesse "procura noutro lado". O texto curto so vira
  // aviso com o documento a indicar casca (ver CASCA_PROPORCAO): o
  // contrario troca uma pagina quebada por uma pagina curta. Se os dados
  // embutidos resolveram a pagina, ela ja nao e curta e o aviso nao sai.
  const continuaCurto = textoVisivel < TEXTO_MINIMO_UTIL;
  let extraLabel =
    markdown.trim().length === 0 || (continuaCurto && cascaDeJavaScript)
      ? `Aviso: conteudo estatico muito curto (${markdown.trim().length} caracteres) — a pagina provavelmente e renderizada por JavaScript. Tente read_dynamic_page.`
      : undefined;

  // A conversao com parada antecipada so produz ate HARD_MAX_CHARS de texto.
  // Uma janela que comeca depois disso precisa da pagina inteira convertida --
  // mesmo desvio do find_on_page, que converte tudo antes de dizer "nao achei".
  // Sem esse passo, o offset profundo devolveria uma janela vazia de uma
  // conversao que nunca chegou la.
  let total = markdown.length;
  let sabemosOTotal = !markdownInterrompida(payload) && !payload.cortado;
  // A janela encosta no fim do que foi convertido? Entao precisa da conversao
  // inteira, senao o "fim" que ela vê é o fim da parada antecipada, e a
  // resposta diria "acabou" sobre um texto que continua no site.
  if (offset > 0 && offset + maxChars >= total && !sabemosOTotal) {
    markdown = markdownCompleto(payload);
    total = markdown.length;
    sabemosOTotal = !payload.cortado;
    textoVisivel = comprimentoVisivel(markdown);
  }

  const fullLength = sabemosOTotal ? total : `${total}+`;

  if (offset > 0 && offset >= total) {
    // Offset alem do que a leitura tem: nem corpo vazio silencioso, nem fingir
    // que a pagina comeca ali. Devolve o total, a ultima janela valida e o
    // motivo de nao haver mais (download cortado no teto, quando foi o caso).
    const ultima = Math.max(0, total - maxChars);
    return formatReadResult({
      finalUrl,
      meta,
      text:
        `AVISO: offset=${offset} esta alem do conteudo desta leitura (${total} caracteres).` +
        (payload.cortado
          ? ` O download foi cortado no teto de ${payload.bytes} bytes, entao pode haver mais texto no site.` +
            ` Use find_relevant para achar um trecho, ou maxChars menor com offset=0.`
          : ` A ultima janela valida comeca em offset=${ultima}.`) +
        `\n\n${markdown.slice(Math.max(0, total - Math.min(total, maxChars)))}`,
      truncated: false,
      shown: Math.min(total, maxChars),
      fullLength,
      extraLabel,
    });
  }

  const recorte =
    offset > 0
      ? janelaTexto(markdown, offset, maxChars)
      : truncate(markdown, maxChars);
  return formatReadResult({
    finalUrl,
    meta,
    text: recorte.text,
    truncated: recorte.truncated,
    shown: recorte.shown,
    fullLength,
    extraLabel,
    janela: recorte.inicio !== undefined ? { inicio: recorte.inicio, fim: recorte.fim } : null,
  });
}

/**
 * Divide o texto em linhas para a busca. Vazio tem ZERO linhas: "" dividido
 * por "\n" vira [""], uma linha fantasma que fazia página vazia anunciar
 * "1 linha(s)".
 */
function dividirLinhas(texto) {
  if (!texto) return [];
  return texto.split("\n");
}

/**
 * Busca um termo no conteúdo de uma página e devolve só os trechos que casam,
 * com contexto — em vez de entregar a página inteira para a IA garimpar.
 *
 * Sem isso, achar um preço/tabela/parágrafo numa leitura de 25.000 caracteres
 * custava entregar os 25.000; aqui devolve as linhas que importam.
 *
 * `query` aceita texto literal (emoji, acento, pontuação — nada de regex por
 * surpresa) ou expressão regular quando `regex: true`. A busca é
 * case-insensitive por padrão (ligue `matchCase` para diferenciar).
 *
 * A regex do chamador roda num worker com prazo (regex-seguro.mjs): um padrão
 * patológico não trava o servidor inteiro.
 */
export async function toolFindOnPage(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const query = String(args.query ?? "");
  if (!query.trim()) throw new ParametroInvalidoError("query", "informe o termo a buscar");
  if (query.length > 500) {
    throw new ParametroInvalidoError(
      "query",
      `${args.regex ? "regex" : "termo"} com mais de 500 caracteres; use um trecho menor`
    );
  }
  // O termo é ecoado numa linha só do cabeçalho: quebra de linha viraria um
  // campo falso ("URL: ...") e termo gigante empurraria o resto.
  const termoNaSaida = emLinha(query, 200);
  // Validação antes da rede: regex inválida não deve custar um download.
  const flags = args.matchCase ? "g" : "gi";
  if (args.regex) {
    // O worker é a proteção de verdade (prazo). Este teste barato recusa de
    // saída os aninhamentos clássicos, sem esperar 1,5 s para descobrir.
    if (/(\([^()]*[*+][^()]*\)\s*[*+])|(\[[^\]]*[*+][^\]]*\]\s*[*+])/.test(query)) {
      throw new ParametroInvalidoError(
        "query",
        "regex com quantificador dentro de grupo quantificado (risco de travamento); simplifique o padrão"
      );
    }
    try {
      new RegExp(query, flags);
    } catch (err) {
      throw new ParametroInvalidoError("query", `regex inválida: ${err.message}`);
    }
  }

  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const maxChars = clampMaxChars(args.maxChars);
  const pedidoDeHits = Number(args.maxHits);
  const maxHits = Number.isFinite(pedidoDeHits)
    ? Math.max(1, Math.min(100, Math.floor(pedidoDeHits)))
    : 20;
  // `Number(args.contexto) || 1` transformava o 0 (pedido válido: só a linha
  // do acerto, sem vizinhas) em 1. Zero é um valor legítimo; só ausência ou
  // lixo viram o padrão.
  const pedidoDeContexto = Number(args.contexto);
  const contexto = Number.isFinite(pedidoDeContexto)
    ? Math.max(0, Math.min(5, Math.floor(pedidoDeContexto)))
    : 1;

  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  const { text: html, finalUrl, contentType } = payload;
  ensureHtml(contentType, html, finalUrl);

  const bruto = isConteudoBruto(contentType, html);
  let conteudo = bruto ? html.replace(/\r\n?/g, "\n") : markdownMemo(payload);
  let interrompida = !bruto && markdownInterrompida(payload);

  const executarBusca = async (linhas) => {
    if (args.regex) {
      const resultado = await buscarRegexComLimite(linhas, query, flags);
      if (resultado.tempoEsgotado) {
        throw new ParametroInvalidoError(
          "query",
          `a regex demorou mais de ${LIMITE_REGEX_MS} ms (padrao patologico?); simplifique o padrao — ` +
            "evite quantificador dentro de quantificador, como (a+)+"
        );
      }
      return resultado;
    }
    const escapado = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return buscarNasLinhas(linhas, new RegExp(escapado, flags));
  };

  // Trabalha por LINHAS: a linha é a unidade que a IA lê e cita. Cada
  // ocorrência marca a linha dela; o contexto são as linhas em volta.
  let linhas = dividirLinhas(conteudo);
  let resultado = await executarBusca(linhas);

  // A parada antecipada converte só a frente da página. Se ela não teve
  // NENHUM acerto, responder "nenhuma ocorrencia" seria mentira quando o termo
  // está no rabo (medido em nodejs.org/api/all.html e no spec do WHATWG, onde
  // o termo existia mas a busca só cobria os primeiros ~59 mil caracteres).
  // Nesse caso — e só nele — a página é convertida inteira uma vez e a busca
  // roda de novo antes da resposta negativa.
  if (interrompida && resultado.total === 0) {
    conteudo = markdownCompleto(payload);
    interrompida = false;
    linhas = dividirLinhas(conteudo);
    resultado = await executarBusca(linhas);
  }
  const { total, casadas, saturada } = resultado;

  // Cobertura da busca. Há dois modos de a ferramenta ver só um pedaço da
  // página: o download cortado no teto de bytes, e a conversão interrompida
  // que ficou valendo porque HOUVE acertos na frente coberta (aí o rabo não é
  // convertido e o aviso diz que o termo pode estar no resto).
  const avisoCobertura = payload.cortado
    ? `\nAVISO: documento maior que o teto de download — a busca cobre apenas os primeiros ` +
      `${payload.bytes} bytes, nao a pagina inteira.`
    : interrompida
    ? `\nAVISO: a pagina e grande demais para converter inteira — a busca cobriu os primeiros ` +
      `${conteudo.length} caracteres do texto extraido, nao a pagina toda. O termo pode estar no resto.`
    : "";

  if (total === 0) {
    const saida =
      `Nenhuma ocorrencia de "${termoNaSaida}" em ${finalUrl}.\n` +
      `A pagina tem ${linhas.length} linha(s) e ${conteudo.length} caracteres. ` +
      `Confira o termo ou leia a pagina com read_page.` +
      avisoCobertura;
    return truncate(saida, maxChars, { dicaDeBusca: false }).text;
  }

  // Constrói os blocos com contexto. O mapa guarda TODAS as linhas que devem
  // aparecer (acerto = true, contexto = false): antes, uma linha que era
  // contexto de um acerto anterior sumia do bloco do acerto seguinte — e o
  // marcador ">" do acerto ficava escondido. Linhas fora do mapa viram uma
  // quebra "..." entre blocos.
  //
  // O Set preserva a ordem de inserção e a varredura insere em ordem de
  // linha: os primeiros maxHits já são os menores índices, sem ordenar todos.
  const indices = [...casadas].slice(0, maxHits);
  const marcadas = new Map();
  for (const idx of indices) {
    const ini = Math.max(0, idx - contexto);
    const fim = Math.min(linhas.length - 1, idx + contexto);
    for (let j = ini; j <= fim; j++) {
      if (j === idx) marcadas.set(j, true);
      else if (!marcadas.has(j)) marcadas.set(j, false);
    }
  }
  const ordenadas = [...marcadas.keys()].sort((a, b) => a - b);
  const blocos = [];
  let atual = [];
  let anterior = null;
  for (const j of ordenadas) {
    if (anterior !== null && j !== anterior + 1) {
      blocos.push(atual.join("\n"));
      atual = [];
    }
    atual.push(`${marcadas.get(j) ? ">" : " "} ${String(j + 1).padStart(4)}| ${linhas[j]}`);
    anterior = j;
  }
  if (atual.length > 0) blocos.push(atual.join("\n"));
  const usadas = indices.length;
  // `maxHits` limita LINHAS com acerto, não ocorrências: uma linha com seis
  // "R$" já é exibida inteira com as seis. Contar `total - usadas` aqui dizia
  // "5 ocorrências além do limite" quando as cinco estavam na linha mostrada.
  const linhasOcultas = casadas.size - usadas;

  const cabecalho =
    `# Busca em: ${finalUrl}\n` +
    `Termo: "${termoNaSaida}"${args.regex ? " (regex)" : ""}\n` +
    `Ocorrencias: ${total}${saturada ? "+" : ""} em ${linhas.length} linha(s)` +
    (linhasOcultas > 0 ? ` — exibindo ${usadas} linha(s) com acerto` : "") +
    avisoCobertura;
  const saida =
    cabecalho +
    "\n\n" +
    blocos.join("\n\n...\n\n") +
    (linhasOcultas > 0
      ? `\n\n[... ${linhasOcultas} linha(s) com ocorrencias alem do limite; aumente maxHits ...]`
      : "");
  // Linhas de página podem ser enormes; sem teto, um acerto numa linha de 1 MB
  // entregava 1 MB. A dica de busca fica desligada: esta É a busca.
  return truncate(saida, maxChars, { dicaDeBusca: false }).text;
}

/**
 * Snapshot e diff de página: relê a URL, compara com a marca da leitura
 * anterior e devolve SÓ o que mudou.
 *
 * Uso típico: "o que mudou no edital desde ontem", "a página de preço mudou?".
 * Sem a marca, a primeira chamada grava o ponto de comparação (não é erro);
 * `force: true` grava de novo sem comparar ("marque como lido").
 */
export async function toolDiffPage(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const chave = chaveSnapshot(parsed.href);

  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  const { text: html, finalUrl, contentType } = payload;
  ensureHtml(contentType, html, finalUrl);

  // Leitura parcial num diff é pior que erro: o fim que faltou apareceria como
  // "removido" e o cliente leria uma mudança que não houve. Recusa explícita.
  if (payload.cortado) {
    throw new RespostaMuitoGrandeError(MAX_RESPONSE_BYTES_DOCUMENTO, finalUrl);
  }

  // A marca precisa do documento INTEIRO: a conversão de exibição para de
  // propósito no teto de saída (HARD_MAX_CHARS), e usá-la aqui fazia o
  // diff_page recusar qualquer página com mais de ~25 mil caracteres — a home
  // do Guardian, por exemplo, falhava mesmo com o download completo. A
  // conversão sem parada antecipada é o caminho que o find_on_page já usa
  // quando precisa do rabo; o download acima garante que exista documento
  // inteiro para converter.
  const conteudo = isConteudoBruto(contentType, html) ? html : markdownCompleto(payload);

  // O hash é do texto NORMALIZADO, o mesmo que o diff compara: uma diferença
  // só de espaços no fim da linha não é "o conteúdo mudou" — antes o hash cru
  // acusava mudança e o diff linha a linha vinha vazio.
  const textoNormalizado = normalizarParaDiff(conteudo);
  const hashDepois = hashConteudo(textoNormalizado);

  // A marca guarda só os primeiros 64 KB do texto. Comparar o documento
  // inteiro contra essa janela marcaria todo o resto como "adicionado" a cada
  // mudança; por isso a comparação usa a MESMA janela dos dois lados.
  const janelaAtual = textoNormalizado.slice(0, TEXTO_DA_MARCA);
  const marcaTruncada = textoNormalizado.length > TEXTO_DA_MARCA;
  const novaMarca = { hash: hashDepois, texto: janelaAtual };

  const anterior = buscarMarca(chave);

  if (!anterior || args.force) {
    void guardarMarca(chave, novaMarca, tamanhoDaMarca(novaMarca));
    return formatarSaidaDiff({
      finalUrl,
      // primeiraVez = "esta resposta só gravou o ponto, não comparou". Com
      // force e marca já existente, `forcado` entra em ação: dizer "não havia
      // marca anterior" seria mentira.
      primeiraVez: true,
      forcado: Boolean(anterior),
      gravado: true,
      diff: null,
      hashAntes: anterior ? anterior.hash : null,
      hashDepois,
      maxChars,
      marcaTruncada,
    });
  }

  if (anterior.hash === hashDepois) {
    return formatarSaidaDiff({
      finalUrl,
      primeiraVez: false,
      gravado: false,
      diff: { iguais: true },
      hashAntes: anterior.hash,
      hashDepois,
      maxChars,
    });
  }

  const diff = diffDeLinhas(anterior.texto || "", janelaAtual);
  // Hash diferente com janela idêntica: a mudança está além dos 64 KB
  // guardados. Sem este desvio a saída diria "SEM MUDANCA" com dois hashes
  // diferentes — o pior desfecho possível para quem usa o diff_page.
  const mudancaForaDaJanela = diff.iguais;
  // A marca avança: o próximo diff mede a partir de agora (é o que a pessoa
  // espera de "o que mudou desde a ultima vez que eu olhei").
  void guardarMarca(chave, novaMarca, tamanhoDaMarca(novaMarca));

  return formatarSaidaDiff({
    finalUrl,
    primeiraVez: false,
    gravado: true,
    diff: mudancaForaDaJanela ? { grande: true } : diff,
    hashAntes: anterior.hash,
    hashDepois,
    maxChars,
    marcaTruncada,
  });
}

// Teto de exibição por link. O href de 2 KB cobre qualquer endereço real; o
// texto de 200 caracteres já basta para escolher o que abrir. Sem teto, uma
// página quebrada (ou maliciosa) transformava UM link em centenas de KB de
// resposta — e o limite de quantidade não protege contra isso.
const TEXTO_DO_LINK_MAX = 200;
const URL_DO_LINK_MAX = 2048;

/** Texto de uma linha só, com teto de tamanho sem cortar par de surrogados. */
function encurtarParaLista(valor, limite) {
  const texto = String(valor).replace(/\s+/g, " ").trim();
  if (texto.length <= limite) return texto;
  let corte = limite;
  const ultimo = texto.charCodeAt(corte - 1);
  if (ultimo >= 0xd800 && ultimo <= 0xdbff) corte--;
  return texto.slice(0, corte).trimEnd() + "…";
}

// Marcador de uma seção que coube só em parte no teto TOTAL de saída do
// read_multiple_pages. É diferente do aviso de `truncate` (que fala de
// maxChars POR PÁGINA): aqui aumentar o maxChars não resolve — o teto é da
// chamada inteira. Antes este corte reaproveitava a mensagem do maxChars e
// mandava a pessoa aumentar um limite que não era o que tinha cortado.
const AVISO_TETO_TOTAL =
  "\n\n[... secao truncada pelo teto total de saida da chamada. " +
  "Leia esta pagina sozinha (read_page, maxChars maior) para o texto completo ...]";

// Abaixo disto, o que sobra do teto total não paga uma seção: sairiam poucos
// caracteres de conteúdo mais o aviso de corte, ocupando espaço sem informar.
const SECAO_MINIMA_CHARS = 1000;

/**
 * Acessa uma página e lista seus links.
 *
 * Ordem: primeiro os links do conteúdo, depois os de menu/cabeçalho/rodapé/
 * barra lateral (o parser guarda os dois grupos separados). O download é o de
 * DOCUMENTO inteiro — até o teto de 24 MB — porque cortar cedo esconderia
 * links que moram no fim da página.
 */
export async function toolExtractLinks(args = {}) {
  const parsed = validateHttpUrl(args.url);
  // Fração (2.9) vira 2 em vez de um slice silenciosamente arredondado, e
  // qualquer valor acima de 200 é limitado ao máximo que a ferramenta promete.
  const limit = Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 50)));
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  const { finalUrl, contentType, text: html } = payload;
  // Com o tipo do conteúdo, a recusa vira uma instrução: JSON manda usar
  // read_json, PDF manda usar read_pdf — antes a dica era sempre genérica.
  ensureHtml(contentType, html, finalUrl);
  const all = linksMemo(payload);
  const shown = all.slice(0, limit);
  let internos = 0;
  for (const link of all) if (link.internal) internos++;
  const externos = all.length - internos;
  const resumo = all.length === 1 ? "1 encontrado" : `${all.length} encontrados`;
  const detalhe =
    all.length > 0
      ? ` (${internos} ${internos === 1 ? "interno" : "internos"}, ` +
        `${externos} ${externos === 1 ? "externo" : "externos"})`
      : "";
  const lines = [`Links em ${finalUrl}: ${resumo}${detalhe}, exibindo ${shown.length}.`];
  if (payload.cortado) {
    const declarado = payload.bytesDeclarados;
    const tamanho =
      declarado && declarado > payload.bytes
        ? `${payload.bytes} de ${declarado} bytes (~${Math.floor((payload.bytes * 100) / declarado)}%)`
        : `${payload.bytes} bytes`;
    lines.push(
      `AVISO: documento maior que o teto de download — os links foram extraidos apenas dos ` +
        `primeiros ${tamanho}; pode haver mais no restante da pagina.`
    );
  }
  if (all.length === 0) {
    lines.push("");
    if (htmlIndicaDinamico(html)) {
      lines.push(
        "A pagina parece montar o conteudo com JavaScript. Use read_dynamic_page " +
          "para tentar renderizar os links."
      );
    } else {
      lines.push(
        "A pagina nao tem links http(s). Use discover_urls para procurar sitemap e " +
          "links internos do site, ou read_page para ler o conteudo."
      );
    }
    return lines.join("\n");
  }
  lines.push("");
  shown.forEach((link, index) => {
    lines.push(`${index + 1}. ${encurtarParaLista(link.text, TEXTO_DO_LINK_MAX)}`);
    lines.push(
      `   ${encurtarParaLista(link.href, URL_DO_LINK_MAX)}` +
        `${link.internal ? " (interno)" : " (externo)"}`
    );
  });
  if (all.length > shown.length) {
    lines.push("");
    lines.push(
      limit < 200
        ? "Para ver mais, repita com limit maior (maximo 200)."
        : "A pagina tem mais links que o maximo de 200 exibido."
    );
  }
  return lines.join("\n");
}

/**
 * Lê várias páginas por chamada (máx 30 URLs, em lotes paralelos).
 */
export async function toolReadMultiplePages(args = {}) {
  const urls = Array.isArray(args.urls) ? args.urls.map((u) => String(u)) : [];
  if (urls.length === 0) throw new ParametroInvalidoError("urls", "informe uma lista de URLs");
  if (urls.length > MAX_PAGES_PER_CALL) {
    throw new LimiteExcedidoError("URLs", MAX_PAGES_PER_CALL, urls.length);
  }
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);

  // Deduplicação pela URL CANÔNICA: `?utm_source=...`, ordem de parâmetros,
  // fragmento e "/" final são o MESMO endereço. Antes só a string idêntica era
  // deduplicada, então o clone com rastreio virava outra seção (repetindo o
  // texto e consumindo o teto de saída) e outra leitura.
  const unicas = [];
  const indice = new Map();
  const primeiraPosicao = new Map();
  urls.forEach((url, posicao) => {
    const chave = chaveCanonica(url);
    if (!primeiraPosicao.has(chave)) primeiraPosicao.set(chave, posicao);
    if (indice.has(chave)) return;
    indice.set(chave, unicas.length);
    unicas.push(url);
  });
  const duplicadas = urls.length - unicas.length;

  // URLs que nem podem ser pedidas (endereço malformado, esquema errado,
  // credenciais) são resolvidas AQUI, antes do pool: assim o erro é sempre
  // exato, mesmo que o prazo da chamada estoure antes de um trabalhador
  // chegar nelas — antes, uma URL inválida no fim da lista virava "não lida:
  // o prazo terminou", como se a culpa fosse do relógio.
  const lidos = new Array(unicas.length);
  for (let posicao = 0; posicao < unicas.length; posicao++) {
    try {
      validateHttpUrl(unicas[posicao]);
    } catch (erro) {
      lidos[posicao] = {
        ok: false,
        text: `# Erro ao ler ${urlSemCredenciais(unicas[posicao])}\n${erro.message}`,
      };
    }
  }

  const CONCURRENCY = FETCH_CONCURRENCY;
  // PRAZO FINAL da chamada inteira.
  //
  // Antes, a resposta só saía quando a ÚLTIMA URL terminasse: 29 páginas
  // prontas em 300 ms ficavam presas atrás de uma que demorava 12 s. Como o
  // cliente MCP tem o próprio teto de tempo, o pior caso era perder tudo.
  //
  // Agora a chamada tem um orçamento (o timeout de UMA leitura, que é o que
  // o cliente pediu, limitado a um teto duro) e, ao estourar, devolve o que já
  // leu marcando as que faltaram. O trabalho em voo NÃO é cancelado: ele
  // termina no fetch, aquece o cache e a próxima chamada acha pronto.
  //
  // O prazo nunca é menor que o timeout de uma leitura: numa lista de uma URL
  // só, o comportamento tem de ser idêntico ao de antes.
  const prazoMs = Math.min(MAX_PRAZO_MULTI_MS, Math.max(timeoutMs, PRAZO_MINIMO_MULTI_MS));
  const prazoFinal = Date.now() + prazoMs;
  // Pool contínuo em vez de lotes de CONCURRENCY com Promise.all por bloco.
  // No lote, os índices seguintes só começavam quando o MAIS LENTO do bloco
  // terminava: 31 URLs rápidas esperavam a 32ª. Aqui cada vaga puxa a próxima
  // URL assim que fica livre — a mesma concorrência, sem o degrau artificial.
  // O limite real de sockets segue garantido pelos limitadores do fetch
  // (global, por host e de memória), então isto não aumenta a carga na origem.
  let proximo = 0;
  const trabalhador = async () => {
    for (;;) {
      const posicao = proximo++;
      if (posicao >= unicas.length) return;
      // Já resolvida na pré-validação (URL inválida): não gasta vaga.
      if (lidos[posicao]) continue;
      // Prazo estourado: as vagas param de puxar trabalho novo. As leituras
      // já em curso continuam (e terminam sozinhas), mas não seguram a
      // resposta — o Promise.race abaixo devolve o que houver.
      if (Date.now() >= prazoFinal) {
        return;
      }
      const url = unicas[posicao];
      try {
        lidos[posicao] = { ok: true, text: (await lerPaginaCompleta(url, maxChars, timeoutMs)).conteudo };
      } catch (err) {
        lidos[posicao] = { ok: false, text: `# Erro ao ler ${urlSemCredenciais(url)}\n${err.message}` };
      }
    }
  };
  const vagas = Math.min(CONCURRENCY, unicas.length);
  const trabalho = Promise.all(Array.from({ length: vagas }, trabalhador));
  // Corrida contra o relógio. `unref` não se aplica a setTimeout de prazo
  // curto: queremos que ele dispare. O clearTimeout no finally evita deixar
  // o timer pendurado quando o trabalho termina primeiro.
  let timerPrazo;
  const prazo = new Promise((resolve) => {
    timerPrazo = setTimeout(resolve, prazoMs);
  });
  try {
    await Promise.race([trabalho, prazo]);
  } finally {
    clearTimeout(timerPrazo);
    // O trabalho segue em segundo plano (aquece o cache). Sem este catch, uma
    // rejeição depois do prazo viraria "unhandled rejection", que neste
    // projeto derruba o processo de propósito.
    trabalho.catch(() => {});
  }

  const secoes = [];
  let total = 0;
  let omitidas = 0;
  let cortadas = 0;
  let naoLidas = 0;
  urls.forEach((url, posicao) => {
    const chave = chaveCanonica(url);
    const primeira = primeiraPosicao.get(chave);
    if (posicao !== primeira) {
      secoes.push(`(URL repetida — mesma leitura da seção ${primeira + 1} acima)`);
      return;
    }
    const leitura = lidos[indice.get(chave)];
    // Fila barrada pelo prazo: a URL nem chegou a ser pedida. É diferente de
    // erro — nada falhou, o orçamento de tempo acabou. A mensagem diz isso e
    // aponta a saída, senão o cliente lê como se a página estivesse quebrada.
    // (Não prometemos cache quente: esta URL não foi baixada por ninguém.)
    if (!leitura) {
      naoLidas++;
      secoes.push(
        `(não lida: o prazo de ${prazoMs} ms da chamada terminou antes — peça esta URL em outra chamada)`
      );
      return;
    }
    if (total >= MULTI_MAX_TOTAL_CHARS) {
      omitidas++;
      secoes.push(`(omitida: teto de saída de ${MULTI_MAX_TOTAL_CHARS} caracteres já foi alcançado)`);
      return;
    }
    const restante = MULTI_MAX_TOTAL_CHARS - total;
    let texto = leitura.text;
    if (texto.length > restante) {
      const orcamento = restante - AVISO_TETO_TOTAL.length;
      if (orcamento < SECAO_MINIMA_CHARS) {
        // Sobra pequena: uma seção de poucos caracteres mais o aviso de corte
        // não informa nada e ainda ocupa o teto. Melhor marcar como omitida.
        omitidas++;
        secoes.push(
          `(omitida: só sobravam ${restante} caracteres do teto total de ${MULTI_MAX_TOTAL_CHARS} da chamada)`
        );
        return;
      }
      let corte = orcamento;
      const ultimo = texto.charCodeAt(corte - 1);
      if (ultimo >= 0xd800 && ultimo <= 0xdbff) corte--;
      texto = texto.slice(0, corte) + AVISO_TETO_TOTAL;
      cortadas++;
    }
    total += texto.length;
    secoes.push(texto);
  });

  const ok = unicas.filter((_, posicao) => lidos[posicao] && lidos[posicao].ok).length;
  const resumo = [
    `Leitura concluida: ${ok}/${unicas.length} paginas OK (ate ${CONCURRENCY} em paralelo).`,
    duplicadas > 0 ? ` ${duplicadas} URL(s) repetida(s) lida(s) uma vez so.` : "",
    cortadas > 0 ? ` ${cortadas} secao(oes) truncada(s) pelo teto de saida total.` : "",
    omitidas > 0 ? ` ${omitidas} secao(oes) omitida(s) por teto de saida total.` : "",
    naoLidas > 0
      ? ` ${naoLidas} URL(s) nao chegaram a ser lidas: o prazo da chamada terminou — peca de novo, o cache das ja lidas esta quente.`
      : "",
    "",
  ].join("");
  return (
    resumo +
    "\n" +
    secoes.join("\n\n========================================\n\n")
  );
}

/**
 * Lê páginas que dependem de JavaScript (React, Vue, Angular, Next.js, etc.).
 */
export async function toolReadDynamicPage(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  // Mesmo teto proporcional do read_page, e não o teto duro de 5 MB.
  //
  // Era o último caminho de leitura de UMA página ainda baixando até 5 MB
  // para devolver `maxChars` caracteres: numa página de 12 MB (o whatwg, que
  // a bateria usa) o read_page já parava em ~480 KB e o read_dynamic_page
  // baixava os 5 MB inteiros para entregar 8.000 caracteres.
  //
  // O `buscarComTetoInteligente` é reaproveitado de propósito em vez de um
  // teto "na unha": ele já resolve o caso perigoso desta ferramenta — se o
  // pedaço baixado não cobre o pedido (o que aconteceria se os dados bons
  // estivessem num script no fim do documento), a MESMA conexão continua até o
  // teto largo. Ou seja: o resultado é o mesmo de antes quando o corte custaria
  // conteúdo, e é mais rápido quando não custa.
  const payload = await buscarComTetoInteligente(parsed, {
    maxChars,
    timeoutMs,
    // Aqui o teto de DOCUMENTO é o certo, ao contrário do read_page: esta
    // ferramenta existe para páginas pesadas (React/Vue/Next com muitos
    // dados embutidos), e o que se quer do HTML é justamente o miolo de
    // script onde os dados moram — cortar em 5 MB devolvia erro numa
    // documentação de 8 MB, que é exatamente o caso de uso dela.
    largoBytes: MAX_RESPONSE_BYTES_DOCUMENTO,
  });
  const { text: html, finalUrl, contentType } = payload;
  ensureHtml(contentType, html, finalUrl);
  registrarPedidoQuente(parsed.href, payload);
  if (isConteudoBruto(contentType, html)) {
    return conteudoBrutoResult(html, finalUrl, maxChars);
  }
  const meta = metaMemo(payload);
  const markdown = markdownDaPagina(payload);
  const textoVisivel = comprimentoVisivel(markdown);

  // Mesma régua do read_page (ver pareceCascaDeJavaScript): quando ele manda o
  // cliente para cá, esta ferramenta não pode responder "página estática".
  const pareceDinamica = pareceCascaDeJavaScript(html, textoVisivel);

  if (!pareceDinamica) {
    const { text, truncated, shown } = truncate(markdown, maxChars);
    return formatReadResult({
      finalUrl,
      meta,
      text,
      truncated,
      shown,
      fullLength: fullLengthDe(payload, markdown),
      extraLabel: "Pagina estatica (nao precisa de JavaScript)",
    });
  }

  const estaticoCompleto = textoVisivel >= TEXTO_MINIMO_UTIL;

  if (estaticoCompleto) {
    const { text, truncated, shown } = truncate(markdown, maxChars);
    return formatReadResult({
      finalUrl,
      meta,
      text,
      truncated,
      shown,
      fullLength: fullLengthDe(payload, markdown),
      // Os dados embutidos nem foram procurados neste caminho (extraí-los é a
      // etapa mais cara). O rótulo antigo dizia que "não substituíram", como
      // se tivessem sido tentados e perdessem.
      extraLabel: "Conteudo estatico do HTML usado (a pagina ja tem texto suficiente; dados embutidos nao foram extraidos)",
    });
  }

  const dynamicMarkdown = await embeddedMemo(payload, timeoutMs);

  // Só troca quando o dump é MAIOR: um JSON-LD de 40 caracteres numa casca
  // que ainda entrega 200 de menu/rodapé não pode fazer o texto sumir.
  // Mesma regra do read_page.
  if (dynamicMarkdown && dynamicMarkdown.length > markdown.length) {
    const { text, truncated, shown } = truncate(dynamicMarkdown, maxChars);
    return formatReadResult({
      finalUrl,
      meta,
      text,
      truncated,
      shown,
      fullLength: dynamicMarkdown.length,
      extraLabel: "Pagina dinamica — dados extraidos do HTML embutido",
    });
  }

  const { text, truncated, shown } = truncate(markdown, maxChars);
  return formatReadResult({
    finalUrl,
    meta,
    text,
    truncated,
    shown,
    fullLength: fullLengthDe(payload, markdown),
    extraLabel: dynamicMarkdown
      ? "Dados embutidos encontrados, mas menores que o texto estatico — texto estatico usado"
      : "Página dinâmica detectada, mas não foi possível extrair dados embutidos (esta ferramenta não executa JavaScript). Conteúdo estático abaixo.",
  });
}

/**
 * URLs de um sitemap: cada `<loc>` é DECODIFICADO (o XML escreve `&amp;` nos
 * parâmetros; sem decodificar, a URL entregue não abria) e repetições são
 * descartadas — o mesmo endereço costuma aparecer em vários sitemaps filhos,
 * e repetido inflava a contagem e consumia o `limit`.
 *
 * Entradas que não são endereço http(s) absoluto (relativas, `javascript:`,
 * texto solto) ficam de fora: não há como lê-las e elas ocupariam a lista.
 * O invólucro `<![CDATA[...]]>` também é desembrulhado — é XML válido e
 * aparece em sitemaps gerados por CMS.
 */
function locsDoSitemap(texto) {
  const vistos = new Set();
  const urls = [];
  for (const m of texto.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/g)) {
    let bruto = m[1].trim();
    const cdata = bruto.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
    if (cdata) bruto = cdata[1].trim();
    const url = decodeEntities(bruto);
    if (!/^https?:\/\//i.test(url) || vistos.has(url)) continue;
    try {
      new URL(url);
    } catch {
      continue;
    }
    vistos.add(url);
    urls.push(url);
  }
  return urls;
}

// Nome de sitemap filho: .xml (com query/fragmento opcional) ou .xml.gz.
const SITEMAP_FILHO = /\.xml(\.gz)?(?:$|[?#])/i;
const SITEMAP_GZ = /\.gz(?:$|[?#])/i;
// Quantos sitemaps filhos são abertos no máximo, e de quantos em quantos. Um
// index pode listar centenas; abrir tudo para exibir 300 URLs é desperdício.
// O lote existe para não disparar dezenas de downloads ao mesmo tempo.
const SITEMAP_MAX_FILHOS = 20;
const SITEMAP_FILHOS_POR_LOTE = 5;

/**
 * Baixa um sitemap e devolve `{ text, contentType }`. `.gz` é descompactado
 * aqui: para o transporte é só binário, e sem isto as URLs de um sitemap
 * comprimido (comum em sites grandes) não apareciam. O teto de SAÍDA do
 * gunzip impede que um arquivo pequeno inflado consuma a memória inteira.
 */
async function lerTextoDeSitemap(url, timeoutMs) {
  if (!SITEMAP_GZ.test(url)) {
    return await fetchTextDocumentoCached(url, { timeoutMs });
  }
  const { buffer } = await fetchBinarioCached(url, {
    timeoutMs,
    sufixo: "#sitemap",
    maxBytes: MAX_RESPONSE_BYTES_DOCUMENTO,
  });
  // Alguns servidores mandam o .gz JÁ com `content-encoding: gzip` (a MDN
  // faz isso): o transporte descompacta uma vez e o buffer chega em XML puro.
  // Descompactar de novo estouraria; os bytes mágicos dizem qual é o caso.
  const aindaComprimido = buffer[0] === 0x1f && buffer[1] === 0x8b;
  const descompactado = aindaComprimido
    ? gunzipSync(buffer, { maxOutputLength: MAX_RESPONSE_BYTES_DOCUMENTO })
    : buffer;
  return { text: descompactado.toString("utf8"), contentType: "application/xml" };
}

/**
 * Descobre as URLs de um site (sitemap.xml ou links internos).
 */
export async function toolDiscoverUrls(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const limite = inteiroOuPadrao(args.limit, 100, 1, 300);
  const origin = `${parsed.protocol}//${parsed.host}`;
  const candidatos = [
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/sitemap-index.xml`,
    `${origin}/wp-sitemap.xml`,
  ];

  // Dispara os 4 candidatos DE UMA VEZ e fica com o primeiro que responder
  // com <loc>, na ordem de prioridade. Site sem sitemap punha 4 idas de 404
  // em série (o iana.org levava 1.454 ms); em paralelo o custo é o de UMA
  // ida. O limitador por host do fetch.mjs segura a concorrência.
  //
  // As promessas são esperadas NA ORDEM, uma a uma, e a busca para no primeiro
  // resultado. Antes era allSettled: mesmo com o sitemap.xml já pronto, a
  // resposta esperava os outros três terminarem (um candidato lento segurava
  // tudo). Os que não foram esperados continuam em segundo plano e aquecem o
  // cache — por isso o catch: rejeição sem dono derrubaria o processo.
  const buscas = candidatos.map(async (candidato) => {
    // Sitemap é documento, não página: um sitemap de 40.000 URLs passa fácil
    // do teto duro de 5 MB. O teto de documento evita perder as URLs do fim.
    const { text, contentType } = await lerTextoDeSitemap(candidato, timeoutMs);
    if (!/xml/.test(contentType) && !text.includes("<loc>")) return [];
    return locsDoSitemap(text);
  });
  buscas.forEach((b) => b.catch(() => {}));
  let sitemapUrls = [];
  for (const busca of buscas) {
    let locs = [];
    try {
      locs = await busca;
    } catch {
      locs = [];
    }
    if (locs.length > 0) {
      sitemapUrls = locs;
      break;
    }
  }

  // `.gz` só entra depois que os nomes normais falharam: baixar um sitemap
  // comprimido em paralelo com o `sitemap.xml` que já respondeu seria um
  // download inteiro jogado fora em todo site que tem os dois.
  if (sitemapUrls.length === 0) {
    try {
      const { text, contentType } = await lerTextoDeSitemap(`${origin}/sitemap.xml.gz`, timeoutMs);
      if (/xml/.test(contentType) || text.includes("<loc>")) sitemapUrls = locsDoSitemap(text);
    } catch {
      sitemapUrls = [];
    }
  }

  // Sitemap index: os `<loc>` do arquivo são OUTROS sitemaps. Abre os filhos
  // até juntar URLs suficientes para o `limit` (ou até o teto de filhos).
  //
  // Antes eram só os 5 primeiros, em silêncio: num index de 50 sitemaps, o
  // resultado cobria 10% do site e nada dizia isso. A expansão agora continua
  // enquanto faltar URL para exibir, e o cabeçalho declara quantos filhos
  // foram abertos quando o index é maior que o analisado.
  const filhos = sitemapUrls.filter((u) => SITEMAP_FILHO.test(u));
  const indexDeSitemaps = filhos.length > 0 && filhos.length === sitemapUrls.length;
  let filhosLidos = 0;
  let filhosFalharam = 0;
  let indexFalhou = false;
  if (indexDeSitemaps) {
    const acumuladas = [];
    const vistos = new Set();
    while (filhosLidos < filhos.length && filhosLidos < SITEMAP_MAX_FILHOS && acumuladas.length < limite) {
      const lote = filhos.slice(filhosLidos, Math.min(filhosLidos + SITEMAP_FILHOS_POR_LOTE, SITEMAP_MAX_FILHOS));
      const respostasFilhos = await Promise.allSettled(
        lote.map(async (filho) => {
          const { text } = await lerTextoDeSitemap(filho, timeoutMs);
          return locsDoSitemap(text);
        }),
      );
      filhosLidos += lote.length;
      for (const resposta of respostasFilhos) {
        if (resposta.status !== "fulfilled") {
          filhosFalharam++;
          continue;
        }
        for (const url of resposta.value) {
          if (vistos.has(url)) continue;
          vistos.add(url);
          acumuladas.push(url);
        }
      }
    }
    if (acumuladas.length > 0) {
      sitemapUrls = acumuladas;
    } else {
      // Nenhum filho abriu: listar os endereços dos sitemaps como se fossem
      // páginas só levaria a IA a tentar ler XML. Melhor cair nos links da
      // home e dizer o que aconteceu.
      sitemapUrls = [];
      indexFalhou = true;
    }
  }

  if (sitemapUrls.length > 0) {
    const mostradas = sitemapUrls.slice(0, limite);
    const internas = mostradas.filter((u) => hostOf(u) === hostOf(parsed.href));
    const ressalvas = [];
    if (filhosLidos > 0 && filhosLidos < filhos.length) {
      ressalvas.push(`index com ${filhos.length} sitemaps filhos, analisei os ${filhosLidos} primeiros`);
    }
    if (filhosFalharam > 0) {
      ressalvas.push(`${filhosFalharam} sitemap(s) filho(s) nao abriram`);
    }
    const indexParcial = ressalvas.length > 0 ? ` — ${ressalvas.join("; ")}` : "";
    const encontradas =
      sitemapUrls.length === 1 ? "Encontrada 1 URL" : `Encontradas ${sitemapUrls.length} URLs`;
    const linhas = [
      `${encontradas} no sitemap de ${origin} (exibindo ${mostradas.length}, ${internas.length} do domínio)${indexParcial}:`,
      "",
      ...mostradas.map((u, i) => `${i + 1}. ${u}`),
    ];
    if (sitemapUrls.length > mostradas.length) {
      linhas.push("");
      linhas.push(
        limite < 300
          ? "Para ver mais, repita com limit maior (máximo 300)."
          : "O site tem mais URLs que o máximo de 300 exibido."
      );
    }
    linhas.push("");
    linhas.push("Use read_multiple_pages para ler as que interessar.");
    return linhas.join("\n");
  }

  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  ensureHtml(payload.contentType, payload.text, payload.finalUrl);
  const internos = linksMemo(payload).filter((l) => l.internal);
  const mostrados = internos.slice(0, limite);
  const motivo = indexFalhou
    ? `Encontrei um index de sitemaps em ${origin}, mas nenhum sitemap filho trouxe URLs.`
    : `Sitemap não encontrado em ${origin}.`;
  if (mostrados.length === 0) {
    return `${motivo} A página inicial não tem links internos. Use extract_links ou passe a URL diretamente.`;
  }
  const quantidade = internos.length === 1 ? "1 link interno" : `${internos.length} links internos`;
  const linhas = [
    `${motivo} ${quantidade} na página inicial (exibindo ${mostrados.length}):`,
    "",
    ...mostrados.map((l, i) => `${i + 1}. ${l.text}\n   ${l.href}`),
  ];
  if (payload.cortado) {
    linhas.push("");
    linhas.push("Aviso: a página passou do teto de download e foi lida em parte; links do fim podem faltar.");
  }
  if (internos.length > mostrados.length) {
    linhas.push("");
    linhas.push(
      limite < 300
        ? "Para ver mais, repita com limit maior (máximo 300)."
        : "A página tem mais links que o máximo de 300 exibido."
    );
  }
  linhas.push("");
  linhas.push("Use read_multiple_pages para ler as que interessar.");
  return linhas.join("\n");
}

/**
 * Filtra os links internos uteis para seguir num crawl: mesmo dominio, nao a
 * propria pagina e fora dos padroes de navegacao (login, tag, paginacao...).
 */
function filtrarLinksParaCrawl(links, payload) {
  return links
    .filter((l) => l.internal && l.href !== payload.finalUrl && !isNavigationUrl(l.href) && !ehArquivoEstatico(l.href))
    .map((l) => l.href);
}

// Opera sobre a lista MEMOIZADA do payload: a extração roda uma vez por
// conteúdo baixado, não uma vez por chamada.
function linksParaCrawl(payload) {
  return filtrarLinksParaCrawl(linksMemo(payload), payload);
}

/**
 * Le UMA pagina e devolve { conteudo, links, finalUrl }. E o unico lugar que
 * conhece o pipeline completo (fetch -> valida -> markdown/cru -> trunca),
 * compartilhado por read_multiple_pages e crawl_site. O finalUrl importa ao
 * crawl: depois de um redirect, e o host DELE que define link interno, entao
 * o cabecalho tem de mostrar esse host, nao o da URL pedida.
 */
async function lerPaginaCompleta(url, maxChars, timeoutMs) {
  const parsed = validateHttpUrl(url);
  // Sempre baixa a página INTEIRA aqui, de propósito.
  //
  // Esta função alimenta read_multiple_pages e crawl_site, e nas duas o custo
  // de cortar é maior que a economia: o crawl precisa dos links (que moram no
  // rodapé, justo o que o corte tira) e no multi o erro se multiplica por até
  // 30 páginas. Medido em dev/_mede-multi-teto.mjs: com corte, o texto saía
  // 3% menor — entregar menos não é otimização.
  //
  // O corte proporcional vale no read_page, que é uma página só e onde o
  // cabeçalho `Conteudo: N+` avisa que havia mais. Aqui, não.
  //
  // O teto é o de DOCUMENTO (24 MB) e não o duro (5 MB): esta função alimenta
  // read_multiple_pages e crawl_site, e uma página de 8 MB fazia a chamada
  // inteira falhar aqui enquanto o read_page lia a MESMA URL normalmente. O
  // payload vem cortado (e sinalizado) só acima do teto de documento, que é o
  // comportamento certo: 200 links de um documento parcial valem mais que zero.
  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  const { text: html, finalUrl, contentType } = payload;
  ensureHtml(contentType, html, finalUrl);
  if (isConteudoBruto(contentType, html)) {
    return {
      conteudo: conteudoBrutoResult(html, finalUrl, maxChars),
      links: linksParaCrawl(payload),
      finalUrl,
    };
  }
  const meta = metaMemo(payload);
  const { markdown, links } = markdownELinksMemo(payload);
  const { text, truncated, shown } = truncate(markdown, maxChars);
  return {
    conteudo: formatReadResult({ finalUrl, meta, text, truncated, shown, fullLength: fullLengthDe(payload, markdown) }),
    links: filtrarLinksParaCrawl(links, payload),
    finalUrl,
  };
}

/**
 * Lê UMA página do crawl, sem deixar o erro escapar.
 *
 * O crawl continua quando uma página falha: o resultado dela vira uma linha
 * de erro no texto final e a URL entra na lista de falhas. Por isso o formato
 * `{ ok, url, ... }` em vez de try/catch espalhado pelo trabalhador.
 */
async function lerUmaDoCrawl(url, maxChars, timeoutMs) {
  try {
    return { ok: true, url, ...(await lerPaginaCompleta(url, maxChars, timeoutMs)) };
  } catch (erro) {
    return { ok: false, url, erro };
  }
}

/**
 * Cabeçalho do crawl: quantas páginas foram lidas e, se houve, o resumo das
 * falhas e o que o teto de saída total cortou.
 */
function cabecalhoDoCrawl({ start, lidas, maxPages, baseHost, falhas, cortadas, omitidas }) {
  let texto = `Crawl de ${start}: ${lidas} pagina(s) lida(s) (limite ${maxPages}, dominio ${baseHost}).`;
  if (falhas.length > 0) {
    const agrupado = new Map();
    for (const f of falhas) agrupado.set(f.motivo, (agrupado.get(f.motivo) || 0) + 1);
    const motivos = [...agrupado.entries()].map(([motivo, n]) => `${n} ${motivo}`).join(", ");
    texto +=
      `\nRESULTADO PARCIAL: ${falhas.length} pagina(s) falharam — ${motivos}.` +
      `\nAs paginas marcadas com "# Erro ao ler" abaixo nao foram lidas.`;
  }
  if (cortadas > 0 || omitidas > 0) {
    const partes = [];
    if (cortadas > 0) partes.push(`${cortadas} secao(oes) truncada(s)`);
    if (omitidas > 0) partes.push(`${omitidas} secao(oes) omitida(s)`);
    texto +=
      `\nTETO DE SAIDA: ${partes.join(" e ")} pelo teto total de ` +
      `${MULTI_MAX_TOTAL_CHARS} caracteres da chamada. ` +
      `Leia a pagina sozinha (read_page, maxChars maior) para o texto completo.`;
  }
  return texto;
}

/**
 * Lê um site sozinho: BFS a partir da URL, seguindo os links internos.
 *
 * Três tetos seguram a chamada: maxPages (tentativas, não só sucessos), o
 * prazo total e o teto de saída somado (o mesmo do read_multiple_pages).
 * Quando um deles corta, o texto diz o que ficou de fora — o que já foi lido
 * continua entregue.
 */
export async function toolCrawlSite(args = {}) {
  const start = validateHttpUrl(args.url);
  const maxPages = inteiroOuPadrao(args.maxPages, 10, 1, 30);
  // Lixo no maxChars não pode virar o padrão de UMA página (DEFAULT_MAX_CHARS)
  // aqui: o valor é por página e ainda multiplica pelo número de páginas.
  const pedidoMaxChars = args.maxChars == null ? 2000 : Number(args.maxChars);
  const maxChars = clampMaxChars(Number.isFinite(pedidoMaxChars) ? pedidoMaxChars : 2000);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  let baseHost = hostOf(start.href);
  const inicio = Date.now();

  const visited = new Set([chaveCanonica(start.href)]);
  const queue = [];
  const conteudos = [];
  const falhas = [];
  let lidas = 0;
  // maxPages limita TENTATIVAS de leitura, não só sucessos. Contando apenas
  // sucessos, um site cheio de links quebrados disparava conexões sem teto:
  // maxPages=10 num site com 200 links mortos fazia 200 downloads para
  // devolver 10 páginas. A raiz já é a tentativa 1.
  let tentativas = 1;

  // PRAZO FINAL do crawl, pelo mesmo motivo do read_multiple_pages: a resposta
  // só saía quando o último trabalhador terminasse. Num site com páginas
  // lentas (o crawl do iana.org já foi de 6,9 s para 9,1 s por causa da
  // origem, não do código), o cliente desistia e perdia as páginas já lidas.
  // Estourou o prazo: devolve o que foi lido, marca o resto como não lido, e
  // o que está em voo segue aquecendo o cache.
  //
  // O relógio começa AQUI, antes da página raiz. A primeira versão contava a
  // partir do pool, e a medição (dev/_probe-crawl-tempo.mjs) mostrou o efeito:
  // raiz de 540 ms com prazo de 1000 ms devolvia em 1746 ms — o prazo virava
  // "raiz + prazo", sempre mais que o prometido. O prazo é da CHAMADA, não de
  // um pedaço dela.
  const prazoMs = Math.min(MAX_PRAZO_MULTI_MS, Math.max(timeoutMs, PRAZO_MINIMO_MULTI_MS));
  const prazoFinal = inicio + prazoMs;
  let estourouPrazo = false;

  /** Enfileira os links ainda não visitados de uma leitura. */
  const enfileirarLinks = (links) => {
    for (const href of links) {
      // A visita é marcada pela URL CANÔNICA: duas variações da mesma página
      // (utm_*, parâmetros em ordem diferente) são a mesma página. Sem isso,
      // um site que assina os links com rastreio relia o mesmo conteúdo até
      // esgotar maxPages.
      const chave = chaveCanonica(href);
      if (visited.has(chave)) continue;
      visited.add(chave);
      queue.push(href);
    }
  };

  // A primeira página é lida fora do pool: se ela falhar, o crawl não começa
  // (não faz sentido devolver 10 páginas de um site cuja entrada não abriu).
  try {
    const primeira = await lerPaginaCompleta(start.href, maxChars, timeoutMs);
    // Depois de um redirect (ex.: encurtador), é o host da página FINAL que
    // classifica os links como internos. O cabeçalho tem de mostrar esse host.
    baseHost = hostOf(primeira.finalUrl);
    conteudos.push(primeira.conteudo);
    lidas++;
    enfileirarLinks(primeira.links);
  } catch (err) {
    throw new CrawlError(start.href, err.message);
  }

  const CONCURRENCY = FETCH_CONCURRENCY;
  // Pool contínuo em vez de lotes de CONCURRENCY com Promise.all por bloco.
  // No lote, os itens seguintes só começavam quando o MAIS LENTO do bloco
  // terminava — uma página pendurada segurava as outras 31 vagas. Aqui cada
  // vaga puxa a próxima URL assim que fica livre; a concorrência é a mesma e
  // os limitadores do fetch (global, por host, memória) seguem no comando.
  // A fila é alimentada pelas páginas recém-lidas, então a vaga que encontra
  // a fila vazia não pode simplesmente sair: outra vaga ainda ativa vai
  // empurrar links. Ela espera o aviso `acordar()` e reavalia.
  // Deadlock é impossível: quem espera nunca é quem está baixando, e a última
  // leitura sempre acorda todo mundo antes de terminar (que então reavalia,
  // vê fila vazia e nenhum ativo, e sai).
  // São sempre CONCURRENCY trabalhadores — mesmo com a fila inicial curta —
  // porque o crawl cresce sozinho: com um só, o resto do site seria lido em
  // série, um por vez.
  const emEspera = [];
  const acordar = () => {
    while (emEspera.length > 0) emEspera.shift()();
  };
  let ativos = 0;

  const trabalhador = async () => {
    for (;;) {
      if (tentativas >= maxPages) return;
      // Prazo estourado: ninguém puxa trabalho novo. Quem está lendo termina
      // sozinho, mas a resposta não espera — o Promise.race abaixo decide.
      if (Date.now() >= prazoFinal) {
        estourouPrazo = true;
        return;
      }
      if (queue.length === 0) {
        if (ativos === 0) return; // não há leitura em curso para descobrir mais URLs
        await new Promise((res) => emEspera.push(res));
        continue;
      }
      const url = queue.shift();
      tentativas++;
      ativos++;
      const r = await lerUmaDoCrawl(url, maxChars, timeoutMs);
      ativos--;
      if (r.ok) {
        conteudos.push(r.conteudo);
        lidas++;
        // Só os links de uma leitura BEM-SUCEDIDA entram na fila.
        enfileirarLinks(r.links);
      } else {
        falhas.push({ url: r.url, motivo: classifyFetchError(r.erro) });
        conteudos.push(`# Erro ao ler ${urlSemCredenciais(r.url)}\n${r.erro.message}`);
      }
      acordar();
    }
  };
  const trabalho = Promise.all(Array.from({ length: CONCURRENCY }, trabalhador));
  let timerPrazo;
  const prazo = new Promise((resolve) => {
    // `prazoFinal - Date.now()`, e não `prazoMs`: o prazo é um INSTANTE, não
    // uma duração que recomeça. Criar o timer com a duração cheia aqui fazia
    // o crawl esperar "tempo da raiz + prazo" — medido em
    // dev/_probe-crawl-tempo.mjs: prazo de 1000 ms retornando em 1784 ms.
    // Com o resto do prazo, o timer fecha no instante prometido.
    timerPrazo = setTimeout(() => {
      estourouPrazo = true;
      // Acorda quem está parado esperando fila: sem isso o trabalhador
      // dormiria até a última leitura terminar, e a resposta ficaria presa
      // no prazo justamente no caso em que ele existe para salvar.
      acordar();
      resolve();
    }, Math.max(0, prazoFinal - Date.now()));
  });
  try {
    await Promise.race([trabalho, prazo]);
  } finally {
    clearTimeout(timerPrazo);
    // Trabalho remanescente segue em segundo plano (aquece o cache). O catch
    // evita "unhandled rejection", que neste projeto derruba o processo.
    trabalho.catch(() => {});
    // Quem ficou dormindo esperando fila precisa sair, senão o processo
    // seguraria promessas penduradas para sempre.
    acordar();
  }

  // Teto TOTAL de saída, o mesmo do read_multiple_pages: 30 páginas com
  // maxChars alto montavam uma resposta de vários MB numa chamada só. A
  // página inteira continua no cache; o marcador diz como pegá-la sozinha.
  // As seções inválidas (falhas) passam pelo mesmo orçamento.
  const secoes = [];
  let total = 0;
  let cortadas = 0;
  let omitidas = 0;
  for (const conteudo of conteudos) {
    if (total >= MULTI_MAX_TOTAL_CHARS) {
      omitidas++;
      secoes.push(`(omitida: teto de saida de ${MULTI_MAX_TOTAL_CHARS} caracteres ja foi alcancado)`);
      continue;
    }
    const restante = MULTI_MAX_TOTAL_CHARS - total;
    let texto = conteudo;
    if (texto.length > restante) {
      const orcamento = restante - AVISO_TETO_TOTAL.length;
      if (orcamento < SECAO_MINIMA_CHARS) {
        omitidas++;
        secoes.push(
          `(omitida: so sobravam ${restante} caracteres do teto total de ${MULTI_MAX_TOTAL_CHARS} da chamada)`
        );
        continue;
      }
      let corte = orcamento;
      const ultimo = texto.charCodeAt(corte - 1);
      if (ultimo >= 0xd800 && ultimo <= 0xdbff) corte--;
      texto = texto.slice(0, corte) + AVISO_TETO_TOTAL;
      cortadas++;
    }
    total += texto.length;
    secoes.push(texto);
  }

  // Quantas URLs já descobertas ficaram na fila no instante em que a chamada
  // parou (limite de páginas ou prazo). O número é tirado aqui: os
  // trabalhadores em voo ainda podem enfileirar mais depois da resposta.
  const restantes = queue.length;

  const cabecalho = cabecalhoDoCrawl({ start: start.href, lidas, maxPages, baseHost, falhas, cortadas, omitidas });
  // O tempo mostrado é o DECORRIDO, não o prazo: quando a raiz sozinha passa
  // do prazo, a chamada termina bem depois dele e dizer "parou em 15 s" seria
  // mentira (a medição via dev/_probe-crawl-tempo.mjs apontou o caso).
  const avisoPrazo = estourouPrazo
    ? `\nPRAZO ENCERRADO: a chamada parou apos ${Date.now() - inicio} ms (prazo de ${prazoMs} ms) antes de ler tudo.` +
      `\nForam ${lidas} pagina(s) lidas; as que faltaram nao foram tentadas.` +
      `\nAs paginas ja lidas ficam no cache: uma nova chamada reaproveita essas e tenta as que faltaram.`
    : "";
  const avisoFila =
    restantes > 0
      ? `\n${restantes} URL(s) ja descobertas ficaram sem leitura nesta chamada (limite de paginas ou prazo).`
      : "";
  return cabecalho + avisoPrazo + avisoFila + "\n\n" + secoes.join("\n\n========================================\n\n");
}

/**
 * Despacha a chamada da ferramenta pelo nome.
 */
export async function callTool(name, args) {
  switch (name) {
    case "read_page":
      return await toolReadPage(args || {});
    case "extract_links":
      return await toolExtractLinks(args || {});
    case "read_multiple_pages":
      return await toolReadMultiplePages(args || {});
    case "discover_urls":
      return await toolDiscoverUrls(args || {});
    case "crawl_site":
      return await toolCrawlSite(args || {});
    case "read_dynamic_page":
      return await toolReadDynamicPage(args || {});
    case "read_video":
      return await toolReadVideo(args || {});
    case "read_pdf":
      return await toolReadPdf(args || {});
    case "read_feed":
      return await toolReadFeed(args || {});
    case "read_json":
      return await toolReadJson(args || {});
    case "find_on_page":
      return await toolFindOnPage(args || {});
    case "find_relevant":
      return await toolFindRelevant(args || {});
    case "find_relevant_multi":
      return await toolFindRelevantMulti(args || {});
    case "extract_page_info":
      return await toolExtractPageInfo(args || {});
    case "read_tables":
      return await toolReadTables(args || {});
    case "extract_faq":
      return await toolExtractFaq(args || {});
    case "read_archived":
      return await toolReadArchived(args || {});
    case "read_document":
      return await toolReadDocument(args || {});
    case "diff_page":
      return await toolDiffPage(args || {});
    default:
      throw new FerramentaDesconhecidaError(name);
  }
}
