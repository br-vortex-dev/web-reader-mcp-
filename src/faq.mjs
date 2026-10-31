/**
 * faq.mjs — perguntas frequentes (extract_faq).
 *
 * O QUE É
 *   Extrai pares pergunta/resposta de duas fontes: os dados estruturados
 *   (JSON-LD FAQPage) e a seção visível com título de FAQ. A primeira é
 *   precisa; a segunda cobre site que não publica JSON-LD.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: a URL + limite de perguntas e caracteres.
 *   Sai:   perguntas numeradas com a resposta inteira (recortada), sem
 *          repetir a mesma pergunta quando as duas fontes concordam.
 *
 * QUEM USA
 *   Usado por: tools.mjs.
 *   Importa de: conversao, fetch, json-ld, relevancia, utils.
 */

import {
  fetchTextDocumentoCached,
  validateHttpUrl,
  clampTimeoutMs,
  clampMaxChars,
  ensureHtml,
  truncate,
} from "./fetch.mjs";
import { markdownCompleto } from "./conversao.mjs";
import { normalizarTexto, recortarTrecho } from "./relevancia.mjs";
import { jsonLdDaPagina, tiposDe, textoDe } from "./json-ld.mjs";
import { inteiroOuPadrao, emLinha, cortarSemPartirEmoji } from "./utils.mjs";

const LIMITE_RESPOSTA = 1200;
const LIMITE_RESPOSTA_EXIBIDA = 900;
const TAMANHO_MAXIMO_PERGUNTA = 300;
const LIMITE_URL = 2000;

// Títulos que anunciam uma seção de FAQ, nas línguas que o servidor mais vê.
// A comparação é feita sobre o texto sem acento e SEM pontuação, para "Q&A",
// "F.A.Q." e "FAQ's" caírem no mesmo lugar. A palavra sozinha já conta:
// "Perguntas", "Dúvidas", "Questions" e "Preguntas" são títulos comuns.
const TITULO_DE_FAQ =
  /\b(faqs?|f a q|q a|q and a|perguntas|duvidas|questoes frequentes|questions|preguntas)\b/;

function ehTituloDeFaq(texto) {
  const chave = normalizarTexto(texto)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return TITULO_DE_FAQ.test(chave);
}

// Rótulos: "Pergunta 1:", "Perg:", "Question:", "Q:", "Q1:", "P1:". O "P"
// sozinho só vale com dois-pontos ("P: ... R: ..."): "P." é a abreviação de
// "P. ex., ..." e não pode virar pergunta.
const ROTULO_DE_PERGUNTA =
  /^(?:(?:perg(?:unta)?|question)\s*\d*|q\s*\d*|p\s*\d+)\s*[:\-.]\s*|^p\s*:\s*/i;

// Rótulo de resposta do formato Q&A ("A:", "R:", "Resposta:"): é estrutura,
// não conteúdo, e sai do começo da resposta. As marcas em volta ("**A:**")
// também saem, senão o negrito do rótulo sobra sozinho no texto.
const ROTULO_DE_RESPOSTA = /^[*_`]*\s*(?:a|r|resposta)[*_`]*\s*[:\-.]\s*[*_`]*\s*/i;

/**
 * Título de FAQ às vezes é um link-âncora inteiro ("[Como ...?](#como)"):
 * sem desembrulhar ele deixa de ser reconhecido como pergunta e o texto
 * sairia com o endereço colado.
 */
function desembrulharLink(texto) {
  const casado = /^\[([^\]]+)\]\([^)]*\)$/.exec(texto);
  return casado ? casado[1] : texto;
}

/** Uma linha é pergunta quando termina em "?" ou vem rotulada (Q:, P1:). */
function parecePergunta(texto) {
  const limpo = desembrulharLink(
    String(texto || "")
      .replace(/[*_`]/g, "")
      .trim()
  );
  if (!limpo || limpo.length > TAMANHO_MAXIMO_PERGUNTA) return false;
  return /\?\s*$/.test(limpo) || ROTULO_DE_PERGUNTA.test(limpo);
}

/**
 * "Q: pergunta? A: resposta" na mesma linha. Sem separar, a resposta entraria
 * colada ao texto da pergunta. O corte é ancorado no primeiro "?" e exige o
 * rótulo de resposta, para não partir uma pergunta que use "A:" no meio.
 */
function separarParNaLinha(texto) {
  const limpo = String(texto || "")
    .replace(/[*_`]/g, "")
    .trim();
  if (!ROTULO_DE_PERGUNTA.test(limpo)) return null;
  const interrogacao = limpo.indexOf("?");
  if (interrogacao === -1) return null;
  const resto = limpo.slice(interrogacao + 1);
  const semRotulo = resto.replace(ROTULO_DE_RESPOSTA, "");
  if (semRotulo === resto) return null;
  return { pergunta: limpo.slice(0, interrogacao + 1), resposta: semRotulo.trim() };
}

/**
 * Pergunta escrita em PARÁGRAFO (não em título). Aqui o crivo é mais duro de
 * propósito: no fim de páginas de FAQ mora o rodapé, e uma linha como
 * "Last updated ... [Found a bug](...?)" termina em "?" sem ser pergunta.
 * Link na própria linha e cauda longa são marcas de navegação/rodapé — o
 * título, que é estrutura, continua aceitando qualquer "?".
 */
function parecePerguntaDeParagrafo(texto) {
  if (!parecePergunta(texto)) return false;
  const limpo = String(texto || "").trim();
  if (/\]\(/.test(limpo)) return false;
  return limpo.split(/\s+/).length <= 25;
}

function limparPergunta(texto) {
  return desembrulharLink(
    String(texto || "")
      .replace(/[*_`]/g, "")
      .trim()
  )
    // Link no meio da pergunta vira o texto dele; o endereço só atrapalha
    // na linha do título.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // O rótulo é estrutura ("Q:"), não parte da pergunta; o número do item
    // já é posto pelo próprio formato da resposta.
    .replace(ROTULO_DE_PERGUNTA, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * JSON-LD costuma trazer a resposta com marcação ("<p>...</p>"); na resposta
 * em texto a etiqueta vira lixo. O corte exige letra depois do "<" para não
 * comer comparação matemática ("a < b").
 */
function semEtiquetas(texto) {
  return String(texto || "")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    // A etiqueta vira espaço para não colar palavras; o espaço que sobra
    // antes da pontuação ("meses .") é removido.
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Perguntas do JSON-LD FAQPage (mainEntity[s]). */
function perguntasDoJsonLd(itens) {
  const perguntas = [];
  for (const item of itens) {
    if (!tiposDe(item).some((tipo) => tipo.toLowerCase() === "faqpage")) continue;
    const entidades = Array.isArray(item.mainEntity) ? item.mainEntity : item.mainEntity ? [item.mainEntity] : [];
    for (const entidade of entidades) {
      const pergunta = semEtiquetas(textoDe(entidade && entidade.name));
      // acceptedAnswer só com marcação ("<p></p>") não pode esconder o
      // suggestedAnswer preenchido: por isso os dois são limpos e testados
      // separadamente.
      const resposta =
        semEtiquetas(textoDe(entidade && entidade.acceptedAnswer)) ||
        semEtiquetas(textoDe(entidade && entidade.suggestedAnswer));
      if (!pergunta || !resposta) continue;
      perguntas.push({
        pergunta: limparPergunta(pergunta),
        resposta: cortarSemPartirEmoji(resposta, LIMITE_RESPOSTA),
      });
    }
  }
  return perguntas;
}

/**
 * Perguntas da seção visível.
 *
 * Percorre o markdown com uma pilha simples de títulos: o nível do título que
 * abriu a seção de FAQ é a fronteira; o que está abaixo dele é conteúdo da
 * seção. Dentro da seção, uma pergunta pode ser um subtítulo (padrão de
 * documentação) ou um parágrafo que termina em "?" (padrão de <details>).
 * A resposta é tudo até a próxima pergunta ou o fim da seção.
 */
function perguntasDaSecao(markdown) {
  const linhas = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const perguntas = [];
  let nivelFaq = 0;
  let pergunta = null;
  let resposta = [];
  let dentroDeCerca = false;

  const guardar = () => {
    if (!pergunta) return;
    // A resposta às vezes vem rotulada ("A: ..."), herança do formato Q&A;
    // o rótulo é estrutura e não deve ocupar a primeira linha.
    const texto = resposta.join("\n").trim().replace(ROTULO_DE_RESPOSTA, "");
    if (texto) {
      perguntas.push({
        pergunta,
        resposta: cortarSemPartirEmoji(texto.replace(/\n{3,}/g, "\n\n"), LIMITE_RESPOSTA),
      });
    }
    pergunta = null;
    resposta = [];
  };

  for (const linha of linhas) {
    if (linha.trimStart().startsWith("```")) {
      dentroDeCerca = !dentroDeCerca;
      if (pergunta) resposta.push(linha);
      continue;
    }
    if (dentroDeCerca) {
      if (pergunta) resposta.push(linha);
      continue;
    }

    const titulo = /^(#{1,6})\s+(.+?)\s*$/.exec(linha);
    if (titulo) {
      const nivel = titulo[1].length;
      const texto = titulo[2].trim();
      // Título de nível igual ou acima fecha a seção de FAQ.
      if (nivelFaq > 0 && nivel <= nivelFaq) {
        guardar();
        nivelFaq = 0;
      }
      if (nivelFaq === 0) {
        if (ehTituloDeFaq(texto)) nivelFaq = nivel;
        continue;
      }
      if (nivel > nivelFaq && parecePergunta(texto)) {
        guardar();
        pergunta = limparPergunta(texto);
        continue;
      }
      // Outro título dentro da FAQ (categoria, "Saiba mais") encerra a
      // resposta atual; as perguntas seguintes continuam valendo na seção.
      guardar();
      continue;
    }

    if (nivelFaq === 0) continue;
    if (!linha.trim()) {
      // A linha em branco separa parágrafos da MESMA resposta; sem guardá-la,
      // o texto viraria uma linha só e os parágrafos se juntariam na leitura.
      if (pergunta) resposta.push("");
      continue;
    }

    const texto = linha.trim();
    const par = separarParNaLinha(texto);
    if (par) {
      guardar();
      // Par sem resposta ("Q: ...? A:") é consumido assim mesmo: sem isto a
      // linha cairia no ramo genérico e o rótulo "A:" entraria na pergunta.
      const perguntaDoPar = limparPergunta(par.pergunta);
      if (perguntaDoPar && par.resposta) {
        perguntas.push({
          pergunta: perguntaDoPar,
          resposta: cortarSemPartirEmoji(par.resposta, LIMITE_RESPOSTA),
        });
      }
      continue;
    }
    if (parecePerguntaDeParagrafo(texto)) {
      guardar();
      pergunta = limparPergunta(texto);
      continue;
    }
    if (pergunta) resposta.push(texto);
  }
  guardar();
  return perguntas;
}

/**
 * Junta as duas fontes sem repetir pergunta. A comparação é pela forma
 * normalizada (sem acento, sem pontuação), porque o JSON-LD e o texto visível
 * raramente são idênticos caractere a caractere.
 */
function juntarPerguntas(jsonLd, visiveis) {
  const vistos = new Set();
  const todas = [];
  for (const item of [...jsonLd, ...visiveis]) {
    const chave = normalizarTexto(item.pergunta).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!chave || vistos.has(chave)) continue;
    vistos.add(chave);
    todas.push(item);
  }
  return todas;
}

/**
 * A extração é presa ao payload: enumerar as perguntas percorre o markdown
 * inteiro, e a página quente é servida do cache repetidas vezes.
 */
const memoDePerguntas = new WeakMap();

function perguntasDaPagina(payload) {
  const guardadas = memoDePerguntas.get(payload);
  if (guardadas) return guardadas;
  const itens = jsonLdDaPagina(payload);
  const perguntas = juntarPerguntas(perguntasDoJsonLd(itens), perguntasDaSecao(markdownCompleto(payload)));
  memoDePerguntas.set(payload, perguntas);
  return perguntas;
}

/**
 * Conta as perguntas que sobreviveram ao corte de caracteres. A varredura
 * ignora o conteúdo de cercas de código: uma resposta técnica pode ter uma
 * linha "## 1. ..." e inflar a contagem.
 */
function contarPerguntasNoTexto(texto) {
  let dentroDeCerca = false;
  let total = 0;
  for (const linha of String(texto || "").split("\n")) {
    if (linha.trimStart().startsWith("```")) {
      dentroDeCerca = !dentroDeCerca;
      continue;
    }
    if (!dentroDeCerca && /^## \d+\. /.test(linha)) total++;
  }
  return total;
}

/**
 * Ferramenta extract_faq.
 */
export async function toolExtractFaq(args = {}) {
  const parsed = validateHttpUrl(args.url);
  const timeoutMs = clampTimeoutMs(args.timeoutMs);
  const maxChars = clampMaxChars(args.maxChars);
  const maxPerguntas = inteiroOuPadrao(args.maxPerguntas, 15, 1, 50);

  const payload = await fetchTextDocumentoCached(parsed.href, { timeoutMs });
  ensureHtml(payload.contentType, payload.text, payload.finalUrl);
  const url = emLinha(payload.finalUrl, LIMITE_URL);

  const todas = perguntasDaPagina(payload);
  if (todas.length === 0) {
    return (
      `# FAQ: ${url}\nURL: ${url}\n\n` +
      `Nenhuma pergunta frequente encontrada. Procurei em dados estruturados (FAQPage) ` +
      `e em secoes com titulo de FAQ.\n` +
      (payload.cortado ? `AVISO: o documento foi cortado no teto de download; pode haver FAQ depois do corte.\n` : "")
    );
  }

  const exibidas = todas.slice(0, maxPerguntas);
  const linhas = [
    `# FAQ: ${url}`,
    `URL: ${url}`,
    `Perguntas: ${exibidas.length} de ${todas.length}`,
  ];
  if (payload.cortado) {
    linhas.push(`AVISO: documento cortado no teto de download; a pagina pode ter mais perguntas.`);
  }
  linhas.push("");

  exibidas.forEach((item, i) => {
    linhas.push(`## ${i + 1}. ${item.pergunta}`);
    linhas.push(recortarTrecho(item.resposta, LIMITE_RESPOSTA_EXIBIDA));
    linhas.push("");
  });

  // O corte é do relatório de FAQ, não da página: a dica de buscar com
  // find_on_page não devolveria pares, então ela fica desligada.
  const recorte = truncate(linhas.join("\n").trimEnd(), maxChars, { dicaDeBusca: false });
  if (!recorte.truncated) return recorte.text;
  // O corte por caracteres pode comer perguntas inteiras. O cabeçalho tem de
  // contar as que sobraram de verdade, e não as que foram planejadas.
  const mostradas = contarPerguntasNoTexto(recorte.text);
  return recorte.text.replace(
    `Perguntas: ${exibidas.length} de ${todas.length}`,
    `Perguntas: ${mostradas} de ${todas.length}`
  );
}
