export interface McpCallerIdentity {
  readonly token: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt?: number;
}

export function hasRequiredScopes(
  authInfo: Pick<McpCallerIdentity, "scopes"> | undefined,
  requiredScopes: readonly string[]
): boolean {
  return authInfo !== undefined &&
    requiredScopes.length > 0 &&
    requiredScopes.every(scope => authInfo.scopes.includes(scope));
}
