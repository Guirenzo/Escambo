import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { pool } from '../../config/db';

export interface SessionRow extends RowDataPacket {
  id: number;
  user_id: number;
  refresh_token: string; // hash SHA-256 do token
  expires_at: Date;
  revoked_at: Date | null;
}

/** Acesso a dados de `user_sessions` (refresh tokens ativos). */
export const sessionRepository = {
  // Grava uma sessão nova (login, refresh, troca de senha): conta, hash do refresh token,
  // validade, IP e navegador. Quem chama é o issueSession do authService.
  async create(data: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
    ip: string | null;
    userAgent: string | null;
  }): Promise<void> {
    await pool.query<ResultSetHeader>(
      `INSERT INTO user_sessions (user_id, refresh_token, ip_address, user_agent, expires_at)
       VALUES (:userId, :tokenHash, :ip, :userAgent, :expiresAt)`,
      data,
    );
  },

  /** Retorna a sessão apenas se o token existe, não foi revogado e não expirou. */
  async findValidByHash(tokenHash: string): Promise<SessionRow | undefined> {
    const [rows] = await pool.query<SessionRow[]>(
      `SELECT id, user_id, refresh_token, expires_at, revoked_at
         FROM user_sessions
        WHERE refresh_token = :tokenHash AND revoked_at IS NULL AND expires_at > NOW()
        LIMIT 1`,
      { tokenHash },
    );
    return rows[0];
  },

  /**
   * Revoga a sessão daquele token se ainda estiver aberta e diz se foi esta chamada que revogou.
   * Na rotação, é o que impede duas requisições com o mesmo refresh token de saírem as duas com
   * um par novo: o UPDATE trava a linha, e a segunda já encontra `revoked_at` preenchido (0 linhas).
   */
  async revokeByHash(tokenHash: string): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE user_sessions SET revoked_at = NOW()
        WHERE refresh_token = :tokenHash AND revoked_at IS NULL`,
      { tokenHash },
    );
    return res.affectedRows > 0;
  },

  /** Revoga todas as sessões ativas do usuário (logout global / troca de senha — RN-008). */
  async revokeAllForUser(userId: number): Promise<number> {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE user_sessions SET revoked_at = NOW()
        WHERE user_id = :userId AND revoked_at IS NULL`,
      { userId },
    );
    return res.affectedRows;
  },
};
