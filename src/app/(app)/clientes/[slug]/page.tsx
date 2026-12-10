import { notFound } from "next/navigation";
import { totaisDaLoja } from "@/lib/loja/leitura";
import type { Metadata } from "next";

import { ClientDashboard } from "@/components/dashboard/ClientDashboard";
import {
  getClientBySlug,
  getClientIntegrations,
  getGoalHistory,
  getMonthlyGoalStatus,
  getCreatives,
  getClientGoalProgress,
  getCurrentGoals,
  getMetricsWithComparison,
  lastNDays,
  getAgencies,
  getTasks,
} from "@/lib/data";
import { computeKpi, previousPeriod, splitByPlatform } from "@/lib/metrics/kpi";
import { rotulosDaConversao } from "@/lib/ads/conversion-action";
import { getLinhaDoTempo, getResponsaveis, getSaudeAtual } from "@/lib/clientes/dados";
import {
  defaultGoalMetricFor,
} from "@/lib/metrics/goal-metric";
import type { ClientSegment, MetricKey } from "@/types/database";

/**
 * Página do cliente.
 *
 * Server Component: busca sob RLS, agrega e entrega ao componente de
 * apresentação já calculado. Nenhum número é somado no browser — assim o
 * PDF, que roda no servidor, consome exatamente as mesmas funções e não
 * há como o relatório divergir da tela.
 *
 * Next 16: `params` e `searchParams` são Promises.
 */

const PRESETS = [7, 30, 90];

/**
 * Os três KPIs do hero, na ordem de leitura de mídia paga: quanto
 * entrou → o que gerou → a que preço.
 *
 * O MEIO E O FIM MUDAM COM O NICHO. Numa loja virtual, "Resultados: 84"
 * e "Custo por Resultado: R$ 31" descrevem a conta pior do que
 * faturamento e ROAS — a receita está sincronizada em `revenue_cents`
 * desde o backfill e simplesmente não estava sendo mostrada. Onde não
 * há valor por conversão (leads, negócio local), contagem e custo
 * unitário continuam sendo a leitura certa.
 */
function heroMetricsFor(segment: ClientSegment): MetricKey[] {
  return defaultGoalMetricFor(segment).key === "revenue"
    ? ["spend", "revenue", "roas"]
    : ["spend", "results", "cpa"];
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const client = await getClientBySlug(slug);
  return { title: client?.name ?? "Cliente" };
}

export default async function ClientPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ periodo?: string; de?: string; ate?: string }>;
}) {
  const [{ slug }, { periodo, de, ate }] = await Promise.all([
    params,
    searchParams,
  ]);

  const client = await getClientBySlug(slug);
  if (!client) notFound();

  /* Tudo que vem da URL é entrada do usuário.

     Intervalo explícito (`?de=&ate=`) ganha do preset. Validado por
     formato E por ordem: um `de` maior que `ate` produziria um
     `time_range` vazio e um painel zerado que pareceria falta de dado.
     Fora do formato, cai no preset — nunca em erro. */
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const intervalo =
    de && ate && ISO.test(de) && ISO.test(ate) && de <= ate
      ? { start: de, end: ate }
      : null;

  const parsed = Number(periodo);
  const days = PRESETS.includes(parsed) ? parsed : 30;
  const { start, end } = intervalo ?? lastNDays(days);

  const [
    metrics,
    creatives,
    integrations,
    goals,
    goalStatus,
    goalHistory,
    goalProgress,
    agencias,
    linhaDoTempo,
    saude,
    responsaveis,
    tarefas,
  ] = await Promise.all([
    getMetricsWithComparison(client.id, start, end),
    getCreatives(client.id, 6),
    getClientIntegrations(client.id),
    getCurrentGoals(),
    getMonthlyGoalStatus(client.id),
    getGoalHistory(client.id, 12, client.segment),
    /* Janela PRÓPRIA, a da meta — não `start`/`end`, que vêm do seletor
       de período. Reaproveitar os totais já buscados acima seria de
       graça e daria uma projeção calculada sobre 90 dias de gasto para
       responder onde o MÊS fecha. */
    getClientGoalProgress(client),
    getAgencies(),
    getLinhaDoTempo(client.id),
    getSaudeAtual(client.id),
    getResponsaveis(client),
    getTasks({ clientId: client.id }),
  ]);

  const nomesDeAgencia = agencias.map((a) => a.agency);

  const metaAtual = goals.get(client.id) ?? null;

  /* O RÓTULO DOS CARDS VEM DO SEGMENTO, NUNCA DA META GRAVADA.

     Estava vindo de `goalMetricFor(segment, meta.results_metric)`, e a
     meta vencia. Como `heroMetricsFor` já escolhia QUAL número mostrar
     pelo segmento, os dois discordavam assim que o nicho mudava: uma
     conta que saiu de delivery para negócio local mostrava a CONTAGEM de
     conversas sob o título "FATURAMENTO". Número certo, nome errado —
     que é pior do que os dois errados, porque parece que funciona.

     A separação está documentada em `lib/metrics/goal-metric.ts`: rótulo
     é cosmético e acompanha o cadastro; unidade é semântica e pertence
     à meta. Aqui não há número digitado por ninguém — é o que a
     plataforma mediu —, então quem manda é o segmento. */
  const metrica = defaultGoalMetricFor(client.segment);
  /* Conversão escolhida fora do nicho (Configurar › Contas de mídia):
     o nome segue o que é contado, não o segmento. Ex.: negócio local
     que mede visita ao site. Ver `rotulosDaConversao`. */
  const daConversao = rotulosDaConversao(metrics.tiposDeConversao);
  const rotuloResultado = daConversao.results ?? metrica.label;
  const rotuloCusto = daConversao.cpa ?? metrica.costLabel;

  /* Faturamento da LOJA no mesmo intervalo dos cards.
     ⚠️ `null` para quem não tem loja cadastrada — hoje, todo mundo
     menos o Atacado de Pratas. Sem loja, nada abaixo muda. */
  const loja = await totaisDaLoja(client.id, start, end);

  /* A janela ANTERIOR da loja, para a variação dos cartões.
     Sem ela, o faturamento da loja seria comparado com o do pixel —
     duas medidas diferentes numa seta só, que é o tipo de número que
     ninguém consegue contestar porque parece coerente. */
  const anterior = previousPeriod(start, end);
  const lojaAnterior = loja
    ? await totaisDaLoja(client.id, anterior.start, anterior.end)
    : null;

  const kpis = heroMetricsFor(client.segment)
    .map((key) =>
      computeKpi(key, metrics.currentTotals, metrics.previousTotals, client.ad_currency),
    )
    /* "Resultados" e "Custo por Resultado" são rótulos genéricos do
       catálogo de métricas. Aqui já sabemos o que a conta vende, então
       o card diz "Visitas ao perfil" e "Custo por visita" em vez de
       obrigar quem lê a lembrar de cabeça. */
    .map((kpi) =>
      kpi.key === "results"
        ? { ...kpi, label: rotuloResultado }
        : kpi.key === "revenue"
          ? { ...kpi, label: metrica.label }
          : kpi.key === "cpa" && rotuloCusto
            ? { ...kpi, label: rotuloCusto }
            : kpi,
    );

  /* ⚠️ COM LOJA INTEGRADA, O FATURAMENTO É O DA LOJA — e o retorno
     deixa de ser ROAS.
     -------------------------------------------------------------------
     O cartão de faturamento vinha do PIXEL, e o pixel superestima: em
     29/08–27/09 ele dizia R$ 167.408,76 onde a loja faturou
     R$ 83.809,26. O dobro. A meta do mês, calculada sobre o mesmo
     número, exibia 123% batida quando o real estava perto de 68%.

     `roas` NÃO pode simplesmente herdar a receita nova: ele divide pela
     campanha de ORIGEM, e faturamento de loja não tem campanha de
     origem — inclui orgânico, direto e recorrente. Vira faturamento da
     loja ÷ investimento TOTAL, e por isso muda de nome: sob o rótulo
     "ROAS" o cliente leria retorno de anúncio onde o número mede a loja
     inteira.

     Recalculado por `computeKpi` com os totais trocados, e não montado
     à mão, para variação, sentido e formatação continuarem saindo do
     mesmo lugar que os outros cartões. */
  const kpisFinais = !loja
    ? kpis
    : kpis.map((kpi) => {
        if (kpi.key !== "revenue" && kpi.key !== "roas") return kpi;

        const comLoja = (
          totais: typeof metrics.currentTotals,
          receita: number,
        ) => ({
          ...totais,
          revenueCents: receita,
          /* Espalha o `origem` original e troca só os dois números:
             `conversions`, `campanhas` e `isolado` continuam valendo, e
             é deles que sai a nota de rodapé do cartão. */
          origem: {
            ...totais.origem,
            spendCents: totais.spendCents,
            revenueCents: receita,
          },
        });

        const recalculado = computeKpi(
          kpi.key,
          comLoja(metrics.currentTotals, loja.receitaCents),
          comLoja(metrics.previousTotals, lojaAnterior?.receitaCents ?? 0),
          client.ad_currency,
        );

        return kpi.key === "roas"
          ? { ...recalculado, label: "Retorno sobre a loja" }
          : { ...recalculado, label: "Faturamento da loja" };
      });

  return (
    <ClientDashboard
      client={client}
      agencias={nomesDeAgencia}
      kpis={kpisFinais}
      platforms={splitByPlatform(metrics.current, metrics.tiposDeConversao)}
      creatives={creatives}
      linhaDoTempo={linhaDoTempo}
      saude={saude}
      responsaveis={responsaveis}
      tarefas={tarefas}
      period={{
        start,
        end,
        /* Dias REAIS do intervalo, não o preset: com datas escolhidas à
           mão o rótulo "30d" mentiria. */
        days: intervalo ? diasEntre(start, end) : days,
        custom: Boolean(intervalo),
      }}
      presets={PRESETS}
      integrations={integrations}
      goalStatus={goalStatus}
      goalHistory={goalHistory}
      goalProgress={goalProgress}
      resultLabel={rotuloResultado}
      costLabel={rotuloCusto ?? "Custo por resultado"}
      goal={
        metaAtual
          ? {
              plannedBudgetCents: metaAtual.planned_budget_cents,
              plannedResults: metaAtual.planned_results,
              resultsMetric: metaAtual.results_metric,
            }
          : null
      }
    />
  );
}

/** Dias inclusivos entre duas datas YYYY-MM-DD. */
function diasEntre(inicio: string, fim: string): number {
  const ms =
    new Date(`${fim}T12:00:00Z`).getTime() -
    new Date(`${inicio}T12:00:00Z`).getTime();
  return Math.round(ms / 86_400_000) + 1;
}
