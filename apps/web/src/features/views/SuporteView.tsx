import { PageHeader } from '../../components/ui';
import { usePageTitle } from '../../lib/title';
import { SupportDesk } from '../support/SupportDesk';

// Tela de Suporte (rota /suporte): título da página e, abaixo, o SupportDesk, onde a pessoa
// acompanha os chamados dela e conversa com a equipe do Escambo.
export function SuporteView() {
  usePageTitle('Suporte');
  return (
    <div className="page">
      <PageHeader
        title="Suporte"
        subtitle="Acompanhe seus chamados e fale com a equipe do Escambo."
      />
      <SupportDesk />
    </div>
  );
}
