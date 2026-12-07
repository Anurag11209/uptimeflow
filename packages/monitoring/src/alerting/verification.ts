/**
 * Recording that an alert destination accepted a test message.
 *
 * The hazard: a test proves something about the destination as it was
 * configured *at send time*, but `verifiedAt` lives on a mutable channel row.
 * Between sending a test to address A and recording its outcome, an operator
 * can repoint the channel at address B. Stamping unconditionally would mark B
 * verified on the strength of a message that only ever reached A — the channel
 * claiming it can page someone it has never successfully paged.
 *
 * `destinationRevision` gives the destination an identity. It advances in the
 * same statement that moves the destination — the channel's own config, or the
 * endpoint/credential of an integration it references — and `verifiedAt` is
 * cleared alongside it. A test send records the revision it exercised, and
 * verification is a conditional write against that revision:
 *
 *     WHERE id = … AND organizationId = … AND deletedAt IS NULL
 *       AND "destinationRevision" = <the revision tested>
 *
 * One statement, so the database decides atomically and there is no window
 * between checking and stamping. A result for a superseded revision matches no
 * row and is simply not recorded.
 *
 * Why a counter rather than `updatedAt`: renaming a channel should not throw
 * away a verification, and a revision only moves when the destination actually
 * does. Why not a hash of the config: the destination of an integration-backed
 * channel is not in the channel's config at all — it is the endpoint on the
 * integration row — so a config hash would miss exactly the case where someone
 * edits the webhook URL out from under a verified channel.
 */

/** Minimal Prisma surface: one conditional update on alert_channels. */
export interface ChannelVerificationStore {
  alertChannel: {
    updateMany(args: {
      where: {
        id: string;
        organizationId: string;
        deletedAt: null;
        destinationRevision: number;
      };
      data: { verifiedAt: Date };
    }): Promise<{ count: number }>;
  };
}

export interface ChannelVerificationTarget {
  channelId: string;
  /** Scoped so a delivery row can never stamp another tenant's channel. */
  organizationId: string;
  /** The channel's `destinationRevision` as read when the test was dispatched. */
  destinationRevision: number;
}

/**
 * Stamp `verifiedAt` iff the channel is still on the revision that was tested.
 *
 * Returns false when it is not — the destination moved mid-test, or the channel
 * was deleted. That is a legitimate outcome rather than an error: the send
 * genuinely succeeded, we simply will not vouch for the destination now sitting
 * in the row. The caller reports "accepted, but not verified" so the operator
 * knows to test again.
 */
export async function recordChannelVerified(
  store: ChannelVerificationStore,
  target: ChannelVerificationTarget,
  at: Date,
): Promise<boolean> {
  const { count } = await store.alertChannel.updateMany({
    where: {
      id: target.channelId,
      organizationId: target.organizationId,
      deletedAt: null,
      destinationRevision: target.destinationRevision,
    },
    data: { verifiedAt: at },
  });
  return count > 0;
}

/**
 * Prisma surface for invalidating channels whose destination has moved.
 *
 * `config` is filtered by JSON path because an integration-backed channel
 * stores `{ integrationId }`, and that is the only link back from an edited
 * integration to the channels pointing at it.
 */
export interface ChannelInvalidationStore {
  alertChannel: {
    updateMany(args: {
      where: {
        organizationId: string;
        deletedAt: null;
        config?: { path: string[]; equals: string };
        id?: string;
      };
      data: { verifiedAt: null; destinationRevision: { increment: number } };
    }): Promise<{ count: number }>;
  };
}

/**
 * Clear verification and advance the revision for every channel pointing at an
 * integration whose destination changed.
 *
 * One statement, so a channel can never be left verified against an endpoint
 * that has already moved. Returns how many channels were affected — useful in
 * an audit entry, since this is a side effect on rows the operator did not
 * directly edit.
 */
export async function invalidateChannelsForIntegration(
  store: ChannelInvalidationStore,
  organizationId: string,
  integrationId: string,
): Promise<number> {
  const { count } = await store.alertChannel.updateMany({
    where: {
      organizationId,
      deletedAt: null,
      config: { path: ["integrationId"], equals: integrationId },
    },
    data: { verifiedAt: null, destinationRevision: { increment: 1 } },
  });
  return count;
}
