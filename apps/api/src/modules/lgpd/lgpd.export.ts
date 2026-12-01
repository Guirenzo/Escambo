import { quietPassOf } from '../notifications/quiet-hours';
import { createReadStream } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { RowDataPacket } from 'mysql2';
import { pool } from '../../config/db';
import { env } from '../../config/env';
import { FIELD_UNAVAILABLE, openField } from '../../utils/field-crypto';
import { openDestination } from '../withdrawal/withdrawal.fields';
import { parseStoredRecoveryCodes, recoveryCodesLeft } from '../auth/recovery-codes';

/**
 * Portabilidade (LGPD, art. 18, V): monta a cópia de tudo que a plataforma guarda sobre o
 * titular, em JSON legível, e guarda o arquivo em DATA_DIR/exports. Só leitura no banco.
 * Formato 1.1: entram as buscas salvas, com a frequência do alerta (ADR 37). Formato 1.2: entram
 * as imagens removidas pela moderação, com a contestação e a decisão (ADR 41). Formato 1.3: a
 * preferência de e-mail e a hora do resumo do dia entram nos dados do titular (ADR 42). Formato
 * 1.4: o texto das avaliações e mensagens removidas pela moderação (ADR 44). Formato 1.5: o fuso
 * da conta (ADR 46). Formato 1.6: as assinaturas de aviso dos aparelhos (o segredo como
 * impressão), o horário de silêncio e os avisos retidos, as sessões, os registros de segurança e
 * os e-mails enviados — sem eles, "todos os seus dados" não era verdade (ADR 54). Formato 1.7: o
 * que a pessoa deixa sair durante o silêncio (push_quiet_pass: lista, ou null quando nunca
 * escolheu; ADR 56). Formato 1.8: as ofertas das negociações de que participou e as desistências
 * do freelancer titular, incluindo sua contestação e a decisão privada (ADR 61). Formato 1.9:
 * chamados próprios e mensagens públicas de suporte; notas internas nunca entram na cópia.
 * Formato 1.10: cada mensagem do chat traz read_at, quando o destinatário leu (RF-059).
 * Também na 1.10: cada serviço traz is_onsite (atende presencial, RF-023) e as tags (RF-024).
 * Formato 1.11 (1.45.0): os pedidos de troca de e-mail (RF-017), sem o token do link.
 * Formato 1.12 (1.48.0): a verificação em duas etapas (ADR 66) — se está ativa, desde quando e
 * quantos códigos de recuperação sobram; nunca o segredo nem os hashes dos códigos.
 * Formato 1.13 (1.51.0): cada serviço traz os pacotes (RF-086) e cada contratação, o pacote
 * contratado (package_tier e a cópia package_snapshot), ou null sem pacote.
 * Formato 1.14 (1.53.0): o perfil de freelancer traz o CPF completo, a data de nascimento e quando
 * foram validados (RF-020: direito de acesso; o índice cego não entra), e há perfis.empresa, com a
 * razão social, o nome fantasia, o CNPJ e o resto dos dados da conta de empresa (RF-018).
 * Formato 1.15 (1.54.0): contaGoogle diz se a conta entra com o Google (RF-002) e traz o `sub`, o
 * identificador da conta Google vinculada: é dado do titular que a plataforma guarda (art. 18, II),
 * como o CPF na 1.14, e não é credencial (sozinho não entra em conta nenhuma). Nenhum token do
 * Google é guardado, então nenhum entra.
 * Formato 1.16: os itens do portfólio do titular, com imagem, link e ordem de exibição.
 */

export const EXPORT_FORMAT_VERSION = '1.16';

/** O CPF do titular, legível como ele o informou; o que não decifra sai como "[indisponível]". */
function openCpf(stored: unknown): string | null {
  if (typeof stored !== 'string' || stored === '') return null;
  const opened = openField(stored);
  return opened.ok ? opened.value : FIELD_UNAVAILABLE;
}

// Atalho de consulta: roda o SQL com o :userId e devolve só as linhas.
const q = async (sql: string, params: { userId: number }): Promise<RowDataPacket[]> => {
  const [rows] = await pool.query<RowDataPacket[]>(sql, params);
  return rows;
};

// Monta a cópia completa dos dados do titular (chamada pelo lgpdService.requestExport). Faz uma
// consulta por tabela, só leitura, e devolve um objeto com nomes em português, pronto para JSON.
export async function buildExport(userId: number): Promise<Record<string, unknown>> {
  const p = { userId };
  // 1. Conta e perfis (freelancer, empresa, cliente) e portfólio
  const [user] = await q(
    `SELECT ulid, email, phone, role, status, email_verified_at, email_frequency, digest_hour, timezone,
            push_quiet_start, push_quiet_end, push_quiet_pass, last_digest_at, last_login_at, created_at,
            google_sub
       FROM users WHERE id = :userId`,
    p,
  );
  const [freelancerRow] = await q(
    `SELECT full_name, avatar_url, bio, headline, city, state, latitude, longitude, avg_rating,
            total_reviews, total_contracts, response_time_hours, is_available, cpf_encrypted,
            DATE_FORMAT(birth_date, '%Y-%m-%d') AS birth_date, cpf_verified, cpf_verified_at,
            created_at
       FROM profiles_freelancer WHERE user_id = :userId`,
    p,
  );
  // O CPF vai inteiro, decifrado, só aqui: a cópia é do próprio titular (art. 18, II).
  const freelancer = freelancerRow
    ? (({ cpf_encrypted, ...rest }) => ({ ...rest, cpf: openCpf(cpf_encrypted) }))(freelancerRow)
    : null;
  const [company] = await q(
    `SELECT company_name AS razao_social, trade_name AS nome_fantasia, cnpj, logo_url, bio, website,
            city, state, created_at
       FROM profiles_company WHERE user_id = :userId`,
    p,
  );
  const [client] = await q(
    `SELECT full_name, avatar_url, bio, city, state, latitude, longitude, created_at
       FROM profiles_client WHERE user_id = :userId`,
    p,
  );
  const portfolio = await q(
    `SELECT i.id, i.title, i.description, i.image_url, i.external_url,
            i.sort_order, i.created_at, i.updated_at
       FROM freelancer_portfolio_items i
       JOIN profiles_freelancer pf ON pf.id = i.freelancer_id
      WHERE pf.user_id = :userId
      ORDER BY i.sort_order, i.id`,
    p,
  );
  // 2. Consentimentos, serviços, contratações, negociação, chat, avaliações e trocas
  const consents = await q(
    `SELECT type, version, accepted, ip_address, user_agent, created_at
       FROM lgpd_consents WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const services = await q(
    `SELECT id, title, description, price_type, price, delivery_days, is_remote, is_onsite,
            is_active, views_count, created_at, deleted_at,
            (SELECT GROUP_CONCAT(st.name ORDER BY st.name SEPARATOR ', ')
               FROM service_tag_pivot stp JOIN service_tags st ON st.id = stp.tag_id
              WHERE stp.service_id = services.id) AS tags,
            (SELECT JSON_ARRAYAGG(JSON_OBJECT('tier', sp.tier, 'name', sp.name,
                      'description', sp.description, 'price', sp.price,
                      'delivery_days', sp.delivery_days, 'revisions', sp.revisions,
                      'features', sp.features))
               FROM service_packages sp
              WHERE sp.service_id = services.id) AS packages
       FROM services WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const contracts = await q(
    `SELECT id, ulid, client_id, freelancer_id, service_id, title, description, price, platform_fee,
            freelancer_net, payment_mode, status, deadline_at, accepted_at, completed_at,
            cancelled_at, created_at, package_tier, package_snapshot
       FROM contracts WHERE client_id = :userId OR freelancer_id = :userId ORDER BY id`,
    p,
  );
  const history = await q(
    `SELECT h.contract_id, h.old_status, h.new_status, h.note, h.created_at
       FROM contract_status_history h
       JOIN contracts c ON c.id = h.contract_id
      WHERE c.client_id = :userId OR c.freelancer_id = :userId
      ORDER BY h.id`,
    p,
  );
  const offers = await q(
    `SELECT o.contract_id, o.seq, o.made_by, o.price, o.platform_fee, o.freelancer_net,
            o.deadline_at, o.milestones, o.message, o.respond_by, o.outcome,
            o.resolved_at, o.created_at
       FROM contract_offers o
       JOIN contracts c ON c.id = o.contract_id
      WHERE c.client_id = :userId OR c.freelancer_id = :userId
      ORDER BY o.id`,
    p,
  );
  // A contestação é privada do freelancer: o cliente não a recebe na cópia de sua contratação.
  const dropouts = await q(
    `SELECT id, contract_id, dropped_at, client_agreed_at, appeal_text, appealed_at, decision,
            decided_at, decision_note
       FROM freelancer_dropouts WHERE freelancer_id = :userId ORDER BY id`,
    p,
  );
  // read_at (1.10): quando o destinatário leu — o mesmo "Lida" que as duas partes já veem no chat.
  const messages = await q(
    `SELECT m.id, cv.contract_id, m.sender_id, m.type, m.content, m.file_name, m.file_size_bytes,
            m.created_at, m.read_at
       FROM messages m
       JOIN conversations cv ON cv.id = m.conversation_id
      WHERE cv.participant_a = :userId OR cv.participant_b = :userId
      ORDER BY m.id`,
    p,
  );
  const reviews = await q(
    `SELECT id, contract_id, reviewer_id, reviewee_id, rating, comment, is_public, created_at
       FROM reviews WHERE reviewer_id = :userId OR reviewee_id = :userId ORDER BY id`,
    p,
  );
  const barters = await q(
    `SELECT id, ulid, proposer_id, receiver_id, offered_service_id, requested_service_id,
            offered_description, requested_description, estimated_value_offered,
            estimated_value_requested, cash_difference, cash_payer_id, platform_fee, torna_status,
            status, created_at
       FROM barter_agreements WHERE proposer_id = :userId OR receiver_id = :userId ORDER BY id`,
    p,
  );
  // 3. Carteira: saldo, extratos, depósitos e saques
  const [wallet] = await q(
    `SELECT balance, balance_pending, credits_balance, credits_pending, currency
       FROM wallets WHERE user_id = :userId`,
    p,
  );
  const walletTx = await q(
    `SELECT id, amount, pending_delta, balance_after, pending_after, reason, contract_id,
            payment_id, withdrawal_id, created_at
       FROM wallet_transactions WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const creditTx = await q(
    `SELECT id, amount, balance_after, reason, contract_id, created_at
       FROM credit_transactions WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const deposits = await q(
    `SELECT id, amount, method, status, gateway, gateway_payment_id, paid_at, expires_at, created_at
       FROM payments WHERE payer_id = :userId AND kind = 'topup' ORDER BY id`,
    p,
  );
  // O destino é do titular e vai legível: decifrado como no app (RNF-017); o que não decifra sai
  // como "[indisponível]".
  const withdrawals = (
    await q(
      `SELECT id, amount, status, pix_key, bank_name, bank_agency, bank_account, gateway_ref,
              processed_at, created_at
         FROM withdrawals WHERE user_id = :userId ORDER BY id`,
      p,
    )
  ).map((row) => openDestination(row));
  // 4. Disputas, denúncias, suporte, moderação, favoritos, buscas e notificações
  const disputes = await q(
    `SELECT d.id, d.contract_id, d.opened_by, d.reason, d.description, d.status, d.resolution,
            d.refund_percentage, d.resolution_note, d.resolved_at, d.created_at
       FROM disputes d
       JOIN contracts c ON c.id = d.contract_id
      WHERE c.client_id = :userId OR c.freelancer_id = :userId
      ORDER BY d.id`,
    p,
  );
  const reports = await q(
    `SELECT id, target_type, target_id, reason, description, status, created_at
       FROM content_reports WHERE reporter_id = :userId ORDER BY id`,
    p,
  );
  const supportTickets = await q(
    `SELECT id, ulid, contract_id, category, subject, status, priority, assigned_to,
            first_response_at, sla_due_at, sla_alerted_at, resolved_at, closed_at, created_at, updated_at
       FROM support_tickets WHERE user_id = :userId ORDER BY id`,
    p,
  );
  // A cópia de quem atendeu inclui suas mensagens públicas, sem revelar o assunto ou outros
  // dados do chamado de terceiros. Notas internas não são parte da conversa do titular.
  const supportMessages = await q(
    `SELECT m.id, m.ticket_id, m.sender_id, m.message, m.created_at
       FROM support_ticket_messages m
       JOIN support_tickets t ON t.id = m.ticket_id
      WHERE m.is_internal = 0 AND (t.user_id = :userId OR m.sender_id = :userId)
      ORDER BY m.id`,
    p,
  );
  const moderation = await q(
    `SELECT id, target_type, content_snapshot, reason, note, removed_at, status, appeal_text, appealed_at,
            decided_at, decision_note
       FROM content_removals WHERE owner_id = :userId ORDER BY id`,
    p,
  );
  const favorites = await q(
    `SELECT target_type, target_id, created_at FROM favorites WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const savedSearches = await q(
    `SELECT id, name, query, filters, alert_enabled, alert_frequency, last_alert_at, created_at
       FROM saved_searches WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const notifications = await q(
    `SELECT id, type, title, body, is_read, created_at, push_held_at AS push_retido_em
       FROM notifications WHERE user_id = :userId ORDER BY id`,
    p,
  );
  // Avisos no navegador (ADR 52/54): endpoint e chave pública são o que o próprio navegador mostra;
  // o segredo (auth_key) sai como impressão — prova que existe sem copiar para um arquivo que
  // fica 7 dias no disco. O navegador do aparelho não é mais guardado (migration 0025).
  const pushSubscriptions = await q(
    `SELECT id, endpoint, p256dh, LEFT(SHA2(auth_key, 256), 16) AS auth_key_impressao,
            created_at, last_sent_at, last_error
       FROM push_subscriptions WHERE user_id = :userId ORDER BY id`,
    p,
  );
  // Os "técnicos" que a política declara: sessões, registros de segurança (sem old/new_value, que
  // podem citar terceiros) e os e-mails que a plataforma mandou (o texto; o HTML duplica).
  const sessions = await q(
    `SELECT id, ip_address, user_agent, created_at, expires_at, revoked_at
       FROM user_sessions WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const securityLog = await q(
    `SELECT id, action, entity_type, entity_id, ip_address, user_agent, created_at
       FROM audit_logs WHERE user_id = :userId ORDER BY id`,
    p,
  );
  const emails = await q(
    `SELECT id, to_email, subject, template, text_body, status, provider, error, sent_at, created_at
       FROM email_outbox WHERE user_id = :userId ORDER BY id`,
    p,
  );
  // Pedidos de troca de e-mail (RF-017): o endereço pedido e como o pedido terminou; o hash do
  // token do link não entra. O telefone já sai nos dados do titular (users.phone, em E.164).
  const emailChanges = await q(
    `SELECT id, new_email, expires_at, used_at, outcome, created_at
       FROM email_change_requests WHERE user_id = :userId ORDER BY id`,
    p,
  );
  // A 2FA (ADR 66): o segredo não é lido; os hashes dos códigos só servem para contar os livres.
  const [mfa] = await q(
    `SELECT is_enabled, confirmed_at, recovery_codes
       FROM user_mfa WHERE user_id = :userId AND method = 'totp'`,
    p,
  );
  const mfaEnabled = Number(mfa?.is_enabled ?? 0) === 1;
  // 5. Pedidos de LGPD (exclusão e exportação) juntos, por data
  const lgpdRequests = await q(
    `SELECT 'exclusao' AS tipo, id, status, reason AS motivo, created_at
       FROM data_deletion_requests WHERE user_id = :userId
      UNION ALL
     SELECT 'exportacao' AS tipo, id, status, NULL AS motivo, created_at
       FROM data_export_requests WHERE user_id = :userId
      ORDER BY created_at`,
    p,
  );

  // 6. Junta tudo no objeto final; o google_sub sai de "titular" e vai para "contaGoogle"
  return {
    formato: `escambo-export/${EXPORT_FORMAT_VERSION}`,
    exportadoEm: new Date().toISOString(),
    titular: {
      id: userId,
      ...(user ? (({ google_sub: _sub, ...rest }) => rest)(user) : {}),
      push_quiet_pass: quietPassOf(user?.push_quiet_pass),
    },
    contaGoogle: {
      vinculada: typeof user?.google_sub === 'string',
      sub: typeof user?.google_sub === 'string' ? user.google_sub : null,
    },
    perfis: { freelancer, cliente: client ?? null, empresa: company ?? null },
    consentimentos: consents,
    servicos: services,
    portfolio,
    contratacoes: contracts,
    historicoDeContratacoes: history,
    ofertas: offers,
    desistencias: dropouts,
    mensagens: messages,
    avaliacoes: reviews,
    trocas: barters,
    carteira: {
      saldo: wallet ?? null,
      extratoReais: walletTx,
      extratoCreditos: creditTx,
      depositos: deposits,
      saques: withdrawals,
    },
    disputas: disputes,
    suporte: { chamados: supportTickets, mensagens: supportMessages },
    denunciasFeitas: reports,
    moderacao: moderation,
    favoritos: favorites,
    buscasSalvas: savedSearches,
    notificacoes: notifications,
    avisosNoNavegador: pushSubscriptions,
    sessoes: sessions,
    registrosDeSeguranca: securityLog,
    emailsEnviados: emails,
    pedidosDeTrocaDeEmail: emailChanges,
    mfa: {
      enabled: mfaEnabled,
      confirmedAt:
        mfaEnabled && mfa?.confirmed_at ? new Date(mfa.confirmed_at as Date).toISOString() : null,
      recoveryCodesLeft: mfaEnabled
        ? recoveryCodesLeft(parseStoredRecoveryCodes(mfa?.recovery_codes))
        : 0,
    },
    solicitacoesLgpd: lgpdRequests,
  };
}

// ---------- armazenamento dos arquivos (DATA_DIR/exports) ----------

// Pasta onde ficam os arquivos das cópias: DATA_DIR/exports.
const exportsDir = (): string => path.resolve(env.DATA_DIR, 'exports');

/** Caminho absoluto de um arquivo pelo nome guardado em `file_url` (nunca sai da pasta). */
export function exportFilePath(fileName: string): string {
  const safe = path.basename(fileName);
  return path.join(exportsDir(), safe);
}

// Cria a pasta se faltar e grava os dados como JSON indentado. Devolve o tamanho em bytes.
export async function writeExportFile(fileName: string, data: unknown): Promise<number> {
  await mkdir(exportsDir(), { recursive: true });
  const file = exportFilePath(fileName);
  const body = JSON.stringify(data, null, 2);
  await writeFile(file, body, 'utf8');
  return Buffer.byteLength(body, 'utf8');
}

// Diz se o arquivo da cópia ainda está no disco (antes do download).
export async function exportFileExists(fileName: string): Promise<boolean> {
  try {
    await stat(exportFilePath(fileName));
    return true;
  } catch {
    return false;
  }
}

// Abre o arquivo como stream de leitura; o controller envia (pipe) direto para a resposta.
export function openExportFile(fileName: string): Readable {
  return createReadStream(exportFilePath(fileName));
}

/**
 * Apaga o arquivo de uma cópia. Arquivo que já não existe conta como apagado; qualquer outra falha
 * (sem permissão, preso, erro de disco) LANÇA: quem chama não pode marcar como expirada uma cópia
 * que continua no disco com todos os dados do titular.
 */
export async function deleteExportFile(fileName: string): Promise<void> {
  try {
    await unlink(exportFilePath(fileName));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
