/**
 * Modal "Contratar": o formulário em que o cliente monta e envia a proposta de contratação.
 * Camada: componente de tela (features/services). Abre pelo botão Contratar do detalhe do
 * serviço (ServicoView), da busca (ServicosView) e do perfil do freelancer (FreelancerView).
 * Caminho do envio: submit() chama o useCreateContract (lib/hooks.ts), que chama
 * api.createContract (POST /api/contracts); a API valida de novo, grava e, em dinheiro, já
 * reserva o valor (em créditos, a retenção é no aceite).
 * Deu certo: toast, fecha o modal e vai para a Sala do contrato (/contratos/:id).
 * O que tem dentro: pacote, valor, prazo (no fuso de quem entrega), forma de pagamento
 * (dinheiro ou créditos), marcos opcionais, resumo com a taxa, depósito quando falta saldo e o
 * aviso de contratação já aberta.
 */
import { BusinessForm, BusinessModal } from '../../components/BusinessActions';
import { useEmailVerified, VerifyEmailModal } from '../../components/VerifyEmail';
import { Coins, CreditCard, Flag, Plus, QrCode, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { PackageTier, Service } from '@escambo/types';
import { Button, Field, Input } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { ApiRequestError } from '../../lib/api';
import { addDaysToDay, endOfDayIn, sameClock, spreadDays, todayIn } from '../../lib/deadline';
import { brl } from '../../lib/format';
import { DEFAULT_TIMEZONE, timezoneLabel } from '../../lib/timezones';
import {
  useCreateContract,
  usePublicFreelancer,
  usePublicSettings,
  useWallet,
} from '../../lib/hooks';
import { useToast } from '../../lib/toast';
import { DepositModal } from '../wallet/DepositModal';
import { DropoutsSummary } from '../profile/DropoutsSummary';
import { daysLabel, PACKAGE_TIER_LABEL, packagesOf, revisionsLabel } from './packages';

/** Revisões sem custo da contratação sem pacote (RN-023). */
const INCLUDED_REVISIONS = 2;

interface MilestoneDraft {
  title: string;
  amount: string;
  /** Prazo do marco (valor de <input type="date">); vazio = sem prazo próprio. */
  dueAt: string;
}

// Arredonda um valor para 2 casas (centavos). Usado na conta do que falta e na soma dos marcos.
const round2 = (v: number): number => Math.round(v * 100) / 100;
/** Centavo como a API arredonda a taxa (cancel-policy `money`): o 1e-6 segura o 0,005 do float. */
const money = (v: number): number => Math.sign(v) * (Math.round(Math.abs(v) * 100 + 1e-6) / 100);

/**
 * Cliente contrata um serviço — em dinheiro (carteira pré-paga: o valor é reservado já na
 * proposta e vai para o escrow no aceite) ou em créditos Escambo (retidos no aceite).
 * Em dinheiro, pode dividir em marcos (RN-069): cada marco aprovado libera só o próprio valor.
 * Sem saldo, o depósito acontece aqui mesmo, sem sair do fluxo. Serviço com pacotes (RF-086): a
 * proposta é de um pacote, com o valor dele (só leitura), o prazo a partir do dele e as revisões
 * dele; a contraproposta, na Sala, ainda pode mudar valor e prazo.
 */
export function ContratarModal({
  service,
  onClose,
  initialTier,
}: {
  service: Service;
  onClose: () => void;
  /** O nível escolhido no detalhe ("Continuar"); sem ele, o Básico. */
  initialTier?: PackageTier;
}) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const verified = useEmailVerified();
  const toast = useToast();
  const qc = useQueryClient();
  const group = useId();
  const packages = packagesOf(service);
  const [tier, setTier] = useState<PackageTier | null>(() =>
    packages.length === 0
      ? null
      : packages.some((p) => p.tier === initialTier)
        ? initialTier!
        : packages[0]!.tier,
  );
  // Se o nível escolhido sumiu do serviço (relido depois de um 409), vale o primeiro que ficou.
  const pkg = packages.find((p) => p.tier === tier) ?? packages[0] ?? null;
  const wallet = useWallet();
  const settings = usePublicSettings();
  const freelancer = usePublicFreelancer(service.ownerUlid);
  // A taxa vigente do painel (RF-043); enquanto não chega, a tela não chuta um número.
  const feePct = settings.data?.platformFeePercentage;
  const create = useCreateContract();

  const [title, setTitle] = useState(service.title);
  const [description, setDescription] = useState(`Contratação do serviço "${service.title}".`);
  const [price, setPrice] = useState(String(service.price ?? ''));
  const [mode, setMode] = useState<'cash' | 'credits'>('cash');
  // Prazo de entrega: sugerido pelo prazo do serviço (RN-028/029 cobram a partir dele). É um dia
  // no fuso de quem entrega (ADR 58): o mínimo é amanhã dele, e vale até 23:59 dele.
  const ownerZone = service.ownerTimezone ?? DEFAULT_TIMEZONE;
  const viewerZone = user?.timezone ?? DEFAULT_TIMEZONE;
  const otherClock = !sameClock(ownerZone, viewerZone);
  const today = todayIn(ownerZone);
  const suggestedDays = pkg?.deliveryDays ?? service.deliveryDays ?? 7;
  const [deadline, setDeadline] = useState(addDaysToDay(today, suggestedDays));
  // Com pacote, o prazo começa no dia do pacote (a API recusa antes: deadline_before_package).
  const minDeadline = addDaysToDay(today, pkg ? pkg.deliveryDays : 1);
  // Os marcos podem vencer antes do prazo da contratação: a partir de amanhã, como sempre.
  const minMilestoneDay = addDaysToDay(today, 1);
  const [depositing, setDepositing] = useState(false);
  const [existingContractId, setExistingContractId] = useState<number | null>(null);
  const [useMilestones, setUseMilestones] = useState(false);
  const [milestones, setMilestones] = useState<MilestoneDraft[]>([
    { title: 'Etapa 1', amount: '', dueAt: '' },
    { title: 'Etapa 2', amount: '', dueAt: '' },
  ]);

  const credits = wallet.data?.credits ?? 0;
  const balance = wallet.data?.balance ?? 0;
  const priceNum = pkg ? pkg.price : Number(price) || 0;
  const creditsNeeded = Math.round(priceNum);
  // Créditos são inteiros (a API recusa o resto): o pacote com centavos (R$ 99,90) só em dinheiro.
  // Sem pacote, o valor digitado vira o número de créditos arredondado, como antes.
  const wholeCredits = !pkg || Number.isInteger(priceNum);
  const canCredits = priceNum > 0 && wholeCredits && credits >= creditsNeeded;
  const revisions = pkg?.revisions ?? INCLUDED_REVISIONS;

  /** Trocar de pacote leva o prazo para o dia dele, e em créditos só fica se o valor for inteiro. */
  function chooseTier(next: PackageTier): void {
    const chosen = packages.find((p) => p.tier === next);
    if (!chosen) return;
    setTier(next);
    setDeadline(addDaysToDay(today, chosen.deliveryDays));
    if (!Number.isInteger(chosen.price)) setMode('cash');
  }
  const missing = Math.max(0, round2(priceNum - balance));
  // A mesma conta da API (taxa arredondada ao centavo; o líquido é o resto).
  const fee = feePct != null ? money(priceNum * (feePct / 100)) : 0;
  const net = money(priceNum - fee);
  // Em dinheiro com saldo menor que o valor: o envio trava e aparece o botão de depositar.
  const needsDeposit = mode === 'cash' && priceNum > 0 && missing > 0;

  const withMilestones = useMilestones;
  // Em créditos os marcos são inteiros e somam os créditos da contratação (sem taxa).
  const isCredits = mode === 'credits';
  const msTarget = isCredits ? creditsNeeded : priceNum;
  // Escreve um valor do jeito da forma de pagamento: "N cr" em créditos, R$ (brl) em dinheiro.
  const fmtAmount = (v: number): string => (isCredits ? `${Math.round(v)} cr` : brl(v));
  const msSum = round2(milestones.reduce((acc, m) => acc + (Number(m.amount) || 0), 0));
  // Prazos dos marcos (opcionais): em ordem e nunca depois do prazo da contratação
  // (AAAA-MM-DD compara bem como texto).
  const msDatesValid = milestones.every(
    (m, i) =>
      !m.dueAt ||
      (m.dueAt <= deadline &&
        m.dueAt >= minMilestoneDay &&
        (i === 0 || !milestones[i - 1]!.dueAt || m.dueAt >= milestones[i - 1]!.dueAt)),
  );
  const msValid =
    !withMilestones ||
    (milestones.length >= 2 &&
      milestones.every((m) => m.title.trim().length >= 3 && Number(m.amount) > 0) &&
      (!isCredits || milestones.every((m) => Number.isInteger(Number(m.amount)))) &&
      Math.abs(msSum - msTarget) < 0.005 &&
      msDatesValid);

  // Muda só os campos passados (título, valor ou prazo) do marco na posição i; os outros ficam.
  function setMilestone(i: number, patch: Partial<MilestoneDraft>): void {
    setMilestones((ms) => ms.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  }

  /** Divide o valor em partes iguais (o último absorve os centavos). */
  function splitEvenly(): void {
    if (msTarget <= 0 || milestones.length === 0) return;
    // Créditos são inteiros; em R$ vale o centavo. O último marco absorve a sobra.
    const part = isCredits
      ? Math.floor(msTarget / milestones.length)
      : Math.floor((msTarget / milestones.length) * 100) / 100;
    const last = round2(msTarget - part * (milestones.length - 1));
    setMilestones((ms) =>
      ms.map((m, i) => ({ ...m, amount: String(i === ms.length - 1 ? last : part) })),
    );
  }

  /** Espalha os prazos dos marcos por igual até o prazo da contratação (o último cai nele). */
  function spreadDeadlines(): void {
    const dates = spreadDays(today, deadline, milestones.length);
    setMilestones((ms) => ms.map((m, i) => ({ ...m, dueAt: dates[i] ?? '' })));
  }

  /**
   * Envia a proposta. Monta o corpo com o que a tela mostra (valor do pacote ou digitado, forma
   * de pagamento, prazo, pacote e marcos) e chama create.mutateAsync. O hook invalida o cache;
   * aqui ficam o toast, o fechamento do modal, a navegação para a Sala e o tratamento do erro.
   */
  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    // Limpa o aviso de "já existe contratação" de uma tentativa anterior.
    setExistingContractId(null);
    try {
      // mutateAsync devolve uma promessa: espera a API responder com a contratação criada.
      const c = await create.mutateAsync({
        freelancerId: service.ownerId,
        serviceId: service.id,
        title,
        description,
        price: priceNum,
        paymentMode: mode,
        // O dia escolhido vira 23:59 daquele dia no fuso de quem entrega (ADR 58).
        deadlineAt: endOfDayIn(ownerZone, deadline),
        ...(pkg ? { packageTier: pkg.tier } : {}),
        milestones: withMilestones
          ? milestones.map((m) => ({
              title: m.title.trim(),
              amount: Number(m.amount),
              dueAt: m.dueAt ? endOfDayIn(ownerZone, m.dueAt) : null,
            }))
          : undefined,
      });
      toast.success(
        mode === 'credits'
          ? withMilestones
            ? `Proposta enviada em ${milestones.length} marcos — créditos retidos no aceite`
            : 'Proposta enviada — créditos retidos no aceite'
          : withMilestones
            ? `Proposta enviada em ${milestones.length} marcos — valor reservado na sua carteira`
            : 'Proposta enviada — valor reservado na sua carteira',
      );
      // Fecha o modal e abre a Sala do contrato que acabou de nascer.
      onClose();
      navigate(`/contratos/${c.id}`);
    } catch (er) {
      // 409 active_contract_exists: já há proposta ou contratação aberta com este freelancer.
      if (
        er instanceof ApiRequestError &&
        er.status === 409 &&
        er.code === 'active_contract_exists' &&
        er.contractId !== undefined
      ) {
        setExistingContractId(er.contractId);
      }
      // O freelancer mudou o pacote depois de a tela abrir: relê o serviço, e o valor novo aparece.
      if (er instanceof ApiRequestError && er.code === 'package_changed') {
        void qc.invalidateQueries({ queryKey: ['services'] });
      }
      // A mensagem vem da API (ApiRequestError), já em português; senão, um texto padrão.
      toast.error(er instanceof Error ? er.message : 'Erro ao contratar');
    }
  }

  // Contratar exige e-mail confirmado (RF-006): o botão abre o aviso no lugar da proposta.
  if (!verified) {
    return (
      <VerifyEmailModal
        title={`Contratar: ${service.title}`}
        action="contratar"
        onClose={onClose}
      />
    );
  }

  if (depositing) {
    return (
      <DepositModal
        suggestedAmount={missing}
        onClose={() => setDepositing(false)}
        onPaid={() => setDepositing(false)}
      />
    );
  }

  return (
    <BusinessModal title={`Contratar: ${service.title}`} onClose={onClose}>
      <BusinessForm onSubmit={submit} className="stack">
        <DropoutsSummary summary={freelancer.data?.dropouts} hiring />
        <Field label="Título">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} required minLength={3} />
        </Field>
        <Field label="O que você precisa">
          <Input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
            minLength={10}
          />
        </Field>
        {packages.length > 0 && (
          <fieldset className="pref-list pkg-choice" data-testid="package-choice">
            <legend>Pacote</legend>
            {packages.map((p) => (
              <label key={p.tier} className={p.tier === pkg?.tier ? 'on' : ''}>
                <input
                  type="radio"
                  name={group}
                  checked={p.tier === pkg?.tier}
                  onChange={() => chooseTier(p.tier)}
                />
                <span>
                  <strong>
                    {PACKAGE_TIER_LABEL[p.tier]} — {p.name}
                  </strong>
                  <span className="muted tiny">
                    {brl(p.price)} · entrega em {daysLabel(p.deliveryDays)} ·{' '}
                    {revisionsLabel(p.revisions)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {pkg ? (
          <p className="pkg-value" data-testid="package-price">
            <span className="muted">Valor do pacote {PACKAGE_TIER_LABEL[pkg.tier]}</span>
            <strong>{brl(pkg.price)}</strong>
          </p>
        ) : (
          <Field label="Valor">
            <Input
              type="number"
              min={10}
              step="0.01"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              required
            />
          </Field>
        )}

        <Field label="Prazo de entrega">
          <Input
            type="date"
            min={minDeadline}
            value={deadline}
            onChange={(e) => setDeadline(e.target.value)}
            aria-describedby="deadline-hint"
            required
          />
        </Field>
        <span className="muted tiny" id="deadline-hint" data-testid="deadline-hint">
          {pkg
            ? `O pacote ${PACKAGE_TIER_LABEL[pkg.tier]} entrega em ${daysLabel(pkg.deliveryDays)}: o prazo começa aí.`
            : `Sugerido pelo serviço: ${daysLabel(suggestedDays)}.`}{' '}
          {otherClock
            ? `Vale até 23:59 do dia, no horário de ${timezoneLabel(ownerZone)} (de quem entrega). Em geral na véspera, o Escambo lembra o freelancer do prazo. Sem entrega até lá, a partir das 9h do dia seguinte, também no horário de ${timezoneLabel(ownerZone)}, o Escambo avisa vocês dois e você pode cancelar com reembolso integral.`
            : 'Vale até 23:59 do dia. Em geral na véspera, o Escambo lembra o freelancer do prazo. Sem entrega até lá, a partir das 9h do dia seguinte o Escambo avisa vocês dois e você pode cancelar com reembolso integral.'}{' '}
          O freelancer pode pedir extensão, que só vale com o seu aceite.
        </span>
        <p className="muted tiny" data-testid="contract-rules-hint">
          Inclui até {revisionsLabel(revisions)} sem custo{withMilestones ? ' em cada marco' : ''}
          {pkg ? ` (as do pacote ${PACKAGE_TIER_LABEL[pkg.tier]})` : ''}. O freelancer pode aceitar,
          recusar ou responder com uma contraproposta: a negociação vai até 3 rodadas
          {mode === 'cash'
            ? ', e a reserva acompanha a sua última proposta.'
            : '; os créditos ficam retidos só no aceite.'}
        </p>

        <div className="radio-row" role="radiogroup" aria-label="Forma de pagamento">
          <label className={`radio-card ${mode === 'cash' ? 'on' : ''}`}>
            <input
              type="radio"
              name="mode"
              checked={mode === 'cash'}
              onChange={() => setMode('cash')}
            />
            <span className="svc-actions">
              <CreditCard size={14} /> Dinheiro
            </span>
            <small>
              Saldo {wallet.data ? brl(balance) : '…'} · escrow em R$ · taxa{' '}
              {feePct != null ? `${feePct}%` : '…'}
            </small>
          </label>
          <label
            className={`radio-card ${mode === 'credits' ? 'on' : ''} ${canCredits ? '' : 'off'}`}
          >
            <input
              type="radio"
              name="mode"
              disabled={!canCredits}
              checked={mode === 'credits'}
              onChange={() => canCredits && setMode('credits')}
            />
            <span className="svc-actions">
              <Coins size={14} /> Créditos Escambo
            </span>
            <small>
              Você tem {credits} · sem taxa
              {priceNum > 0 && !wholeCredits
                ? ' · créditos são inteiros e o pacote tem centavos'
                : !canCredits && priceNum > 0
                  ? ` · precisa de ${creditsNeeded}`
                  : ''}
            </small>
          </label>
        </div>

        <label className="consent" data-testid="milestones-toggle">
          <input
            type="checkbox"
            checked={useMilestones}
            onChange={(e) => setUseMilestones(e.target.checked)}
          />
          <span>
            <Flag size={13} /> Dividir em <b>marcos</b>: cada etapa aprovada libera só o próprio
            valor (bom para projetos longos).
          </span>
        </label>

        {withMilestones && (
          <div className="ms-editor" data-testid="milestones-editor">
            {milestones.map((m, i) => (
              <div className="ms-row" key={i}>
                <Input
                  value={m.title}
                  onChange={(e) => setMilestone(i, { title: e.target.value })}
                  placeholder={`Marco ${i + 1}`}
                  aria-label={`Título do marco ${i + 1}`}
                  required
                  minLength={3}
                />
                <Input
                  type="number"
                  min={isCredits ? 1 : 0.01}
                  step={isCredits ? 1 : '0.01'}
                  value={m.amount}
                  onChange={(e) => setMilestone(i, { amount: e.target.value })}
                  placeholder="R$"
                  aria-label={`Valor do marco ${i + 1}`}
                  required
                />
                <Input
                  type="date"
                  min={minMilestoneDay}
                  max={deadline}
                  value={m.dueAt}
                  onChange={(e) => setMilestone(i, { dueAt: e.target.value })}
                  aria-label={`Prazo do marco ${i + 1}`}
                  aria-describedby={otherClock ? 'deadline-hint' : undefined}
                  title="Prazo do marco (opcional)"
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remover marco ${i + 1}`}
                  disabled={milestones.length <= 2}
                  onClick={() => setMilestones((ms) => ms.filter((_, k) => k !== i))}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
            <div className="svc-actions">
              <Button
                type="button"
                variant="mini"
                disabled={milestones.length >= 10}
                onClick={() =>
                  setMilestones((ms) => [
                    ...ms,
                    { title: `Etapa ${ms.length + 1}`, amount: '', dueAt: '' },
                  ])
                }
              >
                <Plus size={14} /> Marco
              </Button>
              <Button type="button" variant="mini" onClick={splitEvenly}>
                Dividir igualmente
              </Button>
              <Button type="button" variant="mini" onClick={spreadDeadlines}>
                Distribuir prazos
              </Button>
            </div>
            <div className={`ms-sum ${Math.abs(msSum - msTarget) < 0.005 ? '' : 'bad'}`}>
              <span>Soma dos marcos</span>
              <strong>
                {fmtAmount(msSum)} de {fmtAmount(msTarget)}
              </strong>
            </div>
          </div>
        )}

        <div className="summary">
          <strong>{mode === 'credits' ? `${creditsNeeded} créditos` : brl(priceNum)}</strong>
          {mode === 'credits' ? (
            <span className="muted tiny">
              {withMilestones
                ? 'retidos no aceite · liberados marco a marco'
                : 'retidos no aceite · liberados na aprovação'}
            </span>
          ) : (
            <span className="muted tiny" style={{ textAlign: 'right' }}>
              <span style={{ display: 'block' }}>
                {withMilestones
                  ? 'reservado agora · liberado marco a marco'
                  : 'reservado agora · liberado na aprovação'}
              </span>
              <span style={{ display: 'block' }} data-testid="fee-summary">
                {feePct != null
                  ? `taxa de ${feePct}% (${brl(fee)}) · o freelancer recebe ${brl(net)}${withMilestones ? ' somando os marcos' : ''}`
                  : settings.isError
                    ? 'Não deu para carregar a taxa agora; o valor líquido aparece na Sala.'
                    : 'taxa da plataforma: carregando…'}
              </span>
            </span>
          )}
        </div>

        {needsDeposit && (
          <div className="demo-box" data-testid="needs-deposit">
            <div>
              <strong>Falta {brl(missing)} na sua carteira</strong>
              <div className="muted tiny">
                Deposite via PIX sem sair daqui; a proposta segue assim que o saldo entrar.
              </div>
            </div>
            <Button type="button" variant="secondary" onClick={() => setDepositing(true)}>
              <QrCode size={14} /> Depositar {brl(missing)}
            </Button>
          </div>
        )}

        {existingContractId !== null && (
          <div className="demo-box" role="alert">
            <div>
              Já existe uma proposta ou contratação em aberto com este freelancer. Acompanhe a
              contratação existente antes de enviar outra.
            </div>
            <Link to={`/contratos/${existingContractId}`} onClick={onClose}>
              Abrir contratação existente
            </Link>
          </div>
        )}

        {/* Trava o envio: enviando, abaixo de R$ 10, sem saldo ou com marcos que não fecham. */}
        <Button
          type="submit"
          disabled={create.isPending || priceNum < 10 || needsDeposit || !msValid}
        >
          {create.isPending ? 'Enviando…' : 'Enviar proposta'}
        </Button>
      </BusinessForm>
    </BusinessModal>
  );
}
