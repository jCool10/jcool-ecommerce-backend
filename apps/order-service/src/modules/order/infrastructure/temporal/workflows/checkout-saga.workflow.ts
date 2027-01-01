import {
  ActivityFailure,
  ApplicationFailure,
  TimeoutFailure,
  allHandlersFinished,
  condition,
  log,
  patched,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  upsertSearchAttributes,
} from '@temporalio/workflow';
import {
  CheckoutStep,
  canCancel,
  compensationReasonForTry,
  finalizeReasonOf,
  initialCheckoutSagaState,
  onAuthorizationVerified,
  onAuthorized,
  onCancelRequested,
  onCaptureResult,
  onCommitResult,
  onCompensationDone,
  onDeadline,
  onLateAuthorizationContext,
  onTryResult,
  planTry,
  toReserveOutcome,
  type CancelBy,
  type CheckoutSagaState,
  type CompensationCommand,
  type PaymentAuthorization,
  type ReserveOutcome,
  type SagaCommand,
  type Transition,
} from '../../../domain/checkout-saga';
import { OrderStatus } from '../../../domain/order-status';
import {
  CANCEL_REJECTED_FAILURE,
  cancelUpdate,
  checkoutStepKey,
  paymentAuthorizedSignal,
  reserveUpdate,
  stateQuery,
  type CheckoutSagaActivityFunctions,
  type CheckoutSagaInput,
  type CheckoutSagaView,
} from '../checkout-saga.contract';

// Handlers change state through the pure transitions at once; what those return is executed here.
// Order changes run first and in order, compensations after them and in parallel. Every activity but
// the Try retries until it lands, so a command only ever finishes by succeeding.

const KEEP_EARLY_AUTHORIZATION = 'keep-early-authorization';
const RELEASE_HOLD_OF_REJECTED_ORDER = 'release-hold-of-rejected-order';
const FEWER_ACTIVITIES_AFTER_PAYMENT = 'fewer-activities-after-payment';

type TryWriteResult = Awaited<ReturnType<CheckoutSagaActivityFunctions['applyTryResult']>>;
type SagaWriteResult = Awaited<ReturnType<CheckoutSagaActivityFunctions['applyOrderChange']>>;

const SETTLED_STEPS: ReadonlySet<CheckoutStep> = new Set([CheckoutStep.COMPLETED, CheckoutStep.COMPENSATED]);

export async function CheckoutSaga(input: CheckoutSagaInput): Promise<CheckoutStep> {
  const { orderId, settings } = input;
  // No maximumAttempts: unset is unlimited (the SDK rejects 0).
  const retried = {
    startToCloseTimeout: settings.activityTimeoutMs,
    retry: { initialInterval: settings.retryBaseMs, backoffCoefficient: 2, maximumInterval: settings.retryCapMs },
  };
  const activities = proxyActivities<CheckoutSagaActivityFunctions>(retried);
  const localActivities = proxyLocalActivities<CheckoutSagaActivityFunctions>(retried);
  // Asked once, up here: a run already past this line must keep one answer for the whole of its life.
  const fewerActivities = patched(FEWER_ACTIVITIES_AFTER_PAYMENT);

  let state = initialCheckoutSagaState(input.mode);
  let inFlight = 0;
  let tryRun: Promise<ReserveOutcome> | undefined;
  // Work nobody awaits (commands, verifications) reports its failure here. Left to reject unobserved,
  // a non-retryable failure or a cancellation would fail every workflow task and the run never closes.
  let fail!: (error: unknown) => void;
  const faulted = new Promise<never>((_, reject) => {
    fail = reject;
  });

  const apply = (transition: Transition): void => {
    const before = state.step;
    state = transition.state;
    if (state.step !== before) upsertSearchAttributes([{ key: checkoutStepKey, value: state.step }]);
    if (transition.commands.length > 0) void track(execute(transition.commands));
  };

  const track = async (work: Promise<void>): Promise<void> => {
    inFlight += 1;
    try {
      await work;
    } catch (error) {
      fail(error);
    } finally {
      inFlight -= 1;
    }
  };

  const warnIfStale = (written: SagaWriteResult, to: OrderStatus): void => {
    if (written === 'stale') log.warn('saga order change found the order elsewhere', { orderId, to });
  };

  const execute = async (commands: readonly SagaCommand[]): Promise<void> => {
    const compensations: CompensationCommand[] = [];
    const queue = [...commands];
    for (let command = queue.shift(); command; command = queue.shift()) {
      switch (command.type) {
        case 'CHANGE_ORDER': {
          const { type: _type, ...change } = command;
          if (fewerActivities && queue[0]?.type === 'COMMIT_STOCK') {
            queue.shift();
            const { written, committed } = await activities.confirmAndCommitStock({ orderId, ...change });
            warnIfStale(written, change.to);
            apply(onCommitResult(state, committed));
            break;
          }
          // Only PAID may be a local activity: nothing can change the saga's course once the money is
          // taken. Any other write could be run again by a retried workflow task after a signal or a
          // cancel has already sent the saga elsewhere, and the order would disagree with it.
          const runLocally = fewerActivities && change.to === OrderStatus.PAID;
          const { applyOrderChange } = runLocally ? localActivities : activities;
          warnIfStale(await applyOrderChange({ orderId, ...change }), change.to);
          break;
        }
        case 'VERIFY_AUTHORIZATION':
          void track(verify(command.authorization));
          break;
        // Await before reading state: a handler may have moved it while the activity ran.
        case 'COMMIT_STOCK': {
          const committed = await activities.commitStock({ orderId });
          apply(onCommitResult(state, committed));
          break;
        }
        case 'CAPTURE_PAYMENT': {
          const captured = await activities.capturePayment({ orderId });
          apply(onCaptureResult(state, captured));
          break;
        }
        default:
          compensations.push(command);
      }
    }
    await Promise.all(compensations.map(compensate));
  };

  const compensate = async (command: CompensationCommand): Promise<void> => {
    const compensation = { orderId, reason: command.reason };
    if (command.type === 'RELEASE_STOCK') await activities.releaseStock(compensation);
    else if (command.type === 'RESTOCK') await activities.restock(compensation);
    else await activities.cancelPayment(compensation);
    apply(onCompensationDone(state, command.id));
  };

  const verify = async (authorization: PaymentAuthorization): Promise<void> => {
    const verdict = await activities.verifyAuthorization({ orderId, paymentId: authorization.paymentId });
    const transition = onAuthorizationVerified(state, authorization, verdict);
    if (transition.ignored) {
      log.warn('payment authorization not verified', { orderId, paymentId: authorization.paymentId, verdict });
    }
    apply(transition);
  };

  // Shared by the reserve update and the body, so the Try runs once even if the update is lost.
  const runTry = (): Promise<ReserveOutcome> => (tryRun ??= reserveStock());

  const reserveStock = async (): Promise<ReserveOutcome> => {
    const tried = await attemptTry();
    const written = await localActivities.applyTryResult(
      tried === 'HELD'
        ? { orderId, outcome: tried, reason: null }
        : { orderId, outcome: tried, reason: finalizeReasonOf(compensationReasonForTry(tried)) },
    );
    if (written === 'stale') log.warn('saga Try result found the order elsewhere', { orderId, outcome: tried });
    const outcome = reconcileTry(tried, written);
    apply(onTryResult(state, outcome));
    return outcome;
  };

  // A retried workflow task runs the Try again, and may get another answer than the one its first run
  // wrote to the order. The order wins, or its stock would be released under a payable order, or held
  // until the deadline for a rejected one.
  const reconcileTry = (tried: ReserveOutcome, written: TryWriteResult): ReserveOutcome => {
    if (written === 'held') return 'HELD';
    if (tried === 'HELD' && written === 'stale' && patched(RELEASE_HOLD_OF_REJECTED_ORDER)) return 'ABANDONED';
    return tried;
  };

  const attemptTry = async (): Promise<ReserveOutcome> => {
    const plan = planTry(
      { startedAt: input.tryStartedAt ?? input.placedAt, tryTimeoutMs: settings.tryTimeoutMs },
      Date.now(),
    );
    if (plan.abandon) return 'ABANDONED';
    // One attempt: a resent Try could reserve where the first one was refused.
    const { tryReserve } = proxyLocalActivities<CheckoutSagaActivityFunctions>({
      scheduleToCloseTimeout: plan.timeoutMs,
      retry: { maximumAttempts: 1 },
    });
    try {
      return toReserveOutcome(await tryReserve({ orderId, lines: input.lines, holdUntil: input.holdUntil }));
    } catch (error) {
      return error instanceof ActivityFailure && error.cause instanceof TimeoutFailure ? 'TIMEOUT' : 'ERROR';
    }
  };

  setHandler(reserveUpdate, runTry);

  setHandler(
    cancelUpdate,
    async ({ by }) => {
      apply(onCancelRequested(state, by));
      await condition(() => state.step === CheckoutStep.COMPENSATED);
      return 'CANCELLED' as const;
    },
    {
      validator: (_request: { by: CancelBy }) => {
        if (!canCancel(state)) {
          throw ApplicationFailure.create({
            type: CANCEL_REJECTED_FAILURE,
            message: `cancel refused at ${state.step}`,
            details: [state.step],
            nonRetryable: true,
          });
        }
      },
    },
  );

  setHandler(paymentAuthorizedSignal, (authorization) => {
    // Runs recorded before early authorizations were kept dropped them, and must replay that way.
    if (state.step === CheckoutStep.RESERVING && !patched(KEEP_EARLY_AUTHORIZATION)) return;
    const transition = onAuthorized(state, authorization, { totalMinor: input.totalMinor, currency: input.currency });
    if (transition.ignored) {
      log.warn('payment authorization ignored', {
        orderId,
        paymentId: authorization.paymentId,
        reason: transition.ignored,
      });
    }
    apply(transition);
  });

  setHandler(stateQuery, () => viewOf(state, input.deadlineAt));

  const run = async (): Promise<CheckoutStep> => {
    if (input.mode === 'lateAuthorization') {
      const orderStatus = await activities.loadLateAuthorizationContext({ orderId });
      apply(onLateAuthorizationContext(state, orderStatus));
    } else {
      await runTry();
      const expiresInMs = Date.parse(input.deadlineAt) + settings.authGraceMs - Date.now();
      const settledInTime =
        expiresInMs > 0 && (await condition(() => state.step !== CheckoutStep.AWAITING_AUTH, expiresInMs));
      if (!settledInTime) apply(onDeadline(state));
    }

    await condition(() => SETTLED_STEPS.has(state.step) && inFlight === 0 && allHandlersFinished());
    return state.step;
  };

  // The first failure from either side ends the run: a cancellation closes it as cancelled, anything
  // else as failed.
  return await Promise.race([run(), faulted]);
}

function viewOf(state: CheckoutSagaState, deadlineAt: string): CheckoutSagaView {
  return {
    step: state.step,
    orderStatus: state.orderStatus,
    tryOutcome: state.tryOutcome,
    pendingCompensations: [...state.pending],
    deadlineAt,
  };
}
