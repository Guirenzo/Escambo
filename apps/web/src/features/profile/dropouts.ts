import type { ContractDropout, MyDropout } from '@escambo/types';

/** O cliente pode confirmar até o instante dos sete dias, inclusive. */
export function canAgreeDropout(d: ContractDropout, now: number): boolean {
  return (
    d.counts &&
    !d.agreedAt &&
    Number.isFinite(Date.parse(d.agreeUntil)) &&
    now <= Date.parse(d.agreeUntil)
  );
}

/** Aos 60 dias exatos a desistência já saiu do perfil público. */
export function dropoutCounts(d: Pick<MyDropout, 'status' | 'countsUntil'>, now: number): boolean {
  return d.status === 'counting' && Boolean(d.countsUntil) && Date.parse(d.countsUntil!) > now;
}

// O freelancer pode contestar se a API permite, se ainda não contestou nem houve decisão, e se
// a desistência ainda conta no perfil.
export function canAppealDropout(d: MyDropout, now: number): boolean {
  return d.canAppeal && !d.appealedAt && !d.decision && dropoutCounts(d, now);
}

// Texto da contestação válido: de 20 a 1000 caracteres, sem contar espaços nas pontas.
export const validDropoutAppeal = (text: string): boolean =>
  text.trim().length >= 20 && text.trim().length <= 1000;
// Nota da decisão do admin sobre a desistência válida: de 10 a 500 caracteres.
export const validDropoutDecision = (note: string): boolean =>
  note.trim().length >= 10 && note.trim().length <= 500;
