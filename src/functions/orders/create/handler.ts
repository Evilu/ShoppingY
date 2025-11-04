import {APIGatewayProxyEvent, APIGatewayProxyResult, Context} from 'aws-lambda';
import {SFNClient, StartExecutionCommand} from '@aws-sdk/client-sfn';
import {EventBridgeClient, PutEventsCommand} from '@aws-sdk/client-eventbridge';
import {PutCommand, QueryCommand, UpdateCommand} from '@aws-sdk/lib-dynamodb';
import {v4 as uuidv4} from 'uuid';

import {DatabaseClient} from '../../../shared/utils/databaseClient';
import {Logger} from '../../../shared/utils/logger';
import {CircuitBreaker} from '../../../shared/utils/circuitBreaker';
import {RetryManager} from '../../../shared/utils/retryManager';
import {orderSchema} from '../shared/validation.schemas';
import {
    Address,
    Order,
    OrderItem,
    OrderRecord,
    OrderRequest,
    OrderStatus,
    Pricing,
    ShippingMethod,
    ShippingServiceType
} from "../../../types/service_types";

const logger = new Logger('OrderService');
const ddb = DatabaseClient.getInstance();
const sfn = new SFNClient({});
const events = new EventBridgeClient({});

const config = {
  orderTableName: process.env.ORDER_TABLE_NAME || 'Orders',
  eventBusName: process.env.EVENT_BUS_NAME || 'CommerceEventBus',
  orderStateMachineArn: process.env.ORDER_STATE_MACHINE_ARN || '',
};

const inventoryCircuitBreaker = new CircuitBreaker('InventoryService', {
  threshold: 5,
  timeout: 60000,
});
const retry = new RetryManager(3, 1000);

export class OrderHandler {
  async createOrder(event: APIGatewayProxyEvent, _context: Context): Promise<APIGatewayProxyResult> {
    const start = Date.now();
    const requestId = event.headers?.['X-Request-ID'] || uuidv4();
    const correlationId = uuidv4();

    logger.info('Order creation request received', { requestId, correlationId });

    try {

      const raw = this.safeParse(event.body);
      const { error, value } = orderSchema.validate(raw, { abortEarly: false });
      if (error) {
        logger.warn('Validation failed', { requestId, errors: error.details });
        return this.error(400, 'VALIDATION_ERROR', 'Invalid request data', error.details);
      }
      const orderReq = value as OrderRequest;

      // Idempotency
      const existing = await this.checkIdempotency(requestId);
      if (existing) {
        logger.info('Idempotent request detected', { requestId, orderId: existing.orderId });
        return this.ok(200, existing);
      }


      const orderId = this.generateOrderId();
      const orderNumber = this.generateOrderNumber();
      const order: Order = {
        orderId,
        orderNumber,
        requestId,
        correlationId,
        customerId: orderReq.customerId,
        status: 'PENDING',
        items: orderReq.items,
        shippingAddress: orderReq.shippingAddress,
        billingAddress: orderReq.billingAddress,
        paymentMethod: orderReq.paymentMethod,
        shippingMethod: orderReq.shippingMethod,
        promotionCodes: orderReq.promotionCodes || [],
        metadata: orderReq.metadata || {},
        preferences: orderReq.preferences || {},
        timestamps: { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        events: [],
      };


      const reservation = await this.reserveInventory(order);
      if (!reservation.success) throw new Error(reservation.message || 'Inventory reservation failed');
      order.inventoryReservationId = reservation.reservationId;

      // Pricing
      order.pricing = await this.calculatePricing(order);

      // Persist
      await this.saveOrder(order);

      // Orchestrate
      const exec = await this.startOrderWorkflow(order);
      order.workflowExecutionArn = exec.executionArn;

      // Publish event
      await this.publishOrderEvent('OrderCreated', order);

      // Response
      const resp = await this.prepareOrderResponse(order);
      logger.info('Order created successfully', {
        orderId,
        customerId: order.customerId,
        totalAmount: order.pricing.total,
        duration: Date.now() - start,
      });
      return this.ok(201, resp);
    } catch (e) {
      const err = e as Error;
      logger.error('Order creation failed', { error: err.message, stack: err.stack, requestId, correlationId });
      return this.error(500, 'INTERNAL_ERROR', 'An unexpected error occurred', { requestId });
    }
  }

  private safeParse(body?: string | null): unknown {
    if (!body) return {};
    try {
      return JSON.parse(body);
    } catch {
      return {};
    }
  }

  private async checkIdempotency(requestId: string): Promise<Order | null> {
    try {
      const res = await ddb.send(
        new QueryCommand({
          TableName: config.orderTableName,
          IndexName: 'RequestIdIndex',
          KeyConditionExpression: 'requestId = :r',
          ExpressionAttributeValues: { ':r': requestId },
        })
      );
      return (res.Items?.[0] as Order) || null;
    } catch (e) {
      logger.error('Idempotency check failed', { requestId, error: (e as Error).message });
      return null;
    }
  }

  private async reserveInventory(order: Order): Promise<{ success: boolean; reservationId?: string; message?: string }> {
    return inventoryCircuitBreaker.execute(async () => {
      // Call the improved inventory service with RESERVE action
      const payload = {
        action: 'RESERVE',
        orderId: order.orderId,
        items: order.items.map((i) => ({
          productId: i.productId,
          sku: i.sku,
          quantity: i.quantity
        })),
        requestId: order.requestId,
        ttlDays: 1, // Reservation expires in 1 day
      };

      await events.send(
        new PutEventsCommand({
          Entries: [
            {
              Source: 'OrderService',
              DetailType: 'InventoryReservationRequested',
              Detail: JSON.stringify(payload),
              EventBusName: config.eventBusName,
            },
          ],
        })
      );

      // For synchronous flow, you would call the inventory Lambda directly
      // const response = await lambda.invoke({ FunctionName: 'InventoryFunction', Payload: JSON.stringify(payload) });

      return { success: true, reservationId: `res_${uuidv4()}` };
    });
  }

  private async calculatePricing(order: Order): Promise<Pricing> {
    const subtotal = order.items.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    const discount = await this.calculateDiscount(order.promotionCodes ?? [], subtotal);
    const tax = await this.calculateTax(order.shippingAddress, subtotal - discount);
    const shipping = await this.calculateShipping(order.shippingMethod, order.items);
    return {
      subtotal: this.round2(subtotal),
      discount: this.round2(discount),
      tax: this.round2(tax),
      shipping: this.round2(shipping),
      total: this.round2(subtotal - discount + tax + shipping),
      currency: 'USD',
    };
  }

  private async calculateDiscount(promo: string[], subtotal: number): Promise<number> {
    if (promo.length === 0) return 0;
    if (promo.includes('SUMMER20')) return subtotal * 0.2;
    return 0;
  }

  private async calculateTax(address: Address, taxableAmount: number): Promise<number> {
    const rates: Record<string, number> = { NY: 0.08, CA: 0.0725, TX: 0.0625, FL: 0.06 };
    return taxableAmount * (rates[address.state] ?? 0.05);
  }

  private async calculateShipping(shipping: ShippingMethod, items: OrderItem[]): Promise<number> {
    const rates: Record<ShippingServiceType, number> = { STANDARD: 5.99, EXPRESS: 15.99, OVERNIGHT: 29.99 };
    const subtotal = items.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    if (subtotal > 100 && shipping.serviceType === 'STANDARD') return 0;
    return rates[shipping.serviceType];
  }

  private async saveOrder(order: Order): Promise<void> {
    const rec: OrderRecord = {
      ...order,
      PK: `ORDER#${order.orderId}`,
      SK: 'METADATA',
      TTL: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60,
    };
    await ddb.send(
      new PutCommand({
        TableName: config.orderTableName,
        Item: rec,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
    await this.saveOrderEvent(order.orderId, 'OrderCreated', order);
  }

  private async saveOrderEvent(orderId: string, eventType: string, payload: unknown): Promise<void> {
    await ddb.send(
      new PutCommand({
        TableName: config.orderTableName,
        Item: {
          PK: `ORDER#${orderId}`,
          SK: `EVENT#${new Date().toISOString()}`,
          eventType,
          payload,
          timestamp: new Date().toISOString(),
        },
      })
    );
  }

  private async startOrderWorkflow(order: Order): Promise<{ executionArn: string }> {
    const out = await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: config.orderStateMachineArn,
        name: `order-${order.orderId}-${Date.now()}`,
        input: JSON.stringify({ order, correlationId: order.correlationId }),
      })
    );
    return { executionArn: out.executionArn! };
  }

  private async publishOrderEvent(eventType: string, order: Order): Promise<void> {
    await events.send(
      new PutEventsCommand({
        Entries: [
          {
            Source: 'OrderService',
            DetailType: eventType,
            Detail: JSON.stringify({
              orderId: order.orderId,
              customerId: order.customerId,
              orderNumber: order.orderNumber,
              totalAmount: order.pricing?.total,
              status: order.status,
              correlationId: order.correlationId,
            }),
            EventBusName: config.eventBusName,
          },
        ],
      })
    );
  }

  private async prepareOrderResponse(order: Order): Promise<unknown> {
    return {
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      status: order.status,
      customerId: order.customerId,
      items: order.items.map((it) => ({
        ...it,
        subtotal: this.round2(it.quantity * it.unitPrice),
        status: 'CONFIRMED',
      })),
      pricing: order.pricing!,
      invoice: {
        invoiceId: `inv_${uuidv4()}`,
        invoiceNumber: `INV-${order.orderNumber}`,
        downloadUrl: `https://api.commerce-platform.com/api/v1/invoices/inv_${order.orderId}/download`,
        issuedAt: new Date().toISOString(),
      },
      payment: {
        paymentId: `pay_${uuidv4()}`,
        status: 'AUTHORIZED',
        amount: order.pricing!.total,
        currency: order.pricing!.currency,
        provider: order.paymentMethod.provider,
        authorizedAt: new Date().toISOString(),
      },
      shipping: {
        shippingId: `ship_${uuidv4()}`,
        carrier: order.shippingMethod.carrier,
        serviceType: order.shippingMethod.serviceType,
        trackingNumber: null,
        estimatedDelivery: this.calculateEstimatedDelivery(order.shippingMethod.estimatedDays ?? 5),
        status: 'PENDING',
      },
      timestamps: order.timestamps,
      links: {
        self: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}`,
        cancel: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}/cancel`,
        invoice: `https://api.commerce-platform.com/api/v1/invoices/${order.orderId}`,
        tracking: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}/tracking`,
      },
    };
  }


  private async updateOrderStatus(orderId: string, status: OrderStatus): Promise<void> {
    await ddb.send(
      new UpdateCommand({
        TableName: config.orderTableName,
        Key: { PK: `ORDER#${orderId}`, SK: 'METADATA' },
        UpdateExpression: 'SET #status = :s, #updatedAt = :u',
        ExpressionAttributeNames: { '#status': 'status', '#updatedAt': 'updatedAt' },
        ExpressionAttributeValues: { ':s': status, ':u': new Date().toISOString() },
      })
    );
  }

  private generateOrderId(): string {
    return `ord_${uuidv4().replace(/-/g, '')}`;
  }
  private generateOrderNumber(): string {
    const y = new Date().getFullYear();
    const r = Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0');
    return `ORD-${y}-${r}`;
  }
  private calculateEstimatedDelivery(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return d.toISOString().split('T')[0];
  }
  private round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private ok(code: number, data: unknown): APIGatewayProxyResult {
    const rid = uuidv4();
    return {
      statusCode: code,
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': rid, 'Cache-Control': 'no-cache' },
      body: JSON.stringify({ success: true, data, metadata: { requestId: rid, timestamp: new Date().toISOString(), version: '1.0.0' } }),
    };
  }
  private error(code: number, errCode: string, message: string, details?: unknown): APIGatewayProxyResult {
    const rid = uuidv4();
    return {
      statusCode: code,
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': rid, 'Cache-Control': 'no-cache' },
      body: JSON.stringify({ success: false, error: { code: errCode, message, details, requestId: rid, timestamp: new Date().toISOString() } }),
    };
  }
}
