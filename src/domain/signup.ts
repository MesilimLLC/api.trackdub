import { invitationState, normalizeEmail, type InvitationView } from './invitation';

export type SignupInput = {
  mode: 'invite_only' | 'open';
  email: string | undefined;
  emailVerified: boolean;
  provider: 'password' | 'google' | 'apple' | 'microsoft' | 'oidc';
  invitation: InvitationView | undefined;
  now: Date;
};

export type SignupDenyReason =
  | 'invitation_required'
  | 'invitation_expired'
  | 'invitation_used'
  | 'invitation_revoked'
  | 'email_unverified'
  | 'email_missing';

export type SignupDecision =
  | { allow: true; consumeInvitationId?: string }
  | { allow: false; reason: SignupDenyReason };

export function decideSignup(i: SignupInput): SignupDecision {
  if (!i.email || normalizeEmail(i.email) === '') return { allow: false, reason: 'email_missing' };
  if (!i.emailVerified) return { allow: false, reason: 'email_unverified' };

  const inv =
    i.invitation && i.invitation.emailNormalized === normalizeEmail(i.email)
      ? i.invitation
      : undefined;
  const state = inv ? invitationState(inv, i.now) : undefined;

  if (state === 'pending' && inv) return { allow: true, consumeInvitationId: inv.id };
  if (i.mode === 'open') return { allow: true };
  if (state === 'used') return { allow: false, reason: 'invitation_used' };
  if (state === 'expired') return { allow: false, reason: 'invitation_expired' };
  if (state === 'revoked') return { allow: false, reason: 'invitation_revoked' };
  return { allow: false, reason: 'invitation_required' };
}
