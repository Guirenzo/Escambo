import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { inTransaction, pool } from '../../config/db';
import { userAgentOf } from '../../utils/user-agent';

export interface ConsentRow extends RowDataPacket {
  type: string;
  version: string;
  accepted: number;
  created_at: Date;
}

export interface DeletionRow extends RowDataPacket {
  id: number;
  user_id: number;
  reason: string | null;
  status: string;
  admin_note: string | null;
  processed_at: Date | null;
  created_at: Date;
}

/** Solicitação de exclusão com o titular e o que ainda o prende à plataforma. */
export interface AdminDeletionRow extends DeletionRow {
  user_ulid: string;
  user_email: string;
  user_name: string | null;
  active_contracts: number;
  balance: string;
  balance_pending: string;
}

export interface ExportRow extends RowDataPacket {
  id: number;
  user_id: number;
  status: string;
  file_url: string | null;
  expires_at: Date | null;
  processed_at: Date | null;
  created_at: Date;
}

/** Contratações que ainda prendem o titular (dinheiro retido ou trabalho em andamento). */
const ACTIVE_CONTRACT_STATUSES = `('pending', 'accepted', 'in_progress', 'delivered', 'revision_requested', 'disputed')`;

const DELETION_COLS = `d.id, d.user_id, d.reason, d.status, d.admin_note, d.processed_at, d.created_at`;
const EXPORT_COLS = `id, user_id, status, file_url, expires_at, processed_at, created_at`;

export const lgpdRepository = {
  /** Insere um consentimento em lgpd_consents, com IP e navegador de quem aceitou. */
  async recordConsent(d: {
    userId: number;
    type: string;
    version: string;
    accepted: boolean;
    ip: string | null;
    userAgent: string | null;
  }): Promise<void> {
    await pool.query<ResultSetHeader>(
      `INSERT INTO lgpd_consents (user_id, type, version, accepted, ip_address, user_agent)
       VALUES (:userId, :type, :version, :accepted, :ip, :userAgent)`,
      { ...d, userAgent: userAgentOf(d.userAgent) },
    );
  },

  /** Consentimentos do usuário, do mais novo para o mais antigo. */
  async listConsents(userId: number): Promise<ConsentRow[]> {
    const [rows] = await pool.query<ConsentRow[]>(
      `SELECT type, version, accepted, created_at FROM lgpd_consents
        WHERE user_id = :userId ORDER BY id DESC`,
      { userId },
    );
    return rows;
  },

  // ---------- exclusão ----------

  /**
   * Roda `work` numa transação com a linha do titular travada (SELECT ... FOR UPDATE): dois
   * pedidos de exclusão ao mesmo tempo passam um de cada vez da checagem ao INSERT, e o segundo já
   * vê a solicitação do primeiro. As leituras e o INSERT de `work` usam a `conn` recebida.
   */
  async withUserLock<T>(userId: number, work: (conn: PoolConnection) => Promise<T>): Promise<T> {
    return inTransaction(async (conn) => {
      await conn.query<RowDataPacket[]>('SELECT id FROM users WHERE id = :userId FOR UPDATE', {
        userId,
      });
      return work(conn);
    });
  },

  /** Com `conn`, lê dentro da transação de quem chama (withUserLock). */
  async findActiveDeletion(
    userId: number,
    conn?: PoolConnection,
  ): Promise<DeletionRow | undefined> {
    const [rows] = await (conn ?? pool).query<DeletionRow[]>(
      `SELECT ${DELETION_COLS} FROM data_deletion_requests d
        WHERE d.user_id = :userId AND d.status IN ('pending', 'processing') LIMIT 1`,
      { userId },
    );
    return rows[0];
  },

  /** Busca um pedido de exclusão pelo id; undefined se não existe. */
  async findDeletion(id: number): Promise<DeletionRow | undefined> {
    const [rows] = await pool.query<DeletionRow[]>(
      `SELECT ${DELETION_COLS} FROM data_deletion_requests d WHERE d.id = :id LIMIT 1`,
      { id },
    );
    return rows[0];
  },

  /** Cria o pedido de exclusão (o banco põe status 'pending') e devolve o id novo. */
  async createDeletion(
    userId: number,
    reason: string | null,
    conn?: PoolConnection,
  ): Promise<number> {
    const [res] = await (conn ?? pool).query<ResultSetHeader>(
      `INSERT INTO data_deletion_requests (user_id, reason) VALUES (:userId, :reason)`,
      { userId, reason },
    );
    return res.insertId;
  },

  /** Pedidos de exclusão do usuário, do mais novo para o mais antigo. */
  async listDeletions(userId: number): Promise<DeletionRow[]> {
    const [rows] = await pool.query<DeletionRow[]>(
      `SELECT ${DELETION_COLS} FROM data_deletion_requests d
        WHERE d.user_id = :userId ORDER BY d.id DESC`,
      { userId },
    );
    return rows;
  },

  /** O que impede a exclusão agora: contratações abertas e dinheiro na carteira. */
  async deletionBlockers(
    userId: number,
    conn?: PoolConnection,
  ): Promise<{ activeContracts: number; balance: number; balancePending: number }> {
    const [rows] = await (conn ?? pool).query<RowDataPacket[]>(
      `SELECT
         (SELECT COUNT(*) FROM contracts
           WHERE (client_id = :userId OR freelancer_id = :userId)
             AND status IN ${ACTIVE_CONTRACT_STATUSES}) AS active_contracts,
         (SELECT COALESCE(balance, 0) FROM wallets WHERE user_id = :userId) AS balance,
         (SELECT COALESCE(balance_pending, 0) FROM wallets WHERE user_id = :userId) AS balance_pending`,
      { userId },
    );
    const r = rows[0]!;
    return {
      activeContracts: Number(r.active_contracts),
      balance: Number(r.balance ?? 0),
      balancePending: Number(r.balance_pending ?? 0),
    };
  },

  /**
   * Fila do admin: pedidos nos status pedidos, com e-mail e nome do titular, contratações abertas e
   * saldo da carteira. Mais antigos primeiro, até `limit`.
   */
  async listDeletionsForAdmin(statuses: string[], limit: number): Promise<AdminDeletionRow[]> {
    if (statuses.length === 0) return [];
    const [rows] = await pool.query<AdminDeletionRow[]>(
      `SELECT ${DELETION_COLS}, u.ulid AS user_ulid, u.email AS user_email,
              COALESCE(fp.full_name, cp.full_name, co.trade_name) AS user_name,
              (SELECT COUNT(*) FROM contracts c
                WHERE (c.client_id = d.user_id OR c.freelancer_id = d.user_id)
                  AND c.status IN ${ACTIVE_CONTRACT_STATUSES}) AS active_contracts,
              COALESCE(w.balance, 0) AS balance,
              COALESCE(w.balance_pending, 0) AS balance_pending
         FROM data_deletion_requests d
         JOIN users u ON u.id = d.user_id
         LEFT JOIN profiles_freelancer fp ON fp.user_id = d.user_id
         LEFT JOIN profiles_client cp ON cp.user_id = d.user_id
         LEFT JOIN profiles_company co ON co.user_id = d.user_id
         LEFT JOIN wallets w ON w.user_id = d.user_id
        WHERE d.status IN (:statuses)
        ORDER BY d.created_at ASC, d.id ASC
        LIMIT ${limit}`,
      { statuses },
    );
    return rows;
  },

  /**
   * Marca o pedido como recusado, com a nota do admin. Só muda pedido pendente ou em análise;
   * devolve false se ele já tinha sido processado.
   */
  async rejectDeletion(id: number, adminId: number, note: string | null): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE data_deletion_requests
          SET status = 'rejected', admin_note = :note, processed_by = :adminId, processed_at = NOW()
        WHERE id = :id AND status IN ('pending', 'processing')`,
      { id, adminId, note },
    );
    return res.affectedRows > 0;
  },

  /**
   * Conclui a exclusão ANONIMIZANDO o titular em uma transação: a conta deixa de ser
   * identificável (e-mail, telefone, senha, perfis com o CPF e o CNPJ, serviços, favoritos, buscas
   * salvas, notificações), mas contratações, mensagens, avaliações e extratos ficam, sem nome, para
   * obrigações fiscais e segurança (Política de Privacidade, seção 4).
   */
  async completeDeletion(id: number, userId: number, adminId: number): Promise<boolean> {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // As FKs da solicitação/auditoria também referenciam o admin. Trave as duas contas antes
      // de qualquer dependente, na mesma ordem do suporte, para não formar um ciclo com respostas.
      for (const lockId of [...new Set([userId, adminId])].sort((a, b) => a - b)) {
        await conn.query<RowDataPacket[]>('SELECT id FROM users WHERE id = :lockId FOR UPDATE', {
          lockId,
        });
      }
      const [upd] = await conn.query<ResultSetHeader>(
        `UPDATE data_deletion_requests
            SET status = 'completed', processed_by = :adminId, processed_at = NOW()
          WHERE id = :id AND user_id = :userId AND status IN ('pending', 'processing')`,
        { id, userId, adminId },
      );
      if (upd.affectedRows === 0) {
        await conn.rollback();
        return false;
      }
      // Os aparelhos param de receber avisos: a conta encerrada não guarda assinatura de push.
      await conn.query<ResultSetHeader>('DELETE FROM push_subscriptions WHERE user_id = :userId', {
        userId,
      });
      // O vínculo com a conta Google sai junto (RF-002): a mesma conta Google pode abrir uma conta
      // nova. Um passe do login com Google ainda aberto não leva a nada: a troca recusa conta excluída.
      await conn.query<ResultSetHeader>(
        `UPDATE users
            SET email = CONCAT('removido+', id, '@anon.escambo.invalid'),
                phone = NULL, password_hash = NULL, status = 'banned', deleted_at = NOW(),
                email_frequency = 'instant', digest_hour = NULL, timezone = NULL,
                push_quiet_start = NULL, push_quiet_end = NULL, push_quiet_pass = NULL,
                push_quiet_summary_id = NULL, google_sub = NULL
          WHERE id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `UPDATE support_tickets SET subject = 'Conteúdo removido após anonimização do titular.'
          WHERE user_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `UPDATE support_ticket_messages m
          JOIN support_tickets t ON t.id = m.ticket_id
          SET m.message = 'Conteúdo removido após anonimização do titular.'
          WHERE t.user_id = :userId OR m.sender_id = :userId`,
        { userId },
      );
      // O CPF, o índice cego e a data de nascimento saem (RF-020): o índice livre deixa o CPF
      // ser usado de novo numa conta nova do mesmo titular.
      await conn.query<ResultSetHeader>(
        `UPDATE profiles_freelancer
            SET full_name = 'Usuário removido', avatar_url = NULL, bio = NULL, headline = NULL,
                city = NULL, state = NULL, latitude = NULL, longitude = NULL, is_available = 0,
                cpf_encrypted = NULL, cpf_index = NULL, birth_date = NULL, cpf_verified = 0,
                cpf_verified_at = NULL
          WHERE user_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `UPDATE profiles_client
            SET full_name = 'Usuário removido', avatar_url = NULL, bio = NULL,
                city = NULL, state = NULL, latitude = NULL, longitude = NULL
          WHERE user_id = :userId`,
        { userId },
      );
      // As imagens locais que ficaram sem referência seguem o expurgo de órfãos da mídia.
      await conn.query<ResultSetHeader>(
        `DELETE i FROM freelancer_portfolio_items i
          JOIN profiles_freelancer pf ON pf.id = i.freelancer_id
          WHERE pf.user_id = :userId`,
        { userId },
      );
      // Conta de empresa (RF-018): sai o que a identifica, como nos outros perfis; contratações e
      // extratos ficam, sem nome. O CNPJ livre pode abrir outra conta.
      await conn.query<ResultSetHeader>(
        `UPDATE profiles_company
            SET company_name = 'Empresa removida', trade_name = 'Empresa removida', cnpj = NULL,
                logo_url = NULL, bio = NULL, website = NULL, city = NULL, state = NULL
          WHERE user_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `UPDATE services SET is_active = 0, deleted_at = COALESCE(deleted_at, NOW()) WHERE user_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(`DELETE FROM favorites WHERE user_id = :userId`, {
        userId,
      });
      await conn.query<ResultSetHeader>(`DELETE FROM saved_searches WHERE user_id = :userId`, {
        userId,
      });
      // O texto da contestação é do titular; a remoção fica, sem ele, como registro da moderação.
      // Sem os lugares de onde a imagem saiu (cleared_refs), nenhuma reversão de contestação ainda
      // pendente recoloca a foto dele no perfil anonimizado (imagem externa, ou arquivo da quarentena
      // que não saiu do disco).
      await conn.query<ResultSetHeader>(
        `UPDATE content_removals SET appeal_text = NULL, cleared_refs = NULL WHERE owner_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `UPDATE freelancer_dropouts SET appeal_text = NULL, decision_note = NULL
          WHERE freelancer_id = :userId`,
        { userId },
      );
      // A decisão também guarda a justificativa privada na auditoria. Mantém o fato, o autor
      // e a data, mas remove essa cópia do texto no mesmo commit da anonimização do titular.
      await conn.query<ResultSetHeader>(
        `UPDATE admin_actions a
          JOIN freelancer_dropouts d ON a.target_type = 'dropout' AND a.target_id = d.id
          SET a.description = 'Justificativa removida após anonimização do titular.'
          WHERE d.freelancer_id = :userId AND a.action IN ('dropout_excused', 'dropout_upheld')`,
        { userId },
      );
      await conn.query<ResultSetHeader>(`DELETE FROM notifications WHERE user_id = :userId`, {
        userId,
      });
      await conn.query<ResultSetHeader>(`DELETE FROM email_outbox WHERE user_id = :userId`, {
        userId,
      });
      await conn.query<ResultSetHeader>(
        `DELETE FROM email_verification_tokens WHERE user_id = :userId`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `DELETE FROM password_reset_tokens WHERE user_id = :userId`,
        { userId },
      );
      // Os pedidos de troca de e-mail guardam endereços que o titular digitou (RF-017).
      await conn.query<ResultSetHeader>(
        `DELETE FROM email_change_requests WHERE user_id = :userId`,
        { userId },
      );
      // A verificação em duas etapas (ADR 66): o segredo cifrado e os hashes dos códigos saem.
      await conn.query<ResultSetHeader>(`DELETE FROM user_mfa WHERE user_id = :userId`, { userId });
      await conn.query<ResultSetHeader>(
        `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = :userId AND revoked_at IS NULL`,
        { userId },
      );
      await conn.query<ResultSetHeader>(
        `INSERT INTO admin_actions (admin_id, action, target_type, target_id, description)
         VALUES (:adminId, 'lgpd_deletion_completed', 'user', :userId, 'conta anonimizada a pedido do titular')`,
        { adminId, userId },
      );
      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  // ---------- exportação ----------

  /** Cria o pedido de exportação (o banco põe status 'pending') e devolve o id novo. */
  async createExport(userId: number): Promise<number> {
    const [res] = await pool.query<ResultSetHeader>(
      `INSERT INTO data_export_requests (user_id) VALUES (:userId)`,
      { userId },
    );
    return res.insertId;
  },

  /** Busca um pedido de exportação pelo id; undefined se não existe. */
  async findExport(id: number): Promise<ExportRow | undefined> {
    const [rows] = await pool.query<ExportRow[]>(
      `SELECT ${EXPORT_COLS} FROM data_export_requests WHERE id = :id LIMIT 1`,
      { id },
    );
    return rows[0];
  },

  /** Pedidos de exportação do usuário, do mais novo para o mais antigo. */
  async listExports(userId: number): Promise<ExportRow[]> {
    const [rows] = await pool.query<ExportRow[]>(
      `SELECT ${EXPORT_COLS} FROM data_export_requests
        WHERE user_id = :userId ORDER BY id DESC`,
      { userId },
    );
    return rows;
  },

  /** Arquivo gravado: status 'ready', com o nome do arquivo e a data de validade. */
  async markExportReady(id: number, fileUrl: string, expiresAt: Date): Promise<void> {
    await pool.query<ResultSetHeader>(
      `UPDATE data_export_requests
          SET status = 'ready', file_url = :fileUrl, expires_at = :expiresAt, processed_at = NOW()
        WHERE id = :id`,
      { id, fileUrl, expiresAt },
    );
  },

  /** A geração da cópia deu erro: status 'failed'. */
  async markExportFailed(id: number): Promise<void> {
    await pool.query<ResultSetHeader>(
      `UPDATE data_export_requests SET status = 'failed', processed_at = NOW() WHERE id = :id`,
      { id },
    );
  },

  /** Marca como baixada: só muda de 'ready' para 'downloaded' (outro status fica igual). */
  async markExportDownloaded(id: number): Promise<void> {
    await pool.query<ResultSetHeader>(
      `UPDATE data_export_requests SET status = 'downloaded' WHERE id = :id AND status = 'ready'`,
      { id },
    );
  },

  /** Cópias do titular ainda disponíveis (anonimização: saem do disco na hora, sem esperar vencer). */
  async listLiveExports(userId: number): Promise<ExportRow[]> {
    const [rows] = await pool.query<ExportRow[]>(
      `SELECT ${EXPORT_COLS} FROM data_export_requests
        WHERE user_id = :userId AND status IN ('ready', 'downloaded')`,
      { userId },
    );
    return rows;
  },

  /** Exportações vencidas ainda com arquivo (job de expiração). */
  async listExpiredExports(): Promise<ExportRow[]> {
    const [rows] = await pool.query<ExportRow[]>(
      `SELECT ${EXPORT_COLS} FROM data_export_requests
        WHERE status IN ('ready', 'downloaded') AND expires_at IS NOT NULL AND expires_at < NOW()
        LIMIT 200`,
    );
    return rows;
  },

  /** Arquivo apagado: status 'expired' e file_url limpo. */
  async markExportExpired(id: number): Promise<void> {
    await pool.query<ResultSetHeader>(
      `UPDATE data_export_requests SET status = 'expired', file_url = NULL WHERE id = :id`,
      { id },
    );
  },
};
