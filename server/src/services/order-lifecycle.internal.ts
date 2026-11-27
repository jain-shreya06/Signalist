import type { ClientSession } from "mongoose";
import type { OrderLifecycleExecutionResult } from "./order-lifecycle.service.js";

export type OrderLifecycleFillInput = Readonly<{
  userId: unknown;
  orderId: unknown;
  eligibility: unknown;
}>;

type FillOperation = (
  input: OrderLifecycleFillInput,
  session: ClientSession,
) => Promise<OrderLifecycleExecutionResult>;

const fillOperations = new WeakMap<object, FillOperation>();

export function registerOrderLifecycleFillOperation(
  service: object,
  operation: FillOperation,
): void {
  fillOperations.set(service, operation);
}

export async function fillPendingOrderForCoordinatedExecution(
  service: object,
  input: OrderLifecycleFillInput,
  session: ClientSession,
): Promise<OrderLifecycleExecutionResult> {
  const operation = fillOperations.get(service);
  if (!operation) return { kind: "persistence_failure" };
  return operation(input, session);
}