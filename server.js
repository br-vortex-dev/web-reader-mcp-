#!/usr/bin/env node
/**
 * web-reader-mcp — servidor MCP feito do zero.
 *
 * - Zero dependências (nenhum npm install necessário).
 * - Sem API key e sem scraping de buscador: a busca é feita pela IA,
 *   que passa as URLs para as ferramentas de leitura.
 * - Protocolo MCP (stdio, JSON-RPC newline-delimited) implementado à mão.
 * - Parser de HTML → markdown também implementado à mão (tokenizer próprio).
 *
 * Ferramentas (19) — a fonte da verdade e src/tool-schemas.mjs, travada por
 * teste contra tests/snapshot/tools-list.json (mudar o catálogo sem atualizar o
 * snapshot quebra a suíte; esta lista comentario nao tem teste, entao ela e
 * resumo, nao especificacao):
 *   leitura        read_page(url, maxChars?, offset?)   -> titulo + conteudo em markdown, em janelas
 *                  read_multiple_pages(urls)            -> ate 30 paginas por chamada
 *                  read_dynamic_page(url)               -> pagina de JavaScript, sem navegador
 *                  read_pdf(url) / read_document(url)   -> PDF / DOCX, PPTX, EPUB (sem OCR)
 *                  read_video(url, lang?)               -> metadados + capitulos + transcricao
 *                  read_feed(url) / read_json(url, p?)  -> RSS/Atom/JSON Feed e API JSON
 *                  read_archived(url, timestamp?)       -> captura do Internet Archive
 *   recorte        find_on_page(url, query)             -> so os trechos que casam (literal ou regex)
 *                  find_relevant(url, query)            -> trechos por assunto, com nota
 *                  find_relevant_multi(urls, query)     -> a mesma busca em ate 8 fontes
 *                  read_tables(url) / extract_faq(url)  -> tabelas como dado; perguntas e respostas
 *                  extract_page_info(url)               -> cartao da pagina (barato, sem corpo)
 *                  diff_page(url)                       -> o que mudou desde a ultima leitura
 *   descoberta     extract_links(url)                   -> links da pagina (interno/externo)
 *                  discover_urls(url)                   -> sitemap.xml ou links da home
 *                  crawl_site(url)                      -> BFS pelos links internos
 *
 * Nao existe ferramenta de busca: a descobeca comeca de uma URL que voce tem.
 * Ver docs/PLANO.md (F3) para o passo de pesquisa que o produto ainda nao tem.
 */

import { SERVER_NAME, ALLOW_PRIVATE_HOSTS, SNAPSHOT_DIR } from "./src/config.mjs";
import { carregarSnapshotsDoDisco } from "./src/snapshot.mjs";
import { startStdio, startHttp, encerrarPorErro } from "./src/server.mjs";
import { iniciarAquecedor } from "./src/warmer.mjs";

if (ALLOW_PRIVATE_HOSTS) {
  console.error(
    `[${SERVER_NAME}] AVISO: ALLOW_PRIVATE_HOSTS=1 — o bloqueio de hosts privados/internos está DESLIGADO (apenas uso local).`
  );
}

// Marcas do diff_page em disco: recuperadas antes de servir o primeiro pedido.
if (SNAPSHOT_DIR) {
  const carregadas = carregarSnapshotsDoDisco();
  console.error(`[${SERVER_NAME}] marcas do diff_page em ${SNAPSHOT_DIR}: ${carregadas} recuperadas.`);
} else {
  console.error(
    `[${SERVER_NAME}] AVISO: sem SNAPSHOT_DIR — as marcas do diff_page vivem só em memória e ` +
      `reinício/scale horizontal apagam o ponto de comparação.`
  );
}

// Render define PORT -> modo HTTP. Local -> stdio. `--http` força HTTP, `--stdio` força stdio.
const FORCE_HTTP = process.argv.includes("--http");
const FORCE_STDIO = process.argv.includes("--stdio");
const HTTP_MODE = FORCE_HTTP || (!FORCE_STDIO && !!process.env.PORT);

// Exceção/rejeição não tratada = estado desconhecido. Política: LOGAR e MORRER.
process.on("uncaughtException", (err) => {
  console.error(`[${SERVER_NAME}] exceção não tratada:`, err);
  encerrarPorErro("exceção não tratada");
});
process.on("unhandledRejection", (err) => {
  console.error(`[${SERVER_NAME}] rejeição não tratada:`, err);
  encerrarPorErro("rejeição não tratada");
});

if (HTTP_MODE) {
  await startHttp();
  // Só no modo HTTP/produção: em stdio o processo vive o que a conversa dura e
  // não existe tráfego de vários clientes para justificar aquecimento.
  iniciarAquecedor();
} else {
  startStdio();
}
