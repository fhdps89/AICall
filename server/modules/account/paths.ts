/** accounts/{uid} (AccountModule 소유). */
export function accountDocPath(uid: string): string {
  return `accounts/${uid}`;
}

/** beta_invites/{email_lower} (AccountModule 소유). */
export function betaInvitePath(emailLower: string): string {
  return `beta_invites/${emailLower}`;
}

export const ACCOUNTS_COLLECTION = 'accounts';
