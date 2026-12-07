/* =====================================================================
   Quais cartões cada cliente vê no relatório
   ---------------------------------------------------------------------
   Pedido de 03/11/2026: um cliente quer CPM, outro não; um quer
   seguidores, outro só mensagens. A escolha fica em
   `clients.report_metrics` e o time edita pela aba "Relatório" do
   Configurar — o Bernardo, colaborador, sem depender de admin.

   Plataforma sem escolha = automático: a regra de sempre, que mostra o
   que teve número no período (`metricasComNumero`). Com escolha, sai
   exatamente a lista, na ordem do catálogo, mesmo com zero — escolher
   uma métrica é dizer que o cliente quer vê-la.

   Sem "server-only": o catálogo é o mesmo na tela e no relatório.
   ===================================================================== */

export type PlataformaDoRelatorio = "meta_ads" | "google_ads";

/** `null` / plataforma ausente = automático. */
export type MetricasDoRelatorio = Partial<Record<PlataformaDoRelatorio, string[]>>;

const BASE = [
  { key: "spend", label: "Investimento" },
  { key: "impressions", label: "Impressões" },
  { key: "clicks", label: "Cliques" },
  { key: "ctr", label: "CTR" },
  { key: "cpc", label: "CPC" },
  { key: "cpm", label: "CPM" },
  { key: "results", label: "Resultados (a conversão da conta)" },
  { key: "cpa", label: "Custo por resultado" },
  { key: "revenue", label: "Receita / Faturamento" },
  { key: "roas", label: "ROAS" },
];

export const CATALOGO_DE_METRICAS: Record<PlataformaDoRelatorio, { key: string; label: string }[]> = {
  meta_ads: [
    ...BASE,
    { key: "meta_mensagens", label: "Mensagens" },
    { key: "meta_custo_mensagem", label: "Custo por mensagem" },
    { key: "meta_seguidores", label: "Seguidores no Instagram" },
    { key: "meta_visitas_perfil", label: "Visitas ao perfil" },
  ],
  google_ads: [
    ...BASE,
    { key: "google_ligacoes", label: "Ligações" },
    { key: "google_cliques_ligar", label: "Cliques para ligar" },
    { key: "google_rotas", label: "Rotas" },
    { key: "google_visitas_loja", label: "Visitas à loja" },
  ],
};

/**
 * `clients.report_main_metric` = "clicks": no resumo do topo, resultado
 * (ou lead) vira Cliques e custo por resultado (ou CPL) vira CPC. Pedido
 * de 07/12/2026 (Agenda Contabilidade, template "Leads", e Belz Cont,
 * "Negócio Local"): trocar o template mudaria todos os clientes do
 * segmento, e na Belz a conversão do Google é o clique em "Ligar".
 * Usado no PDF, na folha do link e na prévia da mensagem — os três têm
 * de mostrar os mesmos números.
 */
export function comMetricaPrincipal<K extends string>(metricas: K[], principal: string | null | undefined): K[] {
  if (principal !== "clicks") return metricas;
  const troca: Record<string, string> = { results: "clicks", leads: "clicks", cpa: "cpc", cpl: "cpc" };
  const trocadas = metricas.map((k) => troca[k] ?? k) as K[];
  return [...new Set(trocadas)];
}

/** Só chaves do catálogo, sem repetição, na ordem do catálogo. */
export function metricasValidas(plataforma: PlataformaDoRelatorio, chaves: string[]): string[] {
  const pedidas = new Set(chaves);
  return CATALOGO_DE_METRICAS[plataforma].map((m) => m.key).filter((k) => pedidas.has(k));
}
