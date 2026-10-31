// As seis ferramentas da rodada 1.11.0, de ponta a ponta no servidor MCP:
// busca em várias páginas, cartão da página, tabelas como dados, FAQ,
// página arquivada (validação e helpers de data/aviso; a rede do Wayback é
// testada ao vivo) e leitura de DOCX/PPTX/EPUB.
//
// Uso: node --test tests/ferramentas-novas.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFixture, startMcp, construirZip } from "./helpers.mjs";
import { carimboDaUrl, dataLegivel, paginaSemCaptura } from "../src/archive.mjs";
import { extrairDocumento } from "../src/documentos.mjs";

let fixture;
let mcp;

before(async () => {
  fixture = await startFixture();
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1" });
});

after(async () => {
  await mcp.close();
  await fixture.close();
});

/** O bloco ```json ... ``` da resposta, já convertido em objeto. */
function jsonDaResposta(texto) {
  const achado = /```json\n([\s\S]*?)\n```/.exec(texto);
  assert.ok(achado, `resposta sem bloco JSON:\n${texto}`);
  return JSON.parse(achado[1]);
}

/* ----------------------- find_relevant_multi --------------------------- */

test("find_relevant_multi busca o mesmo assunto em duas paginas", async () => {
  const r = await mcp.call("find_relevant_multi", {
    urls: [`${fixture.url}/multi/a`, `${fixture.url}/multi/b`],
    query: "lobo",
  });
  assert.equal(r.isError, false);
  assert.match(r.text, /# Trechos relevantes em varias paginas/);
  assert.match(r.text, /Paginas: 2 de 2 lidas/);
  assert.match(r.text, /matas frias/);
  assert.match(r.text, /carnivoro/);
  assert.match(r.text, /## 1\. .*\/multi\//);
  assert.match(r.text, /## 2\. .*\/multi\//);
  assert.doesNotMatch(r.text, /salmao|tomates/);
});

test("find_relevant_multi: URL com erro nao derruba as outras", async () => {
  const r = await mcp.call("find_relevant_multi", {
    urls: [`${fixture.url}/multi/a`, "http://127.0.0.1:1/fora"],
    query: "lobo",
  });
  assert.equal(r.isError, false);
  assert.match(r.text, /Paginas: 1 de 2 lidas/);
  assert.match(r.text, /matas frias/);
  assert.match(r.text, /Avisos de cobertura/);
  assert.match(r.text, /\/fora: falhou/);
});

test("find_relevant_multi conta a mesma pagina uma vez so", async () => {
  const url = `${fixture.url}/multi/b`;
  const r = await mcp.call("find_relevant_multi", { urls: [url, url + "?utm_source=x"], query: "lobo" });
  assert.equal(r.isError, false);
  assert.match(r.text, /Paginas: 1 de 1 lidas/);
});

test("find_relevant_multi recusa lista vazia e lista acima do teto", async () => {
  const vazia = await mcp.call("find_relevant_multi", { urls: [], query: "lobo" });
  assert.equal(vazia.isError, true);
  assert.match(vazia.text, /urls/);

  const demais = Array.from({ length: 9 }, (_, i) => `${fixture.url}/multi/a?i=${i}`);
  const excedida = await mcp.call("find_relevant_multi", { urls: demais, query: "lobo" });
  assert.equal(excedida.isError, true);
  assert.match(excedida.text, /Máximo de 8/);
});

/* ------------------------- extract_page_info --------------------------- */

test("extract_page_info devolve o cartao completo", async () => {
  const r = await mcp.call("extract_page_info", { url: `${fixture.url}/info` });
  assert.equal(r.isError, false);
  assert.match(r.text, /^# Informacoes da pagina/);
  assert.match(r.text, /Titulo: Titulo da Meta/);
  assert.match(r.text, /Descricao: Uma descricao de teste/);
  assert.match(r.text, /Autor: Fulana de Tal/);
  assert.match(r.text, /Publicado: 2026-10-01T09:00:00Z/);
  assert.match(r.text, /Modificado: 2026-10-02T10:30:00Z/);
  assert.match(r.text, /Idioma: pt-BR/);
  assert.match(r.text, /Site: Site Fixture/);
  assert.match(r.text, new RegExp(`URL canonica: ${fixture.url}/info`));
  assert.match(r.text, /Dados estruturados: .*NewsArticle/);
  // O cartão é barato: o corpo da página não entra.
  assert.doesNotMatch(r.text, /Corpo da noticia/);
});

test("extract_page_info em URL que nao e HTML orienta a ferramenta certa", async () => {
  const r = await mcp.call("extract_page_info", { url: `${fixture.url}/info/json` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Tipo de conteudo: application\/json/);
  assert.match(r.text, /read_json/);
});

test("extract_page_info le tags em maiusculas e nao confunde data-content com content", async () => {
  const r = await mcp.call("extract_page_info", { url: `${fixture.url}/info/maiusculo` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Titulo: Pagina Maiuscula/);
  // ">" dentro do content nao pode truncar o valor.
  assert.match(r.text, /Descricao: Comparacao 5 > 3 e mais texto\./);
  // data-content="Falso" nao pode virar o nome do site.
  assert.match(r.text, /Site: Site Certo/);
  assert.doesNotMatch(r.text, /Falso/);
  assert.match(r.text, /Modificado: 2026-08-09T11:00:00Z/);
  assert.match(r.text, /Idioma: es-MX/);
  // O primeiro canonical nao tem href; vale o segundo.
  assert.match(r.text, new RegExp(`URL canonica: ${fixture.url}/info/maiusculo$`, "m"));
  // Script em maiusculas, com espacos no "=" e parametro depois do tipo.
  assert.match(r.text, /Dados estruturados: .*WebSite/);
});

test("extract_page_info responde rapido com tags sem '>' (varredura linear)", async () => {
  const inicio = Date.now();
  const r = await mcp.call("extract_page_info", { url: `${fixture.url}/info/malformado` });
  const ms = Date.now() - inicio;
  assert.equal(r.isError, false);
  assert.ok(ms < 5000, `levou ${ms} ms; a varredura voltou a ser quadrada?`);
  assert.match(r.text, /Titulo: \(sem titulo\)/);
});

test("extract_page_info nao forja campo com quebra de linha vinda da pagina", async () => {
  const r = await mcp.call("extract_page_info", { url: `${fixture.url}/info/injecao` });
  assert.equal(r.isError, false);
  // Cada valor continua no seu campo, numa linha so.
  assert.match(r.text, /Idioma: pt Autor: Invasor/);
  assert.match(r.text, /Modificado: 2026-01-01 URL: http:\/\/mal\.example/);
  assert.match(r.text, /Dados estruturados: News Article/);
  assert.doesNotMatch(r.text, /^Autor: Invasor/m);
  assert.doesNotMatch(r.text, /^URL: http:\/\/mal\.example/m);
  assert.doesNotMatch(r.text, /^URL canonica: http:\/\/mal\.example/m);
  assert.doesNotMatch(r.text, /^Article/m);
});

test("extract_page_info nao parte emoji no corte nem desce JSON-LD fundo demais", async () => {
  const emoji = await mcp.call("extract_page_info", { url: `${fixture.url}/info/emoji` });
  assert.equal(emoji.isError, false);
  assert.match(emoji.text, /Site: a{199}…/);
  // Nenhum par substituto pela metade na resposta inteira.
  assert.doesNotMatch(emoji.text, /[\uD800-\uDFFF]/);

  const fundo = await mcp.call("extract_page_info", { url: `${fixture.url}/info/profundo` });
  assert.equal(fundo.isError, false);
  // Sem <title>, o headline do JSON-LD 300 niveis abaixo nao vira titulo.
  assert.match(fundo.text, /Titulo: \(sem titulo\)/);
  assert.doesNotMatch(fundo.text, /Fundo/);
});

/* ----------------------------- read_tables ----------------------------- */

test("read_tables devolve tabelas como dados alinhados", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabelas` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Tabelas: 2 encontrada\(s\), exibindo 2/);

  const tabelas = jsonDaResposta(r.text);
  assert.equal(tabelas.length, 2);
  assert.deepEqual(tabelas[0].colunas, ["Produto", "Preco"]);
  assert.deepEqual(tabelas[0].linhas, [
    ["Caneta", "2"],
    ["Caderno", "15"],
  ]);
  assert.deepEqual(tabelas[0].linhasOmitidas, 0);
  // Sem <th> na primeira linha, as colunas ganham nome posicional.
  assert.deepEqual(tabelas[1].colunas, ["coluna 1", "coluna 2"]);
  assert.deepEqual(tabelas[1].linhas, [
    ["sem", "cabecalho"],
    ["x", "y"],
  ]);
});

test("read_tables respeita maxLinhas e informa o que ficou de fora", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabelas`, maxLinhas: 1 });
  assert.equal(r.isError, false);
  assert.match(r.text, /Linhas omitidas: 2/);
  const tabelas = jsonDaResposta(r.text);
  assert.equal(tabelas[0].linhas.length, 1);
  assert.equal(tabelas[0].linhasOmitidas, 1);
  assert.equal(tabelas[1].linhasOmitidas, 1);
});

test("read_tables corta por caracteres sem quebrar o JSON", async () => {
  const r = await mcp.call("read_tables", {
    url: `${fixture.url}/tabela-grande`,
    maxLinhas: 30,
    maxChars: 500,
  });
  assert.equal(r.isError, false);
  assert.match(r.text, /Tabelas cortadas pelo limite de caracteres: \d+/);

  const bloco = /```json\n([\s\S]*?)\n```/.exec(r.text);
  assert.ok(bloco, `resposta sem bloco JSON:\n${r.text}`);
  assert.ok(bloco[1].length <= 500, `JSON com ${bloco[1].length} caracteres`);

  const tabelas = JSON.parse(bloco[1]);
  assert.ok(tabelas.length < 3, `esperava corte de tabelas, vieram ${tabelas.length}`);
  const exibidas = tabelas.reduce((soma, tabela) => soma + tabela.linhas.length, 0);
  assert.ok(exibidas < 90, `esperava corte de linhas, vieram ${exibidas}`);
  assert.match(r.text, new RegExp(`Linhas omitidas: ${90 - exibidas} `));
});

test("read_tables devolve cada linha de dados em UMA linha do JSON", async () => {
  // `JSON.stringify(..., null, 2)` punha cada CELULA na sua linha. Numa tabela
  // real isso mais que dobra o texto devolvido ao modelo — e o teto de
  // `maxChars` passava a contar indentacao em vez de dados.
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabelas` });
  const bloco = /```json\n([\s\S]*?)\n```/.exec(r.text);
  assert.ok(bloco, `resposta sem bloco JSON:\n${r.text}`);
  assert.match(bloco[1], /\["Caneta","2"\]/, "a linha de dados nao saiu em uma linha so");
  assert.match(bloco[1], /"colunas": \["Produto","Preco"\]/, "o cabecalho nao saiu em uma linha so");
  assert.ok(Array.isArray(JSON.parse(bloco[1])), "o JSON compacto precisa continuar valido");
});

test("read_tables descarta a URL do icone, mas guarda o texto da celula", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-com-imagem` });
  assert.equal(r.isError, false);
  const tabelas = jsonDaResposta(r.text);
  assert.deepEqual(tabelas[0].colunas, ["Pais", "Populacao"]);
  // O alt da bandeira fica; o endereco do SVG, nao.
  assert.deepEqual(tabelas[0].linhas[0][0], "BR Brasil");
  assert.doesNotMatch(r.text, /img\.example\.org/, "URL de imagem vazando na celula");
  // Link continua link: o texto da ancora e o dado, o href e o que o modelo quer citar.
  assert.match(tabelas[0].linhas[1][0], /India/);
});

test("read_document le texto puro em vez de recusar o arquivo", async () => {
  // `.txt`, `.md` e `.csv` chegam como `text/plain` (GitHub, action=raw). Antes
  // a ferramenta respondia "nao e DOCX" e o agente parava sem ler o que podia.
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/notas.txt` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Formato: texto puro/);
  assert.match(r.text, /Node\.js nasceu em 2009/);
});

test("read_document diz qual ferramenta usar quando o formato nao e dele", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/falso.docx` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nao foi possivel extrair o texto/);
  assert.match(r.text, /read_page/, "o erro precisa apontar a ferramenta certa");
  assert.match(r.text, /read_pdf/);
});

test("read_tables aceita cabecalho mais curto que as linhas de dados", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-cabecalho-curto` });
  assert.equal(r.isError, false);
  const tabelas = jsonDaResposta(r.text);
  assert.deepEqual(tabelas[0].colunas, ["Nome", "coluna 2"]);
  assert.deepEqual(tabelas[0].linhas, [["Ana", "10"]]);
});

test("read_tables em pagina sem tabela avisa em vez de devolver vazio", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/pequena` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nenhuma tabela/);
});

test("read_tables nao parte emoji no corte da celula", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-emoji` });
  assert.equal(r.isError, false);
  assert.match(r.text, /a{399}…/);
  // Nenhum par substituto pela metade na resposta inteira.
  assert.doesNotMatch(r.text, /[\uD800-\uDFFF]/);
});

test("read_tables separa tabela vazia de tabela fora do limite", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabelas-mistas`, maxTabelas: 1 });
  assert.equal(r.isError, false);
  assert.match(r.text, /Tabelas: 3 encontrada\(s\), exibindo 1/);
  assert.match(r.text, /Tabelas vazias: 1 \(sem nenhuma celula preenchida\)/);
  assert.match(r.text, /Tabelas nao exibidas: 1 \(limite de 1 por chamada\)/);

  const tabelas = jsonDaResposta(r.text);
  assert.equal(tabelas.length, 1);
  assert.deepEqual(tabelas[0].colunas, ["Nome", "Qtd"]);
  assert.deepEqual(tabelas[0].linhas, [["Ana", "1"]]);
});

test("read_tables corta coluna demais e avisa onde parou", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-larga` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Colunas omitidas: 5 \(limite de 50 por tabela\)/);

  const tabelas = jsonDaResposta(r.text);
  assert.equal(tabelas[0].colunas.length, 50);
  assert.equal(tabelas[0].colunas[49], "C50");
  assert.equal(tabelas[0].colunasOmitidas, 5);
  assert.equal(tabelas[0].linhas[0].length, 50);
  assert.equal(tabelas[0].linhas[0][49], "v50");
});

test("read_tables conta todas as linhas mesmo montando so as primeiras", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-grande`, maxLinhas: 5 });
  assert.equal(r.isError, false);
  assert.match(r.text, /Linhas omitidas: 75 /);

  const tabelas = jsonDaResposta(r.text);
  assert.equal(tabelas.length, 3);
  for (const tabela of tabelas) {
    assert.equal(tabela.linhas.length, 5);
    assert.equal(tabela.linhasOmitidas, 25);
  }
});

test("read_tables em pagina so com tabela vazia explica em vez de devolver []", async () => {
  const r = await mcp.call("read_tables", { url: `${fixture.url}/tabela-so-vazia` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nenhuma tabela com dados: 1 <table> encontrada\(s\)/);
  assert.doesNotMatch(r.text, /```json/);
});

/* ----------------------------- extract_faq ----------------------------- */

test("extract_faq junta JSON-LD e secao visivel sem repetir pergunta", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 3 de 3/);
  assert.match(r.text, /## 1\. O envio e gratuito\?/);
  assert.match(r.text, /gratuito para todo o Brasil/);
  assert.match(r.text, /## 2\. Posso trocar o produto\?/);
  assert.match(r.text, /## 3\. Qual o prazo de entrega\?/);
  assert.match(r.text, /5 dias uteis/);
  assert.doesNotMatch(r.text, /Fale com a gente/);
  // Rodapé com link terminando em "?" não vira 4ª pergunta (contagem acima
  // continua 3 de 3); ele pode sobrar no fim da última resposta.
  assert.doesNotMatch(r.text, /^## \d+\. Last updated/m);
});

test("extract_faq respeita maxPerguntas", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq`, maxPerguntas: 1 });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 1 de 3/);
  assert.equal((r.text.match(/^## /gm) || []).length, 1);
});

test("extract_faq em pagina sem FAQ avisa em vez de devolver vazio", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/pequena` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nenhuma pergunta frequente/);
});

test("extract_faq reconhece titulos de FAQ e rotulos Q:/P1:/P:/R:", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-titulos` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 4 de 4/);
  assert.match(r.text, /## 1\. O frete e gratis\?/);
  assert.match(r.text, /## 2\. Aceita boleto\?/);
  assert.match(r.text, /## 3\. Qual o prazo\?/);
  assert.match(r.text, /## 4\. Tem nota fiscal\?/);
  assert.match(r.text, /Sim, acima de R\$ 100\./);
  assert.match(r.text, /Sim, a vista\./);
  assert.match(r.text, /5 dias uteis\./);
  assert.match(r.text, /Sim, por e-mail\./);
  // O rotulo "A:" faz parte do formato Q&A, nao da resposta.
  assert.doesNotMatch(r.text, /A: Sim/);
  // "Contato" fecha a secao; o texto dele nao entra em resposta nenhuma.
  assert.doesNotMatch(r.text, /Fale com a gente/);
});

test("extract_faq desembrulha links do titulo da pergunta", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-link` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 2 de 2/);
  assert.match(r.text, /## 1\. O envio e gratuito\?/);
  assert.match(r.text, /## 2\. O prazo e curto\?/);
  // Sem o endereco do link colado no titulo.
  assert.doesNotMatch(r.text, /\]\(/);
});

test("extract_faq tira marcacao HTML do JSON-LD", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-html` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 1 de 1/);
  assert.match(r.text, /## 1\. Tem garantia\?/);
  assert.match(r.text, /Sim, 12 meses\./);
  assert.doesNotMatch(r.text, /<p>|<strong>|<b>/);
});

test("extract_faq separa par 'Q: ... A: ...' na mesma linha", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-linha` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 2 de 2/);
  assert.match(r.text, /## 1\. Aceita boleto\?/);
  assert.match(r.text, /## 2\. Qual o prazo\?/);
  assert.match(r.text, /Sim, a vista\./);
  assert.match(r.text, /5 dias uteis\./);
  assert.doesNotMatch(r.text, /A: Sim/);
  assert.doesNotMatch(r.text, /R: 5 dias/);
});

test("extract_faq nao conta '## 1.' de bloco de codigo como pergunta exibida", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-cerca`, maxChars: 400 });
  assert.equal(r.isError, false);
  // A resposta tem uma cerca com "## 1. passos"; o corte mostra so a 1a pergunta.
  assert.match(r.text, /Perguntas: 1 de 2/);
});

test("extract_faq preserva os paragrafos da resposta", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-paragrafos` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Primeiro passo\.\n\nSegundo passo\./);
});

test("extract_faq conta so as perguntas que sobreviveram ao maxChars", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-longo`, maxChars: 600 });
  assert.equal(r.isError, false);
  const contagem = /Perguntas: (\d+) de 3/.exec(r.text);
  assert.ok(contagem, `sem cabecalho de contagem:\n${r.text}`);
  const titulos = (r.text.match(/^## \d+\. /gm) || []).length;
  assert.equal(Number(contagem[1]), titulos);
  assert.ok(titulos < 3, `o corte nao aconteceu: ${titulos}`);
});

test("extract_faq usa suggestedAnswer quando acceptedAnswer vem vazio", async () => {
  const r = await mcp.call("extract_faq", { url: `${fixture.url}/faq-sugerida` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Perguntas: 1 de 1/);
  assert.match(r.text, /## 1\. Tem garantia\?/);
  assert.match(r.text, /Sim, 12 meses\./);
});

/* ----------------------------- read_archived --------------------------- */

test("read_archived recusa timestamp fora do formato antes de chamar o arquivo", async () => {
  const r = await mcp.call("read_archived", { url: `${fixture.url}/info`, timestamp: "ontem" });
  assert.equal(r.isError, true);
  assert.match(r.text, /timestamp/);
  assert.match(r.text, /4 a 14/);
});

test("read_archived recusa timestamp com numero impar de digitos", async () => {
  // O Wayback só usa pedaços de data em pares; "20241" não é formato nenhum.
  const r = await mcp.call("read_archived", { url: `${fixture.url}/info`, timestamp: "20241" });
  assert.equal(r.isError, true);
  assert.match(r.text, /pares/);
});

test("read_archived: dataLegivel formata carimbo completo e parcial sem undefined", () => {
  assert.equal(dataLegivel("20240101235841"), "2024-01-01 23:58:41 UTC");
  assert.equal(dataLegivel("20240101"), "2024-01-01");
  assert.equal(dataLegivel("202401"), "2024-01");
  assert.equal(dataLegivel("2024010112"), "2024-01-01 12 UTC");
  assert.equal(dataLegivel("202401011230"), "2024-01-01 12:30 UTC");
  assert.equal(dataLegivel("2024"), "2024");
  assert.doesNotMatch(dataLegivel("2024010112"), /undefined/);
  assert.doesNotMatch(dataLegivel("202401"), /undefined/);
});

test("read_archived: carimboDaUrl lê o timestamp do endereço final", () => {
  assert.equal(
    carimboDaUrl("https://web.archive.org/web/20240101235841id_/http://example.com/"),
    "20240101235841"
  );
  assert.equal(
    carimboDaUrl("https://web.archive.org/web/20240101235841/http://example.com/"),
    "20240101235841"
  );
  assert.equal(carimboDaUrl("https://web.archive.org/web/2id_/https://example.com/"), "");
  // Data no caminho da página original não é data da captura.
  assert.equal(
    carimboDaUrl("https://web.archive.org/web/2id_/https://example.com/20240101/"),
    ""
  );
  // Com carimbo no lugar certo, a data do caminho original não confunde.
  assert.equal(
    carimboDaUrl("https://web.archive.org/web/20240101235841id_/https://example.com/20250101/"),
    "20240101235841"
  );
});

test("read_archived: paginaSemCaptura reconhece o aviso e não confunde conteúdo", () => {
  assert.equal(paginaSemCaptura("<p>Hrm. The Wayback Machine has not archived that URL.</p>"), true);
  assert.equal(
    paginaSemCaptura("<p>Wayback Machine doesn't have that page archived.</p>"),
    true
  );
  assert.equal(
    paginaSemCaptura("<p>This URL has been excluded from the Wayback Machine.</p>"),
    true
  );
  assert.equal(
    paginaSemCaptura("<p>This page cannot be crawled or displayed due to robots.txt.</p>"),
    true
  );
  // Artigo legítimo sobre arquivamento não pode virar "sem captura".
  assert.equal(
    paginaSemCaptura("<p>Este artigo explica por que alguns sites nao permitem arquivamento.</p>"),
    false
  );
  assert.equal(paginaSemCaptura("<p>O servico nao esta disponivel no momento.</p>"), false);
});

/* ----------------------------- read_document --------------------------- */

test("read_document extrai texto, metadados e tabela de um DOCX", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/exemplo.docx` });
  assert.equal(r.isError, false);
  assert.match(r.text, /^# Documento: exemplo\.docx/);
  assert.match(r.text, /Formato: DOCX/);
  assert.match(r.text, /Titulo: Contrato de teste/);
  assert.match(r.text, /Autor: Equipe Fixture/);
  assert.match(r.text, /Modificado: 2026-10-20T10:00:00Z/);
  assert.match(r.text, /Relatorio de teste/);
  assert.match(r.text, /Primeiro paragrafo do documento/);
  assert.match(r.text, /Celula A/);
  assert.match(r.text, /\| Celula B/);
});

test("read_document le os slides do PPTX na ordem da apresentacao", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/exemplo.pptx` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Formato: PPTX/);
  assert.match(r.text, /Slides: 2/);
  const primeiro = r.text.indexOf("## Slide 1");
  const segundo = r.text.indexOf("## Slide 2");
  assert.ok(primeiro !== -1 && segundo !== -1);
  // As relacoes dizem que o slide 1 da apresentacao e o slide2.xml.
  assert.match(r.text.slice(primeiro, segundo), /Conteudo do slide dois/);
  assert.match(r.text.slice(segundo), /Conteudo do slide um/);
});

test("read_document le os capitulos do EPUB na ordem do spine", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/exemplo.epub` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Formato: EPUB/);
  assert.match(r.text, /Titulo: Livro de teste/);
  assert.match(r.text, /Autor: Autora Fixture/);
  assert.match(r.text, /Capitulos: 2/);
  assert.ok(r.text.indexOf("Capitulo dois") < r.text.indexOf("Capitulo um"));
  // Links internos do livro viram texto; não poluem como markdown.
  assert.match(r.text, /Link interno/);
  assert.doesNotMatch(r.text, /\]\(/);
});

test("read_document explica quando o arquivo nao e um documento suportado", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/falso.docx` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Nao foi possivel extrair o texto/);
  assert.match(r.text, /nao comeca com assinatura ZIP/);
});

test("read_document avisa quantos capitulos do EPUB ficaram fora do teto", async () => {
  const r = await mcp.call("read_document", {
    url: `${fixture.url}/doc/livro-grande.epub`,
    maxChars: 300,
  });
  assert.equal(r.isError, false);
  assert.match(r.text, /Capitulos: 100 de 150/);
  assert.match(r.text, /AVISO: o EPUB lista 150 capitulos; o leitor para nos primeiros 100/);
  assert.match(r.text, /conteudo truncado em 300 caracteres/);
  // Documento não é página HTML: a dica de find_on_page não vale aqui.
  assert.doesNotMatch(r.text, /find_on_page e find_relevant/);
});

test("read_document: capa so com imagem nao vira !(url) nem entra na contagem", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/livro-com-capa.epub` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Capitulos: 1$/m);
  assert.doesNotMatch(r.text, /Capitulos: 1 de 2/);
  assert.doesNotMatch(r.text, /AVISO/);
  assert.doesNotMatch(r.text, /epub\.invalid|!\(/);
  // A capa também tem uma régua (<hr>): capítulo sem letra nenhuma não entra.
  assert.doesNotMatch(r.text, /^---$/m);
  assert.match(r.text, /Texto do capitulo unico\./);
});

test("read_document: URL que devolve pagina manda copiar o link de download", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/` });
  assert.equal(r.isError, false);
  assert.match(r.text, /Formato detectado: pagina, nao arquivo/);
  assert.match(r.text, /link de download/);
});

test("read_document: pagina HTML detectada tambem pelo content-type", () => {
  const peloCorpo = extrairDocumento(Buffer.from("<!DOCTYPE html><html><body>oi</body></html>"));
  assert.match(peloCorpo.erro, /pagina, nao o arquivo/);
  const peloTipo = extrairDocumento(Buffer.from("conteudo sem assinatura"), "text/html; charset=utf-8");
  assert.match(peloTipo.erro, /pagina, nao o arquivo/);
  // MIME de OOXML contem "xml" no meio: nao e pagina.
  const ooxml = extrairDocumento(
    Buffer.from("conteudo sem assinatura"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
  assert.match(ooxml.erro, /assinatura ZIP/);
});

test("read_document corta metadado gigante do arquivo no cabecalho", async () => {
  const r = await mcp.call("read_document", { url: `${fixture.url}/doc/titulo-longo.docx` });
  assert.equal(r.isError, false);
  assert.ok(r.text.length < 1500, `resposta com ${r.text.length} caracteres`);
  assert.match(r.text, /^Titulo: A+…$/m);
  assert.doesNotMatch(r.text, /A{400}/);
  assert.match(r.text, /Texto curto do corpo\./);
});

test("read_document: EPUB 3 le dcterms:modified e mantem link externo", () => {
  const container =
    '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" ' +
    'version="1.0"><rootfiles><rootfile full-path="c.opf" ' +
    'media-type="application/oebps-package+xml"/></rootfiles></container>';
  const opf =
    '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Livro externo</dc:title>' +
    '<meta property="dcterms:modified">2026-02-03T04:05:06Z</meta></metadata>' +
    '<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>' +
    '<item id="capa" href="capa.png"/></manifest>' +
    '<spine><itemref idref="a"/><itemref idref="capa"/></spine></package>';
  const capitulo =
    '<html><body><p>Veja <a href="https://example.com/fonte">a fonte</a> e o ' +
    '<a href="b.xhtml">capitulo dois</a>.</p></body></html>';
  const r = extrairDocumento(
    construirZip({
      "META-INF/container.xml": container,
      "c.opf": opf,
      "a.xhtml": capitulo,
      "capa.png": "BINARIODACAPA",
    })
  );
  assert.equal(r.formato, "EPUB");
  assert.equal(r.modificado, "2026-02-03T04:05:06Z");
  assert.match(r.texto, /\[a fonte\]\(https:\/\/example\.com\/fonte\)/);
  assert.match(r.texto, /capitulo dois/);
  assert.doesNotMatch(r.texto, /b\.xhtml/);
  // Item sem media-type e que nao e pagina nao entra como texto.
  assert.doesNotMatch(r.texto, /BINARIODACAPA/);
});

test("read_document: XML aceita fecho com espaco e quebras com atributo", () => {
  const documento =
    '<w:document xmlns:w="x"><w:body>' +
    '<w:p><w:r><w:t>A</w:t><w:br w:type="page"/><w:t>B</w:t><w:cr/><w:t>C</w:t>' +
    "<w:tab/><w:t>D</w:t></w:r></w:p>" +
    "<w:p><w:r><w:t>Um</w:t ><w:instrText>SEGREDO</w:instrText><w:t>Dois</w:t></w:r></w:p>" +
    "</w:body></w:document>";
  const r = extrairDocumento(construirZip({ "word/document.xml": documento }));
  assert.equal(r.formato, "DOCX");
  assert.match(r.texto, /A\nB\nC\tD/);
  // "</w:t >" fecha o bloco: o texto de instrucao fica de fora.
  assert.doesNotMatch(r.texto, /SEGREDO/);
  assert.match(r.texto, /UmDois/);
});

test("read_document nao parte emoji no corte de 500 mil caracteres", () => {
  const documento =
    '<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>' +
    "a".repeat(499999) +
    "😀" +
    "b".repeat(100) +
    "</w:t></w:r></w:p></w:body></w:document>";
  const r = extrairDocumento(construirZip({ "word/document.xml": documento }));
  assert.equal(r.caracteres, 499999 + 2 + 100);
  assert.equal(r.truncado, true);
  assert.equal(r.texto.length, 499999);
  const ultimo = r.texto.charCodeAt(r.texto.length - 1);
  assert.ok(!(ultimo >= 0xd800 && ultimo <= 0xdbff), "sobrou metade de um par surrogado");
});

test("read_document nao sugere read_pdf para binario antigo do Office", () => {
  const ole = Buffer.alloc(64);
  ole.writeUInt32BE(0xd0cf11e0, 0);
  const r = extrairDocumento(ole);
  assert.match(r.erro, /97-2003/);
  assert.doesNotMatch(r.erro, /read_pdf/);
});

test("read_document remove BOM do comeco do texto", () => {
  const documento =
    '<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>\uFEFFInicio</w:t></w:r></w:p></w:body></w:document>';
  const r = extrairDocumento(construirZip({ "word/document.xml": documento }));
  assert.doesNotMatch(r.texto, /\uFEFF/);
  assert.match(r.texto, /^Inicio/);
});

test("read_document: EPUB sem spine diz o motivo, e meta vazio nao herda valor alheio", () => {
  const container =
    '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="c.opf" media-type="application/oebps-package+xml"/>' +
    "</rootfiles></container>";
  const opfSemSpine =
    '<?xml version="1.0"?><package><metadata xmlns:dc="x"><dc:title>Vazio</dc:title></metadata>' +
    '<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    "</package>";
  const semSpine = extrairDocumento(
    construirZip({ "META-INF/container.xml": container, "c.opf": opfSemSpine, "a.xhtml": "<p>x</p>" })
  );
  assert.match(semSpine.erro, /spine/);

  const opfMetaVazio =
    '<?xml version="1.0"?><package><metadata xmlns:dc="x"><dc:title>Meta</dc:title>' +
    '<meta property="dcterms:modified"/><meta property="outra">NAO_E_DATA</meta></metadata>' +
    '<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest>' +
    '<spine><itemref idref="a"/></spine></package>';
  const r = extrairDocumento(
    construirZip({ "META-INF/container.xml": container, "c.opf": opfMetaVazio, "a.xhtml": "<p>x</p>" })
  );
  assert.equal(r.modificado, "");
});

/* ------------------ find_relevant_multi: entradas hostis ------------------ */

test("find_relevant_multi: quebra de linha na consulta nao forja campo", async () => {
  const r = await mcp.call("find_relevant_multi", {
    urls: [`${fixture.url}/multi/a`],
    query: "lobo\nURL: falsa",
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Consulta: "lobo URL: falsa"/);
  assert.doesNotMatch(r.text, /^URL: falsa/m);
});

test("find_relevant_multi: consulta acima de 500 caracteres e recusada", async () => {
  const r = await mcp.call("find_relevant_multi", {
    urls: [`${fixture.url}/multi/a`],
    query: "a".repeat(501),
  });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /500/);
});

test("find_relevant_multi: maxChars trunca a resposta", async () => {
  const r = await mcp.call("find_relevant_multi", {
    urls: [`${fixture.url}/multi/a`, `${fixture.url}/multi/b`],
    query: "lobo",
    maxChars: 250,
  });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /conteudo truncado em 250 caracteres/);
  assert.match(r.text, /maxChars maior/);
  assert.doesNotMatch(r.text, /find_on_page e find_relevant/);
});
