// Infraestrutura dos testes: sobe um servidor de fixture (paginas locais) e o
// servidor MCP de verdade, em modo HTTP, numa porta livre.
//
// Nada aqui e um caso de teste — por isso este arquivo mora em `tests/` (e nao
// em `test/`), para o `node --test` nao tentar executa-lo como teste.
import { spawn } from "node:child_process";
import http from "node:http";
import zlib from "node:zlib";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

// TEST_SERVER_PATH permite apontar a suite para outra copia do servidor
// (usado para conferir que os testes realmente falham contra a versao antiga).
export const SERVER_PATH = process.env.TEST_SERVER_PATH || join(__dirname, "..", "server.js");
export const TOKEN = "token-de-teste";

// Monta um PDF minimo, porem VALIDO, com um content stream comprimido em
// FlateDecode: operadores de texto de verdade (BT/ET, Tf, TD, Tj, TJ) para o
// extrator do projeto ter o que ler. Usa zlib (ja importado) para comprimir.
export function construirPdfFixture() {
  // Duas linhas por Tj; um TJ com ajuste negativo grande (espaco entre
  // palavras); um Td com ty != 0 (nova linha).
  // Um paragrafo de enchimento alem das linhas fixas, para o teste de
  // truncamento ter o que cortar (o minimo de maxChars e 200).
  let enchimento = "";
  for (let i = 1; i <= 6; i++) {
    enchimento += `0 -18 Td\n(Linha de enchimento numero ${i} com bastante texto para passar da marca de duzentos caracteres.) Tj\n`;
  }
  const conteudo =
    "BT\n/F1 12 Tf\n72 720 Td\n" +
    "(Relatorio de teste do leitor de PDF) Tj\n" +
    "0 -18 Td\n" +
    "[(Texto) -300 (com) -300 (espacos) -300 (reconstruidos)] TJ\n" +
    "0 -18 Td\n" +
    "(Segunda linha do documento.) Tj\n" +
    enchimento +
    "ET\n";
  const comprimido = zlib.deflateSync(Buffer.from(conteudo, "latin1"));

  const objetos = [];
  objetos.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objetos.push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
  objetos.push(
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n"
  );
  const cabecalhoStream = `4 0 obj\n<< /Length ${comprimido.length} /Filter /FlateDecode >>\nstream\n`;
  const rodapeStream = "\nendstream\nendobj\n";
  objetos.push(cabecalhoStream + comprimido.toString("latin1") + rodapeStream);
  objetos.push("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  let corpo = "%PDF-1.4\n";
  const offsets = [];
  for (const obj of objetos) {
    offsets.push(corpo.length);
    corpo += obj;
  }
  const inicioXref = corpo.length;
  corpo += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    corpo += String(off).padStart(10, "0") + " 00000 n \n";
  }
  corpo += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${inicioXref}\n%%EOF\n`;
  return Buffer.from(corpo, "latin1");
}

// Monta um PDF minimo com content stream SEM compressao. O `/Length` direto
// delimita os bytes exatos, sem depender de "endstream" dentro do conteudo.
//
// `prefixo` entra ANTES do %PDF- (BOM/espaço em branco, que o Acrobat tolera);
// `criptografado` acrescenta /Encrypt ao trailer; `objstm` acrescenta um
// object stream comprimido (PDF 1.5+) com mais uma pagina dentro, que so um
// leitor que descomprime consegue contar; `extras` sao content streams a mais
// (outra pagina), na ordem em que aparecem no arquivo.
export function construirPdfComConteudo(
  conteudo,
  { prefixo = "", criptografado = false, objstm = "", extras = [], imagemAntes = false } = {}
) {
  const dados = Buffer.from(conteudo, "latin1");
  const objetos = [];
  objetos.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objetos.push("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

  // Com `imagemAntes`, um objeto de imagem CURTO vem logo antes do content
  // stream: o dicionario /Subtype /Image dele cabe na janela de leitura do
  // stream seguinte e nao pode contaminar a classificacao.
  let numConteudo = 4;
  if (imagemAntes) numConteudo = 5;
  objetos.push(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${numConteudo} 0 R /Resources << /Font << /F1 ${numConteudo + 1} 0 R >> >> >>\nendobj\n`
  );
  if (imagemAntes) {
    objetos.push(
      "4 0 obj\n<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 3 >>\nstream\nabc\nendstream\nendobj\n"
    );
  }
  objetos.push(
    `${numConteudo} 0 obj\n<< /Length ${dados.length} >>\nstream\n` +
      dados.toString("latin1") +
      "\nendstream\nendobj\n"
  );
  objetos.push(`${numConteudo + 1} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);

  for (const extra of extras) {
    const bytes = Buffer.from(extra, "latin1");
    const num = objetos.length + 1;
    objetos.push(
      `${num} 0 obj\n<< /Length ${bytes.length} >>\nstream\n` +
        bytes.toString("latin1") +
        "\nendstream\nendobj\n"
    );
  }

  if (objstm) {
    const comprimido = zlib.deflateSync(Buffer.from(objstm, "latin1"));
    const num = objetos.length + 1;
    objetos.push(
      `${num} 0 obj\n<< /Type /ObjStm /N 1 /First 8 /Filter /FlateDecode /Length ${comprimido.length} >>\nstream\n` +
        comprimido.toString("latin1") +
        "\nendstream\nendobj\n"
    );
  }

  let trailerExtra = "";
  if (criptografado) {
    const num = objetos.length + 1;
    objetos.push(`${num} 0 obj\n<< /Filter /Standard /V 1 /R 2 >>\nendobj\n`);
    trailerExtra = ` /Encrypt ${num} 0 R`;
  }

  let corpo = prefixo + "%PDF-1.4\n";
  const offsets = [];
  for (const obj of objetos) {
    offsets.push(Buffer.byteLength(corpo, "latin1"));
    corpo += obj;
  }
  const inicioXref = Buffer.byteLength(corpo, "latin1");
  corpo += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    corpo += String(off).padStart(10, "0") + " 00000 n \n";
  }
  corpo += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R${trailerExtra} >>\nstartxref\n${inicioXref}\n%%EOF\n`;
  return Buffer.from(corpo, "latin1");
}

// Monta um ZIP minimo para os fixtures de DOCX/PPTX/EPUB.
//
// Metodo "armazenado" (sem compressao) e CRC zerado: o leitor do servidor
// aceita metodo 0 e nao confere CRC. O teste quer provar a extracao do TEXTO,
// nao o descompactador — e nao vale carregar uma dependencia so para o fixture.
export function construirZip(entradas) {
  const partesLocais = [];
  const partesCentrais = [];
  let deslocamento = 0;

  for (const [nome, conteudo] of Object.entries(entradas)) {
    const nomeBuf = Buffer.from(nome, "utf8");
    const dados = Buffer.isBuffer(conteudo) ? conteudo : Buffer.from(conteudo, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(dados.length, 18);
    local.writeUInt32LE(dados.length, 22);
    local.writeUInt16LE(nomeBuf.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(dados.length, 20);
    central.writeUInt32LE(dados.length, 24);
    central.writeUInt16LE(nomeBuf.length, 28);
    central.writeUInt32LE(deslocamento, 42);

    partesLocais.push(local, nomeBuf, dados);
    partesCentrais.push(central, nomeBuf);
    deslocamento += local.length + nomeBuf.length + dados.length;
  }

  const tamanhoCentral = partesCentrais.reduce((soma, parte) => soma + parte.length, 0);
  const total = Object.keys(entradas).length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(total, 8);
  eocd.writeUInt16LE(total, 10);
  eocd.writeUInt32LE(tamanhoCentral, 12);
  eocd.writeUInt32LE(deslocamento, 16);

  return Buffer.concat([...partesLocais, ...partesCentrais, eocd]);
}

export function construirDocxFixture() {
  const documento =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    "<w:p><w:r><w:t>Relatorio de teste</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>Primeiro paragrafo do documento.</w:t></w:r></w:p>" +
    "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Celula A</w:t></w:r></w:p></w:tc>" +
    "<w:tc><w:p><w:r><w:t>Celula B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>" +
    "</w:body></w:document>";
  const props =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">' +
    "<dc:title>Contrato de teste</dc:title>" +
    "<dc:creator>Equipe Fixture</dc:creator>" +
    "<dcterms:modified>2026-10-20T10:00:00Z</dcterms:modified>" +
    "</cp:coreProperties>";
  return construirZip({ "word/document.xml": documento, "docProps/core.xml": props });
}

export function construirPptxFixture() {
  const slide = (texto) =>
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    "<p:cSld><p:spTree><p:sp><p:txBody>" +
    `<a:p><a:r><a:t>${texto}</a:t></a:r></a:p>` +
    "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>";
  // De proposito, a ORDEM da apresentacao aponta rId1 -> slide2 e
  // rId2 -> slide1: so a leitura das relacoes devolve "Slide 1" = slide dois.
  const apresentacao =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst>' +
    "</p:presentation>";
  const relacoes =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
    "</Relationships>";
  return construirZip({
    "ppt/presentation.xml": apresentacao,
    "ppt/_rels/presentation.xml.rels": relacoes,
    "ppt/slides/slide1.xml": slide("Conteudo do slide um"),
    "ppt/slides/slide2.xml": slide("Conteudo do slide dois"),
  });
}

export function construirEpubFixture() {
  const container =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    "</container>";
  const opf =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    "<dc:title>Livro de teste</dc:title><dc:creator>Autora Fixture</dc:creator>" +
    "<dc:date>2026-10-01</dc:date></metadata>" +
    '<manifest><item id="c1" href="cap1.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="c2" href="cap2.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    '<spine><itemref idref="c2"/><itemref idref="c1"/></spine></package>';
  const capitulo = (titulo, texto) =>
    `<!DOCTYPE html><html><head><title>${titulo}</title></head><body>` +
    `<h1>${titulo}</h1><p>${texto}</p><p><a href="cap1.xhtml">Link interno</a></p></body></html>`;
  return construirZip({
    "META-INF/container.xml": container,
    "OEBPS/content.opf": opf,
    "OEBPS/cap1.xhtml": capitulo("Capitulo um", "Texto do primeiro capitulo."),
    "OEBPS/cap2.xhtml": capitulo("Capitulo dois", "Texto do segundo capitulo."),
  });
}

// EPUB com 150 capitulos: passa do teto de 100 do leitor. Serve para provar
// que a resposta diz quantos ficaram de fora em vez de fingir que o livro
// tem 100.
export function construirEpubGrandeFixture() {
  const container =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    "</container>";
  const itens = [];
  const refs = [];
  const capitulos = {};
  for (let i = 1; i <= 150; i++) {
    itens.push(`<item id="c${i}" href="cap${i}.xhtml" media-type="application/xhtml+xml"/>`);
    refs.push(`<itemref idref="c${i}"/>`);
    capitulos[`OEBPS/cap${i}.xhtml`] =
      `<html><body><p>Capitulo ${i} do livro grande, com texto para a leitura.</p></body></html>`;
  }
  const opf =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Livro grande</dc:title></metadata>' +
    `<manifest>${itens.join("")}</manifest><spine>${refs.join("")}</spine></package>`;
  return construirZip({
    "META-INF/container.xml": container,
    "OEBPS/content.opf": opf,
    ...capitulos,
  });
}

// EPUB com capitulo de capa que so tem imagem sem descricao: a capa nao pode
// virar "!(url)" no texto nem entrar na contagem de capitulos lidos.
export function construirEpubComCapaFixture() {
  const container =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    "</container>";
  const opf =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Livro com capa</dc:title></metadata>' +
    '<manifest><item id="capa" href="capa.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="c1" href="cap1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    '<spine><itemref idref="capa"/><itemref idref="c1"/></spine></package>';
  return construirZip({
    "META-INF/container.xml": container,
    "OEBPS/content.opf": opf,
    "OEBPS/capa.xhtml": '<html><body><div><img src="capa.jpg" alt=""/></div><hr/></body></html>',
    "OEBPS/cap1.xhtml": "<html><body><p>Texto do capitulo unico.</p></body></html>",
  });
}

// DOCX com um titulo de 9000 caracteres no core.xml: metadado do arquivo nao
// pode virar cabecalho de 9000 caracteres fora do maxChars.
export function construirDocxTituloLongoFixture() {
  const documento =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    "<w:p><w:r><w:t>Texto curto do corpo.</w:t></w:r></w:p>" +
    "</w:body></w:document>";
  const props =
    '<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    `<dc:title>${"A".repeat(9000)}</dc:title>` +
    "</cp:coreProperties>";
  return construirZip({ "word/document.xml": documento, "docProps/core.xml": props });
}

// Porta livre: abre em 0, le a porta atribuida e fecha.
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const PAD =
  "Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore. ".repeat(6);

// Fixture do parser: um caso por problema que ja corrompeu o conteudo.
export const FIXTURE_HTML = `<!DOCTYPE html><html><head><title>Fixture Parser</title></head><body>
<h1>Titulo</h1>
<p>CASO 1 (menor-que no texto): Compare 3 < 5 e 5 > 3 neste paragrafo.</p>
<p>CASO 3 (entidades): &ccedil;&atilde;o &eacute; &Aacute;gua &Oslash; &amp; fim. Numericas: &#231; &#xE7;. Desconhecida: &naoexiste; Fora de range: &#99999999;</p>
<p>CASO 4 (codigo Python):</p>
<pre><code>def soma(a, b):
    if a > 0:
        return a + b
    return 0
</code></pre>
<p>CASO 5 (codigo YAML):</p>
<pre><code>servico:
  nome: api
  portas:
    - 80
    - 443
</code></pre>
<p>CASO 6 (tabela com cabecalho th):</p>
<table><thead><tr><th>Nome</th><th>Valor</th></tr></thead><tbody><tr><td>A</td><td>1</td></tr><tr><td>B|pipe</td><td>2</td></tr></tbody></table>
<p>CASO 7 (tabela sem cabecalho):</p>
<table><tbody><tr><td>sem</td><td>cabecalho</td></tr><tr><td>x</td><td>y</td></tr></tbody></table>
<p>CASO 8 (tabela com br e colspan):</p>
<table><tr><th colspan="2">Titulo</th></tr><tr><td>linha<br>quebrada</td><td>ok</td></tr></table>
<p>CASO 9 (menor-que no fim do documento):</p>
<
<p>${PAD}</p>
</body></html>`;

// Servidor de fixture. Rotas:
//   /pagina                     -> FIXTURE_HTML
//   /page/<id>?kb=N             -> pagina de ~N KB, com contador de requisicoes
//   /crawl/start                -> links para paginas que leem e que falham
//   /chain/N                    -> N redirects relativos e depois /pagina
//   /redirect-to-private        -> 302 para http://127.0.0.1:<porta>/pagina
//   /redirect-to-file           -> 302 para file:///etc/passwd
//   /robots.txt                 -> regras de robots do modo "regras" (padrao)
//                                   ou HTTP 500 no modo "erro500"
//   /privado/<qualquer>         -> MARCADO-PRIVADO   (Disallow: /privado)
//   /privado/publico            -> MARCADO-PUBLICO   (Allow mais longa vence)
//   /coisa/curinga              -> MARCADO-CURINGA   (Disallow: /*/curinga)
//   /termo                      -> MARCADO-TERMO     (Disallow: /termo$)
//   /termo-extra                -> MARCADO-TERMO-EXTRA (nao casa com /termo$)
//   /livre                      -> MARCADO-LIVRE     (controle permitido)
//   /video/com-track            -> pagina com <video> + <track> -> /video/legenda.vtt
//   /video/legenda.vtt          -> legenda WebVTT de verdade (3 falas)
//   /video/legenda-bloqueada    -> pagina cujo <track> aponta para /privado/* (robots)
//   /video/sem-video            -> pagina HTML comum, sem sinal nenhum de video
export async function startFixture({ robots = "regras" } = {}) {
  // Contador de requisicoes por id: deixa visivel de FORA se a resposta veio do
  // cache (mesmo contador) ou foi baixada de novo (contador maior).
  const hits = new Map();
  // Contador por caminho (usado pelos testes de retry: 403 definitivo tem de
  // bater no servidor UMA vez so).
  const contagem = new Map();
  // Candidatos "/api/..." que o servidor realmente buscou (ordem de chegada).
  const probes = [];
  // Estatisticas dos fluxos escritos aos poucos (so o /cedo usa): prova, do
  // lado do SERVIDOR, quanto do corpo foi realmente enviado antes do cliente
  // desconectar.
  const fluxo = new Map();

  const server = http.createServer((req, res) => {
    const path = String(req.url || "/");

    // /etag?tag=X -> pagina que emite ETag e honra If-None-Match: bate no
    // contador de hits para dar para provar se houve download ou 304. Serve
    // para testar a revalidacao condicional do fetch.
    if (path.startsWith("/etag")) {
      const u = new URL(path, "http://local");
      const tag = u.searchParams.get("tag") || '"v1"';
      const id = `etag:${tag}`;
      const n = (hits.get(id) || 0) + 1;
      hits.set(id, n);
      if (req.headers["if-none-match"] === tag) {
        res.writeHead(304, { etag: tag });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: tag });
      res.end(
        "<!DOCTYPE html><html><head><title>Etag</title></head><body>" +
          `<h1>Etag ${tag}</h1><p>${"x".repeat(600)}</p></body></html>`
      );
      return;
    }

    // /page/<id>?kb=N[&ms=M] -> pagina de ~N KB com o contador de requisicoes no
    // texto. `ms` atrasa a resposta (usado pelos testes de junção em voo para
    // garantir que os pedidos chegam ENQUANTO a busca esta em andamento).
    if (path.startsWith("/page/")) {
      const url = new URL(path, "http://local");
      const id = url.pathname.slice("/page/".length);
      const kb = Number(url.searchParams.get("kb")) || 1;
      const ms = Number(url.searchParams.get("ms")) || 0;
      const n = (hits.get(id) || 0) + 1;
      hits.set(id, n);
      const recheio = "x".repeat(Math.max(0, kb * 1024 - 400));
      const responder = () => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!DOCTYPE html><html><head><title>Pagina ${id}</title></head><body>` +
            `<h1>Pagina ${id}</h1><p>REQ-${id}-${n}</p><p>${recheio}</p></body></html>`
        );
      };
      if (ms > 0) setTimeout(responder, ms);
      else responder();
      return;
    }

    // /retry-after?segundos=N -> devolve 429 com Retry-After na PRIMEIRA
    // requisicao e a pagina normal depois, para dar para medir a espera.
    if (path.startsWith("/retry-after")) {
      const u = new URL(path, "http://local");
      const segundos = u.searchParams.get("segundos") || "2";
      const chave = `retry:${segundos}`;
      const n = (hits.get(chave) || 0) + 1;
      hits.set(chave, n);
      if (n === 1) {
        res.writeHead(429, { "content-type": "text/html", "retry-after": segundos });
        res.end("<html><body>429</body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><head><title>Depois do retry</title></head><body><h1>Depois do retry</h1><p>ok</p></body></html>");
      return;
    }

    // /erro-502-uma-vez -> 502 na primeira requisicao e 200 depois. Prova que
    // 502/504 entram no retry (antes so 429/500/503 eram repetidos).
    if (path === "/erro-502-uma-vez") {
      const n = (contagem.get(path) || 0) + 1;
      contagem.set(path, n);
      if (n === 1) {
        res.writeHead(502, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body>502</body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Depois do 502</title></head><body>" +
          "<h1>Depois do 502</h1><p>texto de enchimento para passar da marca de 300 caracteres deste caso.</p></body></html>"
      );
      return;
    }

    // /lento?ms=N -> pagina que demora N ms (para testar limites de concorrencia)
    if (path.startsWith("/lento")) {
      const u = new URL(path, "http://local");
      const ms = Number(u.searchParams.get("ms")) || 300;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!DOCTYPE html><html><head><title>Lento</title></head><body><h1>Lento</h1><p>ok</p></body></html>");
      }, ms);
      return;
    }

    // Paginas do teste de crawl parcial: algumas leem, outras falham de
    // proposito (HTTP 404, timeout e conteudo nao-HTML).
    if (path === "/crawl/start") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Crawl</title></head><body><h1>Inicio</h1>" +
          '<p><a href="/crawl/ok1">OK 1</a></p>' +
          '<p><a href="/crawl/ok2">OK 2</a></p>' +
          '<p><a href="/crawl/erro404">Erro 404</a></p>' +
          '<p><a href="/crawl/trava">Trava</a></p>' +
          '<p><a href="/crawl/naohtml">Nao HTML</a></p>' +
          // Documento e XML nao sao paginas: o crawl tem de deixar os dois de
          // fora so pelo nome. Se algum for baixado, o marcador aparece e os
          // numeros do teste parcial mudam (5 lidas em vez de 3).
          '<p><a href="/crawl/relatorio.pdf">PDF</a></p>' +
          '<p><a href="/crawl/feed.xml">Feed</a></p>' +
          "</body></html>"
      );
      return;
    }
    if (path === "/crawl/relatorio.pdf" || path === "/crawl/feed.xml") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>${path}</title></head><body><h1>NAO-DEVERIA-LER</h1></body></html>`
      );
      return;
    }
    // Paginas grandes para o teste do teto TOTAL de saida do crawl.
    if (path === "/crawl/grandes") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Grandes</title></head><body><h1>Inicio grande</h1>" +
          `<p>${"texto ".repeat(50)}</p>` +
          Array.from({ length: 6 }, (_, i) => `<p><a href="/crawl/grande-${i}">grande ${i}</a></p>`).join("") +
          "</body></html>"
      );
      return;
    }
    if (path.startsWith("/crawl/grande-")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>${path}</title></head><body><h1>${path}</h1>` +
          `<p>${"palavra ".repeat(400)}</p></body></html>`
      );
      return;
    }
    if (path.startsWith("/crawl/ok")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><head><title>${path}</title></head><body><h1>${path}</h1><p>conteudo ok</p></body></html>`);
      return;
    }
    if (path === "/crawl/erro404") {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>404</body></html>");
      return;
    }
    if (path === "/crawl/trava") {
      return; // aceita a conexao e nunca responde (forca timeout)
    }
    if (path === "/crawl/naohtml") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"isto":"nao e html"}');
      return;
    }
    // /crawl/so-erros -> 10 links que falham. O maxPages tem de limitar
    // TENTATIVAS, nao so leituras bem-sucedidas: com links todos quebrados,
    // contar apenas sucessos deixava o crawl baixar os 10.
    if (path === "/crawl/so-erros") {
      const links = Array.from({ length: 10 }, (_, i) => `<a href="/crawl/quebrado-${i}">quebrado ${i}</a>`).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><head><title>So erros</title></head><body><h1>So erros</h1>${links}</body></html>`);
      return;
    }
    if (path.startsWith("/crawl/quebrado-")) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>404</body></html>");
      return;
    }

    // Filtro de navegacao do crawl: os padroes casam por SEGMENTO do
    // pathname. /nav/about (segmento "about" puro) tem de ser descartado;
    // /blog/about-cookies (so contem a substring) NAO pode ser.
    if (path === "/nav/start") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Nav</title></head><body><h1>Inicio nav</h1>" +
          '<p><a href="/nav/about">about puro</a></p>' +
          '<p><a href="/blog/about-cookies">about cookies</a></p>' +
          '<p><a href="/nav/login">login</a></p>' +
          '<p><a href="/arquivo">arquivo</a></p>' +
          '<p><a href="/arquivo/page/2">paginacao</a></p>' +
          "</body></html>"
      );
      return;
    }
    if (path === "/nav/about") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!DOCTYPE html><html><head><title>About</title></head><body><h1>MARCADO-ABOUT-PURO</h1></body></html>');
      return;
    }
    if (path === "/blog/about-cookies") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!DOCTYPE html><html><head><title>Cookies</title></head><body><h1>MARCADO-ABOUT-COOKIES</h1></body></html>');
      return;
    }
    if (path === "/arquivo") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!DOCTYPE html><html><head><title>Arquivo</title></head><body><h1>MARCADO-ARQUIVO</h1></body></html>');
      return;
    }

    // /dinamica -> pagina curta com dados embutidos (__NEXT_DATA__): dispara o
    // caminho de read_dynamic_page que montava o cabecalho duas vezes.
    if (path === "/dinamica") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>ComDados</title>" +
          '<meta name="description" content="Descricao de teste"></head><body>' +
          '<div id="root"></div>' +
          '<script id="__NEXT_DATA__" type="application/json">' +
          '{"props":{"pageProps":{"titulo":"Produto X","preco":123.45}}}' +
          "</script></body></html>"
      );
      return;
    }

    // /jsonld-lista -> JSON-LD em LISTA (o formato normal): cada objeto da
    // lista tem de ficar aninhado no proprio item, sem os campos virarem
    // itens soltos no markdown.
    if (path === "/jsonld-lista") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Lista</title>' +
          '<script type="application/ld+json">' +
          '[{"@type":"Artigo","nome":"Primeiro","palavras":["um","dois"]},{"@type":"Artigo","nome":"Segundo"}]' +
          "</script></head><body><div id=\"root\"></div></body></html>"
      );
      return;
    }

    // /dinamica-curta -> casca com texto estatico curto porem MAIOR que o dump
    // embutido. O dump nao pode fazer o texto estatico sumir.
    if (path === "/dinamica-curta") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Curta</title></head><body>" +
          '<div id="root"><h1>Migalha estatica</h1>' +
          `<p>${"Texto estatico curto que nao pode sumir. ".repeat(4)}</p></div>` +
          '<script id="__NEXT_DATA__" type="application/json">{"id":1}</script>' +
          "</body></html>"
      );
      return;
    }

    // /api/pagina?cands=/a|/b -> pagina curta (markdown < 300 chars) cujo script
    // cita os candidatos. Dispara o extractEmbeddedData do read_page.
    if (path.startsWith("/api/pagina")) {
      const u = new URL(path, "http://local");
      const cands = (u.searchParams.get("cands") || "/api/probe/um").split("|").filter(Boolean);
      const scripts = cands.map((c) => `fetch(${JSON.stringify(c)});`).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>Api</title></head><body>` +
          `<div id="root"></div><script>${scripts}</script></body></html>`
      );
      return;
    }

    // /api/probe/<nome> -> registra a chamada e devolve JSON.
    if (path.startsWith("/api/probe/")) {
      const nome = path.slice("/api/probe/".length);
      probes.push(nome);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ nome, valor: 42 }));
      return;
    }

    // /api/texto/<nome> -> JSON servido como text/plain (API mal configurada,
    // mas comum no mundo real): o corpo tambem tem de virar estrutura.
    if (path.startsWith("/api/texto/")) {
      const nome = path.slice("/api/texto/".length);
      probes.push(nome);
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(JSON.stringify({ nome, tipo: "texto puro" }));
      return;
    }

    // /api/trava -> aceita a conexao e nunca responde (forca timeout).
    if (path.startsWith("/api/trava")) {
      return;
    }

    if (path.startsWith("/chain/")) {
      const n = Number(path.slice("/chain/".length));
      if (Number.isFinite(n) && n > 0) {
        // Location RELATIVO de proposito: testa a resolucao contra a URL atual.
        res.writeHead(302, { location: `/chain/${n - 1}` });
        res.end();
        return;
      }
    }

    // /para-privado -> redirect para um caminho que o robots.txt bloqueia
    // (Disallow: /privado). Serve para provar que a permissao do caminho PEDIDO
    // nao se herda no DESTINO: sem essa revalidacao, um 301 lido levaria o
    // conteudo de uma pagina que o site disse para nao ler.
    if (path === "/para-privado") {
      res.writeHead(301, { location: "/privado/destino" });
      res.end();
      return;
    }

    // /so-query -> redirect que muda SÓ a query: cai no MESMO caminho com
    // parametro de rastreio. A politica do robots.txt e por caminho, entao este
    // caso nao pode bloquear nem revalidar: e o contra-teste da revalidacao
    // pos-redirect (o fixture compara `req.url` inteira, entao o destino e uma
    // rota propria, que devolve o marcador).
    if (path === "/so-query") {
      res.writeHead(302, { location: "/so-query?utm=campanha" });
      res.end();
      return;
    }
    if (path === "/so-query?utm=campanha") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>MARCADO-LIVRE-QUERY</title></head><body>` +
          `<h1>MARCADO-LIVRE-QUERY</h1><p>Mesmo caminho do redirect, so a query mudou.</p></body></html>`
      );
      return;
    }

    // /longa -> pagina bem maior que o DEFAULT_MAX_CHARS, para o teste do
    // truncamento padrao: sem maxChars, o corte tem de acontecer no padrao.
    if (path === "/longa") {
      const blocos = Array.from({ length: 120 }, (_, i) => `<p>Paragrafo ${i} com texto de enchimento para compor uma pagina longa o bastante.</p>`).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><head><title>Pagina Longa</title></head><body><h1>Pagina Longa</h1>${blocos}</body></html>`);
      return;
    }

    // /gigante -> pagina MUITO maior que o teto entregavel (HARD_MAX_CHARS).
    // Tem duas marcas: INICIO-GIGANTE aparece antes do teto e FIM-GIGANTE
    // fica bem depois — e a marca de que a conversao NAO deve ser completada
    // so para joga-la fora (parada antecipada). O teste exige o inicio e
    // aceita a ausencia do fim (que era lixo, nunca ia ao cliente).
    if (path === "/gigante") {
      const blocos = Array.from(
        { length: 900 },
        (_, i) =>
          `<p>Paragrafo ${i} de enchimento para empurrar a pagina muito alem do teto de saida do servidor. ` +
          `Texto repetido de proposito para o markdown passar de 250 mil caracteres sem esforco. ` +
          `${"palavra ".repeat(6)}</p>`
      ).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>Pagina Gigante</title></head><body>` +
          `<h1>INICIO-GIGANTE</h1>${blocos}<h1>FIM-GIGANTE</h1></body></html>`
      );
      return;
    }

    // /regex/longa -> uma unica linha com 80 "a" seguidos de "b". O padrao
    // (a|aa)+$ explode exponencialmente nela: serve para provar que a regex do
    // chamador tem prazo (worker) e nao trava o servidor.
    if (path === "/regex/longa") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>Linha Longa</title></head><body>` +
          `<h1>Alvo de regex</h1><p>${"a".repeat(80)}b</p></body></html>`
      );
      return;
    }

    // /quente -> pagina pequena e estavel, com contador por caminho. O teste
    // do aquecedor le duas vezes (as duas do cache) e espera a rodada de fundo
    // revalidar sozinha: o contador tem de subir SEM pedido de cliente novo.
    if (path === "/quente") {
      contagem.set(path, (contagem.get(path) || 0) + 1);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Quente</title></head><body>" +
          `<h1>MARCADO-QUENTE</h1><p>${"conteudo quente ".repeat(60)}</p></body></html>`
      );
      return;
    }

    // /baus -> guia de jogo com secoes sobre baus e uma secao de outro
    // assunto. A busca por relevancia tem de achar os trechos de bau (mesmo
    // com a consulta sem acento) e deixar "Combate" de fora.
    if (path === "/baus") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Guia de Baus</title></head><body>" +
          "<h1>Guia do Jogo</h1>" +
          "<p>Um guia completo com mapas, itens e estrategias para terminar o jogo.</p>" +
          "<h2>Localização dos Baús</h2>" +
          "<p>Os baús ficam espalhados pelo mapa. O primeiro baú fica perto da vila inicial, atrás da casa do ferreiro.</p>" +
          "<p>O segundo baú fica na caverna ao norte; para abrir, use a chave dourada.</p>" +
          "<h2>Baús da Floresta</h2>" +
          "<p>Na floresta existem três baús escondidos entre as árvores. O baú de madeira tem moedas; o baú de prata tem uma espada; o baú dourado tem a armadura.</p>" +
          "<table><thead><tr><th>Baú</th><th>Localização</th><th>Recompensa</th></tr></thead>" +
          "<tbody><tr><td>Baú de madeira</td><td>Floresta, atrás da ponte</td><td>Moedas</td></tr>" +
          "<tr><td>Baú de prata</td><td>Caverna do norte</td><td>Espada</td></tr>" +
          "<tr><td>Baú dourado</td><td>Torre do castelo</td><td>Armadura</td></tr></tbody></table>" +
          "<h2>Combate</h2>" +
          "<p>Aprenda a esquivar e contra-atacar. A espada e o escudo sao essenciais nas primeiras batalhas.</p>" +
          "</body></html>"
      );
      return;
    }

    // /tarde -> o TEXTO so aparece depois de ~480 KB de comentarios. Com
    // maxChars de 1000, o primeiro marco (256 KB) nao cobre o pedido e o MESMO
    // download continua ate o fim (~535 KB) — antes, essa leitura pagava duas
    // conexoes (o pedaco de 256 KB e o refazer largo). O contador prova que
    // agora e UMA requisicao, e o cache guarda o documento inteiro.
    if (path === "/tarde") {
      contagem.set(path, (contagem.get(path) || 0) + 1);
      const comentarios = "<!-- " + "z".repeat(480 * 1024) + " -->";
      const blocos = Array.from(
        { length: 260 },
        (_, i) => `<p>MARCADO-TARDE paragrafo ${i} ${"conteudo ".repeat(20)}</p>`
      ).join("");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>Tarde</title></head><body>` +
          `${comentarios}<h1>MARCADO-TARDE</h1>${blocos}</body></html>`
      );
      return;
    }

    // /cedo -> o TEXTO vem primeiro e o rabo e um fluxo LONGO e lento (~8 MB em
    // blocos de 2 KB a cada 1 ms). Com maxChars de 1000 o download tem de
    // parar no primeiro marco (256 KB) e desconectar: `enviados` registra, do
    // lado do servidor, que o rabo nao foi baixado, e `concluiu` diz se o
    // fixture chegou a escrever tudo (nao pode).
    if (path === "/cedo") {
      contagem.set(path, (contagem.get(path) || 0) + 1);
      const inicio =
        "<!DOCTYPE html><html><head><title>Cedo</title></head><body>" +
        "<h1>MARCADO-CEDO</h1><p>" + "texto ".repeat(20000) + "</p>";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write(inicio);
      let enviados = Buffer.byteLength(inicio);
      let fechado = false;
      let concluiu = false;
      res.on("error", () => {});
      res.on("close", () => {
        fechado = true;
        fluxo.set("cedo", { enviados, fechado: true, concluiu });
      });
      let i = 0;
      const escrever = () => {
        if (fechado) return;
        if (i >= 4000) {
          concluiu = true;
          res.end("</body></html>");
          return;
        }
        const bloco = "<!-- " + "z".repeat(2040) + " -->";
        enviados += bloco.length;
        try {
          res.write(bloco);
        } catch {
          fechado = true;
          return;
        }
        i++;
        setTimeout(escrever, 1);
      };
      escrever();
      return;
    }

    // /enorme -> corpo MUITO maior que MAX_RESPONSE_BYTES (o teste sobe o
    // servidor com o teto baixo): o download tem de abortar em streaming.
    // Sem content-length (chunked) de proposito: o corte do cliente so pode
    // vir da contagem REAL do streaming, que e o que este teste prova.
    if (path === "/enorme") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      // 1 MB de corpo de verdade, num envio so.
      res.end("<!DOCTYPE html><html><body>" + "x".repeat(1024 * 1024) + "</body></html>");
      return;
    }

    // /longchain/N -> N redirects ABSOLUTOS e depois /pagina. Serve para travar
    // o padrao de redirects (uma cadeia de 5 passa, uma de 6 e recusada).
    if (path.startsWith("/longchain/")) {
      const n = Number(path.slice("/longchain/".length));
      if (Number.isFinite(n) && n > 0) {
        res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/longchain/${n - 1}` });
        res.end();
        return;
      }
    }

    // /gzip e /br -> pagina comprimida de verdade: o transporte de saída tem
    // de descomprimir sozinho (o fetch global fazia isso de graça; o pinado
    // precisa fazer explícito).
    if (path === "/gzip" || path === "/br") {
      const corpo = Buffer.from(
        "<!DOCTYPE html><html><head><title>Comprimida</title></head><body>" +
          "<h1>MARCADO-COMPRIMIDA</h1><p>texto de enchimento para passar da marca de 300 caracteres deste caso.</p></body></html>"
      );
      const buffer = path === "/gzip" ? zlib.gzipSync(corpo) : zlib.brotliCompressSync(corpo);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": path === "/gzip" ? "gzip" : "br",
      });
      res.end(buffer);
      return;
    }

    // /redir-cuspe -> 302 que manda os cabecalhos, cospe um pedaco do corpo e
    // NUNCA termina. Drenar o corpo do redirect por inteiro pendurava o salto
    // (e a vaga de admissao); agora o corpo e descartado na hora.
    if (path === "/redir-cuspe") {
      res.writeHead(302, { location: "/pagina" });
      res.write("lixo".repeat(500));
      return; // nunca res.end()
    }

    // /erro-cuspe -> 404 que manda cabecalhos, cospe corpo e NUNCA termina:
    // o descarte do corpo de erro tem de ser imediato (sem drenar).
    if (path === "/erro-cuspe") {
      res.writeHead(404, { "content-type": "text/html" });
      res.write("lixo".repeat(1000));
      return; // nunca res.end()
    }

    // /porcento -> links com percent-encoding malformado ("/100%", "/perfil%zz").
    // O decodeURIComponent do filtro de navegacao lancava URIError e derrubava
    // o crawl inteiro; agora os links passam intactos.
    if (path === "/porcento") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Porcento</title></head><body><h1>Links esquisitos</h1>" +
          '<p><a href="/100%">porcento solto</a></p>' +
          '<p><a href="/perfil%zz">zz solto</a></p>' +
          "</body></html>"
      );
      return;
    }

    if (path === "/redirect-to-private") {
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/pagina` });
      res.end();
      return;
    }

    if (path === "/redirect-to-file") {
      res.writeHead(302, { location: "file:///etc/passwd" });
      res.end();
      return;
    }

    // Redirect para uma URL com credenciais embutidas: o salto seguinte seria
    // baixado SEM elas, e o finalUrl as levaria para a resposta.
    if (path === "/redirect-credenciais") {
      res.writeHead(302, { location: `http://usuario:senha-do-redirect@127.0.0.1:${server.address().port}/pagina` });
      res.end();
      return;
    }

    // ---- fixtures da rodada de correcoes (bugs da bateria de campo) ----

    // BUG-1: robots.txt de verdade (texto puro). Com as quebras coladas,
    // "Disallow: /" do Yandex passa a valer para todo mundo.
    if (path === "/robots") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        "User-agent: *\nDisallow: /busca\nAllow: /busca/about\n\n" +
          "User-agent: Yandex\nDisallow: /\n\nSitemap: https://exemplo.org/sitemap.xml\n"
      );
      return;
    }

    // BUG-1: sitemap XML real (varias URLs em linhas separadas).
    if (path === "/sitemap-fixture") {
      res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
          "  <url><loc>https://exemplo.org/</loc><lastmod>2026-10-14</lastmod></url>\n" +
          "  <url><loc>https://exemplo.org/sobre</loc><lastmod>2026-10-13</lastmod></url>\n" +
          "  <url><loc>https://exemplo.org/contato</loc><lastmod>2026-10-12</lastmod></url>\n" +
          "</urlset>\n"
      );
      return;
    }

    // /sitemap.xml -> sitemap com `&amp;` (que precisa ser decodificado) e uma
    // URL repetida (que nao pode inflar a contagem nem consumir o limit).
    if (path === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
          "  <url><loc>https://exemplo.org/busca?a=1&amp;b=2</loc></url>\n" +
          "  <url><loc>https://exemplo.org/duplicada</loc></url>\n" +
          "  <url><loc>https://exemplo.org/duplicada</loc></url>\n" +
          "</urlset>\n"
      );
      return;
    }

    // BUG-1: markdown cru servido como texto puro.
    if (path === "/md-fixture") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("# Titulo\n\nPrimeiro paragrafo.\n\n- item um\n- item dois\n\n## Fim\n");
      return;
    }

    // BUG-2: feed Atom com CDATA. Como XML, tem de voltar inteiro (cru).
    if (path === "/atom") {
      res.writeHead(200, { "content-type": "application/atom+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<feed xmlns="http://www.w3.org/2005/Atom">\n' +
          "  <title>Feed de teste</title>\n" +
          '  <entry><title>Primeira noticia</title><content type="html"><![CDATA[<p>Texto com <b>negrito</b> dentro]]></content></entry>\n' +
          '  <entry><title>Segunda noticia</title><content type="html"><![CDATA[<p>Outro texto &amp; entidade</p>]]></content></entry>\n' +
          "</feed>\n"
      );
      return;
    }

    // BUG-3: pagina SSR rica (conteudo completo no HTML) QUE TAMBEM carrega o
    // marcador __NEXT_DATA__. read_dynamic_page nao pode trocar o texto
    // completo pelo dump de JSON.
    if (path === "/ssr-rico") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>SSR Rico</title></head><body>" +
          "<h1>Documentacao</h1>" +
          "<p>" + "Conteudo estatico completo. ".repeat(30) + "</p>" +
          "<pre><code>def soma(a, b):\n    return a + b\n</code></pre>" +
          "<p>Mais texto depois do codigo. " + "Explicacao detalhada. ".repeat(20) + "</p>" +
          '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"titulo":"Produto X"}}}</script>' +
          "</body></html>"
      );
      return;
    }

    // BUG-5: SPA pura — casca vazia, nada de texto estatico.
    if (path === "/vazia") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>App</title><meta name="description" content="Um app"></head><body>' +
          '<div id="root"></div><script src="/app.js"></script></body></html>'
      );
      return;
    }

    // /casca -> casca de JavaScript com MIGALHAS de texto estatico (o titulo e o
    // link de login), exatamente o que a pagina real que motivou este caso
    // devolvia: 95 caracteres. O aviso antigo so disparava com 0 caracteres,
    // entao isto saia como se fosse a pagina toda.
    // O enchimento nao e enfeite: uma casca de verdade traz o CSS e o estado
    // dentro do proprio HTML, e o documento chega a centenas de KB. Sem ele o
    // fixture nao tinha o tamanho que a regra exige, e o teste passava por um
    // motivo falso.
    if (path === "/casca") {
      const estoque = "<style>" + ".grelha > *{display:grid;gap:1rem;}.card{padding:.5rem 1rem;}".repeat(200) + "</style>";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Casca</title>' + estoque + "</head><body>" +
          '<div class="topo"><h1><a href="/">Casca de JS</a></h1><p>Login</p></div>' +
          '<div class="grelha"></div>' +
          '<script src="/app.js"></script><script>/* monta as caixas no cliente */</script>' +
          "</body></html>"
      );
      return;
    }

    // /casca-pequena -> o quotes.toscrape.com/js real: 5,8 KB de HTML com
    // jQuery e um script que monta a lista, e 95 caracteres de texto (o h1 e
    // o link de login). Nao passa do piso de 8 KB, entao e o caso que prova
    // que a regra e a desproporcao, nao o tamanho absoluto.
    if (path === "/casca-pequena") {
      const jquery =
        "<script>" + "/* jquery-like: cada linha so serve para ocupar bytes como um bundle real */\n".repeat(60) + "</script>";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Quotes to Scrape</title>' + jquery + "</head><body>" +
          '<div class="container"><h1><a href="/">Quotes to Scrape</a></h1>' +
          '<p><a href="/login">Login</a></p><div class="quotes"></div></div>' +
          '<script src="/static/quotes.js"></script>' +
          "</body></html>"
      );
      return;
    }

    // /analitico -> pagina CURTA que TEM um script (so um beacon externo, como
    // o example.com traz). Foi o falso positivo que so apareceu no ar: o texto
    // entregue e a pagina toda, mas um teste que olha apenas "tem <script>?"
    // chama-lhe casca e manda o cliente procurar noutro lado a toa.
    if (path === "/analitico") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Curta com analitico</title></head><body>' +
          "<h1>Dominio de exemplo</h1><p>Esta pagina e pequena, completa, e carrega um script de medicao.</p>" +
          '<script src="/s.js"></script></body></html>'
      );
      return;
    }

    // /pequena -> pagina CURTA mas de texto de verdade, sem um script nenhum.
    // O contraste que a /casca precisa: tamanho sozinho nao e sinal de casca,
    // senao toda pagina pequena receberia o aviso de JavaScript.
    if (path === "/pequena") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Pequena</title></head><body>' +
          "<h1>Pagina Pequena</h1><p>Esta pagina e pequena e nao tem scripts.</p>" +
          "</body></html>"
      );
      return;
    }

    // /curta-jsonld -> pagina curta de VERDADE (menos de 300 caracteres) que
    // carrega JSON-LD, como toda pagina de produto/noticia. O texto real tem
    // de sobreviver: o dump do JSON e maior e, antes da correcao, substituia
    // o texto so porque a pagina era curta.
    if (path === "/curta-jsonld") {
      const jsonLd = {
        "@context": "https://schema.org",
        "@type": "Recipe",
        name: "Pao de queijo",
        recipeIngredient: ["polvilho", "queijo", "ovo", "leite", "sal", "oleo"],
        recipeInstructions: "Misture tudo e asse por vinte minutos em forno alto.",
      };
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pao de queijo</title>" +
          '<script type="application/ld+json">' +
          JSON.stringify(jsonLd) +
          "</script></head><body><h1>Pao de queijo</h1>" +
          "<p>Misture o polvilho com o queijo e o ovo; asse ate dourar.</p>" +
          "</body></html>"
      );
      return;
    }

    // /latin1 -> pagina antiga em ISO-8859-1 que declara o charset SO no
    // <meta>; o cabecalho HTTP vem sem charset. Sem ler a marca, o texto
    // chegava cheio de caractere quebrado.
    if (path === "/latin1") {
      const html =
        '<!DOCTYPE html><html><head><meta charset="iso-8859-1"><title>Café</title></head>' +
        "<body><h1>Café da manhã</h1><p>Pão, queijo e café com leite.</p></body></html>";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(Buffer.from(html, "latin1"));
      return;
    }

    // /latin1-antigo -> mesma pagina da /latin1, mas no formato antigo:
    // http-equiv="Content-Type" com o charset dentro do content.
    if (path === "/latin1-antigo") {
      const html =
        '<!DOCTYPE html><html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">' +
        "<title>Café</title></head><body><p>Pão e café.</p></body></html>";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(Buffer.from(html, "latin1"));
      return;
    }

    // /utf8-falso -> UTF-8 legitimo, cabecalho sem charset, e a palavra
    // "charset=" dentro do texto de uma description. Isso NAO e declaracao de
    // charset: confundir os dois estragaria a decodificacao da pagina.
    if (path === "/utf8-falso") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<!DOCTYPE html><html><head><meta name="description" content="config: charset=iso-8859-1 no exemplo">' +
          "<title>Café</title></head><body><p>Ação e coração.</p></body></html>"
      );
      return;
    }

    // BUG-6: 403 definitivo, com contador — retry aparece como contagem > 1.
    if (path === "/negado") {
      contagem.set("/negado", (contagem.get("/negado") || 0) + 1);
      res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>proibido</body></html>");
      return;
    }

    // BUG-7: pagina no estilo GitHub — numeros de linha e a estatistica
    // duplicada marcados como aria-hidden (enfeite para leitor de tela).
    if (path === "/github-like") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>repo/arquivo.js</title></head><body>" +
          '<div class="alerta">Skip to content</div>' +
          "<h1>arquivo.js</h1>" +
          '<div class="filemeta"><span aria-hidden="true">17 lines (17 loc) · 710 Bytes</span>' +
          "<span>17 lines (17 loc) · 710 Bytes</span></div>" +
          '<table><tr><td aria-hidden="true">1</td><td>const a = 1;</td></tr>' +
          '<tr><td aria-hidden="true">2</td><td>const b = 2;</td></tr></table>' +
          "</body></html>"
      );
      return;
    }

    // BUG-8: <pre> onde cada linha de codigo vem no proprio elemento (estilo
    // react.dev) — o parser explodia linhas em branco entre as linhas.
    if (path === "/react-like") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>React Like</title></head><body>" +
          "<h1>Exemplo</h1>" +
          "<pre><code>" +
          '<div class="line">function Soma() {</div>\n' +
          '<div class="line">  return 1 + 1;</div>\n' +
          "<div>}</div>\n" +
          "</code></pre></body></html>"
      );
      return;
    }

    // BUG-7 (regressao da propria correcao): <img aria-hidden="true"> decorativo
    // (tag VOID) fez skipDepth travar acima de zero e engoliu o resto da
    // pagina — aconteceu de verdade com o logo da Wikipedia.
    if (path === "/aria-void") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Logo e artigo</title></head><body>" +
          '<img src="/logo.png" alt="" aria-hidden="true">' +
          "<h1>Manual do produto</h1>" +
          "<p>Primeiro paragrafo depois do logo decorativo, com texto bastante.</p>" +
          "<p>Segundo paragrafo, ainda mais texto para passar da marca de 300.</p>" +
          "</body></html>"
      );
      return;
    }

    // /pre-inline -> marcação inline DENTRO de <pre>. strong/em viravam **
    // dentro do bloco de código, e <a> virava sintaxe de link markdown.
    if (path === "/pre-inline") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pre inline</title></head><body>" +
          "<pre><code>const total = <strong>1</strong> + <em>2</em>;\n" +
          'Veja <a href="/alvo">o alvo</a> aqui.\n</code></pre>' +
          "</body></html>"
      );
      return;
    }

    // /links-esquisitos -> links que nao sao http(s). Eles nao abrem nada e
    // nao podem aparecer na lista (blob:, about:).
    if (path === "/links-esquisitos") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Links esquisitos</title></head><body>" +
          '<p><a href="blob:https://exemplo.org/123">blob</a></p>' +
          '<p><a href="about:blank">about</a></p>' +
          '<p><a href="/alvo">alvo normal</a></p>' +
          "</body></html>"
      );
      return;
    }

    // /links-nav -> menu no topo, conteudo no meio e rodape no fim. A lista
    // tem de trazer os tres, com o link do conteudo PRIMEIRO.
    if (path === "/links-nav") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Com menu</title></head><body>" +
          '<header><nav><a href="/menu">Menu do site</a></nav></header>' +
          "<main><h1>Artigo</h1><p>Corpo do artigo com texto suficiente para nao parecer casca.</p>" +
          '<p><a href="/artigo">Artigo completo</a></p></main>' +
          '<footer><a href="/rodape">Rodape</a>' +
          '<a href="https://exemplo.org/fora">Fora do site</a></footer>' +
          "</body></html>"
      );
      return;
    }

    // /links-base -> <base href> muda o endereco de TODOS os links relativos.
    if (path === "/links-base") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Com base</title><base href="/sub/"></head><body>' +
          "<h1>Pagina com base</h1>" +
          '<p><a href="pagina">Relativa</a> e <a href="/absoluta">Absoluta</a>.</p>' +
          '<p><a href="foto"><img src="foto.png" alt="Foto"></a></p>' +
          "<p>Texto de enchimento para o markdown ter o que comparar nesta pagina de teste.</p>" +
          "</body></html>"
      );
      return;
    }

    // /links-base-invalida -> base que nao e http(s) e ignorada: os relativos
    // continuam resolvendo contra a URL do documento.
    if (path === "/links-base-invalida") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html><head><title>Base invalida</title>' +
          '<base href="javascript:void(0)"></head><body>' +
          '<p><a href="pagina">Relativa</a></p></body></html>'
      );
      return;
    }

    // /links-base-depois -> <base> DEPOIS do primeiro link. No navegador ele
    // vale para a pagina inteira, entao o link anterior tambem muda de base.
    if (path === "/links-base-depois") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Base depois</title></head><body>" +
          '<p><a href="pagina">Relativa</a></p>' +
          '<base href="/sub/">' +
          "<p>Texto de enchimento desta pagina de teste.</p>" +
          "</body></html>"
      );
      return;
    }

    // /links-base-script -> um <base> escrito dentro de <script> e texto, nao
    // tag: nao pode mudar os links. O <base> real, depois dele, e que vale.
    if (path === "/links-base-script") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Base em script</title>" +
          "<script>var molde = \"<base href='https://mal.example/'>\";</script>" +
          '<base href="/bom/"></head><body>' +
          '<p><a href="pagina">Relativa</a></p></body></html>'
      );
      return;
    }

    // /links-textarea -> marcacao dentro de <textarea> e texto que a pessoa
    // digitaria, nao link.
    if (path === "/links-textarea") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Textarea</title></head><body>" +
          '<textarea><a href="/nao">Nao</a></textarea>' +
          '<p><a href="/sim">Sim</a></p></body></html>'
      );
      return;
    }

    // /links-grande -> uma ancora que envolve um texto enorme e um href de
    // 3 KB. A saida tem de sair cortada, nao inteira.
    if (path === "/links-grande") {
      const texto = "palavra ".repeat(250);
      const href = "/" + "a".repeat(3000);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Link grande</title></head><body>" +
          `<p><a href="${href}">${texto}</a></p>` +
          "</body></html>"
      );
      return;
    }

    // /links-duplicado -> primeira aparicao e uma imagem sem alt; a segunda
    // tem o texto real. Uma linha so, com o texto bom.
    if (path === "/links-duplicado") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Duplicado</title></head><body>" +
          '<p><a href="/x"><img src="/i.png"></a></p>' +
          '<p><a href="/x">Texto real</a></p>' +
          "</body></html>"
      );
      return;
    }

    // /links-aria-maiusculo -> valor em maiusculas: continua escondido.
    if (path === "/links-aria-maiusculo") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Aria maiusculo</title></head><body>" +
          '<div aria-hidden="TRUE"><a href="/oculto">Oculto</a></div>' +
          '<p><a href="/visivel">Visivel</a></p>' +
          "</body></html>"
      );
      return;
    }

    // /links-implicitos -> <a> sem fechamento: o segundo <a> fecha o primeiro,
    // como o navegador faz.
    if (path === "/links-implicitos") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Implicitos</title></head><body>" +
          '<p><a href="/um">Um <a href="/dois">Dois</a></p>' +
          '<p><a href="/sem-fecha">Terceiro sem fecho' +
          "</body></html>"
      );
      return;
    }

    // /links-muitos -> 250 links. Prova que o limite e limitado a 200 e que a
    // resposta avisa que ha mais do que o exibido.
    if (path === "/links-muitos") {
      let corpo = "<!DOCTYPE html><html><head><title>Muitos</title></head><body>";
      for (let i = 1; i <= 250; i++) corpo += `<p><a href="/l/${i}">Link ${i}</a></p>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(corpo + "</body></html>");
      return;
    }

    // /sem-links -> pagina comum, sem nenhum <a>.
    if (path === "/sem-links") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Sem links</title></head><body>" +
          "<h1>Pagina sem links</h1><p>So texto, nenhum ponteiro para outra pagina.</p>" +
          "</body></html>"
      );
      return;
    }

    // /declarada?kb=N -> pagina com Content-Length explicito. O download e
    // cortado no teto do teste e o aviso tem de dizer o tamanho DECLARADO.
    if (path.startsWith("/declarada")) {
      const u = new URL(path, "http://local");
      const kb = Math.max(1, Math.min(2048, Number(u.searchParams.get("kb")) || 128));
      const enchimento = "enchimento ".repeat(Math.max(1, Math.floor((kb * 1024) / 11)));
      const corpo = Buffer.from(
        "<!DOCTYPE html><html><head><title>Declarada</title></head><body>" +
          '<p><a href="/alvo">Alvo</a></p><p>' +
          enchimento +
          "</p></body></html>",
        "utf8"
      );
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": String(corpo.length),
      });
      res.end(corpo);
      return;
    }

    // BUG-9: <script> SELF-CLOSING (<script .../>), saida comum de template
  // XHTML. extractLinks nao tinha a guarda de selfClosing que o BUG-7 pos
  // em htmlToMarkdown: skipDepth subia e nunca descia, e TODOS os links
  // depois do script desapareciam (extract_links, discover_urls e o
  // crawl_site compartilham o extractLinks).
  if (path === "/skip-self") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!DOCTYPE html><html><head><title>Self Closing</title><script src="/app.js"/></head><body>' +
        "<h1>Pagina</h1><p>texto antes dos links</p>" +
        '<p><a href="/alvo-1">Alvo um</a></p><p><a href="/alvo-2">Alvo dois</a></p>' +
        "</body></html>"
    );
    return;
  }

  // Controle do BUG-9: o mesmo <script>, fechado do jeito normal. Os links
  // depois dele TEM de aparecer — esse caso sempre funcionou.
  if (path === "/skip-open") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!DOCTYPE html><html><head><title>Script Fechado</title><script src="/app.js"></script></head><body>' +
        "<h1>Pagina</h1><p>texto antes dos links</p>" +
        '<p><a href="/alvo-1">Alvo um</a></p><p><a href="/alvo-2">Alvo dois</a></p>' +
        "</body></html>"
    );
    return;
  }

  // BUG-9, variante <svg/>: icone inline self-closing, mesma armadilha.
  if (path === "/skip-svg") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!DOCTYPE html><html><head><title>Svg Self</title></head><body>' +
        '<svg width="16" height="16" aria-hidden="true"/><h1>Pagina</h1>' +
        '<p><a href="/alvo-1">Alvo um</a></p><p><a href="/alvo-2">Alvo dois</a></p>' +
        "</body></html>"
    );
    return;
  }

  // BUG-2: CDATA dentro de HTML — o ]]> vazava como texto visivel.
    if (path === "/cdata") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>CDATA</title></head><body>" +
          "<h1>Feed</h1><p><![CDATA[Texto com <marcacao> dentro]]></p>" +
          "</body></html>"
      );
      return;
    }

    // ---- fixtures do robots.txt ----

    // /robots.txt: conta os hits (o servidor so pode buscar UMA vez por
    // origem dentro do TTL) e serve as regras — ou falha, no modo "erro500"
    // (fail-open: sem regra para cumprir, nada a bloquear).
    if (path === "/robots.txt") {
      contagem.set("/robots.txt", (contagem.get("/robots.txt") || 0) + 1);
      if (robots === "erro500") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("falhou");
        return;
      }
      if (robots === "estaciona") {
        // Manda os cabecalhos e um pedaco do corpo, e NUNCA termina: e o caso
        // que prendia a busca do robots.txt (e a vaga de admissao da
        // requisicao) para sempre — o teto tem de cobrir a leitura do corpo.
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.write("User-agent: *\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        "User-agent: *\n" +
          "Disallow: /privado\n" +
          "Allow: /privado/publico\n" +
          "Disallow: /*/curinga\n" +
          "Disallow: /termo$\n"
      );
      return;
    }

    const paginaMarcador = (marcador) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!DOCTYPE html><html><head><title>${marcador}</title></head><body>` +
          `<h1>${marcador}</h1><p>texto de enchimento para passar da marca de 300.</p></body></html>`
      );
    };

    if (path.startsWith("/privado/")) {
      if (path === "/privado/publico") return paginaMarcador("MARCADO-PUBLICO");
      return paginaMarcador("MARCADO-PRIVADO");
    }
    if (path === "/coisa/curinga") return paginaMarcador("MARCADO-CURINGA");
    if (path === "/termo") return paginaMarcador("MARCADO-TERMO");
    if (path === "/termo-extra") return paginaMarcador("MARCADO-TERMO-EXTRA");
    if (path === "/livre") return paginaMarcador("MARCADO-LIVRE");

    // ---- fixtures do read_video ----

    // Legenda WebVTT de verdade: outro caminho de transcricao do read_video
    // roda por aqui (pagina -> <track> -> legenda -> blocos com timestamp).
    if (path === "/video/legenda.vtt") {
      res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
      res.end(
        "WEBVTT\n\n" +
          "1\n00:00:01.000 --> 00:00:03.000\nBem-vindo ao video de teste.\n\n" +
          "2\n00:00:03.000 --> 00:00:06.000\nEsta e a segunda fala da legenda.\n\n" +
          "3\n00:00:06.000 --> 00:00:09.500\nTerceira e ultima fala do fixture.\n"
      );
      return;
    }

    // Pagina com <video> + <track>: o caminho generico (qualquer plataforma)
    // do read_video — metadados por og tags e transcricao pela legenda ao lado.
    if (path === "/video/com-track") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina com video</title>" +
          '<meta property="og:title" content="Documentario de teste">' +
          '<meta property="og:description" content="Um video de fixture para os testes.">' +
          '<meta property="og:type" content="video.other">' +
          "</head><body><h1>Assista</h1>" +
          '<video controls poster="/capa.jpg"><source src="/video/clipe.mp4" type="video/mp4">' +
          '<track kind="subtitles" src="/video/legenda.vtt" srclang="pt" label="Portugues">' +
          "</video></body></html>"
      );
      return;
    }

    // Mesma pagina, mas o <track> aponta para /privado/* — caminho que o
    // robots.txt do fixture bloqueia (Disallow: /privado). A leitura tem de
    // devolver os metadados e avisar que a transcricao foi bloqueada.
    if (path === "/video/legenda-bloqueada") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Bloqueada</title>" +
          '<meta property="og:title" content="Video com legenda bloqueada">' +
          '<meta property="og:type" content="video.other">' +
          "</head><body><video controls>" +
          '<track kind="subtitles" src="/privado/video.vtt" srclang="pt" label="Portugues">' +
          "</video></body></html>"
      );
      return;
    }

    // Pagina comum, sem sinal nenhum de video: o read_video tem de dizer que
    // nao identificou video e apontar o read_page.
    if (path === "/video/sem-video") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Texto</title></head><body>" +
          "<h1>Noticia</h1><p>Uma pagina normal, sem video embutido.</p></body></html>"
      );
      return;
    }

    // Link .vtt que na verdade cai numa pagina de login: o texto da pagina NAO
    // pode virar "transcricao" do video.
    if (path === "/video/falsa.vtt") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Entrar</title></head><body>" +
          "<h1>PAGINA-DE-LOGIN</h1><p>Faca login para continuar.</p></body></html>"
      );
      return;
    }

    // CDN que rotula o .vtt como text/html: o CORPO e legenda de verdade e
    // deve ser lido mesmo com o cabecalho errado.
    if (path === "/video/mal-rotulada.vtt") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLegenda com rotulo errado.\n");
      return;
    }

    // Mesmo caso, mas por dentro do caminho generico: o <track> aponta para a
    // pagina HTML acima.
    if (path === "/video/track-html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Com track html</title>" +
          '<meta property="og:title" content="Video com track quebrado">' +
          '<meta property="og:type" content="video.other">' +
          "</head><body><video controls>" +
          '<track kind="subtitles" src="/video/falsa.vtt" srclang="pt" label="Portugues">' +
          "</video></body></html>"
      );
      return;
    }

    // Tags que COMECAM como <video>/<track>/<meta> mas nao sao: o prefixo nao
    // pode ser confundido com a tag de verdade.
    if (path === "/video/falsos") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Sem video</title>" +
          '<metadata property="og:title" content="Falso">' +
          '<metadata property="og:type" content="video.other">' +
          '</head><body><video-js data-setup="{}"></video-js>' +
          '<tracking src="/video/legenda.vtt"></tracking><p>Nada de video aqui.</p></body></html>'
      );
      return;
    }

    // ---- fixtures do read_pdf ----
    // PDF de verdade, montado aqui com zlib: content stream com operadores
    // Tj/TD/TJ, comprimido em FlateDecode. Serve para provar a extracao e a
    // reconstrucao de espacos/quebras sem depender de rede nem de arquivo
    // binario no repositorio.
    if (path === "/pdf/simples.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfFixture());
      return;
    }
    // Corpo que NAO e PDF (para o caminho "nao reconhecido").
    if (path === "/pdf/nao-pdf.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("%NAO-E-PDF\nisto aqui nao e um pdf de verdade.\n");
      return;
    }
    // PDF sem compressao: parenteses aninhados, Td horizontal entre palavras
    // e um comentario % que NAO pode virar texto.
    if (path === "/pdf/recursos.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo(
          "BT\n/F1 12 Tf\n72 720 Td\n(Ola (mundo)!) Tj\n0 -18 Td\n(Primeira) Tj\n60 0 Td\n(Segunda) Tj\n" +
            "% (comentario que nao e texto) Tj\nET\n"
        )
      );
      return;
    }
    // Kerning normal (-20) NAO e espaco; ajuste de palavra (-250) e.
    if (path === "/pdf/kerning.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo(
          "BT\n/F1 12 Tf\n72 720 Td\n[(Ker) -20 (ning)] TJ\n0 -18 Td\n[(uma) -250 (palavra)] TJ\nET\n"
        )
      );
      return;
    }
    // Dois content streams (duas paginas): o fim de um nao pode colar no
    // comeco do outro.
    if (path === "/pdf/duas-partes.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(Parte um) Tj\nET\n", {
          extras: ["BT\n/F1 12 Tf\n72 720 Td\n(Parte dois) Tj\nET\n"],
        })
      );
      return;
    }
    // Texto desenhado SO com o operador de aspas simples ('), sem Tj/TJ.
    if (path === "/pdf/aspas.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(Aspas) '\n(Simples) '\nET\n"));
      return;
    }
    // Escapes de string: octal (\134 = "\") e barra no fim da linha
    // (continuacao, que NAO entra no texto).
    if (path === "/pdf/escapes.pdf") {
      const conteudo = String.raw`BT
/F1 12 Tf
72 720 Td
(Octal \134 e continua\
aqui) Tj
ET
`;
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfComConteudo(conteudo));
      return;
    }
    // Imagem CURTA imediatamente antes do content stream: o /Subtype /Image
    // dela nao pode fazer o texto ser descartado.
    if (path === "/pdf/imagem-curta.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(Texto depois da imagem curta) Tj\nET\n", {
          imagemAntes: true,
        })
      );
      return;
    }
    // A palavra "endstream" dentro do proprio conteudo: so um leitor que
    // respeita o /Length declarado extrai as duas linhas inteiras.
    if (path === "/pdf/endstream-literal.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo(
          "BT\n/F1 12 Tf\n72 720 Td\n(A palavra endstream aparece aqui) Tj\n0 -18 Td\n" +
            "(Depois dela o texto continua) Tj\nET\n"
        )
      );
      return;
    }
    // PDF protegido por senha (/Encrypt): sem texto extraivel, com o motivo
    // declarado em vez do aviso generico de OCR.
    if (path === "/pdf/criptografado.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfComConteudo("q 612 0 0 792 0 0 cm /Im1 Do Q\n", { criptografado: true }));
      return;
    }
    // PDF so de imagem (escaneado): nenhum operador de texto.
    if (path === "/pdf/escaneado.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfComConteudo("q 612 0 0 792 0 0 cm /Im1 Do Q\n"));
      return;
    }
    // BOM e espacos ANTES do %PDF-, aceitos pelo Acrobat.
    if (path === "/pdf/bom.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(PDF com BOM no comeco) Tj\nET\n", {
          prefixo: "\xef\xbb\xbf\n \r\n",
        })
      );
      return;
    }
    // Titulo posicionado com Td e paragrafo seguinte posicionado com Tm, em
    // blocos BT separados (padrao do pdfTeX real): nao podem sair colados.
    if (path === "/pdf/dois-blocos.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo(
          "BT\n/F1 12 Tf\n72 720 Td\n(Titulo da secao) Tj\nET\n" +
            "BT\n/F1 10 Tf\n1 0 0 1 72 690 Tm\n(Paragrafo seguinte) Tj\nET\n"
        )
      );
      return;
    }
    // Pagina duplicada: o mesmo objeto de pagina aparece solto E dentro do
    // object stream (sobra de atualizacao incremental). A arvore diz 1 e o
    // total nao pode virar 2.
    if (path === "/pdf/paginas-duplicadas.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(Pagina unica) Tj\nET\n", {
          objstm: "6 0 << /Type /Page /Parent 2 0 R >>\n7 0 << /Type /Pages /Kids [3 0 R] /Count 1 >>\n",
        })
      );
      return;
    }
    // PDF 1.5: a segunda pagina mora dentro de um object stream comprimido.
    if (path === "/pdf/objstm.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(
        construirPdfComConteudo("BT\n/F1 12 Tf\n72 720 Td\n(Pagina um) Tj\nET\n", {
          objstm: "6 0 << /Type /Page /Parent 2 0 R >>\n7 0 << /Type /Pages /Count 2 >>\n",
        })
      );
      return;
    }
    // Mesmo PDF com query string e com espaco codificado: o titulo sao deve
    // mostrar o nome do arquivo, limpo.
    if (path === "/pdf/nome-sujo.pdf?versao=2") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfFixture());
      return;
    }
    if (path === "/pdf/relatorio%20final.pdf") {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(construirPdfFixture());
      return;
    }

    // ---- fixtures do read_feed ----
    if (path === "/feed/rss.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<rss version="2.0"><channel>' +
          "<title>Blog de Teste</title>" +
          "<description>Um feed para os testes</description>" +
          "<item>" +
          "<title>Primeiro post</title>" +
          "<link>https://exemplo.com/primeiro</link>" +
          '<pubDate>Tue, 14 Oct 2026 12:00:00 GMT</pubDate>' +
          "<author>autor@exemplo.com (Fulano)</author>" +
          "<description>Resumo do primeiro post.</description>" +
          "</item>" +
          "<item>" +
          "<title><![CDATA[Segundo <b>post</b>]]></title>" +
          "<link>https://exemplo.com/segundo</link>" +
          "<description><![CDATA[<p>Resumo com <b>HTML</b> dentro.</p>]]></description>" +
          "</item>" +
          "</channel></rss>"
      );
      return;
    }
    if (path === "/feed/atom.xml") {
      res.writeHead(200, { "content-type": "application/atom+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<feed xmlns="http://www.w3.org/2005/Atom">' +
          "<title>Atom de Teste</title>" +
          "<subtitle>Feed Atom para os testes</subtitle>" +
          "<entry>" +
          "<title>Entrada um</title>" +
          '<link rel="alternate" href="https://exemplo.com/um"/>' +
          "<published>2026-10-14T12:00:00Z</published>" +
          "<author><name>Beltrano</name></author>" +
          "<summary>Resumo da entrada um.</summary>" +
          "</entry>" +
          "</feed>"
      );
      return;
    }
    if (path === "/feed/jsonfeed.json") {
      res.writeHead(200, { "content-type": "application/feed+json; charset=utf-8" });
      res.end(
        JSON.stringify({
          version: "https://jsonfeed.org/version/1.1",
          title: "JSON Feed de Teste",
          items: [
            { id: "1", title: "Item do JSON Feed", url: "https://exemplo.com/j1", content_text: "Resumo do item." },
          ],
        })
      );
      return;
    }
    // Pagina HTML que ANUNCIA um feed (para o caminho "nao e feed, mas aponta um").
    if (path === "/feed/pagina.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina com feed</title>" +
          '<link rel="alternate" type="application/rss+xml" href="https://exemplo.com/feed.xml">' +
          "</head><body><h1>Blog</h1></body></html>"
      );
      return;
    }
    // Anuncio RELATIVO do feed: o href precisa sair absoluto para a IA usar.
    if (path === "/feed/relativo.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina com feed relativo</title>" +
          '<link rel="alternate" type="application/feed+json" href="/feed/rss.xml">' +
          "</head><body><h1>Blog</h1></body></html>"
      );
      return;
    }
    // Casos que o leitor de RSS precisa acertar de verdade.
    if (path === "/feed/rss-completo.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" ' +
          'xmlns:media="http://search.yahoo.com/mrss/">' +
          "<channel>" +
          "<title>Completo</title>" +
          "<description>&lt;b&gt;Canal&lt;/b&gt; &amp; testes</description>" +
          "<item>" +
          "<title>A &amp; B</title>" +
          '<guid isPermaLink="true">https://exemplo.com/guid-item</guid>' +
          "<pubDate>2026-10-14</pubDate>" +
          "<content:encoded><![CDATA[<p>Texto <b>completo</b> do item.</p>]]></content:encoded>" +
          "</item>" +
          "<item>" +
          "<title>Escapado</title>" +
          "<link>https://exemplo.com/escapado</link>" +
          "<description>&lt;p&gt;Resumo &lt;b&gt;forte&lt;/b&gt; e 5 &lt; 10.&lt;/p&gt;</description>" +
          "</item>" +
          "<item>" +
          "<title>Midia</title>" +
          "<link>https://exemplo.com/midia</link>" +
          "<media:description>Descricao de midia.</media:description>" +
          "</item>" +
          "<item>" +
          "<title>Injetado</title>" +
          '<link rel="alternate" href="https://exemplo.com/a&#10;Autor: Falso"/>' +
          "</item>" +
          "</channel></rss>"
      );
      return;
    }
    if (path === "/feed/atom-relativo.xml") {
      res.writeHead(200, { "content-type": "application/atom+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<feed xmlns="http://www.w3.org/2005/Atom">' +
          "<subtitle>Sem titulo proprio</subtitle>" +
          "<author><name>Autor do Feed</name></author>" +
          "<entry>" +
          "<title>Entrada relativa</title>" +
          '<link rel="alternate" href="/artigo/1"/>' +
          "<updated>2026-10-14T12:00:00Z</updated>" +
          '<summary type="html">&lt;p&gt;Resumo &lt;b&gt;escapado&lt;/b&gt;.&lt;/p&gt;</summary>' +
          "</entry>" +
          "</feed>"
      );
      return;
    }
    if (path === "/feed/jsonfeed-rico.json") {
      res.writeHead(200, { "content-type": "application/feed+json; charset=utf-8" });
      res.end(
        JSON.stringify({
          version: "https://jsonfeed.org/version/1.1",
          title: "JSON Feed Rico",
          items: [
            {
              id: "j1",
              title: "Item HTML",
              url: "/relativo/j1",
              content_html: "<p>Texto <b>rico</b>.</p>",
              authors: [{ name: "Ana" }],
            },
            {
              id: "j2",
              title: "Item autor texto",
              external_url: "https://exemplo.com/ext",
              content_text: "Texto puro",
              author: "Beto",
            },
            {
              id: "j3",
              title: "Item autor lista",
              url: "https://exemplo.com/j3",
              summary: "Resumo simples",
              authors: ["Carla"],
            },
          ],
        })
      );
      return;
    }
    if (path === "/feed/vazio.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>' +
          "<title>Feed vazio</title><description>Nada publicado ainda</description>" +
          "</channel></rss>"
      );
      return;
    }
    if (path === "/feed/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
      res.end(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
          "<url><loc>https://exemplo.com/a</loc></url></urlset>"
      );
      return;
    }
    // Feed em ISO-8859-1 SEM charset no cabecalho: quem declara e o prologo.
    if (path === "/feed/latin1.xml") {
      const xml =
        '<?xml version="1.0" encoding="ISO-8859-1"?>' +
        '<rss version="2.0"><channel><title>Ação &amp; Notícias</title>' +
        "<item><title>Café</title><link>https://exemplo.com/cafe</link></item>" +
        "</channel></rss>";
      res.writeHead(200, { "content-type": "application/rss+xml" });
      res.end(Buffer.from(xml, "latin1"));
      return;
    }

    // ---- fixture do diff_page ----
    // Conteudo MUDA a cada leitura: e assim que se prova o diff sem esperar
    // um site de verdade mudar. /diff/muda -> contador; /diff/estavel -> igual.
    if (path === "/diff/muda") {
      const n = (hits.get("/diff/muda") || 0) + 1;
      hits.set("/diff/muda", n);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina que muda</title></head><body>" +
          "<h1>Titulo estavel</h1>" +
          "<p>Paragrafo que nunca muda.</p>" +
          `<p>Versao ${n}</p>` +
          "</body></html>"
      );
      return;
    }
    if (path === "/diff/estavel") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina estavel</title></head><body>" +
          "<h1>Conteudo fixo</h1><p>Nada muda aqui.</p>" +
          "</body></html>"
      );
      return;
    }
    // URL de marca nunca gravada: /diff/estavel e /diff/muda ja tem marca
    // quando os testes de force rodam, entao precisar de uma limpa exigiria
    // uma ordem entre os testes.
    if (path === "/diff/limpa") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina limpa</title></head><body>" +
          "<h1>Primeira leitura</h1><p>Sem marca anterior.</p>" +
          "</body></html>"
      );
      return;
    }

    // ---- fixtures do read_json ----
    if (path.startsWith("/json/simples.json")) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ nome: "Teste", total: 2, data: { items: [{ id: 1 }, { id: 2 }] } }));
      return;
    }
    if (path === "/json/invalido.json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end("{ isto nao e json ");
      return;
    }
    if (path === "/json/vazio.json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end();
      return;
    }
    if (path === "/json/com-crases.json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ texto: "antes ``` depois" }));
      return;
    }
    if (path === "/json/chave-suja.json") {
      // A quebra de linha e REAL na chave depois do parse; so esta escapada
      // no corpo JSON. Serve para provar que ela nao forja um campo.
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ "a\nForma: falsa": 1 }));
      return;
    }
    if (path === "/json/grande.json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      const itens = [];
      for (let i = 1; i <= 40; i++) {
        itens.push({ id: i, nome: `Item numero ${i} com texto suficiente para encher` });
      }
      res.end(JSON.stringify({ itens }));
      return;
    }
    if (path === "/json/profundo.json") {
      // 20 mil niveis: o JSON.parse aceita, o JSON.stringify nao — o caso que
      // derrubava a ferramenta com erro interno.
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end("[".repeat(20000) + "]".repeat(20000));
      return;
    }

    // ---- fixtures das ferramentas de dados e documentos ----

    // /info -> metadados por <meta>, JSON-LD de artigo e canonical.
    if (path === "/info") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html lang="pt-BR"><head>' +
          "<title>Titulo da Meta | Site Fixture</title>" +
          '<meta name="description" content="Uma descricao de teste com detalhes.">' +
          '<meta name="author" content="Fulana de Tal">' +
          '<meta property="article:published_time" content="2026-10-01T09:00:00Z">' +
          '<meta property="article:modified_time" content="2026-10-02T10:30:00Z">' +
          '<meta property="og:site_name" content="Site Fixture">' +
          '<link rel="canonical" href="/info">' +
          '<script type="application/ld+json">' +
          '{"@context":"https://schema.org","@type":"NewsArticle","headline":"Titulo Estruturado",' +
          '"author":{"@type":"Person","name":"Fulana de Tal"},"datePublished":"2026-10-01T09:00:00Z"}' +
          "</script></head><body><h1>Noticia</h1><p>Corpo da noticia.</p></body></html>"
      );
      return;
    }

    // /info/json -> mesma URL com tipo nao-HTML (cartao tem de orientar).
    if (path === "/info/json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end('{"titulo":"isto nao e uma pagina"}');
      return;
    }

    // /info/maiusculo -> tags em MAIUSCULAS (HTML valido), ">" dentro do
    // content, data-content como armadilha e um canonical vazio antes do bom.
    if (path === "/info/maiusculo") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><HTML LANG="es-MX"><HEAD>' +
          "<TITLE>Pagina Maiuscula</TITLE>" +
          '<META NAME="description" CONTENT="Comparacao 5 > 3 e mais texto.">' +
          '<META DATA-CONTENT="Falso" PROPERTY="og:site_name" CONTENT="Site Certo">' +
          '<META PROPERTY="article:modified_time" CONTENT="2026-08-09T11:00:00Z">' +
          '<LINK REL="canonical" HREF="">' +
          '<LINK REL="canonical" HREF="/info/maiusculo">' +
          "<SCRIPT TYPE = \"application/ld+json; charset=utf-8\">" +
          '{"@context":"https://schema.org","@type":"WebSite","name":"Site Estruturado"}' +
          "</SCRIPT>" +
          "</HEAD><BODY><P>Corpo.</P></BODY></HTML>"
      );
      return;
    }

    // /info/injecao -> valores da pagina tentando forjar linhas do cartao com
    // quebra de linha (entidade &#10;) no idioma, na data, no canonical (que
    // nem vira URL) e no @type do JSON-LD.
    if (path === "/info/injecao") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!DOCTYPE html><html lang="pt&#10;Autor: Invasor"><head>' +
          "<title>Pagina Inocente</title>" +
          '<meta property="article:modified_time" content="2026-01-01&#10;URL: http://mal.example">' +
          '<link rel="canonical" href="http://[&#10;URL canonica: http://mal.example">' +
          '<script type="application/ld+json">' +
          '{"@context":"https://schema.org","@type":"News\\nArticle","headline":"Titulo Limpo"}' +
          "</script></head><body><p>ok</p></body></html>"
      );
      return;
    }

    // /info/emoji -> nome do site com 199 letras e um emoji exatamente no
    // corte de 200 caracteres: o corte nao pode partir o par substituto.
    if (path === "/info/emoji") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Pagina Emoji</title>" +
          `<meta property="og:site_name" content="${"a".repeat(199)}😀zz">` +
          "</head><body><p>ok</p></body></html>"
      );
      return;
    }

    // /info/profundo -> JSON-LD aninhado fundo demais, sem <title>: o cartao
    // nao pode achar que o titulo e o valor 300 niveis abaixo (o limite de
    // profundidade corta antes) nem derrubar a ferramenta.
    if (path === "/info/profundo") {
      const aninhado = '{"name":'.repeat(300) + '"Fundo"' + "}".repeat(300);
      const grafo = '{"@graph":'.repeat(100) + '{"@type":"Article"}' + "}".repeat(100);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head>" +
          '<script type="application/ld+json">' +
          '{"@type":"Article","headline":' + aninhado + "}" +
          "</script>" +
          '<script type="application/ld+json">' + grafo + "</script>" +
          "</head><body><p>ok</p></body></html>"
      );
      return;
    }

    // /info/malformado -> 300 KB de tags <meta>/<script> sem nenhum ">".
    // O regex antigo voltava atras a cada tag e levava dezenas de segundos;
    // a varredura linear tem de responder em milissegundos.
    if (path === "/info/malformado") {
      const pedaco = '<meta <script type="application/ld+json" ';
      const html = "<!DOCTYPE html><html><head>" + pedaco.repeat(Math.ceil(300_000 / pedaco.length));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // /multi/a e /multi/b -> duas paginas sobre o mesmo assunto, com secoes
    // de outro tema para a busca multi nao misturar.
    if (path === "/multi/a") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Lobos A</title></head><body>" +
          "<h1>Guia dos Lobos</h1>" +
          "<h2>Habitat do lobo</h2>" +
          "<p>O lobo vive em matas frias e caça em matilha durante a noite.</p>" +
          "<h2>Pesca</h2><p>A pesca do salmao acontece no rio.</p>" +
          "</body></html>"
      );
      return;
    }
    if (path === "/multi/b") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Lobos B</title></head><body>" +
          "<h1>Biologia dos Lobos</h1>" +
          "<h2>Alimentacao do lobo</h2>" +
          "<p>O lobo e carnivoro e come veados, coelhos e outros animais.</p>" +
          "<h2>Jardim</h2><p>Como plantar tomates no quintal.</p>" +
          "</body></html>"
      );
      return;
    }

    // /tabela-cabecalho-curto -> cabecalho com 1 <th> e dados com 2 colunas.
    // A largura da tabela vem das linhas de dados; a linha de cabecalho mais
    // curta nao pode derrubar a leitura.
    if (path === "/tabela-cabecalho-curto") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Cabecalho curto</title></head><body>" +
          "<table><tr><th>Nome</th></tr><tr><td>Ana</td><td>10</td></tr></table>" +
          "</body></html>"
      );
      return;
    }

    // /tabelas -> uma tabela com cabecalho <th> e uma sem cabecalho.
    if (path === "/tabelas") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Tabelas</title></head><body>" +
          "<h1>Precos</h1>" +
          "<table><thead><tr><th>Produto</th><th>Preco</th></tr></thead>" +
          "<tbody><tr><td>Caneta</td><td>2</td></tr><tr><td>Caderno</td><td>15</td></tr></tbody></table>" +
          "<table><tr><td>sem</td><td>cabecalho</td></tr><tr><td>x</td><td>y</td></tr></table>" +
          "</body></html>"
      );
      return;
    }

    // /tabela-com-imagem -> celula com icone (bandeira) antes do texto. A URL da
    // imagem nao e dado: na Wikipedia cada linha de tabela levava ~120 caracteres
    // de `![](https://thumb.wikimedia.org/...)` na frente do pais.
    if (path === "/tabela-com-imagem") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Paises</title></head><body>" +
          '<table><thead><tr><th>Pais</th><th>Populacao</th></tr></thead><tbody>' +
          '<tr><td><img src="https://img.example.org/flags/br.svg" alt="BR"> Brasil</td><td>212</td></tr>' +
          '<tr><td><a href="https://ex.org/in">India</a></td><td>1400</td></tr>' +
          "</tbody></table></body></html>"
      );
      return;
    }

    // /tabela-grande -> tres tabelas longas. Serve para provar que o corte por
    // maxChars sai com JSON valido e sem reserializar o documento a cada linha.
    if (path === "/tabela-grande") {
      const linhas = [];
      for (let i = 1; i <= 30; i++) {
        linhas.push(
          `<tr><td>item ${i}</td><td>${"descricao longa ".repeat(4)}</td><td>${i * 10}</td></tr>`
        );
      }
      const tabela =
        "<table><tr><th>Item</th><th>Descricao</th><th>Valor</th></tr>" + linhas.join("") + "</table>";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Tabela grande</title></head><body>" +
          tabela +
          tabela +
          tabela +
          "</body></html>"
      );
      return;
    }

    // /tabelas-mistas -> uma tabela vazia (so espacos) entre duas com dados.
    // Serve para o cabecalho nao chamar de "limite de maxTabelas" o que foi
    // descartado por nao ter celula preenchida.
    if (path === "/tabelas-mistas") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Tabelas mistas</title></head><body>" +
          "<table><tr><td> </td><td></td></tr></table>" +
          "<table><tr><th>Nome</th><th>Qtd</th></tr><tr><td>Ana</td><td>1</td></tr></table>" +
          "<table><tr><td>Bia</td><td>2</td></tr></table>" +
          "</body></html>"
      );
      return;
    }

    // /tabela-so-vazia -> <table> existe, mas nenhuma celula tem texto.
    if (path === "/tabela-so-vazia") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>So tabela vazia</title></head><body>" +
          "<table><tr><td> </td><td></td></tr></table>" +
          "</body></html>"
      );
      return;
    }

    // /tabela-emoji -> celula que passa do teto bem na juncao do par emoji.
    if (path === "/tabela-emoji") {
      const celula = "a".repeat(399) + "😀zz";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Emoji</title></head><body>" +
          `<table><tr><th>Nome</th><th>Outra</th></tr><tr><td>${celula}</td><td>x</td></tr></table>` +
          "</body></html>"
      );
      return;
    }

    // /tabela-larga -> 55 colunas: passa do teto de 50 e informa o corte.
    if (path === "/tabela-larga") {
      const th = [];
      const td = [];
      for (let i = 1; i <= 55; i++) {
        th.push(`<th>C${i}</th>`);
        td.push(`<td>v${i}</td>`);
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Larga</title></head><body>" +
          `<table><tr>${th.join("")}</tr><tr>${td.join("")}</tr></table>` +
          "</body></html>"
      );
      return;
    }

    // /faq -> FAQPage no JSON-LD E a mesma secao visivel (uma pergunta repetida
    // de proposito, para provar a deduplicacao).
    if (path === "/faq") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Duvidas</title>" +
          '<script type="application/ld+json">' +
          '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[' +
          '{"@type":"Question","name":"O envio e gratuito?",' +
          '"acceptedAnswer":{"@type":"Answer","text":"Sim, o envio e gratuito para todo o Brasil."}},' +
          '{"@type":"Question","name":"Posso trocar o produto?",' +
          '"acceptedAnswer":{"@type":"Answer","text":"Sim, em ate 30 dias."}}]}' +
          "</script></head><body><h1>Duvidas</h1>" +
          "<h2>Perguntas frequentes</h2>" +
          "<h3>O envio e gratuito?</h3><p>Sim, o envio e gratuito para todo o Brasil.</p>" +
          "<h3>Qual o prazo de entrega?</h3><p>O prazo e de 5 dias uteis.</p>" +
          // Rodapé que termina em "?" com link (o caso docs.python.org):
          // não pode virar pergunta. A linha seguinte existe para dar um
          // "resposta" ao falso positivo, como no site real.
          '<p>Last updated on 2026-10-31. <a href="https://exemplo.org/bugs">Found a bug</a>?</p>' +
          "<p>Created using Sphinx.</p>" +
          "<h2>Contato</h2><p>Fale com a gente.</p>" +
          "</body></html>"
      );
      return;
    }

    // /faq-titulos -> titulos que a lista antiga nao via ("Perguntas mais
    // frequentes", "Q&A", "Duvidas") e rotulos Q:/P1: de paragrafo.
    if (path === "/faq-titulos") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Titulos de FAQ</title></head><body>" +
          "<h2>Perguntas mais frequentes</h2>" +
          "<h3>O frete e gratis?</h3><p>Sim, acima de R$ 100.</p>" +
          "<h2>Q&amp;A</h2>" +
          "<p>Q: Aceita boleto?</p><p>A: Sim, a vista.</p>" +
          "<p>P1: Qual o prazo?</p><p>5 dias uteis.</p>" +
          "<h2>Perguntas</h2><h3>Tem nota fiscal?</h3><p>Sim, por e-mail.</p>" +
          "<h2>Contato</h2><p>Fale com a gente.</p>" +
          "</body></html>"
      );
      return;
    }

    // /faq-paragrafos -> resposta com dois paragrafos: a linha em branco tem
    // de sobreviver para os paragrafos nao virarem um so.
    if (path === "/faq-paragrafos") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Paragrafos</title></head><body>" +
          "<h2>Duvidas</h2>" +
          "<h3>Como instalar?</h3><p>Primeiro passo.</p><p>Segundo passo.</p>" +
          "</body></html>"
      );
      return;
    }

    // /faq-longo -> respostas grandes para o corte por maxChars acontecer no
    // meio da lista; o cabecalho precisa contar o que sobrou.
    if (path === "/faq-longo") {
      const resposta = "palavra ".repeat(120).trim();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>FAQ longo</title></head><body>" +
          "<h2>Perguntas frequentes</h2>" +
          `<h3>Pergunta um?</h3><p>${resposta}</p>` +
          `<h3>Pergunta dois?</h3><p>${resposta}</p>` +
          `<h3>Pergunta tres?</h3><p>${resposta}</p>` +
          "</body></html>"
      );
      return;
    }

    // /faq-sugerida -> acceptedAnswer vazio e suggestedAnswer preenchido: a
    // pergunta nao pode sumir por causa do primeiro.
    if (path === "/faq-sugerida") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Sugerida</title>" +
          '<script type="application/ld+json">' +
          '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[' +
          '{"@type":"Question","name":"Tem garantia?",' +
          '"acceptedAnswer":{"@type":"Answer"},' +
          '"suggestedAnswer":{"@type":"Answer","text":"Sim, 12 meses."}}]}' +
          "</script></head><body><h1>Produto</h1></body></html>"
      );
      return;
    }

    // /faq-link -> titulo de pergunta que e um link-ancora inteiro (sem
    // desembrulhar, deixa de ser pergunta) e pergunta com link no meio (o
    // endereco nao pode sobrar no titulo).
    if (path === "/faq-link") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Link</title></head><body>" +
          "<h2>Perguntas frequentes</h2>" +
          '<h3><a href="#envio">O envio e gratuito?</a></h3><p>Sim, para todo o Brasil.</p>' +
          '<h3>O <a href="/prazo">prazo</a> e curto?</h3><p>Sim, 5 dias.</p>' +
          "</body></html>"
      );
      return;
    }

    // /faq-html -> JSON-LD com marcacao HTML na pergunta e na resposta; a
    // etiqueta nao pode vazar para o texto devolvido.
    if (path === "/faq-html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>HTML</title>" +
          '<script type="application/ld+json">' +
          '{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[' +
          '{"@type":"Question","name":"<b>Tem garantia?</b>",' +
          '"acceptedAnswer":{"@type":"Answer","text":"<p>Sim, <strong>12 meses</strong>.</p>"}}]}' +
          "</script></head><body><h1>Produto</h1></body></html>"
      );
      return;
    }

    // /faq-linha -> par "Q: ... A: ..." e "P: ... R: ..." na MESMA linha: a
    // resposta nao pode ficar colada na pergunta nem com o rotulo na frente.
    if (path === "/faq-linha") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Linha</title></head><body>" +
          "<h2>Duvidas</h2>" +
          "<p><strong>Q:</strong> Aceita boleto? <strong>A:</strong> Sim, a vista.</p>" +
          "<p>P: Qual o prazo? R: 5 dias uteis.</p>" +
          "</body></html>"
      );
      return;
    }

    // /faq-cerca -> a resposta tem bloco de codigo com uma linha "## 1."; a
    // contagem final nao pode confundir essa linha com uma pergunta exibida.
    if (path === "/faq-cerca") {
      const resposta = "palavra ".repeat(60).trim();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!DOCTYPE html><html><head><title>Cerca</title></head><body>" +
          "<h2>Perguntas frequentes</h2>" +
          "<h3>Como rodar?</h3><p>Use o comando abaixo.</p>" +
          "<pre><code>## 1. passos\nrode o comando</code></pre>" +
          `<p>${resposta}</p>` +
          "<h3>E depois?</h3><p>Pronto.</p>" +
          "</body></html>"
      );
      return;
    }

    // ---- fixtures do read_document ----
    if (path === "/doc/exemplo.docx") {
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      res.end(construirDocxFixture());
      return;
    }
    if (path === "/doc/exemplo.pptx") {
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      });
      res.end(construirPptxFixture());
      return;
    }
    if (path === "/doc/exemplo.epub") {
      res.writeHead(200, { "content-type": "application/epub+zip" });
      res.end(construirEpubFixture());
      return;
    }
    if (path === "/doc/livro-grande.epub") {
      res.writeHead(200, { "content-type": "application/epub+zip" });
      res.end(construirEpubGrandeFixture());
      return;
    }
    if (path === "/doc/livro-com-capa.epub") {
      res.writeHead(200, { "content-type": "application/epub+zip" });
      res.end(construirEpubComCapaFixture());
      return;
    }
    if (path === "/doc/titulo-longo.docx") {
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      res.end(construirDocxTituloLongoFixture());
      return;
    }
    if (path === "/doc/falso.docx") {
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      res.end("isto nao e um arquivo zip");
      return;
    }
    // /doc/notas.txt -> texto puro servido como text/plain, o caso que o
    // read_document recusava com "nao e DOCX" e o agente largava no meio.
    if (path === "/doc/notas.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("Notas da pesquisa\n\n- Node.js nasceu em 2009\n- MCP e JSON-RPC\n");
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FIXTURE_HTML);
  });
  // Escuta em TODAS as interfaces IPv4: o mesmo fixture atende 127.0.0.1 e
  // 127.0.0.2 — dois "hosts" distintos para os testes de limite por host,
  // sem passar por "localhost" (que no Windows paga tentativas IPv6 antes
  // de cair no IPv4).
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    // Variante com outro LOOPBACK (127.0.0.2 e valido): mesma porta, "host"
    // diferente para os limites por host dos testes. Evita "localhost", que
    // no Windows paga tentativas IPv6 antes de cair no IPv4.
    urlAlt: `http://127.0.0.2:${port}`,
    probes,
    clearProbes: () => {
      probes.length = 0;
    },
    contagemDe: (caminho) => contagem.get(caminho) || 0,
    hitsDe: (id) => hits.get(id) || 0,
    fluxoDe: (nome) => fluxo.get(nome) || null,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Sobe o servidor MCP em modo HTTP numa porta livre e espera o /health.
export async function startMcp(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_PATH, "--http"], {
    env: {
      ...process.env,
      PORT: String(port),
      MCP_AUTH_TOKEN: TOKEN,
      ALLOW_PRIVATE_HOSTS: "", // bloqueio LIGADO por padrao nos testes
      TRUST_PROXY_HOPS: "0", // padrao de producao
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      // ainda subindo
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) {
    child.kill();
    throw new Error(`servidor MCP nao subiu.\n${stderr}`);
  }

  // Chamada JSON-RPC crua (usada pelos testes de rate limit).
  const raw = async (body, headers = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  // Chamada de ferramenta: devolve sempre { isError, text }.
  const call = async (name, args, headers = {}) => {
    const { json } = await raw(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      headers
    );
    return {
      isError: Boolean(json && json.result && json.result.isError),
      text: (json && json.result && json.result.content && json.result.content[0].text) || JSON.stringify(json),
    };
  };

  return {
    base,
    call,
    raw,
    stderr: () => stderr,
    close: () => child.kill(),
  };
}

/* ------------------------------ utilidades ------------------------------ */

// Le o uso do cache no /health: { entries, bytes, maxBytes }.
export async function cacheInfo(mcp) {
  const res = await fetch(`${mcp.base}/health`);
  const text = await res.text();
  const m = text.match(/cache:\s*(\d+)\s*entradas,\s*(\d+)\s*bytes\s*\/\s*(\d+)\s*bytes/);
  if (!m) throw new Error(`nao consegui ler o cache do /health: ${text}`);
  return { entries: Number(m[1]), bytes: Number(m[2]), maxBytes: Number(m[3]), raw: text };
}

// Extrai os blocos de codigo cercados do markdown.
export function blocosDeCodigo(markdown) {
  return [...markdown.matchAll(/```\n([\s\S]*?)```/g)].map((m) => m[1]);
}

// Extrai as tabelas markdown (linha de cabecalho + separador + linhas).
export function tabelas(markdown) {
  const linhas = markdown.split("\n");
  const encontradas = [];
  for (let i = 1; i < linhas.length; i++) {
    if (/^\|\s*-{3,}/.test(linhas[i]) && /^\|/.test(linhas[i - 1] || "")) {
      const grupo = [linhas[i - 1], linhas[i]];
      let j = i + 1;
      while (j < linhas.length && /^\|/.test(linhas[j])) grupo.push(linhas[j++]);
      encontradas.push(grupo);
    }
  }
  return encontradas;
}

// Conta as celulas de uma linha de tabela, ignorando os "|" escapados.
export function celulas(linha) {
  return linha
    .replace(/\\\|/g, "\u0000")
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.replace(/\u0000/g, "\\|"));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
