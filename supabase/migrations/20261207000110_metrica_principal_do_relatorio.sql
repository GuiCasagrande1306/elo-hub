-- Métrica principal do resumo do relatório, por cliente.
--
-- Pedido de 07/12/2026: Agenda Contábil e Belzcont querem CLIQUES no topo
-- do relatório. O topo vem do template do segmento ("Negócio Local",
-- compartilhado por 19 clientes), então trocar o template mudaria todos.
--
-- null     = segue o template (o de sempre).
-- 'clicks' = resultado vira Cliques e custo por resultado vira CPC no PDF,
--            na folha do link e na prévia da mensagem.

alter table public.clients
  add column if not exists report_main_metric text
  check (report_main_metric in ('clicks'));

comment on column public.clients.report_main_metric is
  'null = template do segmento; clicks = topo do relatório em cliques/CPC.';
