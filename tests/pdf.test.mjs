// Testes do read_pdf (extracao de texto de PDF) com fixtures locais.
//
// O que se quer garantir:
// - PDF de verdade (content stream FlateDecode com Tj/TJ/TD) -> texto extraido,
//   com ESPACOS reconstruidos a partir do kerning do TJ e QUEBRAS a partir do Td.
// - Corpo que nao comeca com %PDF- -> caminho "nao reconhecido", sem erro cru.
// - maxChars aplicado com aviso de truncamento.
// - A extracao roda dentro do cache: reler a mesma URL nao reparseia.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFixture, startMcp } from "./helpers.mjs";
import { deHex } from "../src/pdf.mjs";

let fixture;
let mcp;

before(async () => {
  fixture = await startFixture();
  mcp = await startMcp({ ALLOW_PRIVATE_HOSTS: "1" });
});
after(async () => {
  mcp?.close();
  await fixture?.close();
});

test("PDF valido: extrai o texto e reconstroi espacos e quebras", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/simples.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false);
  const t = r.text;
  assert.match(t, /# PDF:/);
  assert.match(t, /Relatorio de teste do leitor de PDF/);
  // Espacos reconstruidos a partir do TJ (cada palavra veio de um pedaco).
  assert.match(t, /Texto com espacos reconstruidos/);
  assert.match(t, /Segunda linha do documento\./);
  // A quebra entre as linhas nao virou texto colado.
  assert.ok(!/reconstruidosSegunda/.test(t), "linhas nao podem sair coladas");
});

test("PDF valido: informa contagem de paginas", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/simples.pdf`, maxChars: 8000 });
  assert.match(r.text, /Paginas: 1/);
});

test("corpo que nao e PDF devolve aviso, nao erro cru", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/nao-pdf.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false);
  assert.match(r.text, /nao reconhecido/i);
  assert.match(r.text, /%PDF-/);
});

test("maxChars trunca com aviso e diz quanto foi exibido", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/simples.pdf`, maxChars: 200 });
  assert.match(r.text, /exibidos 200/);
  assert.match(r.text, /truncado/);
});

test("releitura da mesma URL reaproveita a extracao (cache)", async () => {
  const url = `${fixture.url}/pdf/simples.pdf`;
  const r1 = await mcp.call("read_pdf", { url, maxChars: 8000 });
  const r2 = await mcp.call("read_pdf", { url, maxChars: 8000 });
  assert.equal(r1.text, r2.text);
});

// O read_pdf e o read_page usavam a MESMA chave de cache. O read_pdf sobre uma
// pagina HTML guardava "nao e PDF" (texto vazio) na entrada que o read_page
// depois servia como pagina em branco.
test("read_pdf em pagina HTML nao envenena o cache do read_page", async () => {
  const url = `${fixture.url}/pagina`;
  const pdf = await mcp.call("read_pdf", { url, maxChars: 8000 });
  assert.equal(pdf.isError, false, pdf.text);
  assert.match(pdf.text, /nao reconhecido/i);

  const pagina = await mcp.call("read_page", { url, maxChars: 8000 });
  assert.equal(pagina.isError, false, pagina.text);
  assert.match(pagina.text, /CASO 1/);
  assert.match(pagina.text, /Fixture Parser/);
});

// A outra direcao do mesmo defeito: o read_page sobre um PDF guardava o
// binario decodificado como texto na entrada que o read_pdf depois tentava
// extrair (sem os bytes crus, a extracao dizia que nao era PDF).
test("read_page em PDF nao envenena a extracao do read_pdf", async () => {
  const url = `${fixture.url}/pdf/simples.pdf`;
  await mcp.call("read_page", { url, maxChars: 2000 });
  const pdf = await mcp.call("read_pdf", { url, maxChars: 8000 });
  assert.equal(pdf.isError, false, pdf.text);
  assert.match(pdf.text, /Relatorio de teste do leitor de PDF/);
});

// --- segunda rodada: defeitos encontrados na auditoria do extrator ---

test("parenteses aninhados, Td horizontal e comentario % saem certos", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/recursos.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  // Parenteses ANINHADOS fazem parte do texto (antes a string parava no
  // primeiro ")" e o resto virava lixo).
  assert.match(r.text, /Ola \(mundo\)!/);
  // Palavras posicionadas com Td horizontal continuam separadas.
  assert.match(r.text, /Primeira Segunda/);
  // O comentario % nao entra na saida nem e interpretado como operador.
  assert.ok(!r.text.includes("comentario"), r.text);
});

test("a palavra endstream dentro do conteudo nao corta a extracao", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/endstream-literal.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /A palavra endstream aparece aqui/);
  assert.match(r.text, /Depois dela o texto continua/);
});

test("kerning normal nao vira espaco; ajuste de palavra vira", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/kerning.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  // -20 e kerning de letra: "Kerning" continua uma palavra so.
  assert.match(r.text, /Kerning/);
  assert.match(r.text, /uma palavra/);
});

test("content streams emendados nao colam o texto", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/duas-partes.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Parte um\nParte dois/);
});

test("imagem curta antes do conteudo nao descarta o texto", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/imagem-curta.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Texto depois da imagem curta/);
});

test("texto desenhado so com operador de aspas nao some", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/aspas.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Aspas\nSimples/);
});

test("escapes de string: octal e continuacao de linha", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/escapes.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  // \134 produz uma barra invertida de verdade; a barra no fim da linha so
  // continua a string (nao entra no texto e nao vira espaco).
  assert.match(r.text, /Octal \\ e continuaaqui/);
});

test("PDF com /Encrypt explica que e protegido por senha", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/criptografado.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /protegido por senha/i);
  assert.match(r.text, /Encrypt/);
  assert.match(r.text, /Paginas: 1/);
  assert.ok(!/OCR/.test(r.text), "senha nao pode ser confundida com PDF escaneado");
});

test("PDF so de imagem avisa que nao ha texto (sem OCR)", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/escaneado.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /OCR/);
  assert.ok(!/senha/i.test(r.text), "escaneado nao pode ser confundido com senha");
});

test("BOM e espaco antes do %PDF- nao impedem a leitura", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/bom.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /PDF com BOM no comeco/);
});

test("conta paginas guardadas em object stream (PDF 1.5+)", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/objstm.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Pagina um/);
  assert.match(r.text, /Paginas: 2/);
});

test("bloco com Td seguido de bloco com Tm nao cola o texto", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/dois-blocos.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Titulo da secao\nParagrafo seguinte/);
});

test("pagina duplicada nao dobra a contagem (vale o Count da arvore)", async () => {
  const r = await mcp.call("read_pdf", { url: `${fixture.url}/pdf/paginas-duplicadas.pdf`, maxChars: 8000 });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Pagina unica/);
  assert.match(r.text, /Paginas: 1/);
  assert.ok(!/Paginas: 2/.test(r.text), r.text);
});

test("titulo usa so o nome do arquivo, sem query nem %20", async () => {
  const comQuery = await mcp.call("read_pdf", {
    url: `${fixture.url}/pdf/nome-sujo.pdf?versao=2`,
    maxChars: 8000,
  });
  const titulo1 = comQuery.text.split("\n")[0];
  assert.equal(titulo1, "# PDF: nome-sujo.pdf");

  const comEspaco = await mcp.call("read_pdf", {
    url: `${fixture.url}/pdf/relatorio%20final.pdf`,
    maxChars: 8000,
  });
  const titulo2 = comEspaco.text.split("\n")[0];
  assert.equal(titulo2, "# PDF: relatorio final.pdf");
});

// A string hexadecimal de PDF com numero IMPAR de digitos: o ultimo digito e
// o nibble baixo do ultimo byte ("<ABC>" = AB 0C). Preencher a direita dava
// C0 e trocava o caractere.
test("deHex trata nibble impar pelo lado certo", () => {
  assert.equal(deHex("414243"), "ABC");
  assert.equal(deHex("41 42 43"), "ABC");
  assert.equal(deHex("ABC"), "\xab\x0c");
  assert.equal(deHex("41424"), "AB\x04");
});
