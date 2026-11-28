/**
 * Runs post-migration setup even when settings migration fails: a rejected
 * migration must not leave an updated extension without its context menu or
 * content-script registration.
 *
 * No imports, so the Node checks can load it (`tools/lifecycle-check.ts`).
 */
export async function afterMigration(
  migrate: () => Promise<unknown>,
  then: () => Promise<unknown>,
  warn: (error: unknown) => void = (e) => console.warn('[ProofKey] settings migration failed', e),
): Promise<void> {
  try {
    await migrate();
  } catch (error) {
    warn(error);
  }
  await then();
}
