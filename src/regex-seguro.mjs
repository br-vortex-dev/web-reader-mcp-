/**
 * regex-seguro.mjs — roda a regex do chamador com prazo, num worker.
 *
 * O QUE É
 *   O Node roda RegExp no fio principal e NÃO tem tempo limite: um padrão
 *   patológico ("(a|aa)+$") sobre uma linha longa trava o processo inteiro —
 *   no servidor, isso é todas as ferramentas paradas até o Render reiniciar.
 *   Aqui a regex do chamador roda num worker separado; se passar do prazo, o
 *   worker é encerrado e a busca responde com erro claro. O servidor continua.
 *
 * POR QUE O MESMO ARQUIVO É O WORKER
 *   O worker precisa de um ponto de entrada, e um arquivo a mais só para o
 *   "lado de dentro" não paga. `isMainThread` separa os dois papéis: o fio
 *   principal chama `buscarRegexComLimite`; o worker executa a busca e devolve
 *   o resultado por mensagem.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: linhas, o padrão (fonte + flags) e o teto de contagem.
 *   Sai:   { total, casadas, saturada } — ou { tempoEsgotado: true } quando o
 *          prazo estourou — ou erro de regex inválida.
 *
 * QUEM USA
 *   Usado por: tools.mjs (find_on_page).
 *   Importa de: busca-linhas.
 */

import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { buscarNasLinhas } from "./busca-linhas.mjs";

// Tempo generoso para uma busca legítima (milissegundos), curto o bastante
// para ninguém achar que o servidor caiu.
export const LIMITE_REGEX_MS = 1500;

if (!isMainThread && workerData) {
  try {
    const matcher = new RegExp(workerData.fonte, workerData.flags);
    parentPort.postMessage(buscarNasLinhas(workerData.linhas, matcher, workerData.maxContagem));
  } catch (err) {
    parentPort.postMessage({ erro: err && err.message ? err.message : String(err) });
  }
}

export function buscarRegexComLimite(
  linhas,
  fonte,
  flags,
  { maxContagem = 10000, limiteMs = LIMITE_REGEX_MS } = {}
) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./regex-seguro.mjs", import.meta.url), {
      workerData: { linhas, fonte, flags, maxContagem },
    });
    let finalizado = false;
    let timer = null;
    const finalizar = (acao, valor) => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(timer);
      worker.terminate();
      acao(valor);
    };
    timer = setTimeout(() => finalizar(resolve, { tempoEsgotado: true }), limiteMs);
    worker.once("message", (resultado) => {
      if (resultado && resultado.erro) finalizar(reject, new Error(resultado.erro));
      else finalizar(resolve, resultado);
    });
    worker.once("error", (err) => finalizar(reject, err));
  });
}
