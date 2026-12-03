import "server-only";

import { unstable_cache } from "next/cache";

import {
  evolutionFetch,
  evolutionMediaBody,
  evolutionRequest,
  isGroupJid,
  normalizePhone,
  sendTextMessage,
} from "./index";
import { serverEnv } from "@/lib/env";

/* =====================================================================
   WhatsApp pessoal — uma instância por usuário
   ---------------------------------------------------------------------
   Uma instância da Evolution é UMA conexão com UM celular. Não dá para
   vários usuários compartilharem: quem parear por último derruba o
   anterior. Então cada pessoa tem a sua.

   O NOME DA INSTÂNCIA É DERIVADO DO ID DO USUÁRIO, não guardado numa
   tabela. Isso não é economia de código — é a garantia de autorização:
   o servidor calcula o nome a partir da sessão, então não existe
   parâmetro de entrada capaz de apontar para a instância de outra
   pessoa. Sem tabela, não há policy para escrever errado.

   A chave global da Evolution NUNCA chega ao browser. Toda chamada passa
   por uma rota nossa, que primeiro resolve quem está logado.
   ===================================================================== */

/** Prefixo que distingue instância pessoal da instância da agência. */
const PREFIXO = "user-";

/** Instância pessoal de um usuário. Determinístico e derivado da sessão. */
export function instanceNameFor(userId: string): string {
  return `${PREFIXO}${userId}`;
}


export type ConnectionState =
  | "open"        // pareado e pronto
  | "connecting"  // aguardando leitura do QR
  | "close"       // existe, mas desconectado
  | "absent";     // instância ainda não criada

export interface SessionStatus {
  state: ConnectionState;
  /** Número pareado, quando conectado. */
  phone?: string;
  profileName?: string;
}

interface InstanceNode {
  name?: string;
  instanceName?: string;
  connectionStatus?: string;
  ownerJid?: string;
  profileName?: string;
  instance?: InstanceNode;
}

/** A resposta muda de formato entre versões: às vezes o objeto vem
    envelopado em `instance`, às vezes cru. */
function achar(lista: unknown, nome: string): InstanceNode | null {
  const itens = Array.isArray(lista) ? lista : [lista];

  for (const bruto of itens) {
    const item = (bruto ?? {}) as InstanceNode;
    const node = item.instance ?? item;
    if ((node.name ?? node.instanceName) === nome) return node;
  }

  return null;
}

export async function getSessionStatus(userId: string): Promise<SessionStatus> {
  return statusDaInstancia(instanceNameFor(userId));
}

/**
 * O estado AO VIVO, de `instance/connectionState`.
 *
 * Aceita os dois formatos que a Evolution já devolveu: envelopado em
 * `instance` (v2) ou cru. Qualquer outra coisa vira "" — que o chamador
 * lê como desconectado, nunca como conectado.
 */
function estadoAoVivo(dado: unknown): string {
  const d = (dado ?? {}) as { state?: string; instance?: { state?: string } };
  return (d.instance?.state ?? d.state ?? "").toLowerCase();
}

/**
 * Estado de UMA instância, pelo nome.
 *
 * O núcleo que as duas famílias compartilham — pessoal e atendimento.
 * Separado para quem envia não recopiar o tratamento de formato da
 * Evolution, que muda de versão para versão (ver `achar`).
 *
 * ⚠️ O ESTADO SAI DE `connectionState`, NÃO DE `fetchInstances`.
 * -------------------------------------------------------------------
 * A Evolution guarda dois estados por instância, e eles podem
 * discordar por dias. `fetchInstances.connectionStatus` é o REGISTRO
 * SALVO no banco dela, atualizado nos eventos de conexão;
 * `connectionState` é o socket do Baileys agora. Quando o WhatsApp
 * invalida o aparelho vinculado, o socket cai e fica tentando
 * reconectar, e o registro salvo às vezes nunca fica sabendo.
 *
 * Medido em 18/09/2026, no número do Bernardo: `fetchInstances` dizia
 * `open`, parado desde 07/09, e `connectionState` dizia `connecting`
 * — estável em quatro leituras ao longo de 30 segundos. Esta função
 * lia o primeiro. A checagem antes do envio aprovava, a mensagem saía
 * para uma conexão que não existia e voltava `Connection Closed`:
 * quatro relatórios falharam assim em uma semana. E Configurações
 * mostrava "Conectado" com um botão Desconectar que também falhava com
 * `Connection Closed`, sem QR nenhum para ler — não havia saída pela
 * tela.
 *
 * `fetchInstances` continua sendo consultado, mas só para o que ele
 * sabe de verdade: se a instância EXISTE, e o número e o nome do
 * perfil, que persistem mesmo desconectados.
 *
 * FALHA PARA O LADO DESCONECTADO. Se `connectionState` não responder,
 * o estado é `close`: nunca se afirma `open` sem o socket confirmar.
 * Recusar um envio que talvez funcionasse custa um clique em Conectar;
 * aprovar um que não funciona custa um relatório que não chega e uma
 * mensagem de erro culpando o lugar errado.
 */
export async function statusDaInstancia(nome: string): Promise<SessionStatus> {
  const [lista, vivo] = await Promise.all([
    evolutionFetch("GET", "instance/fetchInstances"),
    evolutionFetch(
      "GET",
      `instance/connectionState/${encodeURIComponent(nome)}`,
    ),
  ]);
  if (!lista.success) return { state: "absent" };

  const node = achar(lista.data, nome);
  if (!node) return { state: "absent" };

  const bruto = vivo.success ? estadoAoVivo(vivo.data) : "";

  return {
    state:
      bruto === "open" ? "open" : bruto === "connecting" ? "connecting" : "close",
    // ownerJid vem como `5548999110022@s.whatsapp.net`.
    phone: node.ownerJid?.split("@")[0],
    profileName: node.profileName,
  };
}

/**
 * Quem da equipe JÁ pareou o WhatsApp e está com ele caído agora.
 *
 * Para o Painel do admin. Quem nunca pareou (`absent`) fica de fora:
 * não é queda, é gente que não envia. Um `fetchInstances` para todos e
 * `connectionState` só de quem existe — mesma régua de `statusDaInstancia`.
 * Timeout curto: a tela não espera a Evolution travada.
 */
export async function whatsappsCaidos<P extends { id: string }>(perfis: P[]): Promise<P[]> {
  const lista = await evolutionFetch("GET", "instance/fetchInstances", undefined, 8_000);
  if (!lista.success) return [];

  const existentes = perfis.filter((p) => achar(lista.data, instanceNameFor(p.id)));
  const estados = await Promise.all(
    existentes.map((p) =>
      evolutionFetch(
        "GET",
        `instance/connectionState/${encodeURIComponent(instanceNameFor(p.id))}`,
        undefined,
        8_000,
      ),
    ),
  );

  return existentes.filter((_, i) => !estados[i].success || estadoAoVivo(estados[i].data) !== "open");
}

export interface PairingResult {
  success: boolean;
  /** PNG em data URI, pronto para <img src>. */
  qrDataUri?: string;
  /** Alternativa a escanear: código digitado no celular. */
  pairingCode?: string;
  state?: ConnectionState;
  error?: string;
}

/**
 * Cria a instância se não existir e devolve o QR.
 *
 * Idempotente de propósito: a tela chama isto tanto no primeiro
 * pareamento quanto ao pedir QR novo depois que o anterior expirou
 * (~40s), e as duas situações são indistinguíveis para quem clicou.
 */
export async function startPairing(userId: string): Promise<PairingResult> {
  return parearInstancia(instanceNameFor(userId));
}

/**
 * Aponta o webhook da instância para a nossa porta de entrada.
 *
 * SÓ PARA INSTÂNCIA DE CLIENTE. A pessoal (`user-…`) existe para
 * enviar; o que chega nela é conversa particular de alguém da equipe, e
 * escutá-la seria gravar a caixa de entrada de um funcionário.
 *
 * Chamado a CADA pareamento, não só na criação. É idempotente do lado
 * da Evolution (`webhook/set` sobrescreve) e conserta sozinho o caso em
 * que a instância nasceu antes desta função existir — que é o caso de
 * toda instância pareada até 23/08/2026.
 *
 * Falha aqui não impede o pareamento: devolve `false` e quem chama
 * decide. Um número conectado sem webhook ainda envia; o que ele não
 * faz é receber, e isso a tela precisa poder dizer.
 */
export async function configurarWebhook(nome: string): Promise<boolean> {
  if (!nome.startsWith("cliente-")) return false;

  const segredo = serverEnv.evolutionWebhookSecret;
  const base = serverEnv.appUrl.replace(/\/$/, "");

  /* Sem segredo, NÃO configura. Um webhook apontado para uma rota que
     recusa tudo encheria o log da Evolution de 503 e daria a impressão
     de que a integração está de pé. */
  if (!segredo || !base.startsWith("https://")) return false;

  const resposta = await evolutionFetch(
    "POST",
    `webhook/set/${encodeURIComponent(nome)}`,
    {
      webhook: {
        enabled: true,
        url: `${base}/api/webhooks/evolution`,
        /* O segredo viaja em cabeçalho, não na URL: endereço aparece em
           log de proxy e em histórico; cabeçalho, não. */
        headers: { authorization: `Bearer ${segredo}` },
        byEvents: false,
        /* Mídia já em base64 no corpo do evento. Sem isto, cada foto
           exigiria uma segunda chamada à Evolution — e ela responde do
           mesmo contêiner que está processando a fila. */
        base64: true,
        events: ["MESSAGES_UPSERT"],
      },
    },
  );

  return resposta.success;
}

/** Cria (se preciso) e devolve o QR de UMA instância, pelo nome. */
export async function parearInstancia(nome: string): Promise<PairingResult> {
  const atual = await statusDaInstancia(nome);

  /* O webhook é (re)apontado antes de qualquer coisa, inclusive quando
     a instância já está conectada: é assim que um número pareado antes
     desta função existir passa a receber. */
  if (atual.state !== "absent") await configurarWebhook(nome);

  if (atual.state === "open") return { success: true, state: "open" };

  if (atual.state === "absent") {
    // `instance/create` é a exceção: o nome vai NO CORPO e a URL não
    // leva sufixo. Usar o helper que anexa a instância gera
    // /instance/create/<nome>, que a Evolution responde com 404.
    const criada = await evolutionFetch("POST", "instance/create", {
      instanceName: nome,
      qrcode: true,
      integration: "WHATSAPP-BAILEYS",
    });

    if (!criada.success) return { success: false, error: criada.error };

    // Instância recém-criada ainda não tem webhook nenhum.
    await configurarWebhook(nome);

    const qr = extrairQr(criada.data);
    if (qr) return { success: true, ...qr, state: "connecting" };
  }

  /* PRESA EM "connecting": REINICIA ANTES DE PEDIR QR.
     -----------------------------------------------------------------
     `connecting` tem duas leituras. Uma é legítima: um QR está na tela
     esperando a leitura. A outra é o socket tentando voltar com
     credenciais que o WhatsApp já invalidou — e ele tenta para sempre.
     Foi o estado do número do Bernardo por onze dias, a partir de
     07/09/2026: `logout` respondia 500 `Connection Closed`, porque não
     há conexão para deslogar.

     `instance/restart` resolve os dois casos. Credencial válida, ele
     reconecta; inválida, a Evolution descarta e abre pareamento novo —
     foi o que liberou o Bernardo em 18/09. No caso legítimo, o QR que
     estava na tela é trocado por outro, que é exatamente o que "Gerar
     novo QR" pediu.

     Só acontece porque alguém clicou em Conectar: nenhum caminho
     automático reinicia a instância de ninguém. */
  if (atual.state === "connecting") {
    const reiniciada = await evolutionFetch(
      "POST",
      `instance/restart/${encodeURIComponent(nome)}`,
    );
    const qrDoReinicio = reiniciada.success
      ? extrairQr(reiniciada.data)
      : null;
    if (qrDoReinicio) {
      return { success: true, ...qrDoReinicio, state: "connecting" };
    }
  }

  const resposta = await evolutionFetch(
    "GET",
    `instance/connect/${encodeURIComponent(nome)}`,
  );

  if (!resposta.success) return { success: false, error: resposta.error };

  const qr = extrairQr(resposta.data);
  if (qr) return { success: true, ...qr, state: "connecting" };

  /* SEM QR NÃO QUER DIZER CONECTADO. Antes daqui a função respondia
     `open` direto, supondo a corrida em que a pessoa leu o QR entre a
     checagem e esta chamada. A suposição valia para o caso feliz e
     mentia no travado: a tela mostrava "Conectado" para um número que
     não enviava nada. Pergunta ao socket. */
  const depois = await statusDaInstancia(nome);
  return depois.state === "open"
    ? { success: true, state: "open" }
    : {
        success: false,
        error:
          "O servidor do WhatsApp não devolveu o QR. Espere alguns segundos e clique em Conectar de novo.",
      };
}

function extrairQr(
  dado: unknown,
): { qrDataUri: string; pairingCode?: string } | null {
  const d = (dado ?? {}) as {
    base64?: string;
    pairingCode?: string;
    qrcode?: { base64?: string; pairingCode?: string };
  };

  const base64 = d.base64 ?? d.qrcode?.base64;
  if (!base64) return null;

  return {
    qrDataUri: base64.startsWith("data:")
      ? base64
      : `data:image/png;base64,${base64}`,
    pairingCode: d.pairingCode ?? d.qrcode?.pairingCode,
  };
}

export interface WhatsAppGroup {
  id: string;
  name: string;
}

export type GroupsResult =
  | { ok: true; groups: WhatsAppGroup[]; cached: boolean }
  | { ok: false; error: string };

/* =====================================================================
   Cache da listagem de grupos
   ---------------------------------------------------------------------
   `fetchAllGroups` pede metadados grupo a grupo à Meta, que responde
   `rate-overlimit` quando insiste — medido: 107s numa chamada bem
   sucedida e vários estouros de 90s. É a chamada mais cara do sistema, e
   abrir o formulário duas vezes não pode custar duas varreduras.

   DOIS NÍVEIS, porque resolvem problemas diferentes:

   1. DATA CACHE do Next (`unstable_cache`), 10 minutos. É o que faltava:
      o cache anterior era um Map de módulo, que vive dentro de UMA
      instância da função. Num painel de quatro pessoas a instância
      quase sempre está fria, então na prática o cache raramente
      acertava — cada abertura do formulário pagava a varredura inteira.
      O Data Cache é compartilhado entre instâncias e sobrevive a
      deploy.

   2. ÚLTIMA LISTA BOA em memória, sem prazo. Serve para um caso que o
      Data Cache não cobre: quando a Evolution falha, a entrada expirada
      dele não é acessível. Nome de grupo muda raramente e id não muda
      nunca, então uma lista velha vale muito mais que uma tela de erro.

   Falha NÃO é cacheada. A função lança em vez de devolver `ok:false`
   justamente por isso: o Next não grava promessa rejeitada, e o "Tentar
   de novo" volta a consultar de verdade em vez de reler o erro por dez
   minutos.
   ===================================================================== */

const GRUPOS_TTL_S = 600;

/** Última lista boa conhecida, por instância. Sem prazo de validade. */
const ultimaListaBoa = new Map<string, WhatsAppGroup[]>();

/** Tag do Data Cache, para invalidar sob demanda. */
const tagDeGrupos = (nome: string) => `whatsapp-groups:${nome}`;

/** Erro com mensagem já pronta para a tela. */
class GruposIndisponiveis extends Error {}

/**
 * A varredura em si, memoizada no Data Cache.
 *
 * `userId` entra como argumento e não é lido de `cookies()` — API de
 * requisição dentro de escopo cacheado não é suportada.
 */
function buscarGrupos(userId: string, nome: string) {
  return unstable_cache(
    async (): Promise<WhatsAppGroup[]> => {
      const status = await getSessionStatus(userId);
      if (status.state !== "open") {
        throw new GruposIndisponiveis(
          "Conecte seu WhatsApp em Configurações para listar os grupos.",
        );
      }

      /* 45s, não 20s. O tempo desta chamada é ERRÁTICO, não alto:
         medimos 8,8s para 281 grupos, e 110s para 231 numa hora em que
         a Meta estava limitando. Com o corte em 20s, boa parte das
         chamadas que iam terminar bem virava "não foi possível listar"
         — e o usuário ficava sem lista e sem como descobrir o JID, que
         não aparece em canto nenhum do WhatsApp.

         45s cabe no teto de 60s da função (`maxDuration` da rota) com
         folga para a sessão e a serialização. Não resolve os 110s; para
         esses existe a tabela `whatsapp_groups`. */
      const resposta = await evolutionFetch(
        "GET",
        `group/fetchAllGroups/${encodeURIComponent(nome)}?getParticipants=false`,
        undefined,
        45_000,
      );

      if (!resposta.success) {
        throw new GruposIndisponiveis(
          /timeout|tempo/i.test(resposta.error ?? "")
            ? "O WhatsApp está limitando a listagem de grupos agora. Tente de novo em alguns minutos ou cole o ID manualmente."
            : (resposta.error ?? "Não foi possível listar os grupos."),
        );
      }

      const bruto = resposta.data;
      const lista = Array.isArray(bruto)
        ? bruto
        : ((bruto as { groups?: unknown[] })?.groups ?? []);

      return (lista as Record<string, unknown>[])
        .map((g) => ({
          id: String(g.id ?? ""),
          name: String(g.subject ?? g.name ?? "").trim() || "(sem nome)",
        }))
        .filter((g) => g.id.endsWith("@g.us"))
        .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    },
    ["whatsapp-groups", nome],
    { revalidate: GRUPOS_TTL_S, tags: [tagDeGrupos(nome)] },
  )();
}

/**
 * Grupos de que o CELULAR DO USUÁRIO participa.
 *
 * Tem que ser a instância dele, não a da agência: só dá para postar em
 * grupo do qual se é membro, então listar os grupos de outra conta
 * ofereceria destinos que o envio recusaria depois.
 */
export async function fetchAllGroups(userId: string): Promise<GroupsResult> {
  const nome = instanceNameFor(userId);

  try {
    const grupos = await buscarGrupos(userId, nome);
    ultimaListaBoa.set(nome, grupos);
    return { ok: true, groups: grupos, cached: false };
  } catch (erro) {
    const anterior = ultimaListaBoa.get(nome);
    if (anterior) return { ok: true, groups: anterior, cached: true };

    return {
      ok: false,
      error:
        erro instanceof GruposIndisponiveis
          ? erro.message
          : "Não foi possível listar os grupos.",
    };
  }
}

/* NÃO EXISTE INVALIDAÇÃO SOB DEMANDA, e é decisão, não esquecimento.
   O botão "Tentar de novo" do formulário só aparece depois de um ERRO,
   e erro nunca chega ao cache — então ele já refaz a consulta de
   verdade sem precisar invalidar nada.

   Sobraria o caso "acabei de criar um grupo e quero vê-lo agora", que
   não paga o próprio custo: medimos `revalidateTag(tag, {expire:0})`
   provocando DUAS recomputações e não uma (a entrada gravada logo após
   a invalidação ainda é lida como obsoleta), e aqui cada recomputação é
   uma varredura de até 107s numa API que já está limitando. O grupo
   novo aparece quando os 10 minutos vencem, e até lá o campo aceita o
   JID colado à mão — que é o caminho confiável de qualquer forma.

   `updateTag`, que expira de imediato sem esse efeito, só pode ser
   chamado de Server Action; esta é uma Route Handler. */

/** Desconecta o celular sem apagar a instância. */
export async function logoutSession(
  userId: string,
): Promise<{ success: boolean; error?: string }> {
  return desconectarInstancia(instanceNameFor(userId));
}

/** Desconecta o celular de UMA instância, pelo nome, sem apagá-la. */
export async function desconectarInstancia(
  nome: string,
): Promise<{ success: boolean; error?: string }> {
  const resposta = await evolutionFetch(
    "DELETE",
    `instance/logout/${encodeURIComponent(nome)}`,
  );

  return resposta.success
    ? { success: true }
    : { success: false, error: resposta.error };
}

/**
 * Envia texto PELO NÚMERO DO PRÓPRIO USUÁRIO.
 *
 * Diferente de `sendTextMessage`, que usa a instância da agência: aqui o
 * remetente é o celular de quem está logado, e a mensagem aparece na
 * conversa dele como se tivesse sido digitada no aparelho.
 */
export async function sendFromUser(
  userId: string,
  to: string,
  text: string,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const status = await getSessionStatus(userId);

  if (status.state !== "open") {
    return {
      success: false,
      error:
        status.state === "absent"
          ? "Seu WhatsApp não está conectado. Leia o QR em Configurações."
          : "Sua conexão caiu. Releia o QR em Configurações.",
    };
  }

  const resultado = await evolutionRequest(
    "message/sendText",
    { number: normalizePhone(to), text, delay: 1200 },
    instanceNameFor(userId),
  );

  return {
    success: resultado.success,
    messageId: resultado.messageId,
    error: resultado.error,
  };
}

/**
 * Manda o PDF do relatório PELO CELULAR DO USUÁRIO.
 *
 * ⚠️ O celular precisa PARTICIPAR do grupo de destino. Diferente do
 * envio pela instância da agência, aqui o remetente é a pessoa — e o
 * WhatsApp não deixa ninguém postar num grupo do qual não faz parte.
 * A Evolution devolve isso como erro genérico, então checamos o estado
 * antes e traduzimos a falha depois.
 */
export async function sendReportFromUser(
  userId: string,
  to: string,
  pdfUrl: string,
  caption: string,
  clientName: string,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const status = await getSessionStatus(userId);

  if (status.state !== "open") {
    return {
      success: false,
      error:
        status.state === "absent"
          ? "Seu WhatsApp não está conectado. Leia o QR em Configurações."
          : "Sua conexão caiu. Releia o QR em Configurações.",
    };
  }

  if (!/^https?:\/\//i.test(pdfUrl)) {
    return {
      success: false,
      error:
        "A URL do PDF precisa ser absoluta: quem baixa o arquivo é o servidor da Evolution, não o navegador.",
    };
  }

  const resultado = await evolutionRequest(
    "message/sendMedia",
    evolutionMediaBody(serverEnv.evolutionApiVersion, {
      number: normalizePhone(to),
      media: pdfUrl,
      fileName: `Relatorio_${nomeDeArquivo(clientName)}.pdf`,
      caption: caption.slice(0, 1024),
      delayMs: 2000,
    }),
    instanceNameFor(userId),
  );

  if (!resultado.success) {
    const dica =
      isGroupJid(to) && /not.*found|exists|invalid/i.test(resultado.error ?? "")
        ? " Verifique se o SEU número participa deste grupo."
        : "";

    return { success: false, error: `${resultado.error}${dica}` };
  }

  return { success: true, messageId: resultado.messageId };
}

/** Nome de arquivo seguro: sem acento, espaço ou barra. */
function nomeDeArquivo(valor: string): string {
  return (
    valor
      .normalize("NFD")
      // Escape unicode, não o caractere literal: a faixa de diacríticos
      // combinantes é invisível no editor e some em copy-paste.
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .replace(/(^_|_$)/g, "") || "Cliente"
  );
}

/**
 * Manda TEXTO pelo celular do usuário.
 *
 * O par de `sendReportFromUser`, sem o anexo. Existe para o aviso de
 * recarga, que vai ao grupo do cliente e precisa chegar assinado por uma
 * pessoa que está ali dentro — não por um número da agência que o
 * cliente não reconhece.
 *
 * ⚠️ O celular precisa PARTICIPAR do grupo. O WhatsApp não deixa postar
 * em grupo do qual não se faz parte, e a Evolution devolve isso como
 * erro genérico — por isso o estado da sessão é checado antes, e a
 * mensagem de falha é traduzida.
 */
export async function sendTextFromUser(
  userId: string,
  to: string,
  texto: string,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const status = await getSessionStatus(userId);

  if (status.state !== "open") {
    return {
      success: false,
      error:
        status.state === "absent"
          ? "Seu WhatsApp não está conectado. Leia o QR em Configurações."
          : "Sua conexão caiu. Releia o QR em Configurações.",
    };
  }

  const resultado = await sendTextMessage(to, texto, instanceNameFor(userId));

  if (!resultado.success) {
    return {
      success: false,
      error:
        resultado.error ??
        "Não deu para enviar. Confirme que seu número participa do grupo.",
    };
  }

  return { success: true, messageId: resultado.messageId };
}
