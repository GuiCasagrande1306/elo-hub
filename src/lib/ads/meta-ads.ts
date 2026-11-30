import "server-only";

import { serverEnv } from "@/lib/env";
import {
  CAMPOS_DE_METRICA,
  isMetricField,
  metricFieldOf,
} from "./conversion-action";
import { objetivoDoCriativo } from "./creative-goal";
import {
  decimalToCents,
  toDecimal,
  toInt,
} from "./normalize";
import type { AdsProvider, NormalizedMetricRow, ProviderResult } from "./types";

/* =====================================================================
   Meta Ads — Graph API Insights
   ---------------------------------------------------------------------
   Endpoint:
     GET /v21.0/act_<id>/insights
       ?level=campaign
       &time_increment=1        ← 1 linha por DIA; sem isso vem o período
                                  agregado e a série do gráfico some
       &fields=campaign_id,campaign_name,spend,impressions,clicks,
               actions,action_values

   Duas armadilhas que quebram a integração se ignoradas:

   1. `spend` é STRING decimal ("123.45"), não número. Somar as strings
      concatena; somar após parse acumula erro de float. Convertemos
      cada linha para centavos na entrada.

   2. `actions` traz TODOS os tipos de conversão do pixel. Somar o array
      inteiro conta o mesmo lead várias vezes (lead + link_click +
      landing_page_view + view_content). É preciso escolher o
      `action_type` que representa a conversão daquela conta — guardado
      em `client_integrations`.
   ===================================================================== */

const DEFAULT_CONVERSION_ACTION = "offsite_conversion.fb_pixel_lead";

const FIELDS = [
  "campaign_id",
  "campaign_name",
  /* PARA QUE a campanha foi criada. Entram para o isolamento do custo e
     do ROAS na campanha de origem — sem eles, o custo por compra sai
     dividido pelo gasto de alcance e tráfego junto. Ver
     `campanha-de-origem.ts`. Já eram buscados no nível de anúncio; aqui
     são os mesmos campos, um nível acima. */
  "objective",
  "optimization_goal",
  "spend",
  "impressions",
  "clicks",
  "actions",
  "action_values",
  /* O que a campanha otimiza (a coluna "Resultados" do Gerenciador).
     Decide se conversa iniciada conta como lead — ver `tiposDaLinha`. */
  "results",
  /* Campos próprios do Insights, fora de `actions`: hoje só
     `instagram_profile_visits`. Ver a medição em `conversion-action.ts`. */
  ...CAMPOS_DE_METRICA,
  /* "Seguidores no Instagram" do Gerenciador, atribuídos aos anúncios.
     Fora da documentação pública: o nome saiu do código do próprio
     Gerenciador (03/11/2026). Padá, outubro: 408 na campanha de
     engajamento, 7 na de tráfego, 2 na de reconhecimento. */
  "instagram_profile_follow",
].join(",");

interface MetaAction {
  action_type: string;
  value: string;
}

interface MetaResult {
  indicator?: string;
}

interface MetaInsightRow {
  date_start: string;
  campaign_id?: string;
  campaign_name?: string;
  objective?: string;
  optimization_goal?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: MetaAction[];
  action_values?: MetaAction[];
  results?: MetaResult[];
  /* Campos de métrica chegam como STRING, no mesmo nível da linha —
     "instagram_profile_visits": "2005". Não é array. */
  instagram_profile_visits?: string;
  instagram_profile_follow?: string;
}

interface MetaResponse {
  data?: MetaInsightRow[];
  paging?: { next?: string };
  error?: { message?: string; code?: number; type?: string };
}

/** Códigos de erro da Graph API que exigem reautenticação. */
const AUTH_ERROR_CODES = new Set([102, 190, 463, 467]);
/** Códigos de limite de requisição — vale tentar de novo depois. */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80000, 80004]);

export const metaAdsProvider: AdsProvider = {
  platform: "meta_ads",
  label: "Meta Ads",

  async fetchMetrics(request): Promise<ProviderResult> {
    if (!serverEnv.metaAppId || !serverEnv.metaAppSecret) {
      return {
        ok: false,
        code: "not_configured",
        message:
          "META_APP_ID e META_APP_SECRET ausentes. Defina-os no .env.local / painel da Vercel.",
      };
    }

    if (!request.accessToken) {
      return {
        ok: false,
        code: "auth_expired",
        message: "Sem access token salvo para esta conta do Meta Ads.",
      };
    }

    const conversionAction =
      request.conversionActionType ?? DEFAULT_CONVERSION_ACTION;

    // O id pode vir com ou sem o prefixo `act_`; a API exige o prefixo.
    const accountId = request.externalAccountId.startsWith("act_")
      ? request.externalAccountId
      : `act_${request.externalAccountId}`;

    const inteiro = await buscarInsights(
      accountId,
      request.accessToken,
      request.since,
      request.until,
      conversionAction,
    );
    if (
      inteiro.ok ||
      (inteiro.code !== "network_error" && inteiro.code !== "platform_error")
    ) {
      return inteiro;
    }

    /* Conta pesada: o período inteiro estoura o tempo ou volta "unknown
       error" do próprio Meta. Medido na Flying Sushi (01/10–01/11/2026):
       mês inteiro = erro em 30s, 9 dias = 20s; em blocos de 7 dias o mês
       levou 146s, e a rodada diária é sequencial com teto de 300s.
       shortcut: só os 7 dias mais recentes da janela entram nessa conta
       (os anteriores ficam como foram gravados quando eram recentes);
       trocar por blocos se a rodada ganhar orçamento. Token e limite de
       uso falhariam igual, por isso não repetem. */
    const hoje = new Date().toISOString().slice(0, 10);
    const fim = request.until < hoje ? request.until : hoje;
    const seteDias = new Date(`${fim}T12:00:00Z`);
    seteDias.setUTCDate(seteDias.getUTCDate() - 6);
    const desde = seteDias.toISOString().slice(0, 10);
    if (desde <= request.since) return inteiro;
    return buscarInsights(
      accountId,
      request.accessToken,
      desde,
      request.until,
      conversionAction,
    );
  },
};

async function buscarInsights(
  accountId: string,
  accessToken: string,
  since: string,
  until: string,
  conversionAction: string | string[],
): Promise<ProviderResult> {
  const url = new URL(
    `https://graph.facebook.com/${serverEnv.metaApiVersion}/${accountId}/insights`,
  );
  url.searchParams.set("level", "campaign");
  url.searchParams.set("time_increment", "1");
  url.searchParams.set("fields", FIELDS);
  url.searchParams.set("time_range", JSON.stringify({ since, until }));
  url.searchParams.set("limit", "500");

  const rows: NormalizedMetricRow[] = [];
  let nextUrl: string | null = url.toString();
  let page = 0;

  try {
    // Paginação com teto: uma conta grande pode devolver dezenas de
    // páginas, e sem limite um `paging.next` em loop trava o cron.
    while (nextUrl && page < 25) {
      const response: Response = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
      });

      const payload = (await response.json()) as MetaResponse;

      if (!response.ok || payload.error) {
        const code = payload.error?.code ?? 0;
        return {
          ok: false,
          code: AUTH_ERROR_CODES.has(code)
            ? "auth_expired"
            : RATE_LIMIT_CODES.has(code)
              ? "rate_limited"
              : "platform_error",
          message:
            payload.error?.message ?? `Graph API respondeu ${response.status}.`,
        };
      }

      for (const row of payload.data ?? []) {
        rows.push(toNormalizedRow(row, conversionAction));
      }

      nextUrl = payload.paging?.next ?? null;
      page += 1;
    }

    return { ok: true, rows };
  } catch (error) {
    return {
      ok: false,
      code: "network_error",
      message:
        error instanceof Error
          ? error.message
          : "Falha de rede ao chamar a Meta.",
    };
  }
}

/**
 * Converte uma linha de insight da Meta para o formato do banco.
 *
 * Exportada para poder ser testada sem rede — é aqui que moram os erros
 * de unidade e de contagem dupla de conversão.
 */
/**
 * O número de UM tipo nesta linha, venha ele de `actions` ou `results`.
 *
 * É aqui que mora a extração de visita ao perfil — o pedido original
 * apontava para `actions.find(a => a.action_type === 'instagram_profile_views')`,
 * que não existe: medido em 6 contas e ~150 `action_type` distintos, nenhum
 * casa com perfil. O dado está em `results[].indicator`.
 */
export function valorDoTipo(
  row: { actions?: MetaAction[]; instagram_profile_visits?: string },
  tipo: string,
): number {
  if (!isMetricField(tipo)) {
    return toDecimal(
      row.actions?.find((a) => a.action_type === tipo)?.value ?? 0,
    );
  }

  /* Campo direto da linha, lido pelo nome. O cast é local e estreito:
     `CAMPOS_DE_METRICA` é a lista fechada do que pode chegar aqui, e
     cada um desses campos está declarado na interface da linha.

     Ausente quando a conta não tem Instagram vinculado — vira 0, nunca
     NaN. */
  const valor = (row as Record<string, unknown>)[metricFieldOf(tipo)];
  return toDecimal(typeof valor === "string" ? valor : 0);
}

/* O evento que a Meta chama de resultado numa campanha de mensagem.
   É o DO MEIO dos três que se contêm — ver a medição em
   `conversion-action.ts`: 129 `total_messaging_connection` ⊃ 122 deste
   ⊃ 117 `messaging_first_reply`. É também o que `POR_SEGMENTO` usa
   para captação, então a conta de uma conta de leads continua batendo
   com a linha da campanha. */
const CONVERSA_INICIADA = "onsite_conversion.messaging_conversation_started_7d";

/**
 * Os tipos que contam NESTA linha.
 *
 * Em campanha de CADASTRO que não otimiza conversa, a conversa iniciada
 * sai da conta: é quem preencheu o formulário e depois tocou no WhatsApp,
 * a mesma pessoa contada duas vezes. Medido na Raspadora, 15–21/10/2026:
 * 8 `lead_grouped` + 4 conversas = 12 no relatório, contra 8 leads no
 * Gerenciador. Campanha de leads POR WhatsApp (Istituto Burgo, Life Mind)
 * traz `results` = conversa iniciada e continua contando.
 *
 * O objetivo decide, não a meta de otimização: a Meta devolve "Unknown
 * Optimization Goal" em toda campanha OUTCOME_LEADS.
 */
function tiposDaLinha(
  tipos: string[],
  row: {
    objective?: string;
    optimization_goal?: string;
    results?: MetaResult[];
  },
): string[] {
  if (!tipos.includes(CONVERSA_INICIADA)) return tipos;

  const meta =
    row.optimization_goal && !/unknown/i.test(row.optimization_goal)
      ? row.optimization_goal
      : null;
  if (objetivoDoCriativo(meta, row.objective ?? null) !== "Cadastros")
    return tipos;

  /* "mixed" = conjuntos com metas diferentes na mesma campanha (parte
     WhatsApp, parte formulário). A Meta não diz qual, então a conversa
     CONTA: Life Mind, "06 | LEADS WHATSAPP", 24/10–22/11/2026 — 131
     conversas e 33 formulários, e o relatório mostrava só os 33. */
  const otimizaConversa = row.results?.some(
    (r) => r.indicator === "mixed" || r.indicator?.includes(CONVERSA_INICIADA),
  );
  return otimizaConversa ? tipos : tipos.filter((t) => t !== CONVERSA_INICIADA);
}

export function toNormalizedRow(
  row: MetaInsightRow,
  conversionActionTypes: string | string[],
): NormalizedMetricRow {
  /* Aceita string por compatibilidade: `conversion_action_type` no banco
     continua sendo uma coluna de texto, e chamador antigo não quebra. */
  const tipos = tiposDaLinha(
    Array.isArray(conversionActionTypes)
      ? conversionActionTypes
      : [conversionActionTypes],
    row,
  );

  /* SOMA sobre o conjunto, e o conjunto só contém eventos disjuntos —
     ver a análise em `conversion-action.ts`. Somar tipos que se contêm
     multiplicaria a mesma pessoa.

     Duas gavetas: `actions` para evento de pixel/mensageria, `results`
     para o que a campanha otimiza. Visita ao perfil só existe na
     segunda, e o INDICADOR entra na busca — `results` traz `reach` e
     `mixed` na mesma lista, e pegar o primeiro elemento somaria alcance
     como se fosse visita. */
  const conversions = tipos.reduce(
    (acc, tipo) => acc + valorDoTipo(row, tipo),
    0,
  );

  /* Receita pelos MESMOS tipos. Conversa de WhatsApp não carrega
     `value`, então na prática só o evento de compra contribui — mas
     percorrer o conjunto mantém as duas contas alinhadas quando uma
     conta de e-commerce ganhar um segundo evento com valor. */
  const revenueTotal = tipos.reduce(
    (acc, tipo) =>
      /* Campo de métrica não tem contrapartida em `action_values`:
         visita ao perfil não carrega valor monetário. */
      isMetricField(tipo)
        ? acc
        : acc +
          decimalToCents(
            row.action_values?.find((a) => a.action_type === tipo)?.value,
          ),
    0,
  );

  return {
    metricDate: row.date_start,
    campaignId: row.campaign_id ?? "_all",
    campaignName: row.campaign_name ?? null,
    objective: row.objective ?? null,
    /* "Unknown Optimization Goal" é o que a Meta devolve quando ela
       própria não sabe — texto, não código. Guardar essa string faria a
       classificação tentar casá-la com um padrão real; nulo diz a
       verdade, e a regra de origem sabe tratar nulo. */
    optimizationGoal:
      row.optimization_goal && !/unknown/i.test(row.optimization_goal)
        ? row.optimization_goal
        : null,
    spendCents: decimalToCents(row.spend),
    impressions: toInt(row.impressions),
    clicks: toInt(row.clicks),
    conversions,
    revenueCents: revenueTotal,
    /* CAMPO AUSENTE É NULO, não zero. A Meta omite
       `instagram_profile_visits` quando a conta não tem Instagram
       vinculado — e "a campanha teve zero visitas" é uma afirmação
       diferente de "esta conta não mede visitas". A tabela do PDF
       imprime "—" no segundo caso. */
    profileVisits:
      row.instagram_profile_visits === undefined
        ? null
        : toInt(row.instagram_profile_visits),
    // Mesma regra do nulo da visita: campo da linha, ausente = não mede.
    instagramFollows:
      row.instagram_profile_follow === undefined
        ? null
        : toInt(row.instagram_profile_follow),
    /* ⚠️ AUSENTE É ZERO AQUI, ao contrário da visita ao perfil logo
       acima, e a diferença não é descuido.

       `instagram_profile_visits` é CAMPO da linha: a Meta o omite
       quando a conta não tem Instagram vinculado, e aí "não mede" é
       diferente de "mediu zero". Já `actions` é uma LISTA de eventos
       que aconteceram — um tipo que não está nela é um evento que não
       ocorreu. Campanha de venda sem nenhuma conversa realmente teve
       zero conversas.

       O "não apurado" do histórico continua representado, mas no
       BANCO: a coluna nasce nula na migration 91, e linha gravada
       antes dela permanece nula até ser sincronizada de novo. */
    conversations: Math.round(valorDoTipo(row, CONVERSA_INICIADA)),
  };
}

/* =====================================================================
   Anúncios ativos
   ---------------------------------------------------------------------
   Endpoint diferente do de insights: `act_<id>/ads`, não `/insights`.
   Aqui a pergunta é "o que está no ar agora e com que cara", não "quanto
   gastou em cada dia".

   NÃO É CHAMADA DE RENDERIZAÇÃO. O resultado é gravado em
   `ad_creatives` pelo mesmo job que sincroniza as métricas, e a tela lê
   do banco. Buscar na Graph API a cada abertura da página repetiria o
   erro que a listagem de grupos do WhatsApp já nos custou: chamada
   lenta, limitada pela plataforma e no caminho crítico de quem só quer
   ver o painel.

   `thumbnail_url` vem SEMPRE, inclusive em vídeo — é o frame de capa.
   `image_url` só existe em criativo de imagem e é maior. Preferimos o
   segundo quando há, com o primeiro como base: uma miniatura de 64px
   esticada num card de 160 fica borrada.
   ===================================================================== */

const AD_FIELDS = [
  "name",
  "effective_status",
  /* ⚠️ `object_story_spec` ENTRA POR CAUSA DO TAMANHO DA IMAGEM.
     `thumbnail_url` é SEMPRE um recorte de 64×64 — medido em 27/09/2026,
     111 das 120 cópias guardadas tinham exatamente essa dimensão, com
     1 a 2 KB. Serve de ícone e não de miniatura de relatório: ampliada
     para os 46pt da tabela em tela de alta densidade, sai borrada.

     E não adianta pedir maior: `thumbnail_width`/`thumbnail_height` na
     consulta e `thumbnail_url.width(600).height(600)` no campo foram
     testados contra a API e os dois devolveram 64×64 assim mesmo.

     A capa em tamanho real está no `object_story_spec`: para vídeo, em
     `video_data.image_url` (medido: 720×1280, 87 KB); para link, em
     `link_data.picture`. `image_url` só existe em anúncio de imagem, e
     era por isso que o vídeo — a maior parte da carteira — caía sempre
     no recorte pequeno. */
  "creative{thumbnail_url,image_url,body,title,object_story_spec}",
].join(",");

/**
 * A maior imagem disponível para o criativo.
 *
 * A ordem não é arbitrária — sai da medição contra a API:
 *
 *   image_url                        anúncio de imagem, tamanho cheio
 *   object_story_spec.video_data     capa do vídeo (medido 720×1280)
 *   object_story_spec.link_data      imagem do link
 *   thumbnail_url                    recorte de 64×64, último recurso
 *
 * `thumbnail_url` fica por último e ainda assim fica: é o único campo
 * que a Meta preenche em todo criativo, e uma imagem pequena na tabela
 * é melhor que um quadrado cinza.
 */
function melhorImagem(creative: MetaAdNode["creative"]): string | null {
  return (
    creative?.image_url ??
    creative?.object_story_spec?.video_data?.image_url ??
    creative?.object_story_spec?.link_data?.picture ??
    creative?.thumbnail_url ??
    null
  );
}

export interface MetaActiveAd {
  externalAdId: string;
  name: string;
  /**
   * A MAIOR imagem que a Meta oferece para este anúncio.
   *
   * Ordem de preferência em `melhorImagem` — `thumbnail_url` é o último
   * recurso justamente porque é um recorte de 64×64.
   */
  imageUrl: string | null;
  /** Copy principal do anúncio. */
  body: string | null;
  headline: string | null;
}

interface MetaAdNode {
  id: string;
  name?: string;
  effective_status?: string;
  creative?: {
    thumbnail_url?: string;
    image_url?: string;
    body?: string;
    title?: string;
    object_story_spec?: {
      video_data?: { image_url?: string };
      link_data?: { picture?: string };
    };
  };
}

/**
 * Anúncios no ar de uma conta.
 *
 * O filtro de status vai na API e não em memória: uma conta antiga tem
 * centenas de anúncios pausados, e paginar todos para descartar 95%
 * gasta cota da Graph API sem necessidade.
 *
 * Devolve lista vazia — nunca lança — quando a conta não responde. A
 * galeria de criativos é complemento do painel; falhar aqui não pode
 * derrubar a sincronização de métricas, que é o dado que importa.
 */
export async function fetchActiveAds(
  accessToken: string,
  externalAccountId: string,
): Promise<MetaActiveAd[]> {
  const accountId = externalAccountId.startsWith("act_")
    ? externalAccountId
    : `act_${externalAccountId}`;

  const url = new URL(
    `https://graph.facebook.com/${serverEnv.metaApiVersion}/${accountId}/ads`,
  );
  url.searchParams.set("fields", AD_FIELDS);
  url.searchParams.set(
    "filtering",
    JSON.stringify([
      { field: "effective_status", operator: "IN", value: ["ACTIVE"] },
    ]),
  );
  url.searchParams.set("limit", "100");

  try {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });

    if (!response.ok) return [];

    const payload = (await response.json()) as { data?: MetaAdNode[] };

    return (payload.data ?? [])
      .filter((ad) => ad.id)
      .map((ad) => ({
        externalAdId: ad.id,
        name: ad.name?.trim() || "(sem nome)",
        imageUrl: melhorImagem(ad.creative),
        body: ad.creative?.body?.trim() || null,
        headline: ad.creative?.title?.trim() || null,
      }));
  } catch {
    return [];
  }
}

/* =====================================================================
   Insights por ANÚNCIO
   ---------------------------------------------------------------------
   Mesmo endpoint de sempre, `level=ad` em vez de `level=campaign`, e sem
   `time_increment` — aqui a pergunta é "quanto este criativo consumiu no
   período", não a série diária.

   É a chamada que faltava para a galeria. Ela já desenhava Investido,
   Resultados e CPA, e os três vinham zerados porque nada os alimentava.

   RATEAR O GASTO DA CAMPANHA ENTRE OS ANÚNCIOS SERIA MENTIRA — foi por
   isso que os campos ficaram vazios em vez de preenchidos por divisão. A
   Meta distribui verba de forma desigual dentro do conjunto, e um número
   plausível-e-errado num card de criativo levaria alguém a pausar o
   anúncio certo.
   ===================================================================== */

export interface AdInsight {
  spendCents: number;
  conversions: number;
  impressions: number;
  clicks: number;
  /**
   * O que a campanha COMPRA, direto da Meta.
   *
   * `objective` é o guarda-chuva (OUTCOME_SALES, LINK_CLICKS) e
   * `optimization_goal` é o que o leilão de fato otimiza
   * (OFFSITE_CONVERSIONS, PROFILE_VISIT). O segundo é o discriminador
   * bom: `LINK_CLICKS` sozinho aparece tanto em campanha de perfil
   * quanto em campanha de site.
   *
   * Medido em 19/08/2026, 40 contas e 3.437 anúncios — os pares mais
   * comuns: OUTCOME_SALES/OFFSITE_CONVERSIONS (1.019),
   * OUTCOME_ENGAGEMENT/REPLIES (454), LINK_CLICKS/PROFILE_VISIT (290) e
   * LINK_CLICKS/VISIT_INSTAGRAM_PROFILE (148).
   */
  objective: string | null;
  optimizationGoal: string | null;
  /** Campo próprio do Insights — ver `conversion-action.ts`. */
  profileVisits: number;
  /** `action_values` dos MESMOS tipos que contam como conversão. */
  revenueCents: number;
}

interface MetaAdInsightRow {
  ad_id?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: MetaAction[];
  action_values?: MetaAction[];
  objective?: string;
  optimization_goal?: string;
  instagram_profile_visits?: string;
  results?: MetaResult[];
}

/**
 * Gasto e conversão de cada anúncio no período, indexado por `ad_id`.
 *
 * Devolve mapa vazio — nunca lança — quando a conta não responde. A
 * galeria é complemento; falhar aqui não pode derrubar a sincronização
 * de métricas, que é o dado que importa.
 */
export async function fetchAdInsights(
  accessToken: string,
  externalAccountId: string,
  since: string,
  until: string,
  conversionActionTypes: string[],
  /**
   * Teto de espera. O padrão de 25s serve à sincronização, que roda sem
   * ninguém olhando. No caminho do RELATÓRIO ele é maior que o orçamento
   * inteiro da rodada do cron (37s para todos os clientes do dia) — uma
   * conta lenta comeria a vez das outras, e cliente adiado não tem
   * repescagem. Quem chama de lá passa um valor curto.
   */
  timeoutMs = 25_000,
): Promise<Map<string, AdInsight>> {
  const accountId = externalAccountId.startsWith("act_")
    ? externalAccountId
    : `act_${externalAccountId}`;

  const url = new URL(
    `https://graph.facebook.com/${serverEnv.metaApiVersion}/${accountId}/insights`,
  );
  url.searchParams.set("level", "ad");
  url.searchParams.set(
    "fields",
    /* Campos de métrica junto: visita ao perfil não existe em `actions`.
       `objective`/`optimization_goal` entram para o card do criativo
       poder mudar de vitrine — campanha de venda mostra ticket médio e
       ROAS, campanha de perfil mostra visita e custo por visita. */
    `ad_id,spend,impressions,clicks,actions,action_values,results,` +
      `objective,optimization_goal,${CAMPOS_DE_METRICA.join(",")}`,
  );
  url.searchParams.set("time_range", JSON.stringify({ since, until }));
  url.searchParams.set("limit", "500");

  const mapa = new Map<string, AdInsight>();
  /* Um prazo só para TODAS as páginas: no relatório há alguém esperando. */
  const prazo = AbortSignal.timeout(timeoutMs);
  let proxima: string | null = url.toString();

  try {
    /* ⚠️ PAGINAR É OBRIGATÓRIO. Com `instagram_profile_visits` nos campos,
       o Meta devolve uma linha para CADA anúncio da conta, até os que não
       veicularam. Aluzza, 30/11/2026: 340 linhas, as 300 primeiras com
       gasto zero e os 7 anúncios do mês só na 2ª página — ler uma página
       zerava "Anúncios em destaque" e o gasto em `ad_creatives`. */
    for (let pagina = 0; proxima && pagina < 20; pagina++) {
      const response: Response = await fetch(proxima, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        signal: prazo,
      });

      /* Falha no meio = não apurou. Um mapa parcial, cheio das linhas
         zeradas da 1ª página, passaria por "tudo zero no período". */
      if (!response.ok) return new Map();

      const payload = (await response.json()) as {
        data?: MetaAdInsightRow[];
        paging?: { next?: string };
      };

      for (const row of payload.data ?? []) {
        if (!row.ad_id) continue;

        /* Mesma soma sobre o CONJUNTO de action_types usada nas métricas
           diárias. Se o card do criativo contasse um evento e o painel
           outro, os dois discordariam sobre a mesma conta. */
        const tiposDoAnuncio = tiposDaLinha(conversionActionTypes, row);
        const conversions = tiposDoAnuncio.reduce(
          (acc, tipo) => acc + valorDoTipo(row, tipo),
          0,
        );

        /* Receita pelos MESMOS tipos, exatamente como `toNormalizedRow`.
           Campo de métrica (visita ao perfil) não tem contrapartida em
           `action_values` e é pulado — somar ali daria NaN silencioso. */
        const revenueCents = conversionActionTypes.reduce(
          (acc, tipo) =>
            isMetricField(tipo)
              ? acc
              : acc +
                decimalToCents(
                  row.action_values?.find((a) => a.action_type === tipo)?.value,
                ),
          0,
        );

        mapa.set(row.ad_id, {
          spendCents: decimalToCents(row.spend),
          conversions,
          impressions: toInt(row.impressions),
          clicks: toInt(row.clicks),
          objective: row.objective ?? null,
          optimizationGoal: row.optimization_goal ?? null,
          profileVisits: toInt(row.instagram_profile_visits),
          revenueCents,
        });
      }

      proxima = payload.paging?.next ?? null;
    }
  } catch {
    // Silencioso de propósito — ver a nota no cabeçalho. Parcial = não apurou.
    return new Map();
  }

  return mapa;
}

/* =====================================================================
   Totais da CONTA na janela do relatório
   ---------------------------------------------------------------------
   ⚠️ EXISTE POR CAUSA DO ALCANCE, e o motivo é aritmético, não de
   arquitetura: alcance NÃO SE SOMA. Uma pessoa atingida na segunda e na
   quarta é UMA pessoa alcançada na semana, e duas se somarmos os dias.
   Numa semana de sete dias o erro chega a multiplicar o número por
   vários — e ele sairia impresso como "Alcance Total" no documento do
   cliente.

   Esta base já pagou por um alcance inventado: até a migration dos
   segmentos, o código devolvia `impressões × 0,62` e imprimia aquilo
   como alcance. O conserto foi tirar o número do relatório. Trazê-lo de
   volta só vale medindo de verdade, e medir de verdade significa pedir
   a JANELA INTEIRA de uma vez, deixando a desduplicação com quem tem o
   dado: a Meta.

   Por isso aqui NÃO há `time_increment`. A resposta é uma linha só, com
   o alcance e a frequência reais do período.

   Frequência vem pronta da API em vez de ser calculada como
   impressões ÷ alcance: dá no mesmo quando os dois vêm da mesma
   resposta, e evita divisão por zero em conta que não veiculou.
   ===================================================================== */

export interface TotaisDaConta {
  /** Pessoas distintas alcançadas na janela. Desduplicado pela Meta. */
  reach: number;
  /** Média de vezes que cada pessoa viu. */
  frequency: number;
  impressions: number;
  /** TODOS os cliques, inclusive em curtir, comentar e expandir. */
  clicks: number;
  /** Só os cliques que levaram ao destino. Sempre ≤ `clicks`. */
  linkClicks: number;
  /** Curtidas, comentários, salvamentos, cliques na página. */
  pageEngagement: number;
  spendCents: number;
}

/**
 * Os totais da conta na janela exata, direto da Graph API.
 *
 * `null` em qualquer tropeço — e nunca zero. Repetir o `?? 0` do
 * sincronizador aqui faria uma falha de rede virar "Alcance 0" impresso
 * com confiança, que é o defeito que `creative-insights.ts` documenta em
 * detalhe.
 *
 * TIMEOUT CURTO pelo mesmo motivo de lá: há alguém esperando a página, e
 * no cron o orçamento é de toda a fila do dia.
 */
export async function fetchAccountTotals(
  accessToken: string,
  externalAccountId: string,
  since: string,
  until: string,
  timeoutMs = 7_000,
): Promise<TotaisDaConta | null> {
  const accountId = externalAccountId.startsWith("act_")
    ? externalAccountId
    : `act_${externalAccountId}`;

  const url = new URL(
    `https://graph.facebook.com/${serverEnv.metaApiVersion}/${accountId}/insights`,
  );
  url.searchParams.set("level", "account");
  url.searchParams.set(
    "fields",
    "reach,frequency,impressions,clicks,inline_link_clicks,spend,actions",
  );
  url.searchParams.set("time_range", JSON.stringify({ since, until }));

  try {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) return null;

    const payload = (await response.json()) as {
      data?: {
        reach?: string;
        frequency?: string;
        impressions?: string;
        clicks?: string;
        inline_link_clicks?: string;
        spend?: string;
        actions?: { action_type: string; value: string }[];
      }[];
    };

    /* Lista vazia = a conta não veiculou nada na janela. Aqui, ao
       contrário do mapa de criativos, isso é uma resposta legítima e
       não um sinal de falha: a API devolve zero linhas para período sem
       veiculação. Mas devolver zeros seria afirmar mais do que se sabe
       quando a causa foi outra, então segue `null` — quem chama já sabe
       lidar, e o relatório simplesmente não mostra esses cartões. */
    const linha = payload.data?.[0];
    if (!linha) return null;

    return {
      reach: toInt(linha.reach),
      frequency: toDecimal(linha.frequency),
      impressions: toInt(linha.impressions),
      clicks: toInt(linha.clicks),
      linkClicks: toInt(linha.inline_link_clicks),
      /* `page_engagement` agrega curtida, comentário, salvamento e
         clique na página — é o mesmo número que o Gerenciador rotula
         como "Engajamento da publicação". */
      pageEngagement: toInt(
        linha.actions?.find((a) => a.action_type === "page_engagement")?.value,
      ),
      spendCents: decimalToCents(linha.spend),
    };
  } catch {
    return null;
  }
}
