/**
 * tabelas.mjs — tabelas como DADOS (read_tables).
 *
 * O QUE É
 *   O read_page desenha a tabela em markdown, que é bom para ler e ruim para
 *   calcular: a IA precisa repartir as barras, adivinhar a coluna e cortar o
 *   pipe escapado. Esta ferramenta devolve a mesma tabela em JSON — colunas e
 *   linhas alinhadas — pronta para comparar preço, prazo, especificação.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL + limites (tabelas, linhas por tabela, caracteres).
 *   Sai:   um bloco JSON com [{indice, colunas, linhas, linhasOmitidas}] —
 *          e `colunasOmitidas` na tabela que passar do teto de colunas.
 *
 * LIMITAÇÕES HONESTAS
 *   - colspan/rowspan não são expandidos: cada célula ocupa uma posição, como
 *     no desenho em markdown. Tabela com célula mesclada sai com buraco na
 *     linha de baixo, e não com o valor repetido.
 *   - tabela usada só como layout (site antigo montando a página em <table>)
 *     também aparece; o filtro é o <table>, não a intenção.
 *   - tabela com mais de 50 colunas é cortada na 50ª; o que ficou de fora é
 *     informado em `colunasOmitidas`.
 *
 * QUEM USA
 *   Usado por: tools.mjs.
 *   Importa de: fetch, html-parser, utils.
 */

import { fetchTextDocumentoCached, validateHttpUrl, clampTimeoutMs, clampMaxChars, ensureHtml } from "./fetch.mjs";
import { htmlToMarkdownComLinks } from "./html-parser.mjs";
import { inteiroOuPadrao, emLinha } from "./utils.mjs";

// Célula gigante não pode comer o orçamento da tabela inteira.
const LIMITE_CELULA = 400;
// Tabela com milhares de colunas (uma linha larga e muitas curtas) faria a
// normalização preencher a matriz com vazios e estourar a memória. Nenhuma
// tabela real chega perto de 50 colunas.
const MAX_COLUNAS = 50;
// A URL aparece duas vezes no cabeçalho e é controlada pelo site.
const LIMITE_URL = 2000;

/**
 * A conversão roda uma vez por payload e fica presa a ele: como o cache serve
 * o MESMO objeto enquanto a página está quente, pedir as tabelas de novo não
 * reparseia o HTML. `apenasTabelas` evita montar o markdown inteiro.
 */
const memoDeTabelas = new WeakMap();

function tabelasDaPagina(payload) {
  let tabelas = memoDeTabelas.get(payload);
  if (tabelas) return tabelas;
  tabelas = htmlToMarkdownComLinks(payload.text, payload.finalUrl, {
    coletarLinks: false,
    coletarTabelas: true,
    apenasTabelas: true,
  }).tabelas;
  memoDeTabelas.set(payload, tabelas);
  return tabelas;
}

function textoTimpo(valor, limite = LIMITE_CELULA) {
  const texto = String(valor || "")
    // Bandeira nao e dado. Na lista de países da Wikipedia cada célula levava
    // ~120 caracteres de URL de imagem (`![](https://thumb.wikimedia.org/...)`)
    // antes do nome do país: o modelo recebia o caminho do ícone e não o dado.
    // Mantém o texto alternativo, descarta a URL.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // emLinha corta sem partir um par de substituição (emoji ao meio).
  return emLinha(texto, limite);
}

/** Alguma célula da tabela tem texto? Tabela sem nenhuma é descartada. */
function temCelulaPreenchida(bruta) {
  for (const linha of bruta) {
    for (const celula of linha) {
      if (String(celula ? celula.texto : "").trim()) return true;
    }
  }
  return false;
}

/**
 * Transforma as linhas cruas do parser em {colunas, linhas, totalLinhas,
 * colunasOmitidas}.
 * A primeira linha só é cabeçalho quando TODAS as células dela vieram de
 * <th>: tabelas reais usam <th> também na primeira coluna de cada linha, e
 * tratar essa linha como cabeçalho perderia o primeiro registro.
 *
 * Só as `maxLinhas` primeiras linhas de dados são montadas: a ferramenta nunca
 * mostra mais que isso, e materializar uma tabela de 200 mil linhas só para
 * cortar depois custaria memória e tempo. `totalLinhas` guarda o número real.
 */
function normalizarTabela(bruta, maxLinhas) {
  const linhas = bruta.filter((linha) => linha.some((celula) => celula.texto.trim()));
  if (linhas.length === 0) return null;

  const primeira = linhas[0];
  const temCabecalho =
    primeira.every((celula) => celula && celula.cabecalho) &&
    primeira.some((celula) => celula && celula.texto.trim());
  const corpo = temCabecalho ? linhas.slice(1) : linhas;

  // A linha de cabeçalho pode ser MAIS CURTA que as de dados (colspan no
  // cabeçalho, célula vazia no fim). O laço abaixo percorre a maior largura;
  // por isso o acesso à primeira linha precisa da guarda.
  let largura = temCabecalho ? primeira.length : 0;
  for (const linha of corpo) if (linha.length > largura) largura = linha.length;
  if (largura === 0) return null;

  const larguraNaPagina = largura;
  if (largura > MAX_COLUNAS) largura = MAX_COLUNAS;

  const colunas = [];
  for (let i = 0; i < largura; i++) {
    const nome = temCabecalho && primeira[i] ? textoTimpo(primeira[i].texto) : "";
    colunas.push(nome || `coluna ${i + 1}`);
  }

  const linhasFinais = [];
  const mostradas = Math.min(corpo.length, maxLinhas);
  for (let r = 0; r < mostradas; r++) {
    const origem = corpo[r];
    const valores = [];
    for (let i = 0; i < largura; i++) valores.push(textoTimpo(origem[i] ? origem[i].texto : ""));
    linhasFinais.push(valores);
  }

  return {
    colunas,
    linhas: linhasFinais,
    totalLinhas: corpo.length,
    colunasOmitidas: larguraNaPagina - largura,
  };
}

/**
 * As primeiras `quantas` linhas da saída, preservando a ordem das tabelas.
 * Tabela sem linha de dados (só cabeçalho) continua no resultado com
 * `linhas: []`; a que fica sem orçamento nem para uma linha sai, e as linhas
 * que ela perdeu entram no `linhasOmitidas` dela.
 */
function comLinhas(tabelas, quantas) {
  if (quantas === 0) return [];
  const saida = [];
  let restantes = quantas;
  for (const tabela of tabelas) {
    const linhas = tabela.linhas.slice(0, restantes);
    restantes -= linhas.length;
    saida.push({
      ...tabela,
      linhas,
      linhasOmitidas: tabela.linhasOmitidas + (tabela.linhas.length - linhas.length),
    });
    if (restantes === 0) break;
  }
  return saida;
}

/**
 * Serializa as tabelas em JSON com UMA linha por registro.
 *
 * `JSON.stringify(tabelas, null, 2)` põe cada CELULA na sua linha: na lista de
 * países da Wikipedia, 15 linhas de 6 colunas custaram 4.327 caracteres — mais
 * da metade era indentação, aspas e quebra de linha. Aqui o objeto continua
 * indentado (é o que o modelo lê bem), mas `colunas` e cada linha de dados
 * viram uma linha só. Mesma JSON válido, bem menos texto: menos byte na rede,
 * menos token de decode na IA e mais linha cabendo no mesmo `maxChars`.
 */
function jsonObjeto(tabela) {
  const partes = [];
  for (const [chave, valor] of Object.entries(tabela)) {
    const nome = JSON.stringify(chave);
    const primitivo = (v) => !v || typeof v !== "object";
    const ehMatriz = Array.isArray(valor) && valor.every((v) => Array.isArray(v) && v.every(primitivo));
    const ehLista = Array.isArray(valor) && valor.every(primitivo);
    if (ehMatriz) {
      // `linhas`: uma linha de JSON por linha da tabela. E assim que o teto de
      // `maxChars` passa a contar dados em vez de indentacao.
      const corpo = valor.map((linha) => `      ${JSON.stringify(linha)}`).join(",\n");
      partes.push(`    ${nome}: [${corpo ? `\n${corpo}\n    ` : ""}]`);
    } else if (ehLista) {
      partes.push(`    ${nome}: ${JSON.stringify(valor)}`);
    } else {
      partes.push(`    ${nome}: ${JSON.stringify(valor, null, 2).replace(/\n/g, "\n    ")}`);
    }
  }
  return `  {\n${partes.join(",\n")}\n  }`;
}

export function jsonTabelas(tabelas) {
  if (!tabelas.length) return "[]";
  return `[\n${tabelas.map(jsonObjeto).join(",\n")}\n]`;
}

/**
 * Corta o JSON por LINHAS inteiras quando ele passa do teto de caracteres.
 *
 * O corte tira as últimas linhas primeiro. A busca binária existe porque o
 * laço de uma linha por vez reserializava o JSON inteiro a cada descarte —
 * O(n²): numa página com 10 tabelas de 200 linhas, o corte levava 26 s. A
 * busca acha o mesmo ponto em ~log2(n) tentativas.
 */
function limitarPorCaracteres(tabelas, maxChars) {
  const totalLinhas = tabelas.reduce((soma, tabela) => soma + tabela.linhas.length, 0);
  let formatado = jsonTabelas(tabelas);
  if (formatado.length <= maxChars) return { tabelas, formatado, linhasCortadas: 0 };

  let baixo = 0;
  let alto = totalLinhas;
  while (baixo < alto) {
    const meio = Math.ceil((baixo + alto) / 2);
    if (jsonTabelas(comLinhas(tabelas, meio)).length <= maxChars) baixo = meio;
    else alto = meio - 1;
  }

  let recortadas = comLinhas(tabelas, baixo);
  formatado = jsonTabelas(recortadas);
  // O contador de linhas omitidas muda de tamanho no JSON (9 → 10); o ajuste
  // garante que o teto vale mesmo no degrau.
  while (formatado.length > maxChars && baixo > 0) {
    baixo--;
    recortadas = comLinhas(tabelas, baixo);
    formatado = jsonTabelas(recortadas);
  }
  return { tabelas: recortadas, formatado, linhasCortadas: totalLinhas - baixo };
}

/**
 * Ferramenta read_tables.
 */
export async function toolReadTables(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const maxChars = clampMaxChars(args.maxChars);
  const maxTabelas = inteiroOuPadrao(args.maxTabelas, 10, 1, 30);
  const maxLinhas = inteiroOuPadrao(args.maxLinhas, 50, 1, 200);

  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  ensureHtml(payload.contentType, payload.text, payload.finalUrl);
  const url = emLinha(payload.finalUrl, LIMITE_URL);

  const brutas = tabelasDaPagina(payload);
  if (brutas.length === 0) {
    return (
      `# Tabelas: ${url}\nURL: ${url}\n\n` +
      `Nenhuma tabela (<table>) encontrada na pagina.` +
      (payload.cortado ? `\nAVISO: o documento foi cortado no teto de download; pode haver tabela depois do corte.` : "")
    );
  }

  // A varredura percorre TODAS as tabelas, e não para na maxTabelas: só assim
  // o cabeçalho separa "tabela vazia" de "não exibida pelo limite" sem mentir.
  const normalizadas = [];
  let vazias = 0;
  for (const bruta of brutas) {
    if (!temCelulaPreenchida(bruta)) {
      vazias++;
      continue;
    }
    if (normalizadas.length >= maxTabelas) continue;
    const tabela = normalizarTabela(bruta, maxLinhas);
    if (tabela) normalizadas.push(tabela);
    else vazias++;
  }
  const validas = brutas.length - vazias;

  if (normalizadas.length === 0) {
    return (
      `# Tabelas: ${url}\nURL: ${url}\n\n` +
      `Nenhuma tabela com dados: ${brutas.length} <table> encontrada(s), todas sem celula preenchida.` +
      (payload.cortado ? `\nAVISO: o documento foi cortado no teto de download; pode haver tabela depois do corte.` : "")
    );
  }

  const completas = normalizadas.map((tabela, i) => {
    const saida = {
      indice: i + 1,
      colunas: tabela.colunas,
      linhas: tabela.linhas,
      linhasOmitidas: tabela.totalLinhas - tabela.linhas.length,
    };
    // O campo só aparece quando existe coluna de fora: resposta comum não
    // muda de forma.
    if (tabela.colunasOmitidas > 0) saida.colunasOmitidas = tabela.colunasOmitidas;
    return saida;
  });
  const omitidasPorLinhas = completas.reduce((soma, tabela) => soma + tabela.linhasOmitidas, 0);

  // O teto de caracteres corta por TABELA/linha inteira, nunca no meio do
  // JSON: um JSON quebrado é pior que um JSON menor.
  const recorte = limitarPorCaracteres(completas, maxChars);
  const linhasOmitidas = omitidasPorLinhas + recorte.linhasCortadas;
  // Só conta coluna de fora das tabelas que o leitor realmente recebe; tabela
  // derrubada pelo teto de caracteres já aparece na linha de "cortadas".
  const colunasOmitidas = recorte.tabelas.reduce(
    (soma, tabela) => soma + (tabela.colunasOmitidas || 0),
    0
  );

  const linhas = [
    `# Tabelas: ${url}`,
    `URL: ${url}`,
    `Tabelas: ${brutas.length} encontrada(s), exibindo ${recorte.tabelas.length}`,
  ];
  if (vazias > 0) {
    linhas.push(`Tabelas vazias: ${vazias} (sem nenhuma celula preenchida)`);
  }
  if (normalizadas.length < validas) {
    linhas.push(`Tabelas nao exibidas: ${validas - normalizadas.length} (limite de ${maxTabelas} por chamada)`);
  }
  if (colunasOmitidas > 0) {
    linhas.push(`Colunas omitidas: ${colunasOmitidas} (limite de ${MAX_COLUNAS} por tabela)`);
  }
  if (recorte.tabelas.length < normalizadas.length) {
    linhas.push(`Tabelas cortadas pelo limite de caracteres: ${normalizadas.length - recorte.tabelas.length}`);
  }
  if (linhasOmitidas > 0) {
    linhas.push(`Linhas omitidas: ${linhasOmitidas} (aumente maxLinhas ou maxChars para ver mais)`);
  }
  if (payload.cortado) {
    linhas.push(`AVISO: documento cortado no teto de download; tabelas depois do corte nao foram vistas.`);
  }
  linhas.push("", "```json", recorte.formatado, "```");
  return linhas.join("\n");
}
