/**
 * Leitura de PDF (read_pdf): extrai o TEXTO de um PDF público sem baixar
 * dependência nenhuma — só `node:zlib`.
 *
 * O que a ferramenta faz, sobre caminhos provados na web real (dev/_probe-pdf*.mjs):
 * - Baixa os bytes crus (o PDF é binário; decodificar como texto o corromperia).
 * - Acha os objetos `stream ... endstream` e infla os que usam FlateDecode.
 * - Reconhece os content streams (os que têm operadores `BT`/`Tj`/`TJ`) e os
 *   varre com um interpretador dos operadores de TEXTO, usando os operadores
 *   de posicionamento (`Td`, `TD`, `Tm`, `T*`) e o ajuste de kerning
 *   (número negativo grande dentro de `TJ`) para reconstruir espaços e quebras.
 * - Junta os pedaços com o MESMO cuidado do parser HTML: normaliza espaços,
 *   não deixa linha gigante e avisa quando truncou.
 *
 * O que ela NÃO faz (honestidade acima de tudo):
 * - Não lê PDF escaneado (imagem) — não há OCR.
 * - Não aplica o mapa ToUnicode nem o encoding das fontes: quando o PDF
 *   guarda o texto em código de glifo (subset/CID), a saída pode trazer
 *   caracteres trocados. PDF criptografado e escaneado são avisados com o
 *   motivo próprio; a saída de texto vazio declara a limitação.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL de um PDF público.
 *   Sai:   o texto extraído (com aviso de truncamento, se truncou) — ou o
 *          motivo exato quando não foi possível.
 *
 * QUEM USA
 *   Usado por: tools.mjs (read_pdf).
 *   Importa de: config, fetch.
 */

import { inflateSync, inflateRawSync, gunzipSync, constants as zlibConstants } from "node:zlib";
import { DEFAULT_MAX_CHARS, HARD_MAX_CHARS } from "./config.mjs";
import { fetchPdfCached, truncate, clampTimeoutMs, validateHttpUrl } from "./fetch.mjs";

// Assinatura de arquivo PDF, no começo do buffer.
const ASSINATURA = "%PDF-";

/**
 * Um buffer começa com a assinatura de um PDF? O Acrobat tolera BOM e espaço
 * em branco antes do cabeçalho (arquivo gerado por ferramenta desleixada), e
 * recusar aqui transformaria um PDF legível em "não reconhecido".
 */
export function parecePdf(buffer) {
  if (!buffer || buffer.length < 5) return false;
  let i = 0;
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) i = 3;
  while (i < buffer.length && i < 1024) {
    const b = buffer[i];
    if (b !== 0x20 && b !== 0x0a && b !== 0x0d && b !== 0x09) break;
    i++;
  }
  return buffer.subarray(i, i + 5).toString("latin1") === ASSINATURA;
}

/**
 * O cabeçalho de 2 bytes diz qual descompressão usar. Reconhecer isso antes de
 * tentar é a diferença entre 1,8 s e 0,08 s num PDF de 2 MB (medido em
 * dev/_diag-filtros-pdf.mjs): num arquivo real, 2.565 dos 2.712 streams NÃO
 * têm filtro nenhum, e a versão antiga tentava três descompressões em cada um,
 * gerando 7.695 exceções de zlib que custavam 95% do tempo do extrator.
 */

/** zlib: CMF/FLG válidos (método 8, janela até 32 KB e checksum de 16 bits). */
function ehZlib(buf) {
  return (
    buf.length > 1 &&
    (buf[0] & 0x0f) === 8 &&
    (buf[0] >> 4) <= 7 &&
    (((buf[0] << 8) | buf[1]) % 31) === 0
  );
}

/** gzip: número mágico 1f 8b. */
function ehGzip(buf) {
  return buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/** Teto de saída de UMA descompressão (bomba de deflate não passa daqui). */
const MAX_BYTES_INFLADOS = 64 * 1024 * 1024;
/** Teto de texto acumulado de todos os streams de um PDF. */
const MAX_TEXTO_PDF = 8 * 1024 * 1024;

/** Tenta inflar um trecho pelo filtro que o cabeçalho indica; null se não der. */
function inflar(buf) {
  if (!buf || buf.length < 2) return null;
  try {
    // Z_SYNC_FLUSH: muitos PDFs vêm com o stream cortado no fim (o trailer
    // não interessa para extrair texto) e o inflate estrito recusaria.
    //
    // `maxOutputLength` é a defesa contra bomba de descompressão: sem ele, um
    // stream de poucos KB podia inflar para gigabytes e derrubar o processo
    // por memória antes de qualquer teto de resposta entrar em ação.
    if (ehGzip(buf)) {
      const out = gunzipSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: MAX_BYTES_INFLADOS });
      return out && out.length ? out : null;
    }
    if (ehZlib(buf)) {
      const out = inflateSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: MAX_BYTES_INFLADOS });
      return out && out.length ? out : null;
    }
    // Sem cabeçalho reconhecido, pode ser deflate cru. Uma tentativa só.
    const cru = inflateRawSync(buf, { finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: MAX_BYTES_INFLADOS });
    return cru && cru.length ? cru : null;
  } catch {
    return null;
  }
}

/**
 * Fatia o DICIONÁRIO do objeto que contém o "stream" na posição dada.
 *
 * Uma janela fixa de 512 bytes pegava o RABO DO OBJETO ANTERIOR quando o
 * stream de antes era curto (imagem pequena cabe inteira na janela): o
 * `/Subtype /Image` de lá marcava o content stream seguinte como imagem e o
 * texto era descartado. Cortar a partir do último cabeçalho "N G obj" isola o
 * dicionário deste objeto. A janela de 4 KB comporta dicionário grande; se
 * nenhum cabeçalho couber nela, cai na janela curta de antes.
 */
function dicionarioDoStream(buffer, posStream) {
  const janela = buffer.subarray(Math.max(0, posStream - 4096), posStream).toString("latin1");
  const cabecalho = [...janela.matchAll(/\d+\s+\d+\s+obj\b/g)].pop();
  return cabecalho ? janela.slice(cabecalho.index + cabecalho[0].length) : janela.slice(-512);
}

/**
 * Coleta os pares "stream ... endstream" do arquivo cru.
 *
 * Devolve também o DICIONÁRIO do objeto, se ele declara `/FlateDecode` (evita
 * tentar descompressão em stream que não é comprimido: num PDF real a maioria
 * não é) e se é um `/ObjStm` (onde as páginas de PDF 1.5+ moram). Imagem e
 * xref ficam de fora: não têm texto.
 */
function streamsDoPdf(buffer) {
  const inicio = Buffer.from("stream");
  const fim = Buffer.from("endstream");
  const out = [];
  let i = 0;
  while (i < buffer.length) {
    const s = buffer.indexOf(inicio, i);
    if (s === -1) break;
    // "endstream" termina com "stream": depois de um stream cujo conteúdo
    // tinha a palavra "endstream" por acaso, o rabo do marcador órfão não
    // pode ser lido como começo de um stream novo (o dado virava lixo até o
    // próximo "endstream", engolindo objetos inteiros).
    if (s >= 3 && buffer.subarray(s - 3, s).toString("latin1") === "end") {
      i = s + inicio.length;
      continue;
    }
    const dict = dicionarioDoStream(buffer, s);
    // pula o CR/LF logo após "stream"
    let ini = s + inicio.length;
    if (buffer[ini] === 0x0d) ini++;
    if (buffer[ini] === 0x0a) ini++;

    let dado = null;
    let depois = -1;
    // /Length direto no dicionário dá o fim EXATO. Sem ele, um stream
    // comprimido que contenha os bytes "endstream" por acaso era cortado no
    // meio. O último /Length antes do "stream" é o deste objeto; a checagem
    // de "endstream" logo depois confirma que o número não é mentira.
    const tamanho = [...dict.matchAll(/\/Length\s+(\d+)(?!\s+\d+\s+R)/g)].pop();
    if (tamanho) {
      const fimDeclarado = ini + Number(tamanho[1]);
      if (fimDeclarado <= buffer.length) {
        let k = fimDeclarado;
        while (k < buffer.length && (buffer[k] === 0x0d || buffer[k] === 0x0a || buffer[k] === 0x20 || buffer[k] === 0x09)) k++;
        if (buffer.subarray(k, k + fim.length).toString("latin1") === "endstream") {
          dado = buffer.subarray(ini, fimDeclarado);
          depois = k + fim.length;
        }
      }
    }
    if (!dado) {
      const e = buffer.indexOf(fim, ini);
      if (e === -1) {
        // "stream" sem "endstream" correspondente: pode ser a palavra dentro
        // do binário de um stream anterior. Segue procurando em vez de
        // abandonar o arquivo inteiro (o próximo stream pode ser o bom).
        i = s + inicio.length;
        continue;
      }
      dado = buffer.subarray(ini, e);
      depois = e + fim.length;
    }
    // Imagem e tabela de referências cruzadas não têm texto: descomprimi-las
    // só gastaria CPU e memória (uma imagem comprimida pode inflar dezenas de
    // MB) para depois ser descartada.
    const binario = /\/Subtype\s*\/Image|\/Type\s*\/XRef|\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode|\/JBIG2Decode/.test(dict);
    if (dado.length && !binario) {
      out.push({ dado, declaraFlate: dict.includes("/FlateDecode"), ehObjStm: /\/Type\s*\/ObjStm/.test(dict) });
    }
    i = depois;
  }
  return out;
}

/**
 * Desescapa uma string literal de PDF: \( \) \\ \n \ddd.
 *
 * A barra invertida no FIM da linha é continuação (o PDF parte uma string
 * longa em duas linhas físicas) e não entra no texto. Escape desconhecido
 * perde a barra e mantém o caractere, como manda a especificação.
 */
function desescapar(s) {
  // Uma passada só: o que um escape PRODUZ não pode ser lido como escape por
  // uma regra seguinte (um octal que gera "\" comeria o caractere vizinho).
  return s.replace(/\\(?:([nrtbf])|([0-7]{1,3})|((?:\r\n|\r|\n))|(.))/gs, (_, letra, octal, quebra, outro) => {
    if (letra) return { n: "\n", r: "\r", t: "\t", b: "", f: "" }[letra] ?? "";
    // O octal de PDF é um BYTE: \777 = 511 não existe em Latin-1.
    if (octal) return String.fromCharCode(parseInt(octal, 8) & 0xff);
    if (quebra) return "";
    return outro;
  });
}

/**
 * Converte uma string hexadecimal `<...>` em texto. Com número ímpar de
 * dígitos, o último dígito é o NIBBLE BAIXO do último byte (`<ABC>` = AB 0C);
 * preencher à direita dava C0 e trocava o caractere.
 */
export function deHex(hexBruto) {
  const hex = hexBruto.replace(/\s+/g, "");
  let r = "";
  for (let k = 0; k < hex.length; k += 2) {
    const par = hex.slice(k, k + 2);
    r += String.fromCharCode(parseInt(par.length === 1 ? `0${par}` : par, 16));
  }
  return r;
}

/**
 * Um content stream tem operadores de texto; fonte, imagem e metadado não.
 * A checagem é por PALAVRA: procurar "BT" solto casava dentro de "ABORT" e de
 * binário qualquer, e um stream que não é texto virava transcrição.
 */
function ehContentStream(txt) {
  if (!/\bBT\b/.test(txt)) return false;
  // Tj/TJ são o caminho comum. Há PDFs que desenham texto só com os
  // operadores de aspas (' e "), que também consomem uma string — e ficavam
  // de fora. Fora de string, aspas só aparecem como operador (o tokenizador
  // consome as strings inteiras antes).
  return /\bTj\b|\bTJ\b|[\s)]['"]/.test(txt);
}

/**
 * Interpreta um content stream e devolve o texto com espaços e quebras.
 *
 * A máquina tem uma pilha de operandos e um interpretador dos operadores que
 * importam para TEXTO:
 *   Tf   — seleciona a fonte e o TAMANHO (escala dos saltos de espaço);
 *   Td/TD — move o cursor; salto vertical grande é nova linha, horizontal
 *           grande é espaço;
 *   Tm   — matriz de texto; a ordenada (`f`) que mudou é nova linha;
 *   T*   — nova linha;
 *   Tj / ' / " — desenha uma string;
 *   TJ   — desenha várias, com ajustes de kerning; número muito negativo é
 *          espaço entre palavras.
 */
/**
 * O padrão de UMA passada de tokenização de content stream.
 *
 * As alternativas, em ordem: comentário `%`, abertura de string literal `(`,
 * string hexadecimal `<...>`, número, nome `/Nome`, abertura/fechamento de
 * array e operador (Tj, TJ, Td...). Tudo que não casa é ruído e fica de fora.
 *
 * O "(" é capturado SOZINHO, sem casar a string inteira: a regex não conta
 * aninhamento e, em `(Ola (mundo)!)`, casaria só `(mundo)` — perdendo o texto
 * de fora. Quem lê a string até o fechamento de verdade é lerStringLiteral.
 */
const RE_TOKEN_CONTENT = /%[^\r\n]*|\(|<[0-9A-Fa-f\s]*>|[+-]?(?:\d+\.?\d*|\.\d+)|\/[^\s/<>[\]()]+|\[|\]|[A-Za-z'*"][A-Za-z0-9'*"]*/g;

/**
 * Ajuste de kerning que vale como espaço entre palavras.
 *
 * O número do TJ é em MILÉSIMOS de em: -1000 = um corpo inteiro. O limiar
 * antigo (fonte × 0,2) virava -2,4 num corpo 12 e tratava kerning normal
 * (-20, -50) como espaço — "Kerning" saía "Ker ning". Espaço de verdade fica
 * em torno de -250; -100 separa os dois sem inventar espaço.
 */
const LIMIAR_ESPACO_TJ = -100;

/** Diferença de ordenada (em Tm) acima deste fator do corpo é nova linha. */
const FATOR_LINHA_TM = 0.5;

/**
 * Salto horizontal no Td acima deste fator do corpo é espaço entre palavras:
 * muitos geradores posicionam cada palavra com Td. Meio corpo fica acima do
 * avanço de um caractere comum e abaixo do salto até a palavra seguinte; se o
 * limite fosse o mesmo do kerning, texto posicionado letra a letra ganharia
 * espaço entre as letras.
 */
const FATOR_ESPACO_TD = 0.5;

/**
 * Salto VERTICAL no Td acima deste fator do corpo é nova linha. O Td com
 * ty != 0 virava quebra sempre, e um ajuste de meio ponto (sobrescrito,
 * correção óptica) partia a palavra no meio.
 */
const FATOR_LINHA_TD = 0.5;

/**
 * Lê uma string literal `(...)` a partir do "(", respeitando escapes e
 * parênteses ANINHADOS (PDF permite `(a (b) c)`). Devolve o texto ainda
 * escapado e a posição logo depois do ")" que fecha de verdade.
 */
function lerStringLiteral(txt, inicio) {
  let profundidade = 0;
  let valor = "";
  for (let i = inicio; i < txt.length; i++) {
    const c = txt[i];
    if (c === "\\") {
      valor += c;
      if (i + 1 < txt.length) valor += txt[++i];
      continue;
    }
    if (c === "(") {
      profundidade++;
      if (profundidade > 1) valor += c;
      continue;
    }
    if (c === ")") {
      profundidade--;
      if (profundidade === 0) return { valor, fim: i + 1 };
      valor += c;
      continue;
    }
    valor += c;
  }
  return { valor, fim: txt.length };
}

/**
 * Lê o `content stream` de uma página e devolve o TEXTO, na ordem em que foi
 * desenhado.
 *
 * A máquina tem uma pilha de operandos e um interpretador dos operadores que
 * importam para TEXTO:
 *   Tf    — seleciona a fonte e o TAMANHO (escala dos saltos de espaço);
 *   Td/TD — move o cursor; `ty != 0` é nova linha;
 *   Tm    — matriz de texto; a ordenada (`f`) que mudou é nova linha;
 *   T*    — nova linha;
 *   Tj / ' / " — desenha uma string;
 *   TJ    — desenha várias, com ajustes de kerning; número muito negativo é
 *           espaço entre palavras.
 *
 * A pilha é zerada a cada operador: em PDF, o operador CONSOME os operandos.
 */
function textoDoContent(txt) {
  const out = [];
  let tamanhoFonte = 12;
  // Posição vertical ATUAL (Td é relativo; Tm é absoluto) e a de onde o
  // último texto foi DESENHADO. Comparar as duas é o que separa linhas mesmo
  // quando um bloco usa Td e o seguinte usa Tm — foi assim que "1
  // Introduction" saiu colado em "Recurrent" num PDF real do arXiv.
  let yAtual = 0;
  let ultimoYDesenhado = null;
  let entrelinha = null;
  let pilha = [];

  const espaco = () => {
    const ultimo = out[out.length - 1];
    if (ultimo && ultimo !== " " && ultimo !== "\n") out.push(" ");
  };
  const quebra = () => {
    if (out.length === 0) return;
    if (out[out.length - 1] !== "\n") out.push("\n");
  };
  /** O último valor da pilha, do fim para o começo. */
  const ultimoDe = (tipo) => {
    for (let i = pilha.length - 1; i >= 0; i--) if (typeof pilha[i] === tipo) return pilha[i];
    return undefined;
  };
  /** Todos os números da pilha, na ordem em que apareceram. */
  const numeros = () => pilha.filter((v) => typeof v === "number");

  function interpretar(operador) {
    switch (operador) {
      case "Tf": {
        const n = ultimoDe("number");
        if (typeof n === "number" && n > 0) tamanhoFonte = n;
        return;
      }
      case "BT":
        // A matriz de texto volta à identidade: o próximo Td/Tm parte de 0.
        yAtual = 0;
        entrelinha = null;
        return;
      case "TL": {
        const n = ultimoDe("number");
        if (typeof n === "number") entrelinha = n;
        return;
      }
      case "Td":
      case "TD": {
        const nums = numeros();
        const ty = nums[nums.length - 1] ?? 0;
        const tx = nums[nums.length - 2] ?? 0;
        yAtual += ty;
        // Só o TD define a entrelinha (TL); o Td apenas move.
        if (operador === "TD" && ty !== 0) entrelinha = -ty;
        if (ultimoYDesenhado !== null && Math.abs(yAtual - ultimoYDesenhado) > tamanhoFonte * FATOR_LINHA_TD) {
          quebra();
        } else if (Math.abs(tx) > tamanhoFonte * FATOR_ESPACO_TD) {
          espaco();
        }
        return;
      }
      case "Tm": {
        const numerosDaMatriz = numeros();
        const novaY = numerosDaMatriz[numerosDaMatriz.length - 1];
        if (typeof novaY !== "number") return;
        yAtual = novaY;
        // Só a ordenada decide: PDFs CJK posicionam caractere a caractere com
        // Tm, e abrir espaço a cada salto horizontal estragaria o texto.
        if (ultimoYDesenhado !== null && Math.abs(novaY - ultimoYDesenhado) > tamanhoFonte * FATOR_LINHA_TM) {
          quebra();
        }
        return;
      }
      case "T*":
        quebra();
        yAtual -= entrelinha === null ? tamanhoFonte * 1.2 : entrelinha;
        ultimoYDesenhado = yAtual;
        return;
      case "Tj": {
        const str = ultimoDe("string");
        if (str) out.push(str);
        ultimoYDesenhado = yAtual;
        return;
      }
      case "'":
      case '"': {
        quebra();
        yAtual -= entrelinha === null ? tamanhoFonte * 1.2 : entrelinha;
        const str = ultimoDe("string");
        if (str) out.push(str);
        ultimoYDesenhado = yAtual;
        return;
      }
      case "TJ": {
        let desenhou = false;
        for (const v of pilha) {
          if (typeof v === "string") {
            out.push(v);
            desenhou = true;
          } else if (typeof v === "number" && v < LIMIAR_ESPACO_TJ) espaco();
        }
        if (desenhou) ultimoYDesenhado = yAtual;
        return;
      }
      default:
        // Operador de desenho/vetor (re, m, l, f, Do...): não tem texto.
        return;
    }
  }

  let tok;
  RE_TOKEN_CONTENT.lastIndex = 0;
  while ((tok = RE_TOKEN_CONTENT.exec(txt)) !== null) {
    const t = tok[0];
    const c0 = t[0];

    // --- comentário (% até o fim da linha): não é texto nem operador ---
    if (c0 === "%") continue;

    // --- operandos: empilham e seguem ---
    if (c0 === "(") {
      // O "(" veio sozinho da tokenização; quem lê a string (com parênteses
      // aninhados e escapes) é lerStringLiteral, e o laço volta de onde ele
      // parou.
      const literal = lerStringLiteral(txt, tok.index);
      pilha.push(desescapar(literal.valor));
      RE_TOKEN_CONTENT.lastIndex = literal.fim;
      continue;
    }
    if (c0 === "<") {
      pilha.push(deHex(t.slice(1, -1)));
      continue;
    }
    if (c0 === "/") {
      pilha.push(t);
      continue;
    }
    if (/^[+-]?\d|^\.\d/.test(t)) {
      pilha.push(parseFloat(t));
      continue;
    }
    // --- delimitadores de array do TJ: os itens soltos já bastam ---
    if (t === "[" || t === "]") continue;

    // --- operador: consome a pilha ---
    interpretar(t);
    pilha = [];
  }
  return out.join("");
}

/**
 * Normaliza o texto extraído: junta linhas quebradas no meio de palavra,
 * colapsa espaços repetidos e limita linhas em branco seguidas.
 */
function normalizar(texto) {
  return texto
    .replace(/\r\n?/g, "\n")
    // Bytes de controle vindos de stream binário falso-positivo (fonte CID,
    // imagem) não são texto: viram espaço em vez de sujar a saída.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+|\s+$/g, "");
}

/**
 * Extrai o texto de um PDF a partir dos bytes crus.
 *
 * Devolve `{ text, paginas, contentStreams, temTexto }`. `temTexto` falso
 * significa que nenhum content stream com texto foi encontrado — típico de
 * PDF escaneado (só imagem) — e quem chamou deve declarar isso.
 */
export function extrairTextoPdf(buffer) {
  if (!parecePdf(buffer)) {
    return { text: "", paginas: 0, contentStreams: 0, temTexto: false, naoEhPdf: true };
  }

  const streams = streamsDoPdf(buffer);
  let contentStreams = 0;
  let texto = "";
  // A árvore de páginas é a fonte oficial do total: enxerga páginas dentro de
  // object stream (PDF 1.5+) e não conta objetos de página duplicados que
  // sobraram de uma atualização incremental (um PDF de 15 páginas saía como
  // 30). Sem árvore legível, a contagem por objetos é o plano B.
  let paginasNaArvore = contarPaginasPelaArvore(buffer.toString("latin1"));
  let paginasEmObjStm = 0;
  for (const { dado, declaraFlate, ehObjStm } of streams) {
    // Teto de texto: um PDF pode ter milhares de streams de texto; sem este
    // corte o acumulador cresce sem limite antes de a resposta ser truncada.
    if (texto.length >= MAX_TEXTO_PDF) break;
    // A decisão que economiza 95% do tempo (medido em dev/_diag-filtros-pdf.mjs:
    // 1.802 ms -> 81 ms de descompressão num PDF de 2 MB): num PDF real, a
    // maioria dos streams NÃO é comprimida, e a versão antiga tentava três
    // descompressões em cada um, colecionando exceções de zlib.
    //
    // A ordem importa e custou uma regressão para ser achada (dev/_diag-streams-texto.mjs):
    // o cabeçalho manda. Ele é uma checagem de 2 bytes e reconhece o stream
    // comprimido mesmo quando o dicionário está longe demais para ser lido.
    // O `/FlateDecode` do dicionário é só o reforço, para o stream que vem
    // comprimido com cabeçalho atípico.
    const cabe = ehZlib(dado) || ehGzip(dado);
    const usavel = cabe || declaraFlate ? inflar(dado) || dado : dado;
    // Teto por stream: um único stream inflado de 64 MB (bomba de deflate)
    // não pode virar uma string maior que o teto TOTAL do texto.
    const txt = usavel.toString("latin1", 0, Math.min(usavel.length, MAX_TEXTO_PDF));
    if (cabe && ehObjStm) {
      paginasEmObjStm += contarPaginasEmTexto(txt);
      paginasNaArvore = Math.max(paginasNaArvore, contarPaginasPelaArvore(txt));
    }
    if (!ehContentStream(txt)) continue;
    contentStreams++;
    const pedaco = textoDoContent(txt);
    // Cada content stream costuma ser uma PÁGINA: sem a quebra na emenda, o
    // fim de uma e o começo da outra saíam colados ("...fimComeco...").
    if (pedaco) texto += (texto && !texto.endsWith("\n") ? "\n" : "") + pedaco;
  }

  const limpo = normalizar(texto).slice(0, MAX_TEXTO_PDF);
  const paginas = paginasNaArvore > 0 ? paginasNaArvore : contarPaginas(buffer) + paginasEmObjStm;

  return {
    text: limpo,
    paginas,
    contentStreams,
    temTexto: limpo.length > 0,
    naoEhPdf: false,
    // PDF criptografado não tem os streams legíveis: sem esta marca, a saída
    // diria "escaneado ou fonte sem ToUnicode" e mandaria o usuário procurar
    // OCR quando o problema é senha.
    criptografado: buffer.includes("/Encrypt"),
  };
}

/** Conta objetos de página (`/Type /Page`, sem contar `/Pages`) na passada linear. */
function contarPaginas(buffer) {
  const alvo = Buffer.from("/Type");
  let i = 0;
  let n = 0;
  while ((i = buffer.indexOf(alvo, i)) !== -1) {
    let j = i + alvo.length;
    while (j < buffer.length && (buffer[j] === 0x20 || buffer[j] === 0x0a || buffer[j] === 0x0d || buffer[j] === 0x09)) {
      j++;
    }
    if (buffer[j] === 0x2f && buffer.slice(j + 1, j + 5).toString("latin1") === "Page") {
      const proximo = buffer[j + 5];
      // "Pages", "PageLabels" etc. começam com /Page mas não são uma página.
      const letraOuNumero =
        proximo !== undefined &&
        ((proximo >= 0x30 && proximo <= 0x39) ||
          (proximo >= 0x41 && proximo <= 0x5a) ||
          (proximo >= 0x61 && proximo <= 0x7a));
      if (!letraOuNumero) n++;
    }
    i = j + 1;
  }
  return n;
}

/**
 * Total de páginas pela ÁRVORE de páginas (`/Type /Pages` + `/Count`).
 *
 * O `/Count` da raiz é o número oficial de páginas e resolve dois casos que a
 * contagem de objetos erra: página dentro de object stream (PDF 1.5+) e
 * objeto de página duplicado (sobra de atualização incremental). Entre os
 * nós, vale o MAIOR Count: o da raiz é o total, os dos filhos são subtotais.
 * A janela inclui a lista /Kids, que pode ser longa num documento grande.
 */
function contarPaginasPelaArvore(texto) {
  let maior = 0;
  let i = 0;
  while ((i = texto.indexOf("/Type", i)) !== -1) {
    let j = i + 5;
    while (j < texto.length && (texto[j] === " " || texto[j] === "\n" || texto[j] === "\r" || texto[j] === "\t")) {
      j++;
    }
    if (texto[j] === "/" && texto.slice(j + 1, j + 6) === "Pages") {
      const proximo = texto[j + 6];
      if (!proximo || !/[0-9A-Za-z]/.test(proximo)) {
        const achado = /\/Count\s+(\d+)/.exec(texto.slice(j, j + 20000));
        if (achado) maior = Math.max(maior, Number(achado[1]));
      }
    }
    i = j + 1;
  }
  return maior;
}

/** A mesma contagem de páginas, sobre o TEXTO inflado de um object stream. */
function contarPaginasEmTexto(texto) {
  let i = 0;
  let n = 0;
  while ((i = texto.indexOf("/Type", i)) !== -1) {
    let j = i + 5;
    while (j < texto.length && (texto[j] === " " || texto[j] === "\n" || texto[j] === "\r" || texto[j] === "\t")) {
      j++;
    }
    if (texto[j] === "/" && texto.slice(j + 1, j + 5) === "Page") {
      const proximo = texto[j + 5];
      if (!proximo || !/[0-9A-Za-z]/.test(proximo)) n++;
    }
    i = j + 1;
  }
  return n;
}

/**
 * Nome do arquivo para o título: só o caminho, decodificado. O `.split("/")`
 * antigo trazia a query junto ("edital.pdf?x=1") e deixava "%20" na vista.
 */
function nomeDoArquivo(url) {
  let nome = "";
  try {
    nome = new URL(url).pathname.split("/").pop() || "";
  } catch {
    return url;
  }
  try {
    nome = decodeURIComponent(nome);
  } catch {
    // "%" solto no nome: fica como veio.
  }
  return nome || url;
}

/** Monta a saída em markdown do read_pdf. */
export function formatarSaidaPdf({ finalUrl, texto, paginas, truncado, total, exibidos }) {
  const linhas = [];
  linhas.push(`# PDF: ${nomeDoArquivo(finalUrl)}`);
  linhas.push(`URL: ${finalUrl}`);
  if (paginas) linhas.push(`Paginas: ${paginas}`);
  linhas.push(`Conteudo: ${total} caracteres` + (truncado ? ` (exibidos ${exibidos})` : ""));
  linhas.push("");
  linhas.push(texto);
  return linhas.join("\n");
}

/** Limita o maxChars ao intervalo válido. */
export function clampMaxCharsPdf(valor) {
  const n = Number(valor);
  if (!Number.isFinite(n)) return DEFAULT_MAX_CHARS;
  return Math.max(200, Math.min(HARD_MAX_CHARS, Math.floor(n)));
}

/**
 * Ferramenta read_pdf: baixa o PDF pelo transporte do projeto (SSRF, robots,
 * cache, junção em voo), extrai o texto e devolve em markdown.
 *
 * A extração roda DENTRO do caminho cacheado (`extrair`): o cache guarda o
 * texto pronto, então reler a mesma URL não reparseia o PDF.
 */
export async function toolReadPdf(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const maxChars = clampMaxCharsPdf(args.maxChars);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);

  const payload = await fetchPdfCached(parsed.href, {
    timeoutMs,
    extrair: (p) => {
      // O texto sai em `text` (campo que o resto do transporte conhece) e o
      // resto vai em `extraido` SEM uma segunda cópia dele: guardar o mesmo
      // texto nos dois campos dobrava a memória da entrada em cache.
      const { text, ...info } = extrairTextoPdf(p.buffer);
      return { text, extraido: info };
    },
  });

  const info = payload.extraido || {};
  const texto = payload.text || "";

  if (info.naoEhPdf) {
    return (
      `# PDF: nao reconhecido\nURL: ${payload.finalUrl}\n\n` +
      `O conteudo desta URL nao comeca com a assinatura de PDF (%PDF-). ` +
      `Se for uma pagina HTML, use read_page.\n`
    );
  }
  if (!info.temTexto) {
    if (info.criptografado) {
      return (
        `# PDF: ${nomeDoArquivo(payload.finalUrl)}\nURL: ${payload.finalUrl}\n` +
        (info.paginas ? `Paginas: ${info.paginas}\n` : "") +
        `Conteudo: 0 caracteres\n\n` +
        `Este PDF esta protegido por senha (traz /Encrypt): o texto nao pode ser lido ` +
        `sem a chave. Nao ha como abrir PDF criptografado nesta ferramenta.\n`
      );
    }
    return (
      `# PDF: ${nomeDoArquivo(payload.finalUrl)}\nURL: ${payload.finalUrl}\n` +
      (info.paginas ? `Paginas: ${info.paginas}\n` : "") +
      `Conteudo: 0 caracteres\n\n` +
      `Nenhum texto extraivel encontrado. Isso costuma significar PDF ESCANEADO ` +
      `(so imagem, sem camada de texto) ou PDF que usa fonte com codificacao ` +
      `propria sem mapa ToUnicode. Nao ha OCR nesta ferramenta.\n`
    );
  }

  const { text, truncated, shown } = truncate(texto, maxChars);
  return formatarSaidaPdf({
    finalUrl: payload.finalUrl,
    texto: text,
    paginas: info.paginas,
    truncado: truncated,
    total: texto.length,
    exibidos: shown,
  });
}
