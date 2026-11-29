import { Types } from "mongoose";
import { Order, ensureOrderIndexes, type OrderDocument } from "../models/order.model.js";
import { ensureOrderIdempotencyIndexes, orderIdempotencyRepository } from "../models/order-idempotency.model.js";
import { orderIdempotencyService } from "./order-idempotency.service.js";
import { withMongoTransaction } from "./mongo-transaction.service.js";
import { initializePortfolio } from "./portfolio-initialization.service.js";
import { portfolioPersistence } from "./portfolio-persistence.service.js";
import { positionPersistence } from "./position-persistence.service.js";
import { createLimitOrderService } from "./limit-order.service.js";
import { notificationPersistence } from "./notification-persistence.service.js";
import { backgroundJobPersistence } from "./background-job-persistence.service.js";

export const limitOrderService = createLimitOrderService({
  ensureOrderIndexes,
  ensureIdempotencyIndexes: ensureOrderIdempotencyIndexes,
  ensureNotificationIndexes: notificationPersistence.prepare,
  persistNotification: notificationPersistence.createEventInTransaction,
  prepareReservations: async () => {
    await Promise.all([portfolioPersistence.prepare(), positionPersistence.prepare()]);
  },
  withTransaction: withMongoTransaction,
  initializePortfolio,
  claimIdempotency: (userId, key, request) => orderIdempotencyService.claim(userId, key, request),
  startClaimHeartbeat: (claim) => orderIdempotencyService.startHeartbeat(claim),
  makeClaimRetryable: (claim) => orderIdempotencyService.makeRetryable(claim),
  markClaimUncertain: (claim) => orderIdempotencyService.markUncertain(claim),
  findIdempotencyByIdentity: (userId, key, session) =>
    orderIdempotencyRepository.findByIdentity(userId, key, session),
  markCompleted: (claim, reference, session) => orderIdempotencyService.markCompleted(claim, reference, session),
  markRejected: (claim, code, session) => orderIdempotencyService.markRejected(claim, code, session),
  createOrder: async (fields, session) => {
    const [order] = await Order.create([{
      ...fields,
      ...(fields.idempotencyRecordId === undefined
        ? {}
        : { idempotencyRecordId: new Types.ObjectId(fields.idempotencyRecordId) }),
    }], { session });
    return order as OrderDocument;
  },
  findOrder: (orderId, userId, session) => {
    let query = Order.findOne({ _id: orderId, userId });
    if (session) query = query.session(session);
    return query.exec();
  },
  findOrderById: (orderId) => Order.findById(orderId).exec(),
  prepareBackgroundQueue: backgroundJobPersistence.prepare,
  enqueueOrderExpiryInTransaction: (orderId, scheduledAt, session) =>
    backgroundJobPersistence.enqueueOrderExpiryInTransaction(orderId, scheduledAt, session),
  findOrderForIdempotency: (userId, recordId, session) =>
    Order.findOne({ userId, idempotencyRecordId: recordId }).session(session).exec(),
  listOrders: (userId) => Order.find({ userId }).sort({ createdAt: -1, _id: -1 }).exec(),
  findExpiredOrders: (userId, now, query, session) => {
    const filter = {
      userId,
      orderType: { $in: ["LIMIT", "STOP_LOSS"] },
      status: "PENDING",
      expiresAt: { $lte: now },
      ...(query?.orderId === undefined ? {} : { _id: query.orderId }),
    };
    let orderQuery = Order.find(filter).sort({ expiresAt: 1, _id: 1 });
    if (session) orderQuery = orderQuery.session(session);
    return orderQuery.exec();
  },
  transitionPending: async (orderId, userId, status, at, session) => {
    const expiryGuard = status === "EXPIRED" ? { expiresAt: { $lte: at } } : {};
    const lifecycleFields = status === "EXPIRED" ? { expiredAt: at } : { cancelledAt: at };
    const result = await Order.updateOne(
      {
        _id: orderId,
        userId,
        orderType: { $in: ["LIMIT", "STOP_LOSS"] },
        status: "PENDING",
        filledQuantity: 0,
        ...expiryGuard,
      },
      { $set: { status, ...lifecycleFields } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 1;
  },
  transitionInactiveBracketChildren: async (input, session) => {
    const lifecycleFields = input.status === "EXPIRED" ? { expiredAt: input.at } : { cancelledAt: input.at };
    const result = await Order.updateMany(
      {
        userId: input.userId,
        bracketId: input.bracketId,
        bracketParentOrderId: input.parentOrderId,
        _id: { $in: [input.takeProfitOrderId, input.stopLossOrderId] },
        bracketRole: { $in: ["TAKE_PROFIT", "STOP_LOSS"] },
        bracketActive: false,
        status: "PENDING",
        filledQuantity: 0,
      },
      { $set: { status: input.status, ...lifecycleFields } },
      { session, runValidators: true },
    ).exec();
    return result.modifiedCount === 2;
  },
  reserveCash: (_userId, amountPaise, session) =>
    portfolioPersistence.reserveAvailableCash(_userId, amountPaise, session),
  releaseCash: (_userId, amountPaise, session) =>
    portfolioPersistence.releaseReservedCash(_userId, amountPaise, session),
  reserveShares: (input, session) => positionPersistence.reserveShares(input, session),
  releaseShares: (input, session) => positionPersistence.releaseReservedShares(input, session),
  now: () => new Date(),
});