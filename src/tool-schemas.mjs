/**
 * tool-schemas.mjs — o catálogo: o que o servidor oferece ao cliente MCP.
 *
 * O QUE É
 *   A lista TOOLS com nome, descrição e schema JSON de cada ferramenta. É
 *   esta lista que o cliente recebe em `tools/list` e usa para decidir qual
 *   ferramenta chamar — ou seja, a descrição aqui é documentação que a IA lê.
 *
 *   Fica separado do roteador de propósito: mudar um texto de descrição não
 *   deve exigir mexer na lógica, e o snapshot em tests/snapshot/tools-list.json
 *   só deve mudar quando o catálogo mudar DE VERDADE.
 *
 * O QUE ENTRA / O QUE SAI
 *   Entra: nada. É uma constante.
 *   Sai:   o array TOOLS, consumido por server.mjs e http-transport.mjs.
 *
 * QUEM USA
 *   Usado por: server.mjs. Conferido pelo teste tools-list.
 */

// Definição das ferramentas (schema JSON).
import { DEFAULT_MAX_CHARS, DEFAULT_TIMEOUT_MS, HARD_MAX_CHARS } from "./config.mjs";

// Os padroes citados nas descricoes vem de src/config.mjs, nao de numero solto:
// descritor com "padrão 8000" gravado em texto virava mentira silenciosa na
// primeira mudanca de config, e a descricao e o que a IA le para escolher
// ferramenta e tamanho de leitura.
export const TOOLS = [
  {
    name: "read_page",
    title: "Ler página web",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê uma página web (GET) e devolve o conteúdo extraído em markdown: título, meta descrição e texto principal. " +
      "Use para ler artigos, documentações, blogs, páginas de produto, etc. " +
      "Pagina maior que o teto da chamada nao e perda: use offset para continuar a leitura de onde parou.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página a ler" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do conteúdo retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        offset: {
          type: "number",
          description:
            "Caracteres a pular no texto convertido (padrão 0). A resposta devolve a janela lida e o " +
            "offset da seguinte, entao documento grande se le em pedacos sem perder nada. " +
            "Para achar um termo especifico, find_relevant e mais barato que varrer janelas.",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "extract_links",
    title: "Extrair links",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Acessa uma página e lista seus links (texto + URL absoluta), sem duplicatas, " +
      "mostrando primeiro os links do conteúdo e depois os de menu, cabeçalho, rodapé e " +
      "barra lateral. Use para descobrir para onde uma página aponta e escolher a próxima " +
      "página a ler.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL da página" },
        limit: { type: "number", description: "Quantidade máxima de links a listar (padrão 50, max 200)" },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_multiple_pages",
    title: "Ler várias páginas",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê várias páginas por chamada (máx 30 URLs, em paralelo) e devolve uma seção por URL — o " +
      "conteúdo ou o erro daquela página. URLs repetidas — mesmo endereço, inclusive com parâmetros " +
      "de rastreio — são lidas uma vez só. A chamada tem prazo próprio: o que não couber volta " +
      "marcado como não lido.",
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          items: { type: "string" },
          description: "Lista de URLs (http/https), máximo 30",
        },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres por página (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: {
          type: "number",
          description: "Timeout de cada requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + "); a chamada inteira tem prazo próprio",
        },
      },
      required: ["urls"],
    },
  },
  {
    name: "discover_urls",
    title: "Descobrir URLs do site",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Descobre as URLs de um site: lê o sitemap.xml (e variantes, incluindo sitemap indexes e " +
      "arquivos .xml.gz) e lista as páginas encontradas. Se não houver sitemap, devolve os links " +
      "internos da home. Use para saber o que dá para ler num site antes de chamar read_multiple_pages.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL do site (ex.: https://exemplo.com)" },
        limit: { type: "number", description: "Quantidade máxima de URLs a listar (padrão 100, max 300)" },
        timeoutMs: { type: "number", description: "Timeout por requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "crawl_site",
    title: "Varrer site",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê um site sozinho: começa na URL, extrai os links internos e vai seguindo pelos não visitados " +
      "(busca em largura, várias páginas em paralelo), devolvendo o conteúdo de cada página. " +
      "Páginas que falham aparecem rotuladas no resultado, com o resumo no cabeçalho; o que ficar fora " +
      "do limite de páginas, do prazo ou do teto de saída também é avisado. " +
      "Ideal para varrer um blog, documentação ou seção de notícias sem a IA ter que pedir URL por URL. " +
      "Máximo de 30 páginas por chamada.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL inicial (página ou home do site)" },
        maxPages: { type: "number", description: "Máximo de páginas a ler (padrão 10, max 30)" },
        maxChars: { type: "number", description: "Máximo de caracteres por página (padrão 2000)" },
        timeoutMs: { type: "number", description: "Timeout por requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_dynamic_page",
    title: "Ler página dinâmica",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê páginas que dependem de JavaScript para renderizar (React, Vue, Angular, Next.js, etc.) " +
      "sem precisar de Playwright. Detecta se a página é dinâmica e extrai dados embutidos no HTML " +
      "(__NEXT_DATA__, __NUXT__, __INITIAL_STATE__, JSON-LD, APIs internas). " +
      "Use quando read_page retornar conteúdo vazio ou muito curto em sites modernos.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página a ler" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do conteúdo retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_video",
    title: "Ler vídeo",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê um vídeo de plataformas conhecidas (YouTube, Vimeo) ou de qualquer página com vídeo embutido: " +
      "devolve os metadados publicados (título, canal, duração, visualizações, descrição, capa) e a " +
      "TRANSCRIÇÃO da legenda, com timestamps, quando a plataforma publica legenda acessível. " +
      "Aceita também link direto de legenda (.vtt/.srt). Não baixa o vídeo nem gera quadros — " +
      "só o que existe como texto acessível. Para YouTube, se as legendas estiverem bloqueadas " +
      "para acesso anônimo, devolve os metadados com o motivo explícito no campo Transcricao.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "URL do vídeo (YouTube, Vimeo), de página com vídeo, ou link direto .vtt/.srt",
        },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres da saída (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        lang: {
          type: "string",
          description: "Idioma preferido da legenda (ex.: pt, pt-BR, en). Sem ele, tenta pt-BR, pt, en",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_pdf",
    title: "Ler PDF",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê um PDF público e devolve o TEXTO extraído (sem OCR): artigos, editais, relatórios, contratos. " +
      "Reconstrói espaços e quebras a partir dos operadores de texto do PDF. " +
      "Não lê PDF escaneado (só imagem) — nesse caso devolve o motivo explícito. " +
      "Use quando a URL terminar em .pdf ou o read_page recusar por não ser HTML.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) do PDF" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do conteúdo retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_feed",
    title: "Ler feed RSS/Atom",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê um feed RSS 2.0, RDF, Atom ou JSON Feed e devolve os itens em markdown: título, link, " +
      "data, autor e resumo de cada um. Use para acompanhar blog, notícia, changelog ou releases " +
      "sem varrer link por link. Não segue os links dos itens — para o texto completo, chame read_page.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL do feed (http/https), normalmente .xml, .rss, feed ou atom.xml" },
        limit: { type: "number", description: "Quantidade máxima de itens a listar (padrão 20, max 100)" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres da saída (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_json",
    title: "Ler JSON público",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê uma resposta JSON pública (API, endpoint .json) e devolve o JSON formatado, com a forma " +
      "declarada (objeto/array e chaves). Aceita 'path' (ex.: 'data.items') para entregar só o ramo " +
      "que interessa. Use quando a URL for de API em vez de usar read_page, que é só-HTML.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) que devolve JSON" },
        path: {
          type: "string",
          description:
            "Caminho dentro do JSON, separado por ponto (ex.: 'data.items'); aceita indice entre " +
            "colchetes (ex.: 'data.items[0]'). Sem ele, devolve a raiz",
        },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres da saída (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "find_on_page",
    title: "Buscar na página",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Busca um termo numa página e devolve só os trechos que casam, com as linhas em volta — " +
      "em vez de entregar a página inteira. Use para achar um preço, uma tabela, um nome ou uma " +
      "frase específica sem gastar a leitura toda. Aceita texto literal (padrão) ou expressão " +
      "regular com regex:true.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        query: { type: "string", description: "Termo a buscar (texto literal, ou regex com regex:true)" },
        regex: { type: "boolean", description: "Trata query como expressão regular (padrão false)" },
        matchCase: { type: "boolean", description: "Diferencia maiúsculas de minúsculas (padrão false)" },
        maxHits: { type: "number", description: "Máximo de linhas com acerto a exibir (padrão 20, max 100)" },
        contexto: { type: "number", description: "Linhas de contexto em volta de cada acerto (padrão 1, max 5)" },
        maxChars: { type: "number", description: "Teto de caracteres da resposta (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")" },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url", "query"],
    },
  },
  {
    name: "find_relevant",
    title: "Buscar trechos relevantes",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Busca por ASSUNTO numa página e devolve os parágrafos/tabelas mais relevantes, com nota e " +
      "seção — em vez de entregar a página inteira. Diferente do find_on_page: ignora acento e " +
      "singular/plural ('baus' acha 'baú') e descarta palavras vazias ('onde', 'fica', 'dos'), " +
      "então a IA manda 'localização dos baús' em vez da frase exata. Ainda é casamento de " +
      "palavras (sinônimo não é resolvido); quando acha pouco, avisa.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        query: {
          type: "string",
          description: "Assunto a buscar (ex.: 'localização dos baús'); acento e plural são tolerados",
        },
        maxTrechos: {
          type: "number",
          description: "Máximo de trechos devolvidos, do mais relevante para o menos (padrão 5, max 20)",
        },
        maxChars: { type: "number", description: "Teto de caracteres da resposta (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")" },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url", "query"],
    },
  },
  {
    name: "find_relevant_multi",
    title: "Buscar trechos em várias páginas",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Faz a busca por ASSUNTO em várias páginas (máx 8) numa chamada e devolve os melhores " +
      "trechos de cada uma, com URL e seção. Use quando a resposta pode estar em mais de uma " +
      "fonte (documentação + blog + FAQ) em vez de chamar find_relevant uma vez por página. " +
      "Cada fonte contribui com até maxPorFonte trechos; a falha de uma URL não derruba as outras.",
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          items: { type: "string" },
          description: "URLs (http/https) onde buscar, máximo 8",
        },
        query: {
          type: "string",
          description: "Assunto a buscar (ex.: 'localização dos baús'); acento e plural são tolerados",
        },
        maxTrechos: {
          type: "number",
          description: "Máximo de trechos devolvidos no total (padrão 6, max 20)",
        },
        maxPorFonte: {
          type: "number",
          description: "Máximo de trechos por página, para uma fonte não soterrar as outras (padrão 2, max 5)",
        },
        maxChars: { type: "number", description: "Teto de caracteres da resposta (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")" },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["urls", "query"],
    },
  },
  {
    name: "extract_page_info",
    title: "Cartão da página",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Devolve o cartão da página — título, descrição, autor, datas de publicação e modificação, " +
      "idioma, site, URL canônica e tipos de dados estruturados — sem o corpo. É a chamada barata " +
      "para decidir se a página é a fonte certa antes de gastar um read_page.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_tables",
    title: "Ler tabelas como dados",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Extrai as tabelas da página como DADOS em JSON ({colunas, linhas}), em vez do desenho em " +
      "markdown. Use para preço, prazo, especificação ou comparação, que são difíceis de ler no " +
      "read_page. Células mescladas (colspan/rowspan) não são expandidas.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        maxTabelas: { type: "number", description: "Máximo de tabelas a devolver (padrão 10, max 30)" },
        maxLinhas: { type: "number", description: "Máximo de linhas por tabela (padrão 50, max 200)" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do JSON retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "extract_faq",
    title: "Extrair perguntas frequentes",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Extrai as perguntas frequentes da página, com a resposta de cada uma. Lê os dados " +
      "estruturados (FAQPage) e a seção visível com título de FAQ, sem repetir pergunta. Quando " +
      "não encontra nenhuma, diz onde procurou — não devolve vazio sem explicação.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        maxPerguntas: { type: "number", description: "Máximo de perguntas (padrão 15, max 50)" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres da saída (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_archived",
    title: "Ler página arquivada",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê a versão arquivada de uma página no Internet Archive (Wayback Machine), com a data da " +
      "captura. Use para página fora do ar, que mudou desde ontem, ou que o site bloqueia hoje. " +
      "timestamp aceita AAAAMMDD ou AAAAMMDDhhmmss; sem ele, a captura mais recente.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL original (http/https) da página" },
        timestamp: {
          type: "string",
          description: "Data da captura em AAAAMMDD ou AAAAMMDDhhmmss (padrão: a mais recente)",
        },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres da saída (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão 20000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "read_document",
    title: "Ler documento Office/EPUB",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Lê o TEXTO de um DOCX, PPTX ou EPUB servido numa URL, com título/autor/data quando o " +
      "arquivo declara. Não lê .doc antigo (Word 97-2003) nem XLSX; para PDF use read_pdf. " +
      "O arquivo pode ter até 24 MB.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) do arquivo" },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do texto retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão 20000)" },
      },
      required: ["url"],
    },
  },
  {
    name: "diff_page",
    title: "Comparar página com a leitura anterior",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Compara a página com a leitura anterior e devolve SÓ o que mudou (linhas adicionadas e " +
      "removidas). A primeira chamada de uma URL grava o ponto de comparação; as seguintes medem " +
      "a partir dele enquanto a marca estiver viva (6 h por padrão, e a marca volta do disco se " +
      "SNAPSHOT_DIR estiver ligado). Use para 'o que mudou desde a última vez que eu olhei' em vez " +
      "de reler e comparar inteiro. force:true regrava a marca sem comparar. Mudança além dos 64 KB " +
      "guardados é provada pelo hash, mas não sai linha a linha.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL completa (http/https) da página" },
        force: {
          type: "boolean",
          description: "Grava a marca de agora sem comparar (padrão false)",
        },
        maxChars: {
          type: "number",
          description: "Máximo de caracteres do diff retornado (padrão " + DEFAULT_MAX_CHARS + ", max " + HARD_MAX_CHARS + ")",
        },
        timeoutMs: { type: "number", description: "Timeout da requisição em ms (padrão " + DEFAULT_TIMEOUT_MS + ")" },
      },
      required: ["url"],
    },
  },
];
