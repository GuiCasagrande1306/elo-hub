import {
  computeKpi,
  deriveMetric,
  splitByPlatform,
  sumMetrics,
  type KpiResult,
} from "@/lib/metrics/kpi";
import type { AdCreative, DailyMetric, MetricKey } from "@/types/database";
import type { AcaoDoGoogle } from "./rotulo-do-google";
import type { MetricasDoRelatorio, PlataformaDoRelatorio } from "./metricas-do-relatorio";
import {
  ROTULO_DA_UNIDADE,
  objetivoDoCriativo,
  unidadeDaCampanha,
} from "@/lib/ads/creative-goal";

/* =====================================================================
   Quadro completo por plataforma
   ---------------------------------------------------------------------
   Existe porque `PlatformSplit` responde "quanto do orçamento foi para
   cada canal" — e a pergunta que o cliente faz é outra: "como foi o
   Meta e como foi o Google". Uma linha de participação não responde
   isso; ela esconde que o Google entregou o dobro de resultados com
   metade do investimento.

   ⚠️ MÓDULO COMPARTILHADO, e essa é a razão de ele existir separado.
   Dois renderizadores desenham este relatório: o `react-pdf`
   (`pdf/folha.tsx`, o motor padrão) e a folha em HTML
   (`/reports/render/[clientId]`, fotografada pelo Puppeteer e agora
   também aberta pela equipe para revisar). Se cada um calculasse o
   próprio quadro, a folha revisada na tela e o arquivo enviado ao
   cliente divergiriam — que é exatamente o defeito que a revisão pegou
   no botão de pré-visualização.

   SEM `server-only`: o cálculo é pura aritmética sobre linhas já
   carregadas, e marcar o módulo como servidor impediria os dois
   chamadores de compartilhá-lo sem cerimônia.
   ===================================================================== */

export interface PlatformCampaign {
  /** Já encurtado — ver `encurtar`. Altura de linha previsível no PDF. */
  name: string;
  spendCents: number;
  /**
   * O que ESTA campanha compra: "Visitas ao perfil", "Impressões",
   * "Cliques", ou o nome que a conta dá à conversão dela.
   *
   * Sem isto a coluna de resultado é ilegível depois que cada linha
   * passou a ter a sua unidade — "131" e "4" na mesma coluna, um de
   * visita e outro de conversa.
   */
  objetivo: string;
  /**
   * O resultado NA UNIDADE DE `objetivo`.
   *
   * `null` = não apurado, e só acontece com visita ao perfil em linha
   * sincronizada antes da migration 76. Zero diria que a campanha não
   * entregou nada, que é a afirmação errada.
   */
  results: number | null;
  /** Custo de UMA unidade do resultado — de uma visita, de um clique. */
  cpaCents: number;
  /**
   * Sufixo do custo, quando a unidade não é a do resultado.
   *
   * Só "impressões" precisa: custo por impressão é fração de centavo e
   * imprimiria "R$ 0,00". Ali o número é CPM, e sem o "/mil" ao lado
   * quem lê entende mil vezes mais caro do que é.
   */
  custoSufixo: string;
  /** Sem denominador não há custo — imprime "—", nunca "R$ 0,00". */
  custoIndefinido: boolean;
  clicks: number;
  ctr: number;
  roas: number;
}

export interface PlatformDetail {
  platform: AdCreative["platform"];
  label: string;
  /** Fatia do investimento total do período. Contexto para o resto. */
  spendShare: number;
  /** Um KPI por métrica com número no período — ver `METRICAS_DA_PLATAFORMA`. */
  kpis: KpiResult[];
  /** Campanhas da plataforma, da que mais gastou para a que menos. */
  campaigns: PlatformCampaign[];
}

/**
 * O quadro completo, na ordem em que se lê um relatório de mídia:
 * quanto entrou, quanto apareceu, quanto engajou, quanto custou, quanto
 * voltou.
 *
 * Todas saem de `deriveMetric` sobre os mesmos totais do dashboard —
 * nenhuma conta nova mora aqui. `leads`/`cpl` ficam de fora por serem
 * apelidos de `results`/`cpa`: repetir o mesmo número com dois nomes no
 * mesmo quadro faz o cliente procurar a diferença que não existe.
 */
const METRICAS_DA_PLATAFORMA: MetricKey[] = [
  "spend",
  "impressions",
  "clicks",
  "ctr",
  "cpc",
  /* CPM saiu em 03/11/2026, a pedido (Kalik, Istituto Burgo): no
     cartão do cliente ele só assustava — R$ 164 no Google de pesquisa
     do Burgo — e não responde pergunta que o dono da conta faça. */
  "results",
  "cpa",
  "revenue",
  "roas",
  "aov",
];

/**
 * Métricas que não valem espaço para esta plataforma neste período.
 *
 * Conta de geração de leads não tem receita: `revenue`, `roas` e `aov`
 * sairiam como "R$ 0,00" e "0,00x" — três cartões dizendo nada, num
 * documento que vai para o cliente. Some quando o número é zero NOS
 * DOIS períodos; se caiu para zero, isso é notícia e fica.
 */
function metricasComNumero(
  atual: ReturnType<typeof sumMetrics>,
  anterior: ReturnType<typeof sumMetrics>,
  platform: AdCreative["platform"],
): MetricKey[] {
  return METRICAS_DA_PLATAFORMA.filter((key) => {
    /* No Google o que se compra é clique, e a pergunta é quantos
       viraram conversão. Conversão fica mesmo zerada, que zero ali é a
       notícia. */
    if (platform === "google_ads" && (key === "results" || key === "cpa")) return true;
    return deriveMetric(key, atual) !== 0 || deriveMetric(key, anterior) !== 0;
  });
}

/**
 * Detalhe por plataforma, com comparação contra o período anterior.
 *
 * A comparação é POR PLATAFORMA: o CPA consolidado pode cair enquanto o
 * do Meta sobe, se o Google ganhou participação. Comparar cada canal
 * contra ele mesmo é o que mostra isso.
 *
 * `rotulos` vem do template — se a conta chama conversão de "Pedidos",
 * o quadro do Meta diz "Pedidos", e a coluna "Objetivo" da tabela de
 * campanhas também. A folha A4 passa os MESMOS rótulos, por
 * `print-data.ts`: é o que mantém a tabela que a equipe revisa igual à
 * que o cliente recebe. (Esta nota já disse que a A4 passava um objeto
 * vazio; era falso e induzia a erro ao ler a coluna nova.)
 *
 * ⚠️ `tiposDeConversao` NÃO É OPCIONAL NA PRÁTICA, mesmo tendo padrão.
 * É ele que faz custo por resultado e ROAS saírem da campanha de
 * origem, como na grade de KPIs da página anterior. Sem ele este quadro
 * divide pelo gasto inteiro da plataforma e o cliente lê dois números
 * diferentes para a mesma coisa no mesmo arquivo — ver a nota em
 * `splitByPlatform`. O padrão existe só para o chamador que legitimamente
 * não sabe (a página A4 antes de resolver a conta).
 */
/**
 * Rótulos do RESUMO DO PERÍODO (os cartões do topo).
 *
 * O topo soma as plataformas e usa o nome do NICHO. Quando só UMA
 * plataforma gastou no período, o número é dela e o nome também tem de
 * ser: Belz, 23/11/2026 — 100% do investimento no Google, 5 ligações, e
 * o resumo dizia "Visitas ao perfil" e "Custo por visita".
 */
export function rotulosDoResumo(
  base: Partial<Record<MetricKey, string>>,
  linhas: DailyMetric[],
  porPlataforma: Partial<Record<string, Partial<Record<MetricKey, string>>>>,
): Partial<Record<MetricKey, string>> {
  const comGasto = new Set(linhas.filter((l) => l.spend_cents > 0).map((l) => l.platform));
  if (comGasto.size !== 1) return base;
  const [plataforma] = comGasto;
  return { ...base, ...porPlataforma[plataforma] };
}

export function buildPlatformDetail(
  atuais: DailyMetric[],
  anteriores: DailyMetric[],
  rotulos: Partial<Record<MetricKey, string>> = {},
  tiposDeConversao?: string[],
  /** Rótulos que valem só para uma plataforma — ver `rotulo-do-google.ts`. */
  rotulosPorPlataforma: Partial<Record<string, Partial<Record<MetricKey, string>>>> = {},
  /** Ligações, rotas, visitas à loja — ver `acoesDoGoogle`. */
  acoesGoogle: AcaoDoGoogle[] = [],
  /** `clients.report_metrics` — ver `metricas-do-relatorio.ts`. */
  metricasDoCliente: MetricasDoRelatorio | null = null,
  /** Moeda das contas do cliente (`clients.ad_currency`). */
  moeda = "BRL",
): PlatformDetail[] {
  const porPlataformaAnterior = new Map(
    splitByPlatform(anteriores, tiposDeConversao).map(
      (p) => [p.platform, p.totals] as const,
    ),
  );

  const vazio = sumMetrics([]);
  const semCampanhaDeMensagem = linhasDeMensagem(atuais).length === 0;

  return splitByPlatform(atuais, tiposDeConversao).map((p) => {
    const anterior = porPlataformaAnterior.get(p.platform) ?? vazio;
    const rotulosDaPlataforma = {
      ...rotulos,
      ...(p.platform === "meta_ads" && tudoConversa(atuais, tiposDeConversao) ? MENSAGENS : {}),
      ...rotulosPorPlataforma[p.platform],
    };

    const daBase = (key: MetricKey) => {
      const kpi = computeKpi(key, p.totals, anterior, moeda);
      const rotulo = rotulosDaPlataforma[key];
      return rotulo ? { ...kpi, label: rotulo } : kpi;
    };
    const doGoogle = (a: AcaoDoGoogle) => kpiDeContagem(a.chave, a.label, a.atual, a.anterior);

    const escolha = metricasDoCliente?.[p.platform as PlataformaDoRelatorio];
    const kpis = escolha?.length
      ? escolha.flatMap((key): KpiResult[] => {
          /* Sem campanha de mensagem no período (só formulário), os dois
             cartões somem: "0 mensagens" ali não é resultado, é ausência. */
          if (key === "meta_mensagens")
            return semCampanhaDeMensagem
              ? []
              : [kpiDeContagem(key, "Mensagens", somaConversas(atuais), somaConversas(anteriores))];
          if (key === "meta_custo_mensagem")
            return semCampanhaDeMensagem ? [] : [kpiDeCustoPorMensagem(atuais, anteriores, moeda)];
          if (key === "meta_seguidores")
            return [kpiDeContagem(key, "Seguidores no Instagram", somaSeguidores(atuais), somaSeguidores(anteriores))];
          if (key === "meta_visitas_perfil")
            return [kpiDeContagem(key, "Visitas ao perfil", somaVisitasAoPerfil(atuais), somaVisitasAoPerfil(anteriores))];
          if (key.startsWith("google_")) return acoesGoogle.filter((a) => a.chave === key).map(doGoogle);
          return [daBase(key as MetricKey)];
        })
      : [
          ...metricasComNumero(p.totals, anterior, p.platform).map(daBase),
          ...(p.platform === "google_ads" ? acoesGoogle.filter((a) => a.automatica).map(doGoogle) : []),
          ...(p.platform === "meta_ads" ? kpiDeMensagens(atuais, anteriores, tiposDeConversao) : []),
          ...(p.platform === "meta_ads" ? kpiDeSeguidores(atuais, anteriores) : []),
        ];

    return {
      platform: p.platform,
      label: p.label,
      spendShare: p.spendShare,
      kpis,
      campaigns: campanhasDaPlataforma(atuais, p.platform, rotulosDaPlataforma),
    };
  });
}

/* Quando TODO resultado do Meta no período é conversa iniciada,
   "Leads" no cartão prometeria cadastro, e o que chega é mensagem no
   WhatsApp. Pedido do Istituto Burgo (171 resultados, 171 conversas em
   outubro/2026).

   ⚠️ PELO DADO, NÃO PELA CONVERSÃO DA INTEGRAÇÃO. Trocar a conversão do
   Burgo para "Conversa iniciada" muda a campanha de origem: a
   "05 | LEADS | WHATSAPP" é OUTCOME_LEADS, família "Cadastros", e com só
   "Mensagens" a origem fica vazia — o custo por resultado de 08–14/10
   pulava de R$ 8,25 para R$ 18,13, a conta inteira. */
const MENSAGENS: Partial<Record<MetricKey, string>> = {
  results: "Mensagens",
  leads: "Mensagens",
  cpa: "Custo por mensagem",
  cpl: "Custo por mensagem",
};

const CONVERSA_INICIADA = "onsite_conversion.messaging_conversation_started_7d";

function tudoConversa(linhas: DailyMetric[], tipos: string[] = []): boolean {
  /* Negócio local conta visita ao perfil: conversa e resultado são
     coisas diferentes ali, e a soma pode empatar por acaso. */
  if (!tipos.includes(CONVERSA_INICIADA)) return false;
  let resultados = 0;
  let conversas = 0;
  for (const l of linhas) {
    if (l.platform !== "meta_ads") continue;
    resultados += Number(l.conversions);
    conversas += l.conversations ?? 0;
  }
  return resultados > 0 && conversas >= resultados;
}

/** Um cartão de contagem fora de `MetricKey` (ligações, mensagens). */
function kpiDeContagem(chave: string, label: string, atual: number, anterior: number): KpiResult {
  const vazio = sumMetrics([]);
  const t = (n: number) => ({ ...vazio, conversions: n, origem: { ...vazio.origem, conversions: n } });
  return { ...computeKpi("results", t(atual), t(anterior)), key: chave as MetricKey, label, hint: label };
}

/* Mensagens e custo por mensagem saem SEMPRE da CAMPANHA DE MENSAGEM
   (família "Mensagens": WhatsApp, Direct), nunca da conta inteira e sem
   o piso de 50% de `totaisDeOrigem`. Regra do Guilherme, 14/12/2026.
   Cottura, 07–13/12/2026: a "04 | ENGAJAMENTO WHATSAPP" teve 2 das 6
   conversas a R$ 34,58 cada, e o relatório imprimia 6 a R$ 50,87 — a
   conta inteira, com reconhecimento e Instagram dividindo o gasto.
   Sem campanha de mensagem no período: os cartões não aparecem.
   Também conta: post impulsionado com objetivo MESSAGES (Way Coonecta) e
   campanha de leads POR WhatsApp (Life Mind, Burgo: OUTCOME_LEADS).
   shortcut: a de leads por WhatsApp só se distingue da de formulário pelo
   nome ("06 | LEADS WHATSAPP", padrão da Elo) — a Meta devolve a meta de
   otimização como "Unknown". Se aparecer campanha fora do padrão, gravar
   `results.indicator` no sync (ver `tiposDaLinha` em meta-ads.ts). */
const ehCampanhaDeMensagem = (l: DailyMetric) =>
  objetivoDoCriativo(l.optimization_goal, l.objective) === "Mensagens" ||
  /MESSAG/i.test(l.objective ?? "") ||
  (/LEAD/i.test(l.objective ?? "") && /whats|wpp|zap/i.test(l.campaign_name ?? ""));

const linhasDeMensagem = (linhas: DailyMetric[]) =>
  linhas.filter((l) => l.platform === "meta_ads" && ehCampanhaDeMensagem(l));

const somaConversas = (linhas: DailyMetric[]) =>
  linhasDeMensagem(linhas).reduce((s, l) => s + (l.conversations ?? 0), 0);

/* Mensagens AO LADO do resultado, quando o resultado é outra coisa —
   negócio local conta visita ao perfil. Pedido da Padá e da Kalik.
   Quando todo resultado já é conversa, o próprio "Resultados" vira
   "Mensagens" (ver `MENSAGENS`) e um segundo cartão repetiria o número. */
function kpiDeMensagens(
  atuais: DailyMetric[],
  anteriores: DailyMetric[],
  tipos?: string[],
): KpiResult[] {
  if (tudoConversa(atuais, tipos) || linhasDeMensagem(atuais).length === 0) return [];
  const atual = somaConversas(atuais);
  const anterior = somaConversas(anteriores);
  return atual > 0 || anterior > 0 ? [kpiDeContagem("meta_mensagens", "Mensagens", atual, anterior)] : [];
}

/* Para o cliente cuja conversão é outra (negócio local conta visita ao
   perfil), pedido do Cottura em 09/11/2026. Gasto e conversas das mesmas
   linhas de `linhasDeMensagem`: contagem × custo fecha com o gasto. */
const totaisDeConversas = (linhas: DailyMetric[]) =>
  sumMetrics(linhasDeMensagem(linhas).map((l) => ({ ...l, conversions: l.conversations ?? 0 })));

function kpiDeCustoPorMensagem(
  atuais: DailyMetric[],
  anteriores: DailyMetric[],
  moeda: string,
): KpiResult {
  const label = "Custo por mensagem";
  return {
    ...computeKpi("cpa", totaisDeConversas(atuais), totaisDeConversas(anteriores), moeda),
    key: "meta_custo_mensagem" as MetricKey,
    label,
    hint: label,
  };
}

/* Visitas ao perfil como cartão À PARTE, para quem mede outra coisa como
   resultado (Ni Hao, 23/11/2026: resultado = visita ao site, e a campanha
   de engajamento continua visível por aqui). */
const somaVisitasAoPerfil = (linhas: DailyMetric[]) =>
  linhas.reduce((s, l) => s + (l.platform === "meta_ads" ? (l.profile_visits ?? 0) : 0), 0);

const somaSeguidores = (linhas: DailyMetric[]) =>
  linhas.reduce((s, l) => s + (l.platform === "meta_ads" ? (l.instagram_follows ?? 0) : 0), 0);

/* "Seguidores no Instagram" do Gerenciador, para todos os clientes
   (pedido de 03/11/2026). Só aparece com número: conta sem Instagram
   vinculado não ganha um cartão zerado. */
function kpiDeSeguidores(atuais: DailyMetric[], anteriores: DailyMetric[]): KpiResult[] {
  const atual = somaSeguidores(atuais);
  const anterior = somaSeguidores(anteriores);
  return atual > 0 || anterior > 0
    ? [kpiDeContagem("meta_seguidores", "Seguidores no Instagram", atual, anterior)]
    : [];
}

/**
 * Encurta o nome da campanha para UMA linha na tabela do relatório.
 *
 * Não é cosmético: no `react-pdf` a linha da tabela cresce com o texto,
 * e um nome de agência — "[VENDAS] Kit Rotina — Advantage+ | LAL 1% |
 * Retargeting 30d" — quebra em duas ou três linhas. Com altura de linha
 * variável, NENHUM limite fixo de campanhas garante que a seção caiba na
 * folha: medido, seis linhas com nome curto cabiam e seis com nome longo
 * estouravam para uma página órfã no meio do PDF do cliente.
 *
 * 32 caracteres é o que a coluna comporta em A4 na largura `flex: 2.6`
 * — eram 42 com `flex: 3`, até a coluna "Objetivo" entrar em
 * 21/09/2026. Mudar um sem o outro quebra o nome em duas linhas e a
 * seção estoura para uma página órfã: o limite e o `flex` do cabeçalho
 * em `document.tsx` andam casados.
 *
 * O corte é no fim porque o começo do nome é o que identifica a
 * campanha — a convenção de nomenclatura põe o objetivo na frente.
 */
const LIMITE_DO_NOME = 32;

function encurtar(nome: string): string {
  return nome.length <= LIMITE_DO_NOME
    ? nome
    : `${nome.slice(0, LIMITE_DO_NOME - 1).trimEnd()}…`;
}

/**
 * Inteiros que somam o mesmo que a soma arredondada — método do maior
 * resto (Hamilton).
 *
 * Exportada para teste: é aritmética com empate e com número negativo
 * de sobra, e o sintoma de um erro aqui é uma coluna que não fecha no
 * documento do cliente.
 */
export function distribuirArredondamento(valores: number[]): number[] {
  const alvo = Math.round(valores.reduce((s, v) => s + v, 0));
  const piso = valores.map((v) => Math.floor(v));
  let sobra = alvo - piso.reduce((s, v) => s + v, 0);

  /* Ordena pela parte fracionária, da maior para a menor. O índice
     desempata, para a saída não depender da ordem de iteração do Map. */
  const ordem = valores
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  const saida = [...piso];
  /* `sobra` pode ser negativa quando os pisos já passam do alvo — não
     acontece com valores positivos, mas tirar de quem tem a MENOR parte
     fracionária é o simétrico correto e evita um laço infinito. */
  for (let k = 0; sobra !== 0 && k < ordem.length; k++) {
    const alvoIdx = sobra > 0 ? ordem[k].i : ordem[ordem.length - 1 - k].i;
    saida[alvoIdx] += sobra > 0 ? 1 : -1;
    sobra += sobra > 0 ? -1 : 1;
  }

  return saida;
}

/** Campanhas de uma plataforma, agregadas no período e ordenadas por gasto. */
function campanhasDaPlataforma(
  linhas: DailyMetric[],
  platform: AdCreative["platform"],
  rotulos: Partial<Record<MetricKey, string>> = {},
): PlatformCampaign[] {
  const porCampanha = new Map<string, DailyMetric[]>();

  for (const linha of linhas) {
    if (linha.platform !== platform) continue;
    /* Agrupa pelo NOME e não pelo id: o mesmo nome com dois ids é a
       campanha duplicada de teste, e o cliente lê os dois como um. O id
       não aparece no relatório, então separar por ele criaria duas
       linhas idênticas sem explicação. */
    const chave = linha.campaign_name ?? "Sem nome";
    const lista = porCampanha.get(chave);
    if (lista) lista.push(linha);
    else porCampanha.set(chave, [linha]);
  }

  /* ARREDONDAMENTO QUE FECHA COM O CARD, e não linha a linha.
     -----------------------------------------------------------------
     O Google Ads devolve conversão FRACIONÁRIA. Arredondando cada linha
     por conta própria, a soma da coluna não bate com o card
     "Resultados" da mesma página, que arredonda o TOTAL — somar os
     arredondados não é arredondar a soma.

     Medido no Atacado de Pratas, Google Ads, 18–24/08/2026:
     16,49 + 12,07 + 1,40 = 29,96. O card imprimia 30 e a coluna
     imprimia 16 + 12 + 1 = 29. No Dehon Store, 9,50 + 5,95 = 15,45:
     card 15, coluna 10 + 6 = 16. O cliente que soma a coluna acha um
     resultado a mais ou a menos que o título da seção.

     O método é o do maior resto: arredonda todo mundo para baixo,
     e distribui a diferença que falta para o total pelas campanhas com
     a maior parte fracionária. Determinístico e sem inventar valor —
     cada linha continua a uma unidade do seu número real.

     ⚠️ A COLUNA SÓ FECHA COM TODAS AS LINHAS VISÍVEIS. O PDF mostra as
     seis maiores e resume o resto em "Mais N campanhas"; ali a soma do
     que aparece é menor de propósito, e a nota diz isso.

     ⚠️ E DESDE 21/09/2026 A COLUNA NÃO É MAIS DE UMA UNIDADE SÓ. Cada
     linha mostra o que a SUA campanha compra — visita, impressão,
     clique ou a conversão da conta —, então somar a coluna inteira
     deixou de significar alguma coisa, e o card "Resultados" continua
     sendo o total da conversão da conta. O arredondamento abaixo
     continua valendo para as linhas de conversão, que são as que o
     card conta: sem ele, duas campanhas de 9,5 e 5,95 imprimiam 10 e 6
     contra um card de 15. É a coluna "Objetivo", ao lado, que impede a
     leitura errada de números de unidades diferentes empilhados. */
  /* ORDENADO ANTES DE DISTRIBUIR, e por gasto — que é a ordem em que a
     tabela sai. O desempate por índice do maior resto usa a posição da
     lista; se a lista chegasse na ordem de iteração do Map (ou seja, a
     ordem em que as linhas vieram do banco, que `order("metric_date")`
     não determina dentro de um mesmo dia), duas execuções com o mesmo
     dado poderiam dar assentos diferentes.

     Isso importa porque a prévia que a equipe aprova e o PDF que sai no
     envio são duas consultas distintas: a folha revisada podia dizer
     "A: 3 · B: 2" e o arquivo entregue "A: 2 · B: 3", sem nada ter
     mudado. Com a ordenação aqui, a mesma entrada dá sempre a mesma
     saída — e `name` desempata o empate de gasto. */
  const entradas = [...porCampanha.entries()].sort((a, b) => {
    const gastoA = a[1].reduce((s, l) => s + l.spend_cents, 0);
    const gastoB = b[1].reduce((s, l) => s + l.spend_cents, 0);
    return gastoB - gastoA || a[0].localeCompare(b[0]);
  });

  const brutos = entradas.map(([, l]) => sumMetrics(l).conversions);
  const arredondados = distribuirArredondamento(brutos);

  return entradas
    .map(([name, linhasDaCampanha], i) => {
      /* SEM `tiposDeConversao` DE PROPÓSITO, e não por esquecimento.
         Aqui as linhas já são de UMA campanha só: gasto dividido pelos
         resultados dela é o custo dela, que é o número certo e o mesmo
         que a isolação produz. Passar a lista faria a campanha que não é
         de origem — tráfego, reconhecimento — imprimir "—" no lugar do
         próprio custo, escondendo justamente o que a tabela existe para
         mostrar: quanto cada frente custou. */
      const t = sumMetrics(linhasDaCampanha);

      /* A UNIDADE SAI DA PRÓPRIA CAMPANHA, não da conta.
         -------------------------------------------------------------
         Até 21/09/2026 esta coluna imprimia sempre `conversions`, que
         é a conversão escolhida para a CONTA em `conversion-action.ts`.
         Numa conta de captação isso é conversa iniciada — e a campanha
         que compra visita ao perfil não gera nenhuma. Medido na Meu
         Case, 11–17/09: "01 | ENGAJAMENTO INSTAGRAM", R$ 79,80,
         PROFILE_AND_PAGE_ENGAGEMENT, resultado impresso 0. O mesmo PDF
         mostrava 131 visitas no card do criativo, duas seções abaixo.

         O objetivo chega vivo em `daily_metrics` desde que a campanha
         de origem precisou dele. Tomamos o primeiro não-nulo: as linhas
         de uma campanha são todas dela, e a Meta só muda objetivo
         criando campanha nova. */
      const comObjetivo = linhasDaCampanha.find(
        (l) => l.optimization_goal || l.objective,
      );
      const unidade = unidadeDaCampanha(
        comObjetivo?.optimization_goal ?? null,
        comObjetivo?.objective ?? null,
      );

      /* NULO SE NENHUMA LINHA TROUXE O NÚMERO, e é a diferença entre
         "não teve visita" e "este dia foi sincronizado antes da coluna
         existir" (migration 76). Somar tratando nulo como zero
         imprimiria um número menor que o real com cara de apurado. */
      const visitas = linhasDaCampanha.reduce<number | null>(
        (acc, l) =>
          l.profile_visits === null || l.profile_visits === undefined
            ? acc
            : (acc ?? 0) + l.profile_visits,
        null,
      );

      /* Mesma regra do nulo da visita, pela migration 91: linha
         sincronizada antes da coluna existir não é "zero conversas". */
      const conversas = linhasDaCampanha.reduce<number | null>(
        (acc, l) =>
          l.conversations === null || l.conversations === undefined
            ? acc
            : (acc ?? 0) + l.conversations,
        null,
      );

      const resultado =
        unidade === "visitas"
          ? visitas
          : unidade === "conversas"
            ? conversas
            : unidade === "impressoes"
              ? t.impressions
              : unidade === "cliques"
                ? t.clicks
                : /* A conversão da conta, com o arredondamento que fecha
                     com o card — ver a nota acima. */
                  arredondados[i];

      /* O custo é o do MESMO denominador que a linha mostra. É a regra
         que já vale no card do criativo: quem vê "131 visitas" ao lado
         de "R$ 0,61" refaz a conta e fecha. Dividir pelo resultado da
         conta aqui traria de volta a divergência de agosto, só que
         dentro da própria linha. */
      const custoIndefinido = resultado === null || resultado === 0;
      const cpaCents = custoIndefinido
        ? 0
        : unidade === "impressoes"
          ? /* CPM: custo por impressão é fração de centavo e sairia
               "R$ 0,00". O "/mil" ao lado é o que impede a leitura mil
               vezes mais cara. */
            Math.round((t.spendCents / t.impressions) * 1000)
          : Math.round(t.spendCents / (resultado as number));

      return {
        name: encurtar(name),
        spendCents: t.spendCents,
        objetivo:
          unidade === "conversao"
            ? /* O nome que ESTA conta dá ao resultado — "Pedidos",
                 "Leads". Cair em "Resultados" é o caso da folha A4, que
                 não tem template. */
              rotulos.results ?? rotulos.leads ?? "Resultados"
            : ROTULO_DA_UNIDADE[unidade],
        results: resultado,
        cpaCents,
        custoSufixo: unidade === "impressoes" ? "/mil" : "",
        custoIndefinido,
        clicks: t.clicks,
        ctr: deriveMetric("ctr", t),
        roas: deriveMetric("roas", t),
      };
    })
    /* A lista já chega ordenada por gasto (ver `entradas`); este sort
       final desempata pelo nome do mesmo jeito, para a tabela e a
       distribuição do arredondamento verem exatamente a mesma ordem. */
    .sort((a, b) => b.spendCents - a.spendCents || a.name.localeCompare(b.name));
}
