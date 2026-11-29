import type { ClientSession } from "mongoose";
import type { OrderLifecycleExecutionResult } from "./order-lifecycle.service.js";

export type OrderLifecycleFillInput = Readonly<{
  userId: unknown;
  orderId: unknown;
  eligibility: unknown;
}>;

export type ConditionalOrderLifecycleFillInput = Readonly<{
  orderId: unknown;
  orderType: unknown;
  event: unknown;
  executedAt: unknown;
}>;

type FillOperation = (
  input: OrderLifecycleFillInput,
  session: ClientSession,
) => Promise<OrderLifecycleExecutionResult>;

type ConditionalFillOperation = (
  input: ConditionalOrderLifecycleFillInput,
  session: ClientSession,
) => Promise<OrderLifecycleExecutionResult>;

const fillOperations = new WeakMap<object, FillOperation>();
const conditionalFillOperations = new WeakMap<object, ConditionalFillOperation>();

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

export function registerOrderLifecycleConditionalFillOperation(
  service: object,
  operation: ConditionalFillOperation,
): void {
  conditionalFillOperations.set(service, operation);
}

export async function fillPendingConditionalOrderForBackgroundProcessing(
  service: object,
  input: ConditionalOrderLifecycleFillInput,
  session: ClientSession,
): Promise<OrderLifecycleExecutionResult> {
  const operation = conditionalFillOperations.get(service);
  if (!operation) return { kind: "persistence_failure" };
  return operation(input, session);
}