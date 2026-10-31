/**
 * Leitura de feed (read_feed) e de JSON público (read_json).
 *
 * Por que estas ferramentas existem: RSS/Atom e JSON são o que a web
 * pública usa para publicar "o que mudou" — e o read_page, por desenho, só
 * aceita HTML. Antes disto, um feed devolvia "o conteúdo não é HTML" e uma API
 * pública devolvia o mesmo erro: dois caminhos legítimos de leitura simplesmente
 * não existiam.
 *
 * Nada aqui baixa nada: o download, o SSRF, o robots.txt, o cache e a junção
 * em voo continuam no `fetchTextCached` (fetch.mjs). Este módulo só interpreta
 * o texto que já chegou, com parser próprio para XML (zero dependências).
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: o texto já baixado (XML de feed, ou JSON de uma API pública).
 *   Sai:   uma lista de itens legível — título, link, data e resumo — ou os
 *          campos que o chamador pediu, quando é JSON.
 *
 * QUEM USA
 *   Usado por: tools.mjs (read_feed e read_json).
 *   Importa de: fetch, html-parser.
 */

import {
  fetchTextCached,
  clampMaxChars,
  clampTimeoutMs,
  truncate,
  validateHttpUrl,
} from "./fetch.mjs";
import { decodeEntities } from "./html-parser.mjs";
import { emLinha } from "./utils.mjs";

/**
 * Tipo grosseiro do corpo recebido. Só serve para escolher a MENSAGEM de
 * recusa ("isto é HTML, use read_page"), não para processar nada — por isso
 * olhar o começo do texto basta.
 */
function tipoDoCorpo(contentType, texto) {
  const tipoConteudo = String(contentType || "").toLowerCase();
  if (tipoConteudo.includes("json")) return "json";
  if (tipoConteudo.includes("html")) return "html";
  if (/^\s*<(!doctype\s+html|html[\s>])/i.test(String(texto || ""))) return "html";
  return "outro";
}

/* ===================================================================== *
 * XML: um leitor de tags mínimo, mas honesto                            *
 * ===================================================================== */

/**
 * O par de regex de uma tag, montado uma vez só. Antes, o fechamento era
 * compilado dentro do laço — um feed com 50 <item> compilava 50 vezes.
 * O conjunto de tags de um feed é pequeno e fixo, então o cache é estável.
 */
const memoRegexTag = new Map();
function regexTag(tag) {
  let par = memoRegexTag.get(tag);
  if (!par) {
    par = {
      abertura: new RegExp(`<${tag}(\\s[^>]*)?>`, "gi"),
      fechamento: new RegExp(`</${tag}\\s*>`, "gi"),
    };
    memoRegexTag.set(tag, par);
  }
  return par;
}

/**
 * Devolve o conteúdo interno de todas as ocorrências de `<tag ...>...</tag>`.
 * Aceita CDATA. Não é um parser XML completo de propósito: feeds são rasos e
 * regulares, e o que importa é não perder texto (o erro caro seria engolir um
 * item inteiro por causa de um `<` no meio).
 */
export function conteudoDasTags(xml, tag) {
  const out = [];
  const { abertura, fechamento } = regexTag(tag);
  // O par é memoizado e as duas regex são globais, então o lastIndex precisa
  // ser zerado a cada uso: sem isto, a segunda leitura da mesma tag começaria
  // no meio do documento anterior.
  abertura.lastIndex = 0;
  let m;
  while ((m = abertura.exec(xml)) !== null) {
    // "<tag/>" é a forma XML de campo vazio. Sem este desvio, o fechamento
    // procurado seria o de uma tag POSTERIOR e o texto dela entraria no campo.
    if (m[0].endsWith("/>")) continue;
    const inicio = m.index + m[0].length;
    fechamento.lastIndex = inicio;
    const fim = fechamento.exec(xml);
    if (!fim) break;
    out.push(xml.slice(inicio, fim.index));
    abertura.lastIndex = fim.index + fim[0].length;
  }
  return out;
}

/** Primeira ocorrência, ou string vazia. */
function primeiraTag(xml, tag) {
  const todas = conteudoDasTags(xml, tag);
  return todas.length > 0 ? todas[0] : "";
}

/**
 * Remove tags HTML de um texto em uma passada linear.
 *
 * Só trata como tag o "<" seguido de letra, "/", "!" ou "?", que é como toda
 * marcação começa. Assim uma comparação escrita no texto ("5 < 10 > 3")
 * continua inteira em vez de sumir como se fosse uma tag.
 */
function removerTags(texto) {
  let saida = "";
  let i = 0;
  for (;;) {
    const abre = texto.indexOf("<", i);
    if (abre === -1) {
      saida += texto.slice(i);
      break;
    }
    const depois = texto.charCodeAt(abre + 1);
    // Comentário tem ">" no meio ("<!-- a > b -->"); recortar até o primeiro
    // ">" deixaria o resto do comentário como texto.
    if (texto.startsWith("<!--", abre)) {
      const fimComentario = texto.indexOf("-->", abre + 4);
      if (fimComentario === -1) {
        saida += texto.slice(i);
        break;
      }
      saida += texto.slice(i, abre) + " ";
      i = fimComentario + 3;
      continue;
    }
    const pareceTag =
      (depois >= 65 && depois <= 90) || // A-Z
      (depois >= 97 && depois <= 122) || // a-z
      depois === 47 || // "/"
      depois === 33 || // "!"
      depois === 63; // "?"
    if (!pareceTag) {
      saida += texto.slice(i, abre + 1);
      i = abre + 1;
      continue;
    }
    const fecha = texto.indexOf(">", abre + 1);
    if (fecha === -1) {
      // "<" sem fecho é texto comum (ex.: "a < b"), não uma tag.
      saida += texto.slice(i);
      break;
    }
    saida += texto.slice(i, abre) + " ";
    i = fecha + 1;
  }
  return saida;
}

/** Remove CDATA e resolve entidades, devolvendo texto limpo de tags. */
export function limparTextoXml(bruto) {
  if (!bruto) return "";
  let texto = String(bruto);
  // <![CDATA[ ... ]]> é o jeito de publicar HTML cru dentro do feed; o
  // conteúdo dele É o texto (não pode ser descartado junto com a embalagem).
  texto = texto.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Links/HTML dentro do resumo: a tag some, o texto fica. O varredor manual
  // evita o custo quadrático do velho /<[^>]+>/g num resumo cheio de "<" sem
  // fecho (cada "<" relia o resto do texto até o fim).
  texto = removerTags(texto);
  texto = decodeEntities(texto);
  // HTML escapado ("&lt;p&gt;") só vira tag DEPOIS de decodificar; sem esta
  // segunda passada, resumos RSS/Atom comuns saíam com "<p>" cru no meio.
  // Texto comum com "<" (comparação) continua inteiro: removerTags exige
  // nome de tag logo depois do "<".
  texto = removerTags(texto);
  // Cada tag vira um espaço para separar blocos; quando a tag fecha antes de
  // pontuação ("<b>forte</b>."), o espaço sobra no lugar errado. Bytes de
  // controle (NUL e afins) não são \s e sujariam a saída: viram espaço.
  return texto
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,;:!?…])/g, "$1")
    .trim();
}

/** Atributos de uma tag já recortada ("a=\"1\" b='2'"), com entidades resolvidas. */
function atributosDaTag(tagTexto) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*["']([^"']*)["']/g;
  let m;
  while ((m = re.exec(tagTexto)) !== null) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2]);
  }
  return attrs;
}

/**
 * Deixa o link numa linha só. Atributo XML aceita quebra de linha, e um href
 * com "\nAutor: ..." forjaria um campo novo no markdown; espaço cru também
 * não é URL válida.
 */
function limparLink(bruto) {
  return String(bruto || "").replace(/[\s\u0000-\u001f\u007f]+/g, "");
}

/**
 * Link de um item/entry.
 * RSS: <link>https://...</link>
 * Atom: <link rel="alternate" href="https://..."/> (vazio por dentro)
 *
 * Atom pode trazer VÁRIOS <link> no mesmo item (enclosure, self, alternate) e
 * os atributos em qualquer ordem. Antes, duas regexes dependiam da ordem
 * rel→href e caíam no "primeiro link com href" — o enclosure de áudio saía no
 * lugar do artigo. Agora todos são lidos e o alternate vence.
 */
export function linkDoBloco(bloco) {
  let alternativo = "";
  let reserva = "";
  const re = /<link\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(bloco)) !== null) {
    const attrs = atributosDaTag(m[1]);
    const href = limparLink(attrs.href);
    if (!href) continue;
    const rel = (attrs.rel || "alternate").trim().toLowerCase();
    if (rel === "alternate") {
      if (!alternativo) alternativo = href;
    } else if (!reserva) {
      reserva = href;
    }
  }
  if (alternativo) return alternativo;
  const texto = limparLink(limparTextoXml(primeiraTag(bloco, "link")));
  if (texto) return texto;
  return reserva;
}

/**
 * GUID é o identificador do item. Quando o feed não publica <link> e o GUID
 * é declarado permalink (o padrão da spec), ele é a única URL do item.
 * GUID opaco ("post-123") não vira link.
 */
function linkDoGuid(bloco) {
  const abertura = /<guid\b([^>]*)>/i.exec(bloco);
  if (!abertura) return "";
  if ((atributosDaTag(abertura[1]).ispermalink || "").toLowerCase() === "false") return "";
  const url = limparLink(limparTextoXml(primeiraTag(bloco, "guid")));
  // Absoluto ou referência de caminho ("/post/1"); GUID opaco ("post-123")
  // não é URL e não vira link.
  return /^(https?:\/\/|\/|\.\.?\/)/i.test(url) ? url : "";
}

/**
 * Resolve link relativo contra a URL do feed (o Atom permite referência
 * relativa). Link já absoluto ou de outro esquema fica como veio.
 */
function resolverLink(link, base) {
  const limpo = limparLink(link);
  if (!limpo) return "";
  try {
    return new URL(limpo, base).href;
  } catch {
    return limpo;
  }
}

/** Converte a data publicada em algo legível, sem inventar formato. */
function dataLegivel(bruto) {
  const texto = limparTextoXml(bruto);
  if (!texto) return "";
  // Data sem hora continua data: completar meia-noite inventaria um horário.
  if (/^\d{4}-\d{2}-\d{2}$/.test(texto)) return texto;
  const dataPublicada = new Date(texto);
  if (Number.isNaN(dataPublicada.getTime())) return texto;
  return dataPublicada.toISOString().replace(".000Z", "Z");
}

/** Nome do autor de um bloco. Atom aninha <author><name>; RSS põe
 * "email (Nome)" direto no <author>, e dc:creator costuma ser só o nome. */
function nomeDoAutor(bloco) {
  const autor = primeiraTag(bloco, "author");
  const doAuthor = autor ? limparTextoXml(primeiraTag(autor, "name") || autor) : "";
  return (
    doAuthor ||
    limparTextoXml(primeiraTag(bloco, "dc:creator")) ||
    limparTextoXml(primeiraTag(bloco, "name"))
  );
}

/** Identifica o formato do texto recebido. */
export function detectarFormato(texto, contentType = "") {
  const tipoConteudo = String(contentType || "").toLowerCase();
  // 8 KB, não 2 KB: comentário de gerador e lista de namespaces no topo podem
  // ser longos, e o <channel>/<entry> precisa caber na janela.
  const inicio = String(texto || "").slice(0, 8000);
  if (/<(rss|rdf:RDF)\b/i.test(inicio) && /<channel\b/i.test(inicio)) return "rss";
  if (/<feed\b/i.test(inicio) && /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2005\/Atom/i.test(inicio)) return "atom";
  if (/<feed\b/i.test(inicio) && /<entry\b/i.test(inicio)) return "atom";
  if (tipoConteudo.includes("json") || /^\s*[{[]/.test(inicio)) return "json";
  return "desconhecido";
}

/**
 * Interpreta um feed RSS 2.0 / RDF / Atom.
 * Devolve { formato, titulo, descricao, itens: [{titulo, link, data, autor, resumo}] }
 */
export function analisarFeed(texto, contentType = "") {
  const formato = detectarFormato(texto, contentType);
  if (formato === "json") return analisarJsonFeed(texto);
  if (formato === "desconhecido") return null;

  const ehAtom = formato === "atom";
  const corpo = ehAtom ? texto : primeiraTag(texto, "channel") || texto;
  // Cabeçalho = tudo antes do primeiro item/entrada. Sem este corte, um feed
  // SEM título próprio "herdava" o título do primeiro item como se fosse dele.
  const corte = corpo.search(ehAtom ? /<entry\b/i : /<item\b/i);
  const cabecalho = corte === -1 ? corpo : corpo.slice(0, corte);

  const blocos = ehAtom ? conteudoDasTags(texto, "entry") : conteudoDasTags(texto, "item");

  const titulo = limparTextoXml(primeiraTag(cabecalho, "title"));
  const descricao = limparTextoXml(
    primeiraTag(cabecalho, "description") || primeiraTag(cabecalho, "subtitle")
  );
  // No Atom o autor pode ser declarado uma vez no feed e valer para todas as
  // entradas; a herança só existe dentro do Atom.
  const autorDoFeed = ehAtom ? nomeDoAutor(cabecalho) : "";

  const itens = blocos.map((bloco) => {
    const tituloItem =
      limparTextoXml(primeiraTag(bloco, "title")) ||
      limparTextoXml(primeiraTag(bloco, "media:title")) ||
      limparTextoXml(primeiraTag(bloco, "dc:title"));
    const resumoBruto =
      primeiraTag(bloco, "description") ||
      primeiraTag(bloco, "summary") ||
      // content:encoded é onde o WordPress publica o texto completo; sem ele,
      // o item aparecia sem resumo sempre que a description vinha vazia.
      primeiraTag(bloco, "content:encoded") ||
      primeiraTag(bloco, "content") ||
      primeiraTag(bloco, "media:description");
    const dataBruta =
      primeiraTag(bloco, "pubDate") ||
      primeiraTag(bloco, "published") ||
      primeiraTag(bloco, "updated") ||
      primeiraTag(bloco, "dc:date");
    return {
      titulo: tituloItem,
      link: linkDoBloco(bloco) || linkDoGuid(bloco),
      data: dataLegivel(dataBruta),
      autor: nomeDoAutor(bloco) || autorDoFeed,
      resumo: limparTextoXml(resumoBruto),
    };
  });

  return { formato, titulo, descricao, itens };
}

function comoTexto(valor) {
  return typeof valor === "string" ? valor : "";
}

/** Interpreta o JSON Feed (jsonfeed.org) — o feed "moderno". */
function analisarJsonFeed(texto) {
  let dados;
  try {
    dados = JSON.parse(texto);
  } catch {
    return null;
  }
  if (!dados || !Array.isArray(dados.items)) return null;
  return {
    formato: "jsonfeed",
    titulo: limparTextoXml(comoTexto(dados.title)),
    descricao: limparTextoXml(comoTexto(dados.description)),
    itens: dados.items.map((bruto) => {
      // O JSON Feed promete objetos, mas um campo null/número no meio derrubava
      // o feed inteiro ("Cannot read properties of null"). Item inválido vira
      // item vazio: o resto continua legível.
      const it = bruto && typeof bruto === "object" ? bruto : {};
      // A v1.1 trocou `author` por `authors`; ler os dois evita perder o nome
      // em feeds novos. Nome em texto ("authors": ["Ana"]) também aparece na
      // prática e não pode virar [object Object].
      const autores = Array.isArray(it.authors) ? it.authors : [];
      let autor = "";
      for (const candidato of autores) {
        autor = typeof candidato === "string" ? candidato : comoTexto(candidato && candidato.name);
        if (autor) break;
      }
      autor =
        autor ||
        (typeof it.author === "string" ? it.author : comoTexto(it.author && it.author.name));
      // content_html é o único campo de corpo em muitos feeds; o resumo
      // precisa sair como texto, então a marcação é removida como no XML.
      const resumoBruto = [it.summary, it.content_text, it.content_html].find(
        (v) => typeof v === "string" && v
      );
      return {
        titulo: limparTextoXml(comoTexto(it.title)),
        link: comoTexto(it.url) || comoTexto(it.external_url),
        data: dataLegivel(it.date_published || it.date_modified || ""),
        autor: limparTextoXml(autor),
        resumo: limparTextoXml(resumoBruto || ""),
      };
    }),
  };
}

/* ===================================================================== *
 * read_feed                                                             *
 * ===================================================================== */

const RESUMO_MAX_CHARS = 300;

function cortarTexto(texto, max) {
  if (texto.length <= max) return texto;
  let corte = max;
  // Cortar entre os dois pedaços de um emoji entrega texto inválido.
  const ultimo = texto.charCodeAt(corte - 1);
  if (ultimo >= 0xd800 && ultimo <= 0xdbff) corte--;
  return texto.slice(0, corte) + "…";
}

/** Monta a saída em markdown do read_feed. */
export function formatarSaidaFeed({ finalUrl, feed, totalFeed = feed.itens.length }) {
  const linhas = [];
  linhas.push(`# ${feed.titulo || "(feed sem título)"}`);
  linhas.push(`URL: ${finalUrl}`);
  linhas.push(`Formato: ${rotuloFormato(feed.formato)}`);
  // `Itens:` é o tamanho do FEED, não o da página exibida: com limit=1 num
  // feed de 20 itens, "Itens: 1" fazia a IA acreditar que o feed só tinha um.
  const exibindo = feed.itens.length;
  linhas.push(`Itens: ${totalFeed}` + (exibindo < totalFeed ? ` (exibindo ${exibindo})` : ""));
  if (feed.descricao) linhas.push(`Descricao: ${cortarTexto(feed.descricao, RESUMO_MAX_CHARS)}`);
  // Zero item com formato reconhecido é informação, não silêncio: pode ser um
  // feed realmente vazio ou um parser que não achou os itens — e quem lê
  // precisa saber que a estrutura foi aceita.
  if (totalFeed === 0) linhas.push("Aviso: o feed foi reconhecido, mas nao tem itens.");
  linhas.push("");

  for (let i = 0; i < feed.itens.length; i++) {
    const it = feed.itens[i];
    linhas.push(`## ${i + 1}. ${it.titulo || "(sem título)"}`);
    if (it.link) linhas.push(`Link: ${it.link}`);
    if (it.data) linhas.push(`Publicado: ${it.data}`);
    if (it.autor) linhas.push(`Autor: ${it.autor}`);
    if (it.resumo) linhas.push(`Resumo: ${cortarTexto(it.resumo, RESUMO_MAX_CHARS)}`);
    linhas.push("");
  }
  return linhas.join("\n");
}

function rotuloFormato(f) {
  if (f === "rss") return "RSS 2.0 / RDF";
  if (f === "atom") return "Atom";
  if (f === "jsonfeed") return "JSON Feed";
  return f;
}

/**
 * Ferramenta read_feed: lê RSS/Atom/JSON Feed e devolve os itens em markdown.
 *
 * O que ela NÃO faz: não segue os links dos itens (isso é read_page) e não
 * inventa campo que o feed não publicou.
 */
export async function toolReadFeed(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const limiteItens = Math.max(1, Math.min(100, Math.floor(Number(args.limit)) || 20));

  const payload = await fetchTextCached(parsed.href, { timeoutMs });
  const feed = analisarFeed(payload.text, payload.contentType);

  if (!feed) {
    const tipo = tipoDoCorpo(payload.contentType, payload.text);
    if (tipo === "html") {
      // Página HTML costuma ter <link rel="alternate" type="application/rss+xml">.
      const auto = payload.text.match(
        /<link\b[^>]*type\s*=\s*["'](?:application\/(?:rss|atom|rdf)\+xml|application\/feed\+json)["'][^>]*>/i
      );
      const href = auto && auto[0].match(/href\s*=\s*["']([^"']+)["']/i);
      // O anúncio pode ser relativo ("/feed.xml") e vir com entidades
      // (&amp;): resolvido contra a URL final, já sai pronto para read_feed.
      const anunciado = href ? resolverLink(decodeEntities(href[1]), payload.finalUrl) : "";
      return (
        `# Feed nao reconhecido\nURL: ${payload.finalUrl}\n\n` +
        `O conteudo desta URL e uma pagina HTML, nao um feed RSS/Atom/JSON Feed. ` +
        (anunciado
          ? `A propria pagina anuncia um feed em: ${anunciado}\nLeia essa URL com read_feed.\n`
          : `Use read_page para ler a pagina.\n`)
      );
    }
    const pareceSitemap = /<(?:urlset|sitemapindex)\b/i.test(payload.text.slice(0, 4096));
    return (
      `# Feed nao reconhecido\nURL: ${payload.finalUrl}\n\n` +
      `O conteudo nao tem a estrutura de RSS, Atom ou JSON Feed. ` +
      (pareceSitemap
        ? `Parece um sitemap XML: use discover_urls para listar as URLs dele.\n`
        : `Se for uma pagina, use read_page; se for JSON de API, use read_json.\n`)
    );
  }

  // Link relativo aparece em feeds reais (o Atom permite); resolvido contra a
  // URL final, o link entregue já serve para a próxima leitura. Só os itens
  // exibidos passam por aqui: um feed com milhares de itens não paga o
  // trabalho de resolver os que nem vão sair.
  const selecionados = feed.itens.slice(0, limiteItens).map((item) => ({
    ...item,
    link: resolverLink(item.link, payload.finalUrl),
  }));
  const completo = formatarSaidaFeed({
    finalUrl: payload.finalUrl,
    feed: { ...feed, itens: selecionados },
    totalFeed: feed.itens.length,
  });
  const { text } = truncate(completo, maxChars, { dicaDeBusca: false });
  return text;
}

/* ===================================================================== *
 * read_json                                                             *
 * ===================================================================== */

/** Resume a forma de um valor JSON, para orientar quem vai consumir. */
export function resumirForma(valor) {
  if (Array.isArray(valor)) {
    // "array de 200 item(ns)" sozinho não diz como os dados vêm por dentro;
    // a forma do primeiro item é o que orienta a escolha do caminho.
    const primeiro = valor.length > 0 ? valor[0] : null;
    const detalhe =
      primeiro !== null && typeof primeiro === "object" && !Array.isArray(primeiro)
        ? `; item 1: ${resumirForma(primeiro)}`
        : "";
    return `array de ${valor.length} item(ns)${detalhe}`;
  }
  if (valor === null) return "null";
  if (typeof valor === "object") {
    const chaves = Object.keys(valor);
    const amostra = chaves.slice(0, 8).map((chave) => emLinha(chave, 40)).join(", ");
    return (
      `objeto com ${chaves.length} chave(s)` +
      (chaves.length ? `: ${amostra}${chaves.length > 8 ? ", ..." : ""}` : "")
    );
  }
  return typeof valor;
}

/**
 * Divide o caminho em partes.
 *
 * O formato documentado é "data.items", mas na prática a IA escreve
 * "data.items[0]" e "data['items']"; converter antes da busca evita recusar
 * um caminho que existe. Chave que contenha ponto continua sem representação
 * — o erro abaixo mostra as chaves reais do nível onde a busca parou.
 */
function partesDoCaminho(caminho) {
  return caminho
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/\[["']([^"'.\]]+)["']\]/g, ".$1")
    .split(".")
    .map((parte) => parte.trim())
    .filter(Boolean);
}

/** Maior sequência de crases no texto: a cerca do bloco precisa ser maior. */
function maiorSequenciaDeCrases(texto) {
  let maior = 0;
  let atual = 0;
  for (let i = 0; i < texto.length; i++) {
    if (texto.charCodeAt(i) === 96) {
      atual++;
      if (atual > maior) maior = atual;
    } else {
      atual = 0;
    }
  }
  return maior;
}

/**
 * Ferramenta read_json: lê uma resposta JSON pública e devolve formatada.
 *
 * Antes disto, JSON era erro por desenho ("o conteúdo não é HTML"). Aqui ele é
 * o produto: o JSON é parseado, indentado e entregue com a forma declarada —
 * e, se tiver um envelope comum de API, o caminho dos dados é apontado.
 */
export async function toolReadJson(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxChars(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const caminho = args.path === undefined || args.path === null ? "" : String(args.path).trim();

  const payload = await fetchTextCached(parsed.href, { timeoutMs });

  let dados;
  try {
    dados = JSON.parse(payload.text);
  } catch (err) {
    // Corpo vazio não é "JSON inválido": é uma resposta sem conteúdo (204),
    // e a mensagem precisa dizer isso em vez de culpar o formato.
    if (!payload.text.trim()) {
      return (
        `# JSON vazio\nURL: ${payload.finalUrl}\n\n` +
        `A resposta veio sem corpo (pode ser um 204 No Content). Nao ha JSON para ler.\n`
      );
    }
    if (tipoDoCorpo(payload.contentType, payload.text) === "html") {
      return (
        `# JSON nao reconhecido\nURL: ${payload.finalUrl}\n\n` +
        `Esta URL devolveu HTML, nao JSON. Use read_page para ler a pagina.\n`
      );
    }
    return (
      `# JSON invalido\nURL: ${payload.finalUrl}\n\n` +
      `O corpo nao e um JSON valido (${err.message}). ` +
      `Pode ser JSONP, NDJSON ou um erro do servidor em texto puro.\n`
    );
  }

  // `path` no formato "data.items" — evita a IA ter de parsear o envelope.
  // Só propriedade PRÓPRIA do objeto conta: sem isto, "constructor" achava a
  // função do Object, o JSON.stringify devolvia undefined e a ferramenta
  // quebrava com erro interno; "__proto__" devolvia o protótipo em vez do
  // campo de mesmo nome que o JSON realmente tem.
  let alvo = dados;
  let parteQueFalhou = "";
  let nivelDaFalha = null;
  if (caminho) {
    const partes = partesDoCaminho(caminho);
    if (partes.length === 0) {
      return (
        `# JSON: caminho nao encontrado\nURL: ${payload.finalUrl}\n\n` +
        `O caminho '${emLinha(caminho, 120)}' nao tem nenhuma parte para navegar.\n`
      );
    }
    for (const parte of partes) {
      if (alvo === null || alvo === undefined || !Object.hasOwn(alvo, parte)) {
        parteQueFalhou = parte;
        nivelDaFalha = alvo;
        break;
      }
      alvo = alvo[parte];
    }
    if (parteQueFalhou) {
      const onde =
        nivelDaFalha === null || nivelDaFalha === undefined
          ? "um valor null"
          : resumirForma(nivelDaFalha);
      return (
        `# JSON: caminho nao encontrado\nURL: ${payload.finalUrl}\n\n` +
        `O caminho '${emLinha(caminho, 120)}' nao existe: nao achei ` +
        `'${emLinha(parteQueFalhou, 80)}' em ${onde}.\n`
      );
    }
  }

  const urlFinal = new URL(payload.finalUrl);
  const trechoFinal = urlFinal.pathname.split("/").filter(Boolean).pop() || "";
  let nomeArquivo = "";
  try {
    // Percent-encoding malformado ("100%") fica como veio.
    nomeArquivo = decodeURIComponent(trechoFinal);
  } catch {
    nomeArquivo = trechoFinal;
  }

  const linhas = [];
  linhas.push(`# JSON: ${emLinha(nomeArquivo, 80) || urlFinal.hostname}`);
  linhas.push(`URL: ${payload.finalUrl}`);
  if (caminho) linhas.push(`Caminho: ${emLinha(caminho, 200)}`);
  linhas.push(`Forma: ${resumirForma(alvo)}`);

  let formatado;
  try {
    formatado = JSON.stringify(alvo, null, 2);
  } catch {
    // JSON.parse aceita aninhamento mais profundo do que o JSON.stringify
    // consegue percorrer (milhares de "["): sem esta saida, a ferramenta
    // morria com erro interno. A forma resumida ainda orienta o chamador.
    linhas.push("");
    linhas.push(
      "Aviso: a estrutura e profunda demais para ser formatada por inteiro. " +
        "Use o parametro path para pedir um ramo menor."
    );
    return linhas.join("\n");
  }

  // JSON não é página HTML: find_on_page/find_relevant não alcançam o resto,
  // então a dica de truncamento fala só em repetir com maxChars maior.
  const { text, truncated, shown } = truncate(formatado, maxChars, { dicaDeBusca: false });
  linhas.push(`Conteudo: ${formatado.length} caracteres` + (truncated ? ` (exibidos ${shown})` : ""));

  // A cerca do bloco cresce se o próprio JSON tiver crases: uma string com
  // "```" fecharia o bloco antes do fim e o resto viraria texto solto.
  const cerca = "`".repeat(Math.max(3, maiorSequenciaDeCrases(text) + 1));

  linhas.push("");
  linhas.push(cerca + "json");
  linhas.push(text);
  linhas.push(cerca);
  if (truncated && !caminho) {
    linhas.push("");
    linhas.push("Dica: use o parametro path para pedir so um ramo (ex.: 'data.items').");
  }
  return linhas.join("\n");
}
