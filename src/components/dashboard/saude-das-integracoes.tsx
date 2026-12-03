import Link from "next/link";
import { PlugZap } from "lucide-react";

import { Button } from "@/components/ui/button";
import { getIntegracoesComProblema, getTeam, type IntegracaoComProblema } from "@/lib/data";
import { formatDate } from "@/lib/format";
import { PLATFORM_LABELS } from "@/lib/metrics/kpi";
import { whatsappsCaidos } from "@/lib/whatsapp/session";

/* =====================================================================
   Saúde das integrações — o que parou de trazer número
   ---------------------------------------------------------------------
   03/12/2026: token da Meta da Satö vencido desde 22/09, conta de
   anúncio nunca escolhida na APVS, WhatsApp do Bernardo caído. Nada
   disso aparecia em lugar nenhum até um relatório sair zerado ou falhar.

   Some quando está tudo em dia: cartão vazio de "tudo ok" ensina a
   pular o bloco. Renderizado dentro de Suspense no Painel — a Evolution
   pode demorar e o resto da tela não espera por ela.
   ===================================================================== */

const MOTIVO: Record<IntegracaoComProblema["motivo"], { texto: string; acao: string }> = {
  token: { texto: "Token expirado", acao: "Reconectar" },
  conta: { texto: "Conta de anúncio não escolhida", acao: "Escolher conta" },
  erro: { texto: "Erro na coleta", acao: "Ver integração" },
  parada: { texto: "Sem dados novos há mais de 2 dias", acao: "Ver integração" },
};

export async function SaudeDasIntegracoes() {
  const [integracoes, equipe] = await Promise.all([getIntegracoesComProblema(), getTeam()]);
  const caidos = await whatsappsCaidos(equipe.filter((p) => p.role !== "client"));

  if (integracoes.length === 0 && caidos.length === 0) return null;

  return (
    <section className="surface-card mt-6 p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <PlugZap className="size-4 text-negative" />
        Integrações com problema
      </h2>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Enquanto isto estiver aqui, os números e os envios destas contas estão parados.
      </p>

      <ul className="mt-4 flex flex-col divide-y divide-hairline">
        {integracoes.map((i) => (
          <li key={`${i.slug}-${i.plataforma}`} className="flex items-center gap-3 py-2.5 first:pt-0">
            <div className="min-w-0 flex-1">
              <Link href={`/clientes/${i.slug}`} className="block truncate text-sm font-medium hover:underline">
                {i.clienteNome}
              </Link>
              <span className="text-2xs text-muted-foreground">
                {PLATFORM_LABELS[i.plataforma]} · <span className="text-negative">{MOTIVO[i.motivo].texto}</span>
                {" · "}
                {i.ate ? `último dado ${formatDate(i.ate)}` : "nunca sincronizou"}
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              nativeButton={false}
              render={<Link href={`/clientes/${i.slug}?configurar=integracoes`} />}
            >
              {MOTIVO[i.motivo].acao}
            </Button>
          </li>
        ))}
        {caidos.map((p) => (
          <li key={p.id} className="flex items-center gap-3 py-2.5 first:pt-0">
            <div className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">WhatsApp de {p.full_name}</span>
              <span className="text-2xs text-muted-foreground">
                <span className="text-negative">Desconectado</span> · os envios dessa pessoa não saem. Só ela
                reconecta, em Configurações.
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
