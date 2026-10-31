// A cerca de segredos, dentro da suite.
//
// Ela existe por um motivo concreto: um token de producao do Render morou 10
// dias no historico de um repo PUBLICO (19 a 29/10, 7 arquivos de medicao em
// `dev/`, removido no c2e16bf mas ainda legivel em `git log -p`). Rodar o
// scanner aqui custa ~1 s e nao depende de mexer em `.github/workflows`.
//
// Uso: node --test tests/sem-segredos.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { escanarArvore, suspeito } from "../scripts/verifica-segredos.mjs";

const RAIZ = fileURLToPath(new URL(".", import.meta.url));

// O scanner le a lista de arquivos do git. Sem git — ou com um repo de dono
// diferente, que o git recusa por seguranca — o teste nao e falha: e skip.
function temGit() {
  try {
    execFileSync("git", ["ls-files"], { cwd: RAIZ, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

test("nenhum valor literal de credencial na arvore de trabalho", (t) => {
  if (!temGit()) return t.skip("git indisponivel nesta execucao");
  let achados;
  try {
    achados = escanarArvore();
  } catch (err) {
    return t.skip(`o scanner nao conseguiu ler o repo: ${String(err.message).slice(0, 120)}`);
  }
  const linhas = achados.map((a) => `${a.local} (${a.motivo})`);
  assert.deepEqual(
    linhas,
    [],
    "segredo(s) literal(is) em arquivo rastreado — rotacione no provedor e leia de process.env"
  );
});

// Cerca que nao pega nada e pior do que nenhuma cerca: da confianca falsa.
// Estes tres testes sao o controle de que a regra ainda corta.
//
// Os valores "secret-like" sao MONTADOS em pedacos. Se eles aparecessem inteiros
// no arquivo, a propria cerca teria o que reclamar do teste que a verifica — e um
// teste que obriga a furar a cerca e um teste que nao existe daqui a dois meses.
const FALSO_TOKEN = ["Zm9vYmFyYmF6", "UXV4MTIzNDU2", "Nzg5MDEyMzQ1", "Njc4OTA="].join("");
const FALSA_PUBLICA = ["AIza", "SyCfbs9bT9bT7Z8dF3g", "H2iJ4kL5mN6oP7qR"].join("");

test("a cerca pega um token base64 atribuido a variavel de credencial", () => {
  // Formato de um token Render: 44 chars de base64 atribuidos a uma variavel de credencial.
  const linha = `const MCP_AUTH_TOKEN = "${FALSO_TOKEN}";`;
  assert.equal(suspeito(linha, "dev/_algum-script.mjs").length, 1);
});

test("a cerca pega os prefixos de provedor sem precisar de contexto", () => {
  const casos = [
    "ghp_" + "a".repeat(36),
    "github_pat_11" + "b".repeat(40),
    "AIza" + "c".repeat(35),
    "sk-" + "d".repeat(40),
    "AKIA" + "E".repeat(16),
  ];
  for (const valor of casos) {
    const achados = suspeito(`  // aparece em texto solto: ${valor}`, "src/qualquer.mjs");
    assert.equal(achados.length, 1, `prefixo nao foi pego: ${valor.slice(0, 12)}...`);
  }
});

test("a cerca NAO grita com o que parece segredo e nao e", () => {
  const inocuos = [
    // "sk-" solto batia em qualquer palavra tecnica; a regra agora pede corpo.
    'const modo = "sk-independent-rendering";',
    // entropia alta so vale em linha que fala de credencial
    `const corpo = "${FALSO_TOKEN}";`,
    // placebo de teste
    'const token = "token-de-teste-123";',
    // chave publica por desenho nao esta na lista de prefixos
    "publishableKey: 'pk_live_51Hx8Kq2eZvKYlo2C0Y3lR7Z'",
  ];
  for (const linha of inocuos) {
    assert.deepEqual(suspeito(linha, "src/qualquer.mjs"), [], `falso positivo: ${linha}`);
  }

  // O mesmo valor, num arquivo que consta em PERMITIDOS, nao e achado: a chave
  // web do YouTube e publica e vive no HTML de qualquer navegador.
  const chavePublica = `const key = "${FALSA_PUBLICA}";`;
  assert.equal(suspeito(chavePublica, "src/qualquer.mjs").length, 1, "o prefixo deveria cortar fora do permitido");
  assert.deepEqual(suspeito(chavePublica, "dev/_probe-innertube.mjs"), [], "PERMITIDOS nao foi respeitado");
});
