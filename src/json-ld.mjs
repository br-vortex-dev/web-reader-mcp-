/**
 * json-ld.mjs — dados estruturados da página (application/ld+json).
 *
 * O QUE É
 *   Muitos sites publicam, num <script type="application/ld+json">, a mesma
 *   informação que mostram na tela: autor, data, perguntas frequentes, receita,
 *   avaliação. Ler esse bloco é mais confiável do que adivinhar pelo HTML e é
 *   a fonte que o Google usa. Aqui ficam as funções que encontram, achatam e
 *   interpretam esses objetos.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: o payload da página (o mesmo objeto que o cache guarda).
 *   Sai:   uma lista de objetos JSON-LD já sem os envelopes (`@graph`, arrays).
 *
 * QUEM USA
 *   Usado por: page-info.mjs e faq.mjs.
 */

import { proximaTag, fimDaTag, atributosDaTag } from "./html-parser.mjs";

// O JSON-LD é conteúdo da página: um site malicioso pode aninhar listas até
// estourar a pilha. Nenhuma marcação real chega perto disso.
const PROFUNDIDADE_MAXIMA = 20;

const FECHO_DE_SCRIPT = /<\/script\s*>/gi;

/**
 * Um envelope é um objeto que só agrupa outros (`@graph`) ou uma marcação sem
 * tipo. Descer por ele evita que o consumidor precise saber a forma do site.
 */
function achatar(valor, saida, profundidade = 0) {
  if (profundidade > PROFUNDIDADE_MAXIMA) return;
  if (Array.isArray(valor)) {
    for (const item of valor) achatar(item, saida, profundidade + 1);
    return;
  }
  if (!valor || typeof valor !== "object") return;
  if (Array.isArray(valor["@graph"])) {
    for (const item of valor["@graph"]) achatar(item, saida, profundidade + 1);
    // O nó externo normalmente é só o envelope; quando ele mesmo tem tipo,
    // também é um dado da página e não pode ser descartado.
    if (valor["@type"]) saida.push(valor);
    return;
  }
  saida.push(valor);
}

/** Tipo do script é o JSON-LD (aceita maiúsculas e parâmetros depois do ";"). */
function ehJsonLd(tipo) {
  return String(tipo || "").split(";")[0].trim().toLowerCase() === "application/ld+json";
}

/**
 * Extrai os objetos JSON-LD do HTML.
 *
 * JSON quebrado é comum (vírgula sobrando, aspas soltas): um script inválido
 * não invalida a página, então ele é ignorado e os demais seguem valendo.
 *
 * A varredura é linear (indexOf de "<"): o regex de antes, com `[^>]*`, voltava
 * atrás a cada posição numa página malformada (100 KB de "<script " sem ">"
 * custavam segundos) e podia ser usado para travar o servidor.
 */
function extrairJsonLd(html) {
  const itens = [];
  let pos = -1;
  while ((pos = proximaTag(html, "script", pos + 1)) !== -1) {
    const fim = fimDaTag(html, pos);
    if (fim === -1) break;
    const attrs = atributosDaTag(html.slice(pos, fim));
    FECHO_DE_SCRIPT.lastIndex = fim + 1;
    const fecho = FECHO_DE_SCRIPT.exec(html);
    // Script sem </script> engole o resto do documento, como no navegador.
    if (!fecho) break;
    if (ehJsonLd(attrs.type)) {
      try {
        achatar(JSON.parse(html.slice(fim + 1, fecho.index).trim()), itens);
      } catch {
        // script inválido: o próximo pode ser o bom
      }
    }
    pos = fecho.index;
  }
  return itens;
}

/**
 * Os dados estruturados da página, presos ao PAYLOAD: page-info e faq olham a
 * mesma página em chamadas seguidas e, sem isto, parseariam o JSON-LD duas
 * vezes. O WeakMap solta tudo quando o cache troca o objeto da página.
 */
const memoDeJsonLd = new WeakMap();

export function jsonLdDaPagina(payload) {
  let itens = memoDeJsonLd.get(payload);
  if (itens) return itens;
  itens = extrairJsonLd(String((payload && payload.text) || ""));
  memoDeJsonLd.set(payload, itens);
  return itens;
}

/** Tipos declarados por um objeto ("Article", ["Article", "NewsArticle"]). */
export function tiposDe(item) {
  const tipo = item && item["@type"];
  if (Array.isArray(tipo)) return tipo.filter((t) => typeof t === "string");
  return typeof tipo === "string" ? [tipo] : [];
}

/** Todos os tipos da página, sem repetição e na ordem em que aparecem. */
export function tiposDaPagina(itens) {
  const vistos = new Set();
  const tipos = [];
  for (const item of itens) {
    for (const tipo of tiposDe(item)) {
      const chave = tipo.toLowerCase();
      if (vistos.has(chave)) continue;
      vistos.add(chave);
      tipos.push(tipo);
    }
  }
  return tipos;
}

/**
 * Texto legível de um campo que pode vir como string, número, lista, objeto
 * com `name` ou o formato `{"@value": "..."}`. Devolve "" quando não há nada.
 * A profundidade é limitada pelo mesmo motivo do achatar.
 */
export function textoDe(valor, profundidade = 0) {
  if (profundidade > PROFUNDIDADE_MAXIMA) return "";
  if (typeof valor === "string") return valor.trim();
  if (typeof valor === "number") return String(valor);
  if (Array.isArray(valor)) {
    for (const item of valor) {
      const texto = textoDe(item, profundidade + 1);
      if (texto) return texto;
    }
    return "";
  }
  if (valor && typeof valor === "object") {
    for (const chave of ["name", "@value", "text", "headline"]) {
      const texto = textoDe(valor[chave], profundidade + 1);
      if (texto) return texto;
    }
  }
  return "";
}

/** Autor de um objeto JSON-LD (pode ser um ou uma lista de pessoas). */
export function autorDe(item) {
  return textoDe(item && item.author);
}
