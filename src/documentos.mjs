/**
 * documentos.mjs — DOCX, PPTX e EPUB (read_document).
 *
 * O QUE É
 *   As três famílias são ZIP com XML dentro. Em vez de uma biblioteca (o
 *   projeto não tem dependências), este módulo lê o índice do ZIP, infla só as
 *   partes que importam e extrai o texto:
 *
 *     DOCX  word/document.xml            (parágrafos, tabelas)
 *     PPTX  ppt/slides/slideN.xml        (na ordem da apresentação)
 *     EPUB  META-INF/container.xml → OPF  (spine = ordem dos capítulos)
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL do arquivo + maxChars.
 *   Sai:   o texto em markdown, com título/autor/data quando o arquivo declara.
 *
 * LIMITAÇÕES HONESTAS
 *   - .doc antigo (Word 97-2003) é binário OLE, não ZIP: não é lido aqui.
 *   - XLSX não é lido (planilha exige outra interpretação; leia como tabela).
 *   - PDF tem ferramenta própria (read_pdf).
 *   - ZIP64 (arquivos acima de 4 GB) não é suportado; o teto de download de
 *     24 MB já barra esse tamanho bem antes.
 *   - Formatação e comentário não viram texto; da imagem do EPUB sobra só a
 *     descrição (alt), quando o arquivo declara.
 *
 * QUEM USA
 *   Usado por: tools.mjs.
 *   Importa de: config, fetch, html-parser, pdf (só a assinatura), utils.
 */

import { inflateRawSync } from "node:zlib";
import { MAX_RESPONSE_BYTES_DOCUMENTO } from "./config.mjs";
import {
  fetchBinarioCached,
  validateHttpUrl,
  clampTimeoutMs,
  clampMaxChars,
  truncate,
} from "./fetch.mjs";
import { htmlToMarkdown, decodeEntities } from "./html-parser.mjs";
import { parecePdf } from "./pdf.mjs";
import { emLinha, cortarSemPartirEmoji } from "./utils.mjs";

// Tetos de segurança do ZIP. Um DOCX normal tem poucos MB; um "zip bomb"
// declara um arquivo pequeno e infla para gigabytes. O teto por entrada e o
// teto total param a inflação antes que ela consuma a memória do servidor.
const MAX_ENTRADAS = 5000;
const MAX_ENTRADA_BYTES = 16 * 1024 * 1024;
const MAX_SAIDA_BYTES = 40 * 1024 * 1024;
// O servidor entrega no máximo 25 mil caracteres; guardar 500 mil no cache já
// sobra para qualquer leitura e mantém a entrada leve.
const LIMITE_TEXTO = 500_000;
const MAX_CAPITULOS_EPUB = 100;
const LIMITE_URL = 2000;
// O arquivo vem inteiro (até 24 MB) e de servidor que pode estar lento: num
// teste ao vivo, um EPUB de 200 KB levou 8,3 s na primeira leitura. O prazo
// padrão de 8 s das páginas transformava download legítimo em timeout.
const TIMEOUT_PADRAO_MS = 20000;

/* ===================================================================== *
 * ZIP                                                                     *
 * ===================================================================== */

function pareceZip(buffer) {
  return Boolean(buffer) && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
}

/**
 * O End Of Central Directory fica no fim do arquivo, depois dos comentários.
 * O padrão permite um comentário de até 65.535 bytes, então a assinatura é
 * procurada nessa janela final, de trás para frente.
 */
function acharFimDoIndice(buffer) {
  if (buffer.length < 22) return -1;
  const minimo = Math.max(0, buffer.length - 65_557);
  for (let pos = buffer.length - 22; pos >= minimo; pos--) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) return pos;
  }
  return -1;
}

/**
 * Lê o índice central: nome, método e localização de cada entrada. É dele que
 * saem os tamanhos REAIS (o cabeçalho local pode vir com zero quando o
 * arquivo usa data descriptor).
 */
function lerIndiceZip(buffer) {
  const fim = acharFimDoIndice(buffer);
  if (fim === -1) throw new Error("arquivo ZIP sem indice central");

  const total = buffer.readUInt16LE(fim + 10);
  const inicio = buffer.readUInt32LE(fim + 16);
  if (total === 0xffff || inicio === 0xffffffff) {
    throw new Error("ZIP64 nao e suportado (arquivo grande demais para este leitor)");
  }
  if (total > MAX_ENTRADAS) {
    throw new Error(`ZIP com ${total} entradas (maximo ${MAX_ENTRADAS})`);
  }
  if (inicio >= buffer.length) throw new Error("indice ZIP aponta para fora do arquivo");

  const entradas = new Map();
  let pos = inicio;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > buffer.length) throw new Error("indice ZIP truncado");
    if (buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error("entrada do indice ZIP invalida");
    const flags = buffer.readUInt16LE(pos + 8);
    const metodo = buffer.readUInt16LE(pos + 10);
    const comprimido = buffer.readUInt32LE(pos + 20);
    const original = buffer.readUInt32LE(pos + 24);
    const nomeLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const comentarioLen = buffer.readUInt16LE(pos + 32);
    const local = buffer.readUInt32LE(pos + 42);
    if (comprimido === 0xffffffff || original === 0xffffffff || local === 0xffffffff) {
      throw new Error("ZIP64 nao e suportado (arquivo grande demais para este leitor)");
    }
    const fimNome = pos + 46 + nomeLen;
    if (fimNome > buffer.length) throw new Error("nome de entrada ZIP truncado");
    const nome = buffer.toString("utf8", pos + 46, fimNome);
    entradas.set(nome, { flags, metodo, comprimido, original, local });
    pos = fimNome + extraLen + comentarioLen;
  }
  return entradas;
}

/** Infla uma entrada, com o orçamento compartilhado de saída. */
function lerEntradaZip(buffer, entrada, estado) {
  if (entrada.flags & 1) throw new Error("arquivo protegido por senha");
  if (entrada.original > MAX_ENTRADA_BYTES) {
    throw new Error("parte interna do documento grande demais");
  }
  if (entrada.local + 30 > buffer.length) throw new Error("cabecalho local ZIP truncado");
  if (buffer.readUInt32LE(entrada.local) !== 0x04034b50) throw new Error("cabecalho local ZIP invalido");
  const nomeLen = buffer.readUInt16LE(entrada.local + 26);
  const extraLen = buffer.readUInt16LE(entrada.local + 28);
  const inicio = entrada.local + 30 + nomeLen + extraLen;
  const fim = inicio + entrada.comprimido;
  if (fim > buffer.length) throw new Error("conteudo ZIP truncado");
  const bruto = buffer.subarray(inicio, fim);

  let dados;
  if (entrada.metodo === 0) {
    dados = bruto;
  } else if (entrada.metodo === 8) {
    // maxOutputLength é a proteção contra zip bomb: o zlib para ao passar do
    // teto em vez de inflar o arquivo inteiro na memória.
    dados = inflateRawSync(bruto, { maxOutputLength: MAX_ENTRADA_BYTES });
  } else {
    throw new Error(`metodo de compressao ${entrada.metodo} nao suportado`);
  }

  estado.total += dados.length;
  if (estado.total > MAX_SAIDA_BYTES) throw new Error("conteudo descomprimido grande demais (zip bomb?)");
  return dados;
}

function lerTextoZip(buffer, entradas, nome, estado) {
  const entrada = entradas.get(nome);
  if (!entrada) return null;
  return lerEntradaZip(buffer, entrada, estado).toString("utf8");
}

/* ===================================================================== *
 * XML                                                                     *
 * ===================================================================== */

/** Primeira tag XML com esse nome (sem namespace no nome pedido). */
function primeiraTagXml(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const achado = re.exec(xml || "");
  if (!achado) return "";
  return decodeEntities(achado[1].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function atributoXml(tag, nome) {
  const re = new RegExp(`\\b${nome}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i");
  const achado = re.exec(tag);
  return achado ? decodeEntities(achado[2] ?? achado[3] ?? "").trim() : "";
}

/**
 * A tag começa com esse nome? A fronteira do nome importa: `<w:t` também é
 * prefixo de `<w:tbl>` e `<w:tab>`; sem ela, abrir uma tabela "abria" um bloco
 * de texto que nunca fechava e o conteúdo seguinte era engolido.
 */
function comecaTag(tag, nome) {
  return tag.startsWith(`<${nome}`) && /^[\s/>]/.test(tag.charAt(nome.length + 1));
}

/**
 * Percorre o XML em uma passada e devolve só o texto de conteúdo, usando as
 * tags de estrutura para separar parágrafo, célula e linha. Tudo que não é
 * `<tagTexto>` (propriedade, comentário, instrução) fica de fora.
 */
function textoDeXml(xml, { tagTexto, tagParagrafo }) {
  let saida = "";
  let profundidade = 0;
  const re = /<[^>]+>|[^<]+/g;
  let achado;
  while ((achado = re.exec(xml)) !== null) {
    const parte = achado[0];
    if (parte.charCodeAt(0) !== 60) {
      if (profundidade > 0) saida += decodeEntities(parte);
      continue;
    }
    // XML válido aceita espaço antes do ">": "</w:t >" tem de fechar o bloco
    // de texto igual a "</w:t>". Sem isto, o bloco ficava aberto e o texto
    // seguinte (campo, instrução) vazava para a resposta.
    const tag = parte.replace(/\s+>$/, ">");
    if (comecaTag(tag, tagTexto) && !tag.endsWith("/>")) {
      profundidade++;
    } else if (tag === `</${tagTexto}>`) {
      if (profundidade > 0) profundidade--;
    } else if (tag === `</${tagParagrafo}>`) {
      saida += "\n\n";
    } else if (tag === "</w:tc>") {
      saida += " | ";
    } else if (tag === "</w:tr>") {
      saida += "\n";
    } else if (comecaTag(tag, "w:tab") && tag.endsWith("/>")) {
      saida += "\t";
    } else if (
      (comecaTag(tag, "w:br") || comecaTag(tag, "a:br") || comecaTag(tag, "w:cr")) &&
      tag.endsWith("/>")
    ) {
      // <w:br> pode vir com atributo (<w:br w:type="page"/>); a quebra de
      // linha/page vale do mesmo jeito.
      saida += "\n";
    }
  }
  return saida;
}

/** Normalização final: sem BOM, sem CRLF, sem linha gigante de espaços, sem vazio triplo. */
function normalizarTexto(texto) {
  return String(texto || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ===================================================================== *
 * DOCX                                                                    *
 * ===================================================================== */

function extrairDocx(buffer, entradas, estado) {
  const xml = lerTextoZip(buffer, entradas, "word/document.xml", estado);
  if (!xml) return { erro: "o DOCX nao tem word/document.xml (arquivo corrompido?)" };

  const texto = normalizarTexto(textoDeXml(xml, { tagTexto: "w:t", tagParagrafo: "w:p" }));
  const props = lerTextoZip(buffer, entradas, "docProps/core.xml", estado) || "";

  return {
    texto,
    titulo: primeiraTagXml(props, "dc:title"),
    autor: primeiraTagXml(props, "dc:creator"),
    modificado: primeiraTagXml(props, "dcterms:modified"),
  };
}

/* ===================================================================== *
 * PPTX                                                                    *
 * ===================================================================== */

/** Ordem dos slides pela apresentação; se as relações falharem, pela numeração. */
function slidesEmOrdem(buffer, entradas, estado) {
  const porNome = [...entradas.keys()]
    .filter((nome) => /^ppt\/slides\/slide\d+\.xml$/.test(nome))
    .sort((a, b) => {
      const na = Number((/slide(\d+)\.xml$/.exec(a) || [])[1] || 0);
      const nb = Number((/slide(\d+)\.xml$/.exec(b) || [])[1] || 0);
      return na - nb;
    });

  const rels = lerTextoZip(buffer, entradas, "ppt/_rels/presentation.xml.rels", estado);
  const apresentacao = lerTextoZip(buffer, entradas, "ppt/presentation.xml", estado);
  if (!rels || !apresentacao) return porNome;

  const destinos = new Map();
  const reRel = /<Relationship\b[^>]*>/gi;
  let rel;
  while ((rel = reRel.exec(rels)) !== null) {
    const id = atributoXml(rel[0], "Id");
    const alvo = atributoXml(rel[0], "Target");
    if (!id || !alvo) continue;
    const caminho = alvo.startsWith("/") ? alvo.slice(1) : juntarCaminho("ppt/presentation.xml", alvo);
    destinos.set(id, caminho);
  }

  const ordem = [];
  const reSlide = /<p:sldId\b[^>]*>/gi;
  let slide;
  while ((slide = reSlide.exec(apresentacao)) !== null) {
    const id = /\br:id\s*=\s*("([^"]*)"|'([^']*)')/i.exec(slide[0]);
    const caminho = id ? destinos.get(id[2] ?? id[3]) : null;
    if (caminho && entradas.has(caminho)) ordem.push(caminho);
  }
  return ordem.length > 0 ? ordem : porNome;
}

function extrairPptx(buffer, entradas, estado) {
  const slides = slidesEmOrdem(buffer, entradas, estado);
  if (slides.length === 0) return { erro: "o PPTX nao tem slides legiveis" };

  const partes = [];
  slides.forEach((nome, i) => {
    const xml = lerTextoZip(buffer, entradas, nome, estado);
    if (!xml) return;
    const texto = normalizarTexto(textoDeXml(xml, { tagTexto: "a:t", tagParagrafo: "a:p" }));
    if (texto) partes.push(`## Slide ${i + 1}\n\n${texto}`);
  });

  const props = lerTextoZip(buffer, entradas, "docProps/core.xml", estado) || "";
  return {
    texto: partes.join("\n\n"),
    titulo: primeiraTagXml(props, "dc:title"),
    autor: primeiraTagXml(props, "dc:creator"),
    modificado: primeiraTagXml(props, "dcterms:modified"),
    unidades: slides.length,
  };
}

/* ===================================================================== *
 * EPUB                                                                    *
 * ===================================================================== */

/** Junta dois caminhos dentro do ZIP, resolvendo "." e "..". */
function juntarCaminho(base, href) {
  const partes = (base ? base.split("/").slice(0, -1) : []).concat(href.split("/"));
  const saida = [];
  for (const parte of partes) {
    if (!parte || parte === ".") continue;
    if (parte === "..") saida.pop();
    else saida.push(parte);
  }
  return saida.join("/");
}

/** Texto de XHTML sem os links internos do livro, que só poluem a leitura. */
function xhtmlParaTexto(xhtml, caminho) {
  const markdown = htmlToMarkdown(xhtml, "https://epub.invalid/" + caminho);
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Link externo (http/https de verdade) fica: é referência que a pessoa
    // pode querer seguir. Só o link para dentro do próprio livro vira texto.
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (original, texto, url) => {
      const interno = /^https?:\/\/epub\.invalid\//i.test(url);
      return /^https?:\/\//i.test(url) && !interno ? original : texto;
    });
}

/**
 * Valor de um `<meta property="...">` do OPF (formato do EPUB 3). O
 * dcterms:modified mora aqui, não em uma tag `<dc:modified>`.
 */
function textoDeMeta(xml, propriedade) {
  const re = /<meta\b[^>]*>/gi;
  let tag;
  while ((tag = re.exec(xml)) !== null) {
    if (atributoXml(tag[0], "property").toLowerCase() !== propriedade) continue;
    // <meta .../> não tem valor; sem esta guarda, o fecho de um <meta>
    // seguinte seria lido como o valor deste.
    if (tag[0].endsWith("/>")) return "";
    const inicio = tag.index + tag[0].length;
    const fim = xml.indexOf("</meta", inicio);
    if (fim === -1) return "";
    return decodeEntities(xml.slice(inicio, fim).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
  }
  return "";
}

function extrairEpub(buffer, entradas, estado) {
  const container = lerTextoZip(buffer, entradas, "META-INF/container.xml", estado);
  if (!container) return { erro: "o EPUB nao tem META-INF/container.xml" };

  const achado = /<rootfile\b[^>]*>/.exec(container);
  const caminhoOpf = achado ? atributoXml(achado[0], "full-path") : "";
  if (!caminhoOpf) return { erro: "o EPUB nao aponta o arquivo OPF no container" };

  let caminhoOpfReal = caminhoOpf;
  let opf = lerTextoZip(buffer, entradas, caminhoOpf, estado);
  // O full-path do container pode vir com escape de URL; o nome REAL dentro
  // do ZIP é o caminho decodificado (o contrário também aparece por aí).
  const caminhoDecodificado = decodeURIComponentSeguro(caminhoOpf);
  if (!opf && caminhoDecodificado !== caminhoOpf) {
    opf = lerTextoZip(buffer, entradas, caminhoDecodificado, estado);
    if (opf) caminhoOpfReal = caminhoDecodificado;
  }
  if (!opf) {
    return { erro: `o OPF do EPUB nao foi encontrado (${emLinha(caminhoOpf, 200)})` };
  }

  // Manifesto: id → href. Só os documentos XHTML interessam.
  const manifesto = new Map();
  const reItem = /<item\b[^>]*>/gi;
  let item;
  while ((item = reItem.exec(opf)) !== null) {
    const id = atributoXml(item[0], "id");
    const href = atributoXml(item[0], "href");
    const tipo = atributoXml(item[0], "media-type");
    if (!id || !href) continue;
    if (tipo && !/xhtml|html/i.test(tipo)) continue;
    // Item sem media-type declarado: só entra se a extensão for de página;
    // senão uma imagem sem tipo viraria "texto" binário na resposta.
    if (!tipo && !/\.x?html?$/i.test(href.split(/[?#]/)[0])) continue;
    manifesto.set(id, href);
  }

  const ordem = [];
  const reRef = /<itemref\b[^>]*>/gi;
  let ref;
  while ((ref = reRef.exec(opf)) !== null) {
    const id = atributoXml(ref[0], "idref");
    if (id && manifesto.has(id)) ordem.push(manifesto.get(id));
  }
  if (ordem.length === 0) return { erro: "o EPUB nao lista capitulos XHTML no spine" };

  const capitulos = [];
  for (const href of ordem.slice(0, MAX_CAPITULOS_EPUB)) {
    const caminho = juntarCaminho(caminhoOpfReal, decodeURIComponentSeguro(href));
    const xhtml = lerTextoZip(buffer, entradas, caminho, estado);
    if (!xhtml) continue;
    const texto = normalizarTexto(xhtmlParaTexto(xhtml, caminho));
    // Capítulo que só tem régua, imagem ou moldura não é texto: sem uma letra
    // ou número, a página inteira viraria um "---" solto no começo da leitura.
    if (/[\p{L}\p{N}]/u.test(texto)) capitulos.push(texto);
  }

  return {
    texto: capitulos.join("\n\n---\n\n"),
    titulo: primeiraTagXml(opf, "dc:title"),
    autor: primeiraTagXml(opf, "dc:creator"),
    // EPUB 2 publica dc:date; EPUB 3 publica dcterms:modified como meta.
    modificado:
      primeiraTagXml(opf, "dc:date") ||
      primeiraTagXml(opf, "dc:modified") ||
      textoDeMeta(opf, "dcterms:modified"),
    unidades: capitulos.length,
    totalCapitulos: ordem.length,
    capitulosIgnorados: Math.max(0, ordem.length - MAX_CAPITULOS_EPUB),
  };
}

function decodeURIComponentSeguro(valor) {
  try {
    return decodeURIComponent(valor);
  } catch {
    return valor;
  }
}

/* ===================================================================== *
 * Extração principal                                                      *
 * ===================================================================== */

function detectarFormato(entradas) {
  if (entradas.has("word/document.xml")) return "DOCX";
  if ([...entradas.keys()].some((nome) => /^ppt\/slides\/slide\d+\.xml$/.test(nome))) return "PPTX";
  if (entradas.has("META-INF/container.xml")) return "EPUB";
  return "";
}

/**
 * Extrai texto e metadados dos bytes do arquivo. Devolve `{erro}` para os
 * casos previstos (formato não suportado, arquivo protegido) — quem chamou
 * transforma isso numa resposta clara, não numa exceção.
 *
 * `contentType` vem do download: a página que às vezes mora no endereço do
 * arquivo (link de download do Standard Ebooks, por exemplo) chega como
 * XHTML e merece uma mensagem diferente de "formato desconhecido".
 */
export function extrairDocumento(buffer, contentType = "") {
  if (parecePdf(buffer)) {
    return { formato: "PDF", erro: "este arquivo e um PDF; use read_pdf" };
  }
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
    return {
      formato: "DOC/XLS/PPT antigo",
      erro:
        "formato binario antigo do Office (97-2003). Salve uma copia em DOCX/PPTX " +
        "no Word ou no LibreOffice e leia de novo",
    };
  }
  if (!pareceZip(buffer)) {
    const inicio = buffer.subarray(0, 200).toString("utf8").trimStart().toLowerCase();
    // O tipo precisa ser de PÁGINA: os MIME de OOXML contêm "xml" no meio
    // (`vnd.openxmlformats...`), então `xml` solto marcaria DOCX como página.
    const tipo = String(contentType).toLowerCase();
    const ehPagina =
      /^(?:<!doctype|<html|<\?xml)/.test(inicio) ||
      /text\/html|application\/xhtml\+xml|application\/xml|text\/xml/.test(tipo);
    if (ehPagina) {
      return {
        formato: "pagina, nao arquivo",
        erro:
          "a URL devolveu uma pagina, nao o arquivo: copie o endereco do proprio " +
          "link de download (.docx, .pptx ou .epub) e tente de novo",
      };
    }
    // Texto puro tambem e um documento, e e o caso mais frequente de erro de
    // rota num agente: o GitHub, a Wikipedia (action=raw) e metade da web servem
    // `.txt`, `.md` e `.csv` com `text/plain`. Antes disto a ferramenta devolvia
    // "nao e DOCX" e o modelo desistia de um arquivo que ele poderia ter lido.
    const ehTexto = /^text\/(?:plain|csv|markdown)(?:;|$)/.test(tipo);
    if (ehTexto && !inicio.includes("\0")) {
      const texto = buffer.toString("utf8").replace(/^\uFEFF/, "");
      if (texto.trim()) return { formato: "texto puro", texto };
    }
    return {
      formato: "desconhecido",
      erro:
        "nao e DOCX, PPTX nem EPUB (nao comeca com assinatura ZIP); se for pagina ou " +
        "texto use read_page, se for PDF use read_pdf",
    };
  }

  let entradas;
  try {
    entradas = lerIndiceZip(buffer);
  } catch (err) {
    return { formato: "ZIP", erro: err.message };
  }

  const formato = detectarFormato(entradas);
  if (!formato) {
    return {
      formato: "ZIP",
      erro: "ZIP comum: nao tem DOCX, PPTX nem EPUB dentro",
    };
  }

  const estado = { total: 0 };
  let resultado;
  try {
    if (formato === "DOCX") resultado = extrairDocx(buffer, entradas, estado);
    else if (formato === "PPTX") resultado = extrairPptx(buffer, entradas, estado);
    else resultado = extrairEpub(buffer, entradas, estado);
  } catch (err) {
    return { formato, erro: err.message };
  }

  if (resultado.erro) return { formato, erro: resultado.erro };

  const texto = normalizarTexto(resultado.texto);
  // O corte recua um caractere para não partir um par surrogado (emoji):
  // metade de um par é texto inválido, que chega quebrado ao cliente.
  const visivel = cortarSemPartirEmoji(texto, LIMITE_TEXTO);
  return {
    formato,
    texto: visivel,
    caracteres: texto.length,
    truncado: visivel.length < texto.length,
    // Metadados vêm do próprio arquivo (que pode ser hostil): uma linha só e
    // com teto, para um título de megabytes não empurrar o texto para fora
    // da resposta.
    titulo: emLinha(resultado.titulo || "", 300),
    autor: emLinha(resultado.autor || "", 120),
    modificado: emLinha(resultado.modificado || "", 40),
    unidades: resultado.unidades || 0,
    totalCapitulos: resultado.totalCapitulos || 0,
    capitulosIgnorados: resultado.capitulosIgnorados || 0,
  };
}

function nomeDoArquivo(url) {
  try {
    const caminho = new URL(url).pathname;
    return decodeURIComponentSeguro(caminho.split("/").filter(Boolean).pop() || url);
  } catch {
    return url;
  }
}

/**
 * Ferramenta read_document.
 */
export async function toolReadDocument(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timeoutMs = clampTimeoutMs(args.timeoutMs ?? TIMEOUT_PADRAO_MS);
  const maxChars = clampMaxChars(args.maxChars);

  const payload = await fetchBinarioCached(parsed.href, {
    timeoutMs,
    sufixo: "#doc",
    maxBytes: MAX_RESPONSE_BYTES_DOCUMENTO,
    extrair: (p) => {
      const resultado = extrairDocumento(p.buffer, p.contentType);
      return { text: resultado.texto || "", extraido: resultado };
    },
  });

  const info = payload.extraido || {};
  const nome = emLinha(nomeDoArquivo(payload.finalUrl), 120);
  const url = emLinha(payload.finalUrl, LIMITE_URL);

  if (info.erro) {
    return (
      `# Documento: ${nome}\nURL: ${url}\n` +
      (info.formato ? `Formato detectado: ${info.formato}\n` : "") +
      `\nNao foi possivel extrair o texto: ${info.erro}.\n`
    );
  }

  if (!info.texto) {
    return (
      `# Documento: ${nome}\nURL: ${url}\nFormato: ${info.formato}\n\n` +
      `O arquivo foi lido, mas nao tem texto extraivel (pode ser so imagem/formatacao).\n`
    );
  }

  // O texto é de DOCX/PPTX/EPUB, não de página HTML: a dica de buscar com
  // find_on_page/find_relevant não vale aqui, então ela fica desligada.
  const { text, truncated, shown } = truncate(info.texto, maxChars, { dicaDeBusca: false });
  const linhas = [
    `# Documento: ${nome}`,
    `URL: ${url}`,
    `Formato: ${info.formato}`,
  ];
  if (info.titulo) linhas.push(`Titulo: ${info.titulo}`);
  if (info.autor) linhas.push(`Autor: ${info.autor}`);
  if (info.modificado) linhas.push(`Modificado: ${info.modificado}`);
  if (info.formato === "PPTX") linhas.push(`Slides: ${info.unidades}`);
  if (info.formato === "EPUB") {
    const total = info.totalCapitulos || info.unidades;
    // "N de M" só quando o teto de capítulos cortou alguma coisa: um spine
    // com página de capa sem texto também dá N < M, mas ali nada ficou de
    // fora — e a contagem sem explicação parecia corte.
    linhas.push(
      `Capitulos: ${info.unidades}` + (info.capitulosIgnorados > 0 ? ` de ${total}` : "")
    );
    if (info.capitulosIgnorados > 0) {
      linhas.push(
        `AVISO: o EPUB lista ${total} capitulos; o leitor para nos primeiros ${MAX_CAPITULOS_EPUB}.`
      );
    }
  }
  linhas.push(
    `Conteudo: ${info.caracteres}` +
      (info.truncado ? "+" : "") +
      ` caracteres` +
      (truncated ? ` (exibidos ${shown})` : "")
  );
  linhas.push("");
  linhas.push(text);
  return linhas.join("\n");
}
