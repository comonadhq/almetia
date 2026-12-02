import {
  type AlmetiaDb,
  type SpaceClaims,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { currentRequestContext, logError } from "@almetia/logger";
import {
  Cause,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
} from "effect";

export class DbTransactionError extends Data.TaggedError("DbTransactionError")<{
  readonly message: string;
}> {}

export class UnauthorizedError extends Data.TaggedError("UnauthorizedError")<{
  readonly message: string;
}> {}

export class ForbiddenError extends Data.TaggedError("ForbiddenError")<{
  readonly message: string;
  readonly reason?: string;
}> {}

export class NotFoundError extends Data.TaggedError("NotFoundError")<{
  readonly message: string;
}> {}

export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly message: string;
}> {}

export class ExternalServiceError extends Data.TaggedError(
  "ExternalServiceError",
)<{
  readonly service: string;
  readonly message: string;
}> {}

export type DomainError =
  | DbTransactionError
  | UnauthorizedError
  | ForbiddenError
  | NotFoundError
  | ValidationError
  | ExternalServiceError;

export class SpaceDbService extends Context.Tag(
  "@almetia/runtime/SpaceDbService",
)<SpaceDbService, SpaceDb>() {}

export function makeSpaceDbLayer(
  spaceDb: SpaceDb,
): Layer.Layer<SpaceDbService> {
  return Layer.succeed(SpaceDbService, spaceDb);
}

class RollbackWithCause<E> extends Error {
  readonly causeValue: Cause.Cause<E>;
  constructor(causeValue: Cause.Cause<E>) {
    super("rollback");
    this.causeValue = causeValue;
  }
}

export type { SpaceClaims } from "@almetia/db";

export function withSpaceTxEffect<A, E>(
  claims: SpaceClaims,
  run: (tx: AlmetiaDb) => Effect.Effect<A, E>,
): Effect.Effect<A, E | DbTransactionError, SpaceDbService> {
  return Effect.flatMap(SpaceDbService, (spaceDb) =>
    Effect.async<A, E | DbTransactionError>((resume) => {
      let activeFiber: Fiber.RuntimeFiber<A, E> | undefined;
      let interrupted = false;

      const txPromise = withSpaceTransaction(spaceDb, claims, async (tx) => {
        if (interrupted) {
          throw new RollbackWithCause<E>(Cause.empty);
        }
        const fiber = Effect.runFork(run(tx));
        activeFiber = fiber;
        const exit = await Effect.runPromise(Fiber.await(fiber));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        throw new RollbackWithCause<E>(exit.cause);
      });

      txPromise.then(
        (value) => {
          resume(Effect.succeed(value));
        },
        (err: unknown) => {
          if (err instanceof RollbackWithCause) {
            const causeValue: Cause.Cause<E> = err.causeValue;
            resume(Effect.failCause(causeValue));
            return;
          }
          const msg =
            err instanceof Error ? err.message : "Database transaction failed";
          resume(Effect.fail(new DbTransactionError({ message: msg })));
        },
      );

      return Effect.gen(function* () {
        interrupted = true;
        if (activeFiber !== undefined) {
          yield* Fiber.interrupt(activeFiber);
        }
        yield* Effect.promise(() => txPromise.catch(() => undefined));
      });
    }),
  );
}

export type BoundaryResult<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly kind: "failure"; readonly error: E }
  | {
      readonly ok: false;
      readonly kind: "defect";
      readonly correlationId: string;
    };

export async function runDomainEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  layer: Layer.Layer<R>,
): Promise<BoundaryResult<A, E>> {
  const exit = await Effect.runPromiseExit(Effect.provide(effect, layer));
  if (Exit.isSuccess(exit)) {
    return { ok: true, value: exit.value };
  }
  const failure = Cause.failureOption(exit.cause);
  if (Option.isSome(failure)) {
    return { ok: false, kind: "failure", error: failure.value };
  }
  const correlationId = currentRequestContext()?.correlationId ?? "unknown";
  logError("runtime.defect", {
    correlationId,
    cause: Cause.pretty(exit.cause),
  });
  return { ok: false, kind: "defect", correlationId };
}

export type PlainEffectResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

export async function runPlainEffect<A, E>(
  effect: Effect.Effect<A, E>,
): Promise<PlainEffectResult<A>> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    return { ok: true, value: exit.value };
  }
  const failure = Cause.failureOption(exit.cause);
  if (Option.isSome(failure)) {
    const err = failure.value;
    if (
      typeof err === "object" &&
      err !== null &&
      "message" in err &&
      typeof err.message === "string"
    ) {
      return { ok: false, message: err.message };
    }
  }
  return { ok: false, message: Cause.pretty(exit.cause) };
}
