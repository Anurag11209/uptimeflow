/**
 * Recording that an alert destination accepted a test message.
 *
 * The hazard this exists to close: a test is a message sent to the destination
 * as it was configured *at send time*, but `verifiedAt` lives on a mutable
 * channel row. Between enqueueing a test for address A and recording its
 * outcome, an operator can edit the channel to address B. Stamping the row
 * unconditionally would then mark B verified on the strength of a message that
 * only ever reached A — the channel would claim it can page someone it has
 * never successfully paged.
 *
 * So the write is conditional on the channel still being the version that was
 * tested, expressed as a single atomic `updateMany`. No read-modify-write, so
 * there is no window between checking and stamping.
 *
 * `updatedAt` is the version token. It is deliberately stricter than comparing
 * the config itself: any edit blocks verification, including a rename that left
 * the destination alone. That costs an operator one re-test. The alternative —
 * a JSON equality filter on `config` — is more precise but would be the one
 * query in the verification path that no test in this repo can exercise, since
 * every Prisma client here is a hand-rolled fake. A conservative scalar guard
 * that is provably correct beats a precise one that is not.
 *
 * `updatedAt` is TIMESTAMP(3) and Prisma `DateTime` is millisecond precision,
 * so the equality round-trips exactly rather than truncating.
 */

/** Minimal Prisma surface: one conditional update on alert_channels. */
export interface ChannelVerificationStore {
  alertChannel: {
    updateMany(args: {
      where: {
        id: string;
        organizationId: string;
        deletedAt: null;
        updatedAt: Date;
      };
      data: { verifiedAt: Date };
    }): Promise<{ count: number }>;
  };
}

export interface ChannelVerificationTarget {
  channelId: string;
  /** Scoped so a delivery row can never stamp another tenant's channel. */
  organizationId: string;
  /** The channel's `updatedAt` as read when the tested config was loaded. */
  configVersion: Date;
}

/**
 * Stamp `verifiedAt` iff the channel still holds the configuration that was
 * tested. Returns false when it does not — the destination changed mid-test, or
 * the channel was edited or deleted — which is a legitimate outcome, not an
 * error: the send genuinely succeeded, we just will not vouch for the
 * configuration now sitting in the row.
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
      updatedAt: target.configVersion,
    },
    data: { verifiedAt: at },
  });
  return count > 0;
}
