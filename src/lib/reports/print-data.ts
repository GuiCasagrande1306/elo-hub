import "server-only";

import { tiposDeConversaoDoCliente } from "@/lib/ads/conversao-do-cliente";
import { rotulosDaConversao } from "@/lib/ads/conversion-action";
import { isDemoMode } from "@/lib/env";
import {
  metricasDeCriativosNoPeriodo,
  type MetricasDeCriativo,
} from "./creative-insights";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { resolverMiniaturas } from "@/lib/data";
import {
  buildTrend,
  computeKpi,
  previousPeriod,
  splitByPlatform,
  sumMetrics,
  type KpiResult,
  type PlatformSplit,
  type TrendPoint,
} from "@/lib/metrics/kpi";
import {
  graficoDoTemplate,
  type SerieDoGrafico,
} from "./serie-do-grafico";
import {
  buildPlatformDetail,
  rotulosDoResumo,
  type PlatformDetail,
} from "./platform-detail";
import { totaisDoPeriodo, type TotaisDoPeriodo } from "./totais-do-periodo";
import { coberturaDaJanela, type Cobertura } from "./cobertura";
import { comMetricaPrincipal } from "./metricas-do-relatorio";
import { totaisDaLoja, type TotaisDaLoja } from "@/lib/loja/leitura";
import type {
  AdCreative,
  Client,
  DailyMetric,
  MetricKey,
} from "@/types/database";
import { acoesDoGoogle, rotulosDoGoogle, type AcaoDoGoogle } from "./rotulo-do-google";

/* =====================================================================
   Dados da página de impressão
   ---------------------------------------------------------------------
   Usa o cliente `service_role`, que IGNORA RLS — porque quem chama é o
   Puppeteer, sem sessão. A autorização acontece ANTES, na validação do
   token HMAC: a página só chega aqui depois de provar que o pedido
   partiu do nosso próprio servidor.
   ===================================================================== */

const HERO_METRICS: MetricKey[] = ["spend", "results", "cpa"];

/**
 * Rótulos do template da conta, pelo cliente ADMIN.
 *
 * Existe porque o mesmo `conversions` é "Vendas" numa conta e
 * "Contatos" noutra, e quem define isso é `report_templates.metric_labels`.
 * Sem esta leitura, a folha revisada na tela dizia "Resultados" e o PDF
 * enviado ao cliente dizia "Vendas" — mesmos números, palavras
 * diferentes, no documento que a equipe usa justamente para conferir.
 *
 * Admin e não RLS pelo mesmo motivo do resto do arquivo: quem chama
 * pode ser o Puppeteer, sem sessão. A autorização acontece antes, na
 * página.
 */
async function doTemplate(client: Client): Promise<{
  rotulos: Partial<Record<MetricKey, string>>;
  /* O gráfico inteiro do MESMO template que o PDF lê: as séries e o
     título. Ver `serie-do-grafico.ts` para a lista de divergências que
     isso fecha. */
  grafico: { series: SerieDoGrafico[]; titulo: string | null };
}> {
  if (isDemoMode) {
    const { demoTemplates } = await import("@/lib/mock/data");
    const t =
      demoTemplates.find((x) => x.segment === client.segment && x.is_default) ??
      demoTemplates.find((x) => x.segment === client.segment);
    return {
      rotulos: t?.metric_labels ?? {},
      grafico: graficoDoTemplate(t?.sections),
    };
  }

  const admin = createSupabaseAdminClient();
  const { data } = await admin
    .from("report_templates")
    .select("metric_labels, sections, is_default")
    .eq("segment", client.segment)
    .order("is_default", { ascending: false })
    .limit(1)
    .maybeSingle();

  return {
    rotulos: (data?.metric_labels ?? {}) as Partial<Record<MetricKey, string>>,
    grafico: graficoDoTemplate(data?.sections),
  };
}

export interface PrintReportData {
  client: Client;
  kpis: KpiResult[];
  platforms: PlatformSplit[];
  /**
   * Uma entrada por plataforma com veiculação. Sai do MESMO
   * `buildPlatformDetail` que o PDF usa — sem isso, a folha revisada na
   * tela e o arquivo enviado ao cliente mostrariam contas diferentes.
   */
  platformDetail: PlatformDetail[];
  creatives: AdCreative[];
  /** Se os números da galeria foram apurados para o período. */
  creativesDoPeriodo: boolean;
  /**
   * A série DIÁRIA do gráfico — a mesma que o PDF desenha.
   *
   * Era agregada por semana até 25/09/2026: num relatório de sete dias,
   * o PDF mostrava sete barras e esta folha mostrava UMA. Quem revisava
   * não tinha como ver o dia fraco que o cliente ia ver.
   */
  trend: TrendPoint[];
  /** As séries e o título do gráfico, do template. Iguais aos do PDF. */
  grafico: { series: SerieDoGrafico[]; titulo: string | null };
  totals: { spendCents: number; results: number };
  /**
   * Alcance, frequência, cliques no link e engajamento da janela.
   *
   * ⚠️ `null` = NÃO APURADO, jamais zero. Vem da Graph API na hora, e
   * não do banco, porque alcance não se soma — ver `totais-do-periodo.ts`.
   * Quando é nulo, as seções que dependem dele saem do documento em vez
   * de imprimir zero.
   */
  totaisMeta: TotaisDoPeriodo | null;
  /**
   * Os mesmos totais na janela ANTERIOR, para a variação dos cartões.
   *
   * Separado e também anulável: a janela atual pode ter sido apurada e a
   * anterior não (conta criada no meio, ou a API recusando só uma das
   * duas). Nesse caso o cartão aparece com o número e SEM seta, que é
   * mais honesto do que comparar contra um zero inventado.
   */
  totaisMetaAnterior: TotaisDoPeriodo | null;
  /**
   * A janela pedida está coberta pelo dado?
   *
   * ⚠️ VIAJA COM O DOCUMENTO porque agora existe uma superfície onde
   * QUEM ESCOLHE O PERÍODO É O CLIENTE. A trava de envio já usava esta
   * mesma apuração para impedir que um relatório pela metade saísse
   * pela fila; no link público não há fila nem revisão — o cliente
   * digita duas datas e vê o resultado na hora.
   *
   * Sem isto, um cliente de conta com a coleta parada abriria "últimos
   * 7 dias", veria quase zero e concluiria que a campanha parou.
   */
  cobertura: Cobertura;
  /**
   * Faturamento da LOJA no período — pedidos pagos, receita e ticket.
   *
   * ⚠️ `null` para quem não tem loja cadastrada, que é a maioria da
   * carteira. É isso que faz esta seção existir só no Atacado de Pratas
   * e deixar os outros clientes exatamente como estavam.
   *
   * E não confundir com `revenue` dos KPIs: aquilo é a receita que o
   * pixel ATRIBUIU ao anúncio; isto é a loja inteira. Ver
   * `lib/loja/leitura.ts`.
   */
  loja: TotaisDaLoja | null;
  period: { start: string; end: string };
}

export async function getPrintReportData(
  clientId: string,
  periodStart: string,
  periodEnd: string,
): Promise<PrintReportData | null> {
  if (isDemoMode) {
    const { demoClients, demoMetrics, demoCreatives } = await import(
      "@/lib/mock/data"
    );
    const client = demoClients.find((c) => c.id === clientId);
    if (!client) return null;

    const inRange = (m: DailyMetric, a: string, b: string) =>
      m.client_id === clientId && m.metric_date >= a && m.metric_date <= b;

    const prev = previousPeriod(periodStart, periodEnd);
    /* UMA leitura: `doTemplate` vai ao banco, e chamá-la duas vezes
       dobraria a consulta para responder à mesma pergunta. */
    const template = await doTemplate(client);

    return {
      ...assemble(
        client,
        demoMetrics.filter((m) => inRange(m, periodStart, periodEnd)),
        demoMetrics.filter((m) => inRange(m, prev.start, prev.end)),
        demoCreatives
          .filter((c) => c.client_id === clientId && c.is_active)
          .sort((a, b) => b.spend_cents - a.spend_cents)
          .slice(0, 6),
        periodStart,
        periodEnd,
        template.rotulos,
        await tiposDeConversaoDoCliente(clientId),
        template.grafico,
      ),
      /* A demonstração não chama a Graph API — os números vêm da
         fixture, que não tem janela. Marcar como "não apurado" faz a
         tela exibir a mesma ressalva que a produção exibiria, o que é o
         ponto de ter modo demo. */
      creativesDoPeriodo: false,
      totaisMeta: await totaisDoPeriodo(clientId, periodStart, periodEnd),
      totaisMetaAnterior: await totaisDoPeriodo(clientId, prev.start, prev.end),
      cobertura: await coberturaDaJanela(clientId, periodStart, periodEnd),
      loja: await totaisDaLoja(clientId, periodStart, periodEnd),
    };
  }

  const admin = createSupabaseAdminClient();
  const prev = previousPeriod(periodStart, periodEnd);

  const [clientRes, current, previous, creatives] = await Promise.all([
    admin.from("clients").select("*").eq("id", clientId).maybeSingle(),
    admin
      .from("daily_metrics")
      .select("*")
      .eq("client_id", clientId)
      .gte("metric_date", periodStart)
      .lte("metric_date", periodEnd),
    admin
      .from("daily_metrics")
      .select("*")
      .eq("client_id", clientId)
      .gte("metric_date", prev.start)
      .lte("metric_date", prev.end),
    admin
      .from("ad_creatives")
      .select("*")
      .eq("client_id", clientId)
      .eq("is_active", true)
      /* Sem `limit(6)` aqui: o corte passou a acontecer depois de
         aplicar as métricas do período, senão os seis escolhidos seriam
         os que mais gastaram em OUTRA janela. Mesmo motivo de
         `payload.ts` — as duas superfícies têm de concordar, e foi para
         isso que `platform-detail` e `resolverTemplate` existem. */
      .order("spend_cents", { ascending: false })
      .limit(48),
  ]);

  if (!clientRes.data) return null;

  const client = clientRes.data as Client;

  /* MESMA apuração do PDF. Sem isto a folha A4 — que é a fonte do motor
     Puppeteer — mostraria os números da última sincronização enquanto o
     react-pdf mostraria os do período: dois documentos, duas verdades,
     para o mesmo cliente e o mesmo mês. */
  /* EM PARALELO: são duas chamadas à Graph API, e a página tem alguém
     esperando. Em série, uma conta lenta pagaria o preço duas vezes. */
  const [
    metricasDoPeriodo,
    totaisMeta,
    totaisMetaAnterior,
    cobertura,
    loja,
    lojaAnterior,
  ] = await Promise.all([
    metricasDeCriativosNoPeriodo(clientId, periodStart, periodEnd),
    totaisDoPeriodo(clientId, periodStart, periodEnd),
    totaisDoPeriodo(clientId, prev.start, prev.end),
    coberturaDaJanela(clientId, periodStart, periodEnd),
    totaisDaLoja(clientId, periodStart, periodEnd),
    /* A janela ANTERIOR da loja. Sem ela, o cartão compararia
       faturamento de loja com faturamento de pixel — duas medidas
       diferentes numa seta só. */
    totaisDaLoja(clientId, prev.start, prev.end),
  ]);

  /* Resolve o caminho do bucket em URL assinada ANTES de montar o
     documento. O bucket `ad-thumbs` é privado e a página usa
     `storage_path` direto como `src`; sem isto, o primeiro criativo
     copiado sairia como quadrado cinza no PDF do cliente.

     Cliente ADMIN e não o da sessão: quem renderiza pode ser o
     Puppeteer, que chega sem cookie. A autorização já aconteceu antes,
     na validação do token.

     Uma hora de validade basta: o Chromium rasteriza a imagem DENTRO do
     PDF na geração, então o arquivo entregue não depende do link
     continuar de pé. */
  const criativos = await resolverMiniaturas(
    admin,
    aplicarMetricas(
      (creatives.data ?? []) as AdCreative[],
      metricasDoPeriodo,
      6,
    ),
  );

  const template = await doTemplate(client);

  return {
    ...assemble(
      client,
      (current.data ?? []) as DailyMetric[],
      (previous.data ?? []) as DailyMetric[],
      criativos,
      periodStart,
      periodEnd,
      template.rotulos,
      await tiposDeConversaoDoCliente(clientId),
      template.grafico,
      loja,
      lojaAnterior,
      { google_ads: (await rotulosDoGoogle(clientId, prev.start, periodEnd)) ?? {} },
      await acoesDoGoogle(clientId, client.segment, prev.start, periodStart, periodEnd),
    ),
    creativesDoPeriodo: metricasDoPeriodo !== null,
    totaisMeta,
    totaisMetaAnterior,
    cobertura,
    loja,
  };
}

/**
 * Aplica as métricas do período aos criativos e reordena.
 *
 * UMA função para as duas superfícies. O PDF (`payload.ts`) e a folha
 * A4 faziam o corte em seis no banco, ordenados por `spend_cents` — a
 * coluna com o gasto da ÚLTIMA sincronização. Números de uma janela em
 * cards escolhidos por outra.
 *
 * `null` = não deu para apurar: mantém o que veio do banco, sem zerar.
 */
/**
 * Criativo com o que a Graph API sabe e a tabela não guarda.
 *
 * `ad_creatives` é uma foto do último sync e não tem coluna para
 * objetivo, visita ao perfil ou receita do anúncio. Esses quatro campos
 * existem só na resposta do Insights da janela pedida, então viajam ao
 * lado da linha do banco em vez de dentro dela.
 *
 * `null`/zero quando a apuração não aconteceu — o card cai na vitrine
 * genérica, que é o comportamento de sempre.
 */
export type CriativoApurado = AdCreative & {
  objective: string | null;
  optimizationGoal: string | null;
  profileVisits: number;
  revenueCents: number;
};

export function aplicarMetricas(
  criativos: AdCreative[],
  metricas: Map<string, MetricasDeCriativo> | null,
  limite: number,
): CriativoApurado[] {
  const semApuracao = (ad: AdCreative): CriativoApurado => ({
    ...ad,
    objective: null,
    optimizationGoal: null,
    profileVisits: 0,
    revenueCents: 0,
  });

  if (!metricas) return criativos.slice(0, limite).map(semApuracao);

  return [...criativos]
    .map((ad) => {
      const m = metricas.get(ad.external_ad_id);
      /* Sem linha nos insights = não veiculou na janela. Zero aqui é
         verdade, porque o mapa veio preenchido. */
      return {
        ...semApuracao(ad),
        spend_cents: m?.spendCents ?? 0,
        conversions: m?.conversions ?? 0,
        impressions: m?.impressions ?? 0,
        clicks: m?.clicks ?? 0,
        objective: m?.objective ?? null,
        optimizationGoal: m?.optimizationGoal ?? null,
        profileVisits: m?.profileVisits ?? 0,
        revenueCents: m?.revenueCents ?? 0,
      };
    })
    .sort((a, b) => b.spend_cents - a.spend_cents)
    .slice(0, limite);
}

function assemble(
  client: Client,
  current: DailyMetric[],
  previous: DailyMetric[],
  creatives: AdCreative[],
  periodStart: string,
  periodEnd: string,
  rotulos: Partial<Record<MetricKey, string>> = {},
  tiposDeConversao: string[] = [],
  grafico: { series: SerieDoGrafico[]; titulo: string | null } = {
    series: ["spend"],
    titulo: null,
  },
  loja: TotaisDaLoja | null = null,
  lojaAnterior: TotaisDaLoja | null = null,
  rotulosPorPlataforma: Partial<Record<string, Partial<Record<MetricKey, string>>>> = {},
  acoesGoogle: AcaoDoGoogle[] = [],
): Omit<
  PrintReportData,
  | "creativesDoPeriodo"
  | "totaisMeta"
  | "totaisMetaAnterior"
  | "cobertura"
  | "loja"
> {
  const doPixel = sumMetrics(current, tiposDeConversao);
  const anteriorDoPixel = sumMetrics(previous, tiposDeConversao);

  /* COM LOJA INTEGRADA, RECEITA E RETORNO SAEM DA LOJA.
     -------------------------------------------------------------------
     ⚠️ HOJE ISTO NÃO MUDA O DOCUMENTO, e vale dizer para ninguém
     procurar o efeito: `HERO_METRICS` é investimento, resultados e
     custo por resultado — `revenue` e `roas` não estão lá, e o
     faturamento do relatório vem da seção da loja. A substituição fica
     como guarda: no dia em que alguém acrescentar `revenue` aos
     cartões do topo para uma conta de e-commerce, ele nasce com o
     número da loja em vez do número do pixel, que nesta conta reporta
     2,4 vezes mais (R$ 52.368,04 contra R$ 21.451,85 em 22–28/09).

     Onde a troca TEM efeito visível é na página do cliente e na prévia
     da mensagem — `data.ts` e `relatorios/actions.ts`.

     `origem` recebe o mesmo valor com o gasto TOTAL: faturamento de
     loja não tem campanha de origem, então a razão passa a ser sobre a
     conta inteira — e por isso o rótulo muda de ROAS para "Retorno
     sobre a loja". Mesma troca da página do cliente, pelo mesmo
     motivo. */
  const comLoja = (base: typeof doPixel, receita: number) => ({
    ...base,
    revenueCents: receita,
    origem: {
      ...base.origem,
      spendCents: base.spendCents,
      revenueCents: receita,
    },
  });

  const currentTotals = loja ? comLoja(doPixel, loja.receitaCents) : doPixel;
  const previousTotals = loja
    ? comLoja(anteriorDoPixel, lojaAnterior?.receitaCents ?? 0)
    : anteriorDoPixel;

  // Conversão escolhida fora do nicho (ex.: visita ao site) renomeia o cartão.
  const rotulosDaConta = { ...rotulos, ...rotulosDaConversao(tiposDeConversao) };

  return {
    client,
    // Mesmas funções do dashboard: é o que garante que o PDF entregue ao
    // cliente não divirja do número que o gestor vê na tela.
    kpis: comMetricaPrincipal(HERO_METRICS, client.report_main_metric).map((key) => {
      const kpi = computeKpi(key, currentTotals, previousTotals, client.ad_currency);

      /* Com loja, o rótulo precisa dizer o que o número virou. "ROAS"
         sobre faturamento de loja inteira faria o cliente ler retorno
         de anúncio onde o número mede orgânico, direto e recorrente
         junto. Vence o rótulo do template. */
      if (loja && key === "roas") {
        return { ...kpi, label: "Retorno sobre a loja" };
      }
      if (loja && key === "revenue") {
        return { ...kpi, label: "Faturamento da loja" };
      }

      const rotulo = rotulosDoResumo(rotulosDaConta, current, rotulosPorPlataforma)[key];
      return rotulo ? { ...kpi, label: rotulo } : kpi;
    }),
    /* Os mesmos tipos que somaram os KPIs acima. A folha A4 é a que a
       equipe revisa antes de enviar: se ela isolasse a origem num lugar
       e não no outro, a revisão aprovaria um PDF diferente do revisado. */
    platforms: splitByPlatform(current, tiposDeConversao),
    platformDetail: buildPlatformDetail(
      current,
      previous,
      rotulosDaConta,
      tiposDeConversao,
      rotulosPorPlataforma,
      acoesGoogle,
      client.report_metrics,
      client.ad_currency,
    ),
    creatives,
    trend: buildTrend(current, tiposDeConversao),
    grafico,
    totals: {
      spendCents: currentTotals.spendCents,
      results: currentTotals.conversions,
    },
    period: { start: periodStart, end: periodEnd },
  };
}

/**
 * Agrupa a série diária em semanas.
 *
 * Um mês tem ~30 barras diárias; em 18cm de papel elas viram um pente
 * ilegível. Quatro ou cinco barras semanais mostram a MESMA tendência e
 * cabem com folga — é a granularidade certa para relatório impresso.
 */
