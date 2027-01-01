import { describe, expect, it } from 'vitest';
import { isDeploymentOwner, type OwnerLookup } from '../server/self/owner';

/**
 * The gate that refused the owner his own product.
 *
 * A session stores the id of the account that created it, owner included, so
 * "no ownerId" is not a test for the owner. These are the two halves the fix
 * has to satisfy: the owner's session gets through, and a session that is not
 * the owner does not.
 */
const people: Record<string, { isOwner: boolean; email: string }> = {
  usr_owner: { isOwner: true, email: 'yisne555@gmail.com' },
  usr_plain: { isOwner: false, email: 'someone@example.com' },
  usr_listed: { isOwner: false, email: 'listed@example.com' },
};
const lookup: OwnerLookup = async (id) => people[id] ?? null;

describe('who may change the product source', () => {
  it('lets the owner in, with the account id his sessions actually carry', async () => {
    expect(await isDeploymentOwner({ ownerId: 'usr_owner', lookup })).toBe(true);
  });

  it('refuses an account that is not the owner', async () => {
    expect(await isDeploymentOwner({ ownerId: 'usr_plain', lookup })).toBe(false);
  });

  it('lets in an account whose address is in the configured owner list', async () => {
    expect(await isDeploymentOwner({ ownerId: 'usr_listed', lookup, adminEmails: ['listed@example.com'] })).toBe(true);
    expect(await isDeploymentOwner({ ownerId: 'usr_listed', lookup, adminEmails: ['OTHER@example.com'] })).toBe(false);
  });

  it('refuses an id nobody can resolve', async () => {
    expect(await isDeploymentOwner({ ownerId: 'usr_missing', lookup })).toBe(false);
    expect(await isDeploymentOwner({ ownerId: 'usr_owner', lookup: undefined })).toBe(false);
    expect(
      await isDeploymentOwner({
        ownerId: 'usr_owner',
        lookup: async () => {
          throw new Error('database is down');
        },
      }),
    ).toBe(false);
  });

  it('keeps a deployment with no accounts usable', async () => {
    expect(await isDeploymentOwner({ ownerId: null })).toBe(true);
    expect(await isDeploymentOwner({ ownerId: '' })).toBe(true);
  });
});
