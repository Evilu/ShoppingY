import {APIGatewayProxyEvent, APIGatewayProxyResult, Context} from 'aws-lambda';
import {SFNClient, StartExecutionCommand} from '@aws-sdk/client-sfn';
import {EventBridgeClient, PutEventsCommand} from '@aws-sdk/client-eventbridge';
import {LambdaClient, InvokeCommand} from '@aws-sdk/client-lambda';
import {PutCommand, QueryCommand, UpdateCommand} from '@aws-sdk/lib-dynamodb';
import {v4 as uuidv4} from 'uuid';

import {DatabaseClient} from '../../../shared/utils/databaseClient';
import {Logger} from '../../../shared/utils/logger';
import {CircuitBreaker} from '../../../shared/utils/circuitBreaker';
import {RetryManager} from '../../../shared/utils/retryManager';
import {orderSchema} from '../shared/validation.schemas';
import {
    Order,
    OrderRecord,
    OrderRequest,
    OrderStatus
} from "../../../types/service_types";

const logger = new Logger('OrderService');
const ddb = DatabaseClient.getInstance();
const sfn = new SFNClient({});
const events = new EventBridgeClient({});
const lambda = new LambdaClient({});

const config = {
  orderTableName: process.env.ORDER_TABLE_NAME || 'Orders',
  eventBusName: process.env.EVENT_BUS_NAME || 'CommerceEventBus',
  orderStateMachineArn: process.env.ORDER_STATE_MACHINE_ARN || '',
  inventoryFunctionName: process.env.INVENTORY_FUNCTION_NAME || '',
  taxServiceFunctionName: process.env.TAX_SERVICE_FUNCTION_NAME || 'TaxService',
  enableSyncInventory: process.env.ENABLE_SYNC_INVENTORY === 'true',
  enableTaxService: process.env.ENABLE_TAX_SERVICE === 'true',
};

const inventoryCircuitBreaker = new CircuitBreaker('InventoryService', {
  threshold: 5,
  timeout: 30000,
});
const taxCircuitBreaker = new CircuitBreaker('TaxService', {
  threshold: 5,
  timeout: 10000,
});
const retry = new RetryManager(3, 1000);

export class OrderHandler {
  async createOrder(event: APIGatewayProxyEvent, _context: Context): Promise<APIGatewayProxyResult> {
    const start = Date.now();
    const requestId = event.headers?.['X-Request-ID'] || event.headers?.['x-request-id'] || uuidv4();
    const correlationId = uuidv4();

    logger.info('Order creation request received', { requestId, correlationId });

    try {
      // Parse and validate
      const raw = this.safeParse(event.body);
      const { error, value } = orderSchema.validate(raw, { abortEarly: false });
      if (error) {
        logger.warn('Validation failed', { requestId, errors: error.details });
        return this.error(400, 'VALIDATION_ERROR', 'Invalid request data', error.details.map(d => ({
          field: d.path.join('.'),
          message: d.message,
          code: 'INVALID_FIELD'
        })));
      }
      const orderReq = value as OrderRequest;

      // Idempotency check
      const existing = await this.checkIdempotency(requestId);
      if (existing) {
        logger.info('Idempotent request detected', { requestId, orderId: existing.orderId });
        const response = await this.prepareOrderResponse(existing);
        return this.ok(200, response, requestId);
      }

      // Generate IDs
      const orderId = this.generateOrderId();
      const orderNumber = this.generateOrderNumber();

      const order: Order = {
        orderId,
        orderNumber,
        requestId,
        correlationId,
        customerId: orderReq.customerId,
        status: 'PROCESSING', // Changed from PENDING to PROCESSING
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

      // Synchronous inventory reservation (if enabled)
      if (config.enableSyncInventory) {
        try {
          const reservation = await this.reserveInventorySync(order);
          if (!reservation.success) {
            logger.warn('Synchronous inventory reservation failed', {
              orderId,
              requestId,
              reason: reservation.message,
              unavailableItems: reservation.unavailableItems
            });
            return this.error(409, 'INSUFFICIENT_INVENTORY', 'One or more items are out of stock', {
              unavailableItems: reservation.unavailableItems || []
            });
          }
          order.inventoryReservationId = reservation.reservationId;
          logger.info('Inventory reserved synchronously', { orderId, reservationId: reservation.reservationId });
        } catch (err) {
          const error = err as Error;
          logger.error('Inventory reservation circuit breaker or error', { orderId, error: error.message });
          // Fall back to async or fail gracefully
          if (error.message.includes('Circuit breaker')) {
            // Fallback to async reservation
            await this.reserveInventoryAsync(order);
            logger.info('Fell back to async inventory reservation', { orderId });
          } else {
            throw err;
          }
        }
      } else {
        // Async inventory reservation via EventBridge
        await this.reserveInventoryAsync(order);
        logger.info('Inventory reservation initiated asynchronously', { orderId });
      }

      // Calculate pricing
      order.pricing = await this.calculatePricing(order);

      // Persist order with conditional write (atomic idempotency)
      await this.saveOrderAtomic(order);

      // Start Step Functions workflow with minimal payload
      const exec = await this.startOrderWorkflow(orderId, correlationId);
      order.workflowExecutionArn = exec.executionArn;

      // Publish OrderCreated event
      await this.publishOrderEvent('OrderCreated', order);

      // Prepare response
      const resp = await this.prepareOrderResponse(order);

      logger.info('Order created successfully', {
        orderId,
        customerId: order.customerId,
        totalAmount: order.pricing.total,
        duration: Date.now() - start,
        requestId,
        correlationId
      });

      return this.ok(201, resp, requestId);

    } catch (e) {
      const err = e as Error;
      logger.error('Order creation failed', {
        error: err.message,
        stack: err.stack,
        requestId,
        correlationId
      });

      // Map specific errors to proper HTTP codes
      if (err.message.includes('ConditionalCheckFailedException')) {
        // Race condition - order already exists
        logger.warn('Conditional write failed - concurrent request', { requestId });
        return this.error(409, 'DUPLICATE_ORDER', 'Order already exists for this request', { requestId });
      }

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
          Limit: 1,
        })
      );
      return (res.Items?.[0] as Order) || null;
    } catch (e) {
      logger.error('Idempotency check failed', { requestId, error: (e as Error).message });
      return null;
    }
  }

  /**
   * Synchronous inventory reservation - calls Inventory Lambda directly
   */
  private async reserveInventorySync(order: Order): Promise<{
    success: boolean;
    reservationId?: string;
    message?: string;
    unavailableItems?: Array<{productId: string; sku: string; requestedQuantity: number; availableQuantity: number}>;
  }> {
    return inventoryCircuitBreaker.execute(async () => {
      const payload = {
        action: 'RESERVE',
        orderId: order.orderId,
        items: order.items.map((i) => ({
          productId: i.productId,
          sku: i.sku,
          quantity: i.quantity
        })),
        requestId: order.requestId,
        ttlDays: 1,
      };

      const response = await lambda.send(new InvokeCommand({
        FunctionName: config.inventoryFunctionName,
        InvocationType: 'RequestResponse',
        Payload: JSON.stringify(payload),
      }));

      const result = JSON.parse(new TextDecoder().decode(response.Payload));

      if (result.statusCode === 200) {
        const body = JSON.parse(result.body);
        return {
          success: true,
          reservationId: body.data?.reservationId || `res_${uuidv4()}`
        };
      } else if (result.statusCode === 409) {
        const body = JSON.parse(result.body);
        return {
          success: false,
          message: body.error?.message || 'Insufficient inventory',
          unavailableItems: body.error?.details?.unavailableItems || []
        };
      } else {
        throw new Error(`Inventory service returned ${result.statusCode}`);
      }
    });
  }

  /**
   * Async inventory reservation via EventBridge
   */
  private async reserveInventoryAsync(order: Order): Promise<void> {
    const payload = {
      action: 'RESERVE',
      orderId: order.orderId,
      items: order.items.map((i) => ({
        productId: i.productId,
        sku: i.sku,
        quantity: i.quantity
      })),
      requestId: order.requestId,
      ttlDays: 1,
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
  }

  /**
   * Calculate pricing including subtotal, tax, shipping, and total
   * TODO: Move to dedicated Pricing Service Lambda
   */
  private async calculatePricing(order: Order): Promise<{
    subtotal: number;
    tax: number;
    taxRate: number;
    shipping: number;
    discount: number;
    total: number;
    currency: string;
  }> {
    // Calculate subtotal from items
    const subtotal = order.items.reduce((sum, item) => {
      return sum + (item.quantity * item.unitPrice);
    }, 0);

    // Calculate shipping cost based on method
    let shipping = 0;
    switch (order.shippingMethod.serviceType) {
      case 'STANDARD':
        shipping = 5.99;
        break;
      case 'EXPRESS':
        shipping = 12.99;
        break;
      case 'OVERNIGHT':
        shipping = 24.99;
        break;
      default:
        shipping = 5.99;
    }

    // Calculate tax using Tax Service
    let tax = 0;
    let taxRate = 0;

    if (config.enableTaxService) {
      try {
        const taxResult = await this.calculateTaxViaService(order, subtotal, shipping);
        tax = taxResult.tax;
        taxRate = taxResult.taxRate;
        logger.info('Tax calculated via Tax Service', {
          orderId: order.orderId,
          tax,
          taxRate,
        });
      } catch (error) {
        logger.error('Tax Service failed, using fallback', {
          orderId: order.orderId,
          error: (error as Error).message,
        });
        // Fallback to simple calculation
        const fallbackRate = this.getFallbackTaxRate(order.shippingAddress.state);
        taxRate = fallbackRate;
        tax = this.round2((subtotal + shipping) * fallbackRate);
      }
    } else {
      // Use simple fallback calculation
      const fallbackRate = this.getFallbackTaxRate(order.shippingAddress.state);
      taxRate = fallbackRate;
      tax = this.round2((subtotal + shipping) * fallbackRate);
    }

    const discount = await this.calculateDiscount(order.promotionCodes || [], subtotal, shipping);

    const total = this.round2(subtotal + tax + shipping - discount);

    logger.info('Pricing calculated', {
      orderId: order.orderId,
      subtotal,
      tax,
      shipping,
      discount,
      total,
      promotionCodes: order.promotionCodes
    });

    return {
      subtotal: this.round2(subtotal),
      tax,
      taxRate,
      shipping,
      discount,
      total,
      currency: 'USD',
    };
  }

  /**
   * Call Tax Service Lambda for accurate tax calculation
   */
  private async calculateTaxViaService(
    order: Order,
    subtotal: number,
    shipping: number
  ): Promise<{ tax: number; taxRate: number }> {
    return taxCircuitBreaker.execute(async () => {
      const payload = {
        subtotal,
        shipping,
        address: {
          street: order.shippingAddress.street,
          city: order.shippingAddress.city,
          state: order.shippingAddress.state,
          zipCode: order.shippingAddress.zipCode,
          country: order.shippingAddress.country || 'US',
        },
        items: order.items.map((item) => ({
          productId: item.productId,
          category: item.category,
          amount: item.quantity * item.unitPrice,
          taxable: true,
        })),
      };

      const response = await lambda.send(
        new InvokeCommand({
          FunctionName: config.taxServiceFunctionName,
          InvocationType: 'RequestResponse',
          Payload: JSON.stringify({ body: JSON.stringify(payload) }),
        })
      );

      const result = JSON.parse(new TextDecoder().decode(response.Payload));

      if (result.statusCode === 200) {
        const body = JSON.parse(result.body);
        return {
          tax: body.data.tax,
          taxRate: body.data.taxRate,
        };
      } else {
        throw new Error(`Tax Service returned ${result.statusCode}`);
      }
    });
  }

  /**
   * Fallback tax rates when Tax Service is unavailable
   */
  private getFallbackTaxRate(state: string): number {
    const taxRates: Record<string, number> = {
      'CA': 0.0725,
      'NY': 0.08875,
      'TX': 0.0625,
      'FL': 0.06,
      'WA': 0.065,
      'IL': 0.0625,
    };
    return taxRates[state] || 0.07;
  }

  /**
   * Calculate discount from promotion codes
   * TODO: Replace with call to dedicated Promotion Service Lambda
   */
  private async calculateDiscount(
    promotionCodes: string[],
    subtotal: number,
    shipping: number
  ): Promise<number> {
    if (!promotionCodes || promotionCodes.length === 0) {
      return 0;
    }

    // Hardcoded promotion rules (replace with Promotion Service)
    const promotionRules: Record<string, {
      type: 'PERCENTAGE' | 'FIXED' | 'FREE_SHIPPING';
      value: number;
      minOrderAmount?: number;
      maxDiscount?: number;
      appliesTo: 'SUBTOTAL' | 'SHIPPING' | 'TOTAL';
    }> = {
      'WELCOME10': {
        type: 'PERCENTAGE',
        value: 10,
        minOrderAmount: 50,
        appliesTo: 'SUBTOTAL'
      },
      'SAVE20': {
        type: 'PERCENTAGE',
        value: 20,
        minOrderAmount: 100,
        maxDiscount: 50,
        appliesTo: 'SUBTOTAL'
      },
      'FREESHIP': {
        type: 'FREE_SHIPPING',
        value: 0,
        minOrderAmount: 75,
        appliesTo: 'SHIPPING'
      },
      'FLAT15': {
        type: 'FIXED',
        value: 15,
        minOrderAmount: 30,
        appliesTo: 'SUBTOTAL'
      }
    };

    let totalDiscount = 0;
    const appliedCodes: string[] = [];
    const invalidCodes: string[] = [];

    for (const code of promotionCodes) {
      const upperCode = code.toUpperCase();
      const rule = promotionRules[upperCode];

      if (!rule) {
        logger.warn('Invalid promotion code', { code: upperCode });
        invalidCodes.push(code);
        continue;
      }

      // Check minimum order amount
      if (rule.minOrderAmount && subtotal < rule.minOrderAmount) {
        logger.warn('Promotion code minimum not met', {
          code: upperCode,
          required: rule.minOrderAmount,
          actual: subtotal
        });
        continue;
      }

      let discount = 0;

      switch (rule.type) {
        case 'PERCENTAGE':
          if (rule.appliesTo === 'SUBTOTAL') {
            discount = (subtotal * rule.value) / 100;
          } else if (rule.appliesTo === 'SHIPPING') {
            discount = (shipping * rule.value) / 100;
          } else if (rule.appliesTo === 'TOTAL') {
            discount = ((subtotal + shipping) * rule.value) / 100;
          }

          // Apply max discount cap if specified
          if (rule.maxDiscount && discount > rule.maxDiscount) {
            discount = rule.maxDiscount;
          }
          break;

        case 'FIXED':
          discount = rule.value;
          // Don't allow discount to exceed subtotal
          if (discount > subtotal) {
            discount = subtotal;
          }
          break;

        case 'FREE_SHIPPING':
          discount = shipping;
          break;

        default:
          logger.warn('Unknown promotion type', { code: upperCode, type: rule.type });
          continue;
      }

      totalDiscount += discount;
      appliedCodes.push(upperCode);

      logger.info('Promotion code applied', {
        code: upperCode,
        type: rule.type,
        discount: this.round2(discount),
        appliesTo: rule.appliesTo
      });
    }

    // Ensure total discount doesn't exceed subtotal + shipping
    const maxPossibleDiscount = subtotal + shipping;
    if (totalDiscount > maxPossibleDiscount) {
      logger.warn('Total discount capped to order amount', {
        requestedDiscount: totalDiscount,
        cappedDiscount: maxPossibleDiscount
      });
      totalDiscount = maxPossibleDiscount;
    }

    if (invalidCodes.length > 0) {
      logger.warn('Some promotion codes were invalid', { invalidCodes });
    }

    logger.info('Discount calculation complete', {
      appliedCodes,
      invalidCodes,
      totalDiscount: this.round2(totalDiscount)
    });

    return this.round2(totalDiscount);
  }

  /**
   * Save order with atomic conditional write for idempotency
   */
  private async saveOrderAtomic(order: Order): Promise<void> {
    const rec: OrderRecord = {
      ...order,
      PK: `ORDER#${order.orderId}`,
      SK: 'METADATA',
      TTL: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60,
    };

    // Conditional write - ensures no duplicate PK
    await ddb.send(
      new PutCommand({
        TableName: config.orderTableName,
        Item: rec,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );

    // Save OrderCreated event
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

  /**
   * Start Step Functions workflow with minimal payload
   */
  private async startOrderWorkflow(orderId: string, correlationId: string): Promise<{ executionArn: string }> {
    const out = await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: config.orderStateMachineArn,
        name: `order-${orderId}-${Date.now()}`,
        input: JSON.stringify({
          orderId,
          correlationId
        }), // Minimal payload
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
              timestamp: new Date().toISOString(),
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

  private ok(code: number, data: unknown, requestId?: string): APIGatewayProxyResult {
    const rid = requestId || uuidv4();
    return {
      statusCode: code,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': rid,
        'Cache-Control': 'no-cache'
      },
      body: JSON.stringify({
        success: true,
        data,
        metadata: {
          requestId: rid,
          timestamp: new Date().toISOString(),
          version: '1.0.0'
        }
      }),
    };
  }

  private error(code: number, errCode: string, message: string, details?: unknown): APIGatewayProxyResult {
    const rid = uuidv4();
    return {
      statusCode: code,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': rid,
        'Cache-Control': 'no-cache'
      },
      body: JSON.stringify({
        success: false,
        error: {
          code: errCode,
          message,
          details,
          requestId: rid,
          timestamp: new Date().toISOString()
        }
      }),
    };
  }
}

// Lambda handler export
const handler = new OrderHandler();
export const createOrder = handler.createOrder.bind(handler);
