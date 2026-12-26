export type InvitationState = 'pending' | 'used' | 'expired' | 'revoked';

export type InvitationView = {
  id: string;
  emailNormalized: string;
  createdAt: Date;
  usedAt?: Date;
  revokedAt?: Date;
};

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Revoked, then used, then expired (strictly more than seven days), else pending. */
export function invitationState(
  inv: { createdAt: Date; usedAt?: Date; revokedAt?: Date },
  now: Date,
): InvitationState {
  if (inv.revokedAt) return 'revoked';
  if (inv.usedAt) return 'used';
  if (now.getTime() - inv.createdAt.getTime() > INVITATION_TTL_MS) return 'expired';
  return 'pending';
}

export function canRevoke(state: InvitationState): boolean {
  return state === 'pending';
}
