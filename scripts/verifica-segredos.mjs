#!/usr/bin/env node
/**
 * verifica-segredos.mjs — a checagem que impediria o vazamento de 19/10.
 *
 * O que aconteceu de verdade: um token de producao do Render foi colado como
 * valor padrao em sete scripts de medicao dentro de `dev/`, commitado, empurrado
 * para um repo PUBLICO e morou la de 19 a 29/10 (38 commits). A remocao no
 * `c2e16bf` limpa a arvore, mas historico publico nao se desvaza: so a rotacao
 * no painel resolve. Este script existe para o caso nao se repetir.
 *
 * O QUE ELE FAZ
 *   - varre a ARVORE DE TRABALHO (arquivos rastreados no git) atras de string com
 *     cara de segredo literal: prefixo de provedor conhecido, ou string de alta
 *     entropia em linha que fala de credencial.
 *   - com `--historico`, varre tambem as LINHAS ADICIONADAS de cada commit
 *     (`git log --all -p`), para achar o que ja morou no historico.
 *   - com `--escrever-baseline`, grava os achados do historico em
 *     `dev/segredos-baseline.json` para que o modo historico falhe so com
 *     NOVO vazamento (o passado ja conhecido nao pode ser consertado por CI).
 *
 * A baseline NUNCA guarda o valor, so um hash dele. Um arquivo que registrasse
 * segredos para "proteger" o repo seria o vazamento mais criativo possivel.
 *
 * O QUE ELE NAO FAZ
 *   Nao e um scanner de segredos completo (sem entropia por arquivo, sem mascara
 *   de Bloom, sem varrer objetos soltos). E uma cerca barata, sem dependencia,
 *   contra o erro concreto deste projeto: valor literal de token em arquivo de
 *   medicao.
 *
 * Uso:
 *   node scripts/verifica-segredos.mjs              # arvore (roda no CI)
 *   node scripts/verifica-segredos.mjs --historico  # historico (manual)
 *   node scripts/verifica-segredos.mjs --historico --escrever-baseline
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const RAIZ = fileURLToPath(new URL("..", import.meta.url));
const CAMINHO_BASELINE = "dev/segredos-baseline.json";
const URL_BASELINE = new URL(`../${CAMINHO_BASELINE}`, import.meta.url);

/**
 * Formatos que identificam o provedor sozinhos — o prefixo ja diz o que e.
 * Cada padrao e deliberadamente estreito: a primeira versao testava prefixos
 * soltos ("sk-") e batia em "sk-independent", em `task_key`, em qualquer texto
 * tecnico. Cerca que grita a cada commit e cerca que alguem desliga.
 *
 * Chaves publicas por desenho (pk_live_ do Stripe, site key do reCAPTCHA) nao
 * estao aqui de proposito: elas pertencem ao HTML enviado ao navegador.
 */
const PADROES = [
  ["github token", /gh[pousr]_[A-Za-z0-9]{20,}/g],
  ["github fine-grained", /github_pat_[A-Za-z0-9_]{20,}/g],
  ["slack token", /xox[bpa]-[A-Za-z0-9-]{15,}/g],
  ["openai/anthropic key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/g],
  ["stripe secret", /sk_(?:live|test)_[A-Za-z0-9]{20,}/g],
  ["google api key", /AIza[0-9A-Za-z_-]{20,}/g],
  ["aws key", /(?:AKIA|ASIA)[0-9A-Z]{16}/g],
  ["huggingface token", /hf_[A-Za-z0-9]{20,}/g],
  ["docker pat", /dckr_pat_[A-Za-z0-9_-]{20,}/g],
  ["npm token", /npm_[A-Za-z0-9]{20,}/g],
  ["google oauth", /ya29\.[A-Za-z0-9_.-]{20,}/g],
  ["sendgrid key", /SG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];

/**
 * A regra de entropia so roda em linha que fala de credencial. Sem esta porta,
 * todo blob base64 de fixture virava "segredo": a versao inicial devolveu 165
 * falsos positivos na arvore e zero utilidade.
 */
const CONTEXTO =
  /(?:token|secret|senha|password|passwd|credential|authorization|bearer|api[_-]?key|chave|innertube|client[_-]?key|private[_-]?key|access[_-]?key|signing[_-]key)/i;

/** Placebos de teste: parecemos segredo e somos ruido proposital. Lista curta. */
const PLACEBOS = [
  "token-de-teste-123",
  "token-errado-de-proposito",
  "token-errado",
  "benchmark-token",
  "segredo-de-teste",
  "senha-falsa",
  "changeme",
  "your-token-here",
  "seu-token-aqui",
];

/**
 * Arquivos onde um valor com cara de segredo e esperado e ja foi revisado.
 * Toda entrada precisa de motivo escrito. Padrao amplo aqui e um furo na cerca:
 * ancore com ^...$ no arquivo especifico, nunca em "^dev/".
 */
const PERMITIDOS = [
  {
    // A INNERTUBE_API_KEY do player publico do YouTube e a mesma que qualquer
    // navegador recebe no HTML da pagina; nao credencia ninguem.
    local: /^dev\/_probe-innertube\.mjs$/,
    motivo: "chave web publica do YouTube, entregue a qualquer navegador",
  },
  {
    // `dev/_prof.html` e a pagina do YouTube capturada num perfil de CPU. O que
    // bate na cerca sao keys publicas (reCAPTCHA, publishable do Stripe) e paths
    // de navegacao do proprio HTML: conteudo de terceiros, nao credencial nossa.
    local: /^dev\/_prof\.html$/,
    motivo: "HTML de terceiros capturado em perfil; as chaves nele sao publicas",
  },
];

const permissaoDe = (local) => PERMITIDOS.find((p) => p.local.test(local));

/** Binario e artefato: nao sao leitura humana, nao sao alvo desta cerca. */
const IGNORAR_ARQUIVO =
  /\.(?:png|jpe?g|gif|webp|ico|avif|zip|gz|br|zst|mp3|mp4|webm|wav|woff2?|ttf|otf|eot|cpuprofile|heapsnapshot|node|wasm)$/i;

/**
 * Shannon em bits por caractere. Um token aleatorio de 44 chars em base64 passa
 * de 5; `token-de-teste-123` fica em ~3,3. E essa diferenca que a cerca usa.
 */
function entropia(s) {
  const cont = new Map();
  for (const c of s) cont.set(c, (cont.get(c) || 0) + 1);
  let h = 0;
  for (const n of cont.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Uma linha tem cara de segredo literal? `local` so serve para PERMITIDOS. */
function suspeito(linha, local = "") {
  if (permissaoDe(local)) return [];
  const achados = [];

  for (const [rotulo, re] of PADROES) {
    for (const m of linha.matchAll(re)) achados.push({ valor: m[0], motivo: rotulo });
  }

  if (CONTEXTO.test(linha)) {
    for (const m of linha.matchAll(/["'`]([A-Za-z0-9+/=_-]{20,})["'`]/g)) {
      const valor = m[1];
      if (PLACEBOS.includes(valor.toLowerCase())) continue;
      if (achados.some((a) => a.valor === valor)) continue;
      const temDigito = /[0-9]/.test(valor);
      const temMinuscula = /[a-z]/.test(valor);
      const temMaiuscula = /[A-Z]/.test(valor);
      const temSimbolo = /[+/=]/.test(valor);
      const formaDeToken =
        (temDigito && temMinuscula && (temMaiuscula || temSimbolo)) ||
        (temSimbolo && valor.length >= 32);
      if (!formaDeToken) continue;
      const bits = entropia(valor);
      if (bits < 3.9) continue;
      achados.push({ valor, motivo: `entropia ${bits.toFixed(2)} bits` });
    }
  }

  return achados;
}

/** O hash e a chave da baseline: da para comparar sem reconstruir o valor. */
function assinatura(local, valor) {
  return createHash("sha256").update(`${local}\n${valor}`).digest("hex").slice(0, 16);
}

function mascarar(valor) {
  if (valor.length <= 14) return valor;
  return `${valor.slice(0, 4)}...${valor.slice(-3)} (${valor.length} chars)`;
}

function git(args) {
  return execFileSync("git", args, { cwd: RAIZ, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function lerArquivo(rel) {
  if (IGNORAR_ARQUIVO.test(rel)) return null;
  if (rel === CAMINHO_BASELINE) return null;
  try {
    const conteudo = readFileSync(`${RAIZ}${rel}`, "utf8");
    // Binario sem extensao conhecida: NUL no primeiro bloco basta para descartar.
    if (conteudo.slice(0, 8000).includes("\0")) return null;
    return conteudo;
  } catch {
    return null; // arquivo que nao abre nao e alvo desta cerca
  }
}

/** Varre a arvore de trabalho. Usado tambem por tests/sem-segredos.test.mjs. */
function escanarArvore() {
  const achados = [];
  for (const rel of git(["ls-files"]).split(/\r?\n/).filter(Boolean)) {
    const conteudo = lerArquivo(rel);
    if (conteudo === null) continue;
    const linhas = conteudo.split(/\r?\n/);
    for (let i = 0; i < linhas.length; i++) {
      for (const s of suspeito(linhas[i], rel)) {
        achados.push({ local: `${rel}:${i + 1}`, valor: s.valor, motivo: s.motivo });
      }
    }
  }
  return achados;
}

/** Varre as linhas adicionadas em todos os commits: o que ja morou no historico. */
function escanarHistorico() {
  const achados = [];
  const diff = git(["log", "--all", "-p", "--format=commit %H %ad %s", "--date=short"]);
  let commit = "";
  let arquivo = "";
  for (const linha of diff.split("\n")) {
    if (linha.startsWith("commit ")) commit = linha.slice(7, 15);
    else if (linha.startsWith("+++ b/")) arquivo = linha.slice(6);
    else if (!linha.startsWith("+") || linha.startsWith("+++")) continue;
    for (const s of suspeito(linha.slice(1), arquivo)) {
      achados.push({ local: `${commit}:${arquivo}`, valor: s.valor, motivo: s.motivo });
    }
  }
  return achados;
}

function main() {
  const historico = process.argv.includes("--historico");
  const escreverBaseline = process.argv.includes("--escrever-baseline");
  const alvo = historico ? "historico" : "arvore de trabalho";
  const brutos = historico ? escanarHistorico() : escanarArvore();
  const achados = brutos.map((a) => ({ ...a, id: assinatura(a.local, a.valor) }));

  // A baseline registra o passado conhecido para o modo historico so reclamar de
  // vazamento NOVO — o que ja vazou nao se conserta em CI.
  let baseline = [];
  if (historico && existsSync(URL_BASELINE)) {
    try {
      baseline = JSON.parse(readFileSync(URL_BASELINE, "utf8")).achados || [];
    } catch {
      baseline = [];
    }
  }
  const novos = historico ? achados.filter((a) => !baseline.some((b) => b.id === a.id)) : achados;

  if (historico && escreverBaseline) {
    const corpo = {
      geradoEm: new Date().toISOString(),
      nota: "So hash do par local+valor. O segredo real nunca e escrito aqui.",
      achados: achados.map(({ local, motivo, id }) => ({ local, motivo, id })),
    };
    writeFileSync(URL_BASELINE, JSON.stringify(corpo, null, 2) + "\n", "utf8");
    console.log(`baseline gravada: ${achados.length} achado(s) em ${CAMINHO_BASELINE}`);
  }

  if (!novos.length) {
    const rodape = historico ? `(${achados.length} ja conhecidos)` : `(${achados.length} achados)`;
    console.log(`ok: nenhum segredo novo na ${alvo} ${rodape}`);
    return 0;
  }

  console.error(`ALERTA: ${novos.length} valor(es) com cara de segredo na ${alvo}:`);
  for (const a of novos.slice(0, 40)) {
    console.error(`  ${a.local}  ${mascarar(a.valor)}  (${a.motivo})`);
  }
  if (novos.length > 40) console.error(`  ...e mais ${novos.length - 40}`);
  if (historico && achados.length > novos.length) {
    console.error(`  (${achados.length - novos.length} ja constam da baseline e nao foram repetidos)`);
  }
  console.error(
    "\nSe for um token real: ROTACIONE no provedor (historico de repo publico nao se apaga),\n" +
      "depois leia do ambiente (process.env). Se for placebo de teste, acrescente o valor\n" +
      "em PLACEBOS, ou o arquivo em PERMITIDOS com motivo escrito — nunca um padrao amplo,\n" +
      "que cada permissao generica e um vazamento que ainda vai acontecer."
  );
  return 1;
}

// So roda quando executado como script: os testes importam as funcoes.
const invocadoDireto = (() => {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invocadoDireto) process.exitCode = main();

export { escanarArvore, escanarHistorico, suspeito, assinatura };
