/**
 * archive.mjs — ler a versão arquivada de uma página (read_archived).
 *
 * O QUE É
 *   Busca a página no Internet Archive (Wayback Machine) e devolve o texto da
 *   captura, com a data em que ela foi feita. Serve para página que saiu do ar,
 *   mudou desde ontem, ou que o site bloqueia hoje mas o arquivo guardou.
 *
 * COMO
 *   O endereço é montado no formato do próprio Wayback:
 *   `https://web.archive.org/web/<data>id_/<url original>`. O `id_` pede o
 *   documento CRU (sem a barra de ferramentas do arquivo), e a data `2` é o
 *   atalho para a captura mais recente. Quem responde é o archive.org; todo o
 *   caminho de segurança, robots, cache e junção do servidor continua valendo.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL original e, opcionalmente, a data (AAAA até AAAAMMDDhhmmss,
 *   sempre em pares de dígitos).
 *   Sai:   título, data da captura, URL do arquivo e o texto em markdown.
 *
 * QUEM USA
 *   Usado por: tools.mjs.
 *   Importa de: conversao, errors, fetch, utils.
 */

import {
  fetchTextDocumentoCached,
  validateHttpUrl,
  clampTimeoutMs,
  clampMaxChars,
  truncate,
  ensureHtml,
} from "./fetch.mjs";
import { metaMemo, markdownMemo, fullLengthDe } from "./conversao.mjs";
import { ParametroInvalidoError, RedeError } from "./errors.mjs";
import { urlSemCredenciais, emLinha } from "./utils.mjs";

const BASE_WAYBACK = "https://web.archive.org/web";
// O arquivo responde bem mais devagar que um site comum: capturas pequenas
// levaram de 5 a 10 s aqui. Com o prazo padrao de 8 s, captura legitimamente
// lenta virava timeout.
const TIMEOUT_PADRAO_MS = 20000;
const LIMITE_URL = 2000;

/**
 * Data no formato do Wayback ou erro de parâmetro. O Wayback usa pedaços de
 * data em pares: AAAA, AAAAMM, AAAAMMDD e assim por diante. Um número ímpar
 * de dígitos (AAAAM, por exemplo) não corresponde a formato nenhum.
 */
function dataDoPedido(valor) {
  if (valor === undefined || valor === null || String(valor).trim() === "") return "2";
  const texto = String(valor).trim();
  if (!/^(?:\d{4}|\d{6}|\d{8}|\d{10}|\d{12}|\d{14})$/.test(texto)) {
    throw new ParametroInvalidoError(
      "timestamp",
      "use de 4 a 14 digitos, sempre em pares (AAAA, AAAAMM, AAAAMMDD, AAAAMMDDhh, " +
        "AAAAMMDDhhmm ou AAAAMMDDhhmmss), ou omita para a captura mais recente"
    );
  }
  return texto;
}

/** Extrai o carimbo da URL final do Wayback. */
export function carimboDaUrl(url) {
  // Ancorado em "/web/": só o carimbo que o Wayback põe no próprio caminho
  // conta. Sem a âncora, uma data no caminho da página original (por exemplo
  // example.com/20240101/) seria lida como a data da captura.
  const achado = /\/web\/(\d{8,14})(?:id_)?\//.exec(String(url || ""));
  return achado ? achado[1] : "";
}

/** Carimbo do Wayback em data legível (sempre UTC, como o arquivo grava). */
export function dataLegivel(carimbo) {
  const partes = /^(\d{4})(?:(\d{2})(?:(\d{2})(?:(\d{2})(?:(\d{2})(\d{2})?)?)?)?)?$/.exec(
    String(carimbo || "")
  );
  if (!partes) return carimbo;
  const [, ano, mes, dia, hora, minuto, segundo] = partes;
  // O pedido aceita data parcial (só o ano, o mês, ou hora sem minuto);
  // entra na data e no relógio apenas a parte que existe, para não sair
  // "2024-01-undefined" nem "12:undefined:undefined".
  const data = [ano, mes, dia].filter(Boolean).join("-");
  const relogio = [hora, minuto, segundo].filter(Boolean).join(":");
  return relogio ? `${data} ${relogio} UTC` : data;
}

/**
 * O Wayback responde 200 com uma página de aviso quando não tem a captura.
 * Confundir esse aviso com conteúdo faria a IA ler "não arquivado" como se
 * fosse a página. As frases são as do próprio aviso, não palavras soltas:
 * "not archived" sozinho também aparece em artigo legítimo sobre arquivamento.
 */
export function paginaSemCaptura(html) {
  const inicio = String(html || "").slice(0, 4000);
  return /(wayback machine (?:has not archived that url|doesn['’]t have that page archived)|url has been excluded from the wayback machine|not available in the wayback machine|page cannot be crawled|blocked site error)/i.test(
    inicio
  );
}

function respostaSemCaptura(original, timestamp) {
  return (
    `# Arquivado: sem captura\nURL original: ${emLinha(urlSemCredenciais(original), LIMITE_URL)}\n` +
    `Pedido: ${timestamp === "2" ? "captura mais recente" : dataLegivel(timestamp)}\n\n` +
    `O Internet Archive nao devolveu uma captura desta URL para esse pedido: ` +
    `pode nao haver captura nessa data ou o site pode nao permitir arquivamento. ` +
    `Tente outra data (timestamp AAAAMMDD) ou leia a pagina atual com read_page.\n`
  );
}

/**
 * Ferramenta read_archived.
 */
export async function toolReadArchived(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timestamp = dataDoPedido(args.timestamp);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs ?? TIMEOUT_PADRAO_MS);

  // O `id_` devolve o documento como o site publicou; sem ele o Wayback
  // injeta a própria barra de navegação, que viraria "conteúdo" da página.
  const pedido = `${BASE_WAYBACK}/${timestamp}id_/${parsed.href}`;

  let payload;
  try {
    payload = await fetchTextDocumentoCached(pedido, { timeoutMs });
  } catch (err) {
    const status = err && err.status;
    // 404 = nunca arquivada; 403/410 = URL excluída do arquivo. Nos três o
    // arquivo respondeu "não tenho esta página", que é resposta, não falha.
    if (status === 404 || status === 403 || status === 410) {
      return respostaSemCaptura(parsed.href, timestamp);
    }
    // 429/503: o archive.org limita leituras seguidas e sai do ar para
    // manutenção. A mensagem crua ("HTTP 429...") não dizia o que fazer.
    if (status === 429 || status === 503) {
      throw new RedeError(
        `O Internet Archive recusou o pedido agora (HTTP ${status}): ele limita leituras ` +
          `seguidas. Tente de novo em alguns segundos ou leia a pagina atual com read_page.`,
        parsed.href,
        err
      );
    }
    throw err;
  }

  if (paginaSemCaptura(payload.text)) {
    return respostaSemCaptura(parsed.href, timestamp);
  }

  ensureHtml(payload.contentType, payload.text, payload.finalUrl);

  const carimbo = carimboDaUrl(payload.finalUrl) || (timestamp === "2" ? "" : timestamp);
  const meta = metaMemo(payload);
  const markdown = markdownMemo(payload);
  // O corte é do relatório da captura, não da página atual: a dica de buscar
  // com find_on_page falaria de outra página, então ela fica desligada.
  const { text, truncated, shown } = truncate(markdown, maxChars, { dicaDeBusca: false });

  const linhas = [
    `# Arquivado: ${meta.title || "(sem titulo)"}`,
    `URL original: ${emLinha(parsed.href, LIMITE_URL)}`,
    `Captura: ${carimbo ? dataLegivel(carimbo) : "data nao informada pelo arquivo"}` +
      (carimbo ? ` (timestamp ${carimbo})` : ""),
    `URL do arquivo: ${emLinha(payload.finalUrl, LIMITE_URL)}`,
  ];
  if (meta.description) linhas.push(`Descricao: ${meta.description}`);
  if (meta.author) linhas.push(`Autor: ${meta.author}`);
  linhas.push(
    `Conteudo: ${fullLengthDe(payload, markdown)} caracteres` +
      (truncated ? ` (exibidos ${shown})` : "")
  );
  linhas.push("");
  linhas.push(text);
  return linhas.join("\n");
}
