import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportClientError } from '../lib/report-error';

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

/** Última linha de defesa: um erro de render vira uma tela amigável, não uma página em branco. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  // O React chama quando um filho quebra no render: guarda o erro, e o render troca de tela.
  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  // Depois da quebra: escreve no console e relata à API (POST /api/client-errors).
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Erro não tratado na UI', error, info.componentStack);
    // RNF-040: a tela quebrada chega à equipe (log, métrica e Sentry), não só ao console.
    reportClientError('render', error, info.componentStack);
  }

  // Sem erro, mostra o app normal; com erro, o cartão "Algo deu errado" com o botão Recarregar.
  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <main className="splash">
        <div className="card" style={{ maxWidth: 420 }}>
          <h3>Algo deu errado 😕</h3>
          {/* A mensagem do erro ("Cannot read properties of undefined") fica só no console. */}
          <p className="muted">
            Esta tela não abriu direito. Recarregue a página; se continuar, fale com o suporte.
          </p>
          <button onClick={() => window.location.reload()}>Recarregar</button>
        </div>
      </main>
    );
  }
}
