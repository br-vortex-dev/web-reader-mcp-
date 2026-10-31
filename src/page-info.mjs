/**
 * page-info.mjs — o cartão de identidade de uma página (extract_page_info).
 *
 * O QUE É
 *   Devolve o que a página DIZ de si mesma: título, descrição, autor, datas,
 *   idioma, site, URL canônica e os tipos de dados estruturados — sem o corpo.
 *   É a chamada barata que uma IA faz antes de decidir se vale ler a página
 *   inteira: alguns caracteres em vez dos milhares do read_page.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL (e o timeout opcional).
 *   Sai:   um bloco curto de campos. Campo desconhecido é omitido — nunca
 *         aparece "null" nem linha vazia.
 *
 * QUEM USA
 *   Usado por: tools.mjs.
 *   Importa de: conversao, fetch, html-parser, json-ld, utils.
 */

import { fetchTextDocumentoCached, validateHttpUrl, clampTimeoutMs, ensureHtml, isConteudoBruto } from "./fetch.mjs";
import { proximaTag, fimDaTag, atributosDaTag } from "./html-parser.mjs";
import { metaMemo } from "./conversao.mjs";
import { jsonLdDaPagina, tiposDaPagina, tiposDe, textoDe, autorDe } from "./json-ld.mjs";
import { emLinha } from "./utils.mjs";

// Teto de cada campo: descrição de página às vezes vem com um parágrafo
// inteiro; o cartão existe para ser curto.
const LIMITE_DESCRICAO = 600;
const LIMITE_TITULO = 300;
const LIMITE_AUTOR = 200;
// Campos que o site controla e que entram numa linha do cartão: um deles com
// quebra de linha forjaria um campo falso ("Idioma: x\nAutor: y").
const LIMITE_IDIOMA = 40;
const LIMITE_CANONICA = 500;
const LIMITE_TIPOS = 300;
const LIMITE_TIPO_CONTEUDO = 120;
const LIMITE_URL = 2000;
// Uma página real não declara dezenas de tipos; listar todos só inflaria a
// resposta (e o join seria montado antes do corte).
const MAX_TIPOS_MOSTRADOS = 20;

/**
 * O pedaço do documento onde ficam os metadados: até o fim do <head> quando
 * ele existe; sem <head>, os primeiros 300 mil caracteres. Uma página de
 * 15 MB não precisa ser varrida inteira para achar dois atributos.
 */
function cabecaDoDocumento(html) {
  const fimDoHead = html.search(/<\/head\s*>/i);
  return fimDoHead === -1 ? html.slice(0, Math.min(html.length, 300_000)) : html.slice(0, fimDoHead);
}

/**
 * Escaneia as tags <meta> até achar os dois campos que o extractMeta não
 * devolve (site e data de modificação). A varredura é linear e sem diferenciar
 * maiúsculas: <META> é HTML válido e vários geradores o escrevem assim.
 */
function lerMetaExtras(cabeca) {
  const alvos = {
    "og:site_name": "site",
    "article:modified_time": "modified",
    "og:updated_time": "modified",
  };
  const extras = { site: "", modified: "" };
  let faltam = 2;
  let pos = -1;
  while (faltam > 0 && (pos = proximaTag(cabeca, "meta", pos + 1)) !== -1) {
    const fim = fimDaTag(cabeca, pos);
    if (fim === -1) break;
    const attrs = atributosDaTag(cabeca.slice(pos, fim));
    pos = fim;
    const chave = String(attrs.property || attrs.name || "").trim().toLowerCase();
    const campo = alvos[chave];
    if (!campo || extras[campo]) continue;
    const valor = String(attrs.content || "").trim();
    if (valor) {
      extras[campo] = valor;
      faltam--;
    }
  }
  return extras;
}

/** Idioma declarado no <html lang="...">. */
function idiomaDaPagina(html) {
  const inicio = proximaTag(html, "html");
  if (inicio === -1) return "";
  const fim = fimDaTag(html, inicio);
  if (fim === -1) return "";
  return String(atributosDaTag(html.slice(inicio, fim)).lang || "").trim();
}

/**
 * URL canônica declarada em <link rel="canonical">. O atributo rel pode vir
 * antes ou depois do href, por isso os dois saem do mapa da tag. Tag sem href
 * é pulada (e não encerra a busca): já houve página com um canonical vazio
 * antes do verdadeiro.
 */
function urlCanonica(cabeca, finalUrl) {
  let pos = -1;
  while ((pos = proximaTag(cabeca, "link", pos + 1)) !== -1) {
    const fim = fimDaTag(cabeca, pos);
    if (fim === -1) break;
    const attrs = atributosDaTag(cabeca.slice(pos, fim));
    pos = fim;
    const rel = String(attrs.rel || "").toLowerCase();
    if (!rel.split(/\s+/).includes("canonical")) continue;
    const href = String(attrs.href || "").trim();
    if (!href) continue;
    try {
      return new URL(href, finalUrl).href;
    } catch {
      return href;
    }
  }
  return "";
}

/**
 * Dados estruturados e extras são caros de varrer e a página fica no cache:
 * o WeakMap prende o resultado ao payload e a página nova (TTL/revalidação)
 * libera tudo sozinha.
 */
const memoDeDados = new WeakMap();

function dadosDaPagina(payload) {
  let dados = memoDeDados.get(payload);
  if (dados) return dados;
  const html = payload.text;
  const cabeca = cabecaDoDocumento(html);
  const itens = jsonLdDaPagina(payload);
  dados = {
    extras: lerMetaExtras(cabeca),
    idioma: idiomaDaPagina(html),
    canonica: urlCanonica(cabeca, payload.finalUrl),
    itens,
    tipos: tiposDaPagina(itens),
  };
  memoDeDados.set(payload, dados);
  return dados;
}

/** Primeiro valor não vazio de um campo em todos os objetos JSON-LD. */
function primeiroCampo(itens, campo) {
  for (const item of itens) {
    const valor = textoDe(item[campo]);
    if (valor) return valor;
  }
  return "";
}

/** Primeiro autor declarado nos objetos JSON-LD. */
function primeiroAutor(itens) {
  for (const item of itens) {
    const autor = autorDe(item);
    if (autor) return autor;
  }
  return "";
}

/**
 * Nome do site: og:site_name é o mais comum; sem ele, um nó WebSite ou o
 * publisher de um artigo. O host fica de fora de propósito — o campo "Site"
 * deve dizer a MARCA, e o host já está na URL logo acima.
 */
function nomeDoSite(itens, extras) {
  if (extras.site) return extras.site;
  for (const item of itens) {
    if (tiposDe(item).some((t) => t.toLowerCase() === "website")) {
      const nome = textoDe(item.name);
      if (nome) return nome;
    }
  }
  for (const item of itens) {
    const dono = textoDe(item.publisher) || textoDe(item.provider);
    if (dono) return dono;
  }
  return "";
}

/**
 * Uma linha, no máximo `limite` caracteres. O emLinha troca quebra de linha e
 * outros controles por espaço (senão o valor forjaria uma linha nova no
 * cartão) e não corta um par de substituição ao meio; o replace seguinte
 * junta os espaços que sobraram da limpeza.
 */
function limitar(texto, limite) {
  return emLinha(texto || "", limite).replace(/\s+/g, " ").trim();
}

function formatarData(valor) {
  // O extractMeta corta em 25 caracteres; aqui a data sai inteira, mas sem
  // virar parágrafo quando o site põe hora e fuso no mesmo campo.
  return limitar(valor, 40);
}

/** Monta o cartão com os campos que existem, na ordem em que se lê. */
function montarCartao(finalUrl, campos) {
  const linhas = [`# Informacoes da pagina`, `URL: ${limitar(finalUrl, LIMITE_URL)}`];
  for (const [rotulo, valor] of campos) {
    if (valor) linhas.push(`${rotulo}: ${valor}`);
  }
  return linhas.join("\n") + "\n";
}

/**
 * Ferramenta extract_page_info.
 */
export async function toolExtractPageInfo(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  const { text: html, finalUrl, contentType } = payload;

  const tipo = String(contentType || "").toLowerCase();
  if (tipo && !/html|xml|text\//.test(tipo)) {
    return (
      `# Informacoes da pagina\nURL: ${limitar(finalUrl, LIMITE_URL)}\n` +
      `Tipo de conteudo: ${limitar(contentType, LIMITE_TIPO_CONTEUDO)}\n\n` +
      `Esta URL nao devolve HTML, entao nao ha titulo, autor nem metadados de pagina ` +
      `para extrair. Use a ferramenta do formato: read_pdf para PDF, read_json para ` +
      `JSON e read_document para DOCX/PPTX/EPUB.\n`
    );
  }

  const meta = metaMemo(payload);
  if (isConteudoBruto(contentType, html)) {
    return montarCartao(finalUrl, [
      ["Titulo", limitar(meta.title, LIMITE_TITULO)],
      ["Tipo de conteudo", `${limitar(contentType, LIMITE_TIPO_CONTEUDO)} (texto puro/XML)`],
      ["Tamanho", `${html.length} caracteres`],
    ]);
  }

  ensureHtml(contentType, html, finalUrl);
  const dados = dadosDaPagina(payload);
  const { extras, itens } = dados;

  const titulo = limitar(meta.title || primeiroCampo(itens, "headline") || primeiroCampo(itens, "name"), LIMITE_TITULO);
  const descricao = limitar(meta.description || primeiroCampo(itens, "description"), LIMITE_DESCRICAO);
  const autor = limitar(meta.author || primeiroAutor(itens), LIMITE_AUTOR);
  const publicado = formatarData(meta.published || primeiroCampo(itens, "datePublished"));
  const modificado = formatarData(extras.modified || primeiroCampo(itens, "dateModified"));
  const site = limitar(nomeDoSite(itens, extras), LIMITE_AUTOR);
  const idioma = limitar(dados.idioma, LIMITE_IDIOMA);
  const canonica = limitar(dados.canonica, LIMITE_CANONICA);
  const tipos = limitar(dados.tipos.slice(0, MAX_TIPOS_MOSTRADOS).join(", "), LIMITE_TIPOS);

  return montarCartao(finalUrl, [
    ["Titulo", titulo || "(sem titulo)"],
    ["Descricao", descricao],
    ["Autor", autor],
    ["Publicado", publicado],
    ["Modificado", modificado],
    ["Idioma", idioma],
    ["Site", site],
    ["URL canonica", canonica],
    ["Dados estruturados", tipos],
  ]);
}
