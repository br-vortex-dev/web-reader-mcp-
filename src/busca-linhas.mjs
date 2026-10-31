/**
 * busca-linhas.mjs — a varredura linha a linha que o find_on_page usa.
 *
 * O QUE É
 *   Recebe as linhas do texto e um RegExp, e devolve quais linhas casaram,
 *   quantas ocorrências houve no total e se a contagem bateu no teto.
 *
 * POR QUE É UM MÓDULO
 *   O mesmo código roda dos DOIS lados do worker de regex (regex-seguro.mjs):
 *   aqui no processo principal, para texto literal, e dentro do worker, para
 *   regex do chamador. Se ficasse dentro do tools.mjs, o worker teria de
 *   importar o arquivo das 19 ferramentas só por causa desta função.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: linhas, um RegExp global (a função zera o lastIndex de cada linha)
 *          e o teto de contagem.
 *   Sai:   { total, casadas, saturada } — casadas é o conjunto de índices de
 *          linha, saturada avisa que a contagem parou no teto.
 */

export function buscarNasLinhas(linhas, matcher, maxContagem = 10000) {
  const casadas = new Set();
  let total = 0;
  let saturada = false;
  for (let i = 0; i < linhas.length; i++) {
    matcher.lastIndex = 0;
    let achou = false;
    let m;
    // exec em vez de test: o número de OCORRÊNCIAS deixa de ser o número de
    // linhas que casaram (uma linha com três "R$" contava como uma).
    while ((m = matcher.exec(linhas[i])) !== null) {
      achou = true;
      total++;
      // Regex de comprimento zero ("^", "x*") não avança sozinha: sem isto o
      // laço não termina.
      if (m[0] === "") matcher.lastIndex++;
      if (total >= maxContagem) {
        saturada = true;
        break;
      }
    }
    if (achou) casadas.add(i);
    if (saturada) break;
  }
  return { total, casadas, saturada };
}
