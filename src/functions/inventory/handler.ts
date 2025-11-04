import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { UpdateCommand, PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { v4 as uuidv4 } from 'uuid';
import { DatabaseClient } from '../../shared/utils/databaseClient';
import { Logger } from '../../shared/utils/logger';

type InventoryAction = 'CHECK' | 'RESERVE' | 'RELEASE' | 'ADJUST';

interface BaseRequest {
  action: InventoryAction;
}

interface InventoryItemRequest {
  productId: string;
  sku?: string;
  quantity: number;
}

interface ReserveRequest extends BaseRequest {
  action: 'RESERVE';
  orderId: string;
  items: InventoryItemRequest[];
  requestId?: string;
  ttlDays?: number;
}

interface CheckRequest extends BaseRequest {
  action: 'CHECK';
  items: InventoryItemRequest[];
}

interface ReleaseRequest extends BaseRequest {
  action: 'RELEASE';
  reservationId: string;
}

interface AdjustRequest extends BaseRequest {
  action: 'ADJUST';
  productId: string;
  delta: number;
  sku?: string;
}

const logger = new Logger('InventoryService');
const ddb = DatabaseClient.getInstance();

const config = {
  inventoryTable: process.env.INVENTORY_TABLE_NAME || 'Inventory',
  reservationsTable: process.env.INVENTORY_RESERVATIONS_TABLE || 'InventoryReservations',
};

export class InventoryHandler {
  async handle(event: APIGatewayProxyEvent, _context: Context): Promise<APIGatewayProxyResult> {
    const body = this.safeParse(event.body) as BaseRequest;
    const action = (body?.action ?? '').toUpperCase() as InventoryAction;
    try {
      switch (action) {
        case 'CHECK':
          return this.ok(200, await this.checkAvailability(body as CheckRequest));
        case 'RESERVE':
          return this.ok(201, await this.reserve(body as ReserveRequest));
        case 'RELEASE':
          return this.ok(200, await this.release(body as ReleaseRequest));
        case 'ADJUST':
          return this.ok(200, await this.adjustStock(body as AdjustRequest));
        default:
          return this.error(400, 'INVALID_ACTION', 'Unsupported inventory action');
      }
    } catch (err) {
      const e = err as Error;
      logger.error('Inventory handler error', { message: e.message, stack: e.stack, payload: body });
      return this.error(500, 'INVENTORY_ERROR', e.message);
    }
  }

  private safeParse(body?: string | null): unknown {
    if (!body) return {};
    try { return JSON.parse(body); } catch { return {}; }
  }

  // Check multiple items availability (does not modify DB)
  private async checkAvailability(req: CheckRequest) {
    const results = await Promise.all(
      req.items.map(async (it) => {
        const key = { PK: `PRODUCT#${it.productId}`, SK: it.sku ? `SKU#${it.sku}` : 'META' };
        const res = await ddb.send(new GetCommand({ TableName: config.inventoryTable, Key: key }));
        const record = res.Item as any;
        const available = !!record && (record.stock ?? 0) >= it.quantity;
        return { productId: it.productId, sku: it.sku ?? null, requested: it.quantity, available, availableQty: record?.stock ?? 0 };
      })
    );
    return { items: results };
  }

  // Reserve items: conditional decrement, create reservation record. compensates on partial failure.
  private async reserve(req: ReserveRequest) {
    if (!req.items || req.items.length === 0) throw new Error('no items to reserve');
    const reservationId = `res_${uuidv4()}`;
    const ttl = Math.floor(Date.now() / 1000) + ((req.ttlDays ?? 1) * 24 * 60 * 60);

    const reserved: { productId: string; sku?: string; quantity: number }[] = [];
    try {
      for (const it of req.items) {
        const key = { PK: `PRODUCT#${it.productId}`, SK: it.sku ? `SKU#${it.sku}` : 'META' };
        // conditional update: ensure stock >= quantity
        await ddb.send(
          new UpdateCommand({
            TableName: config.inventoryTable,
            Key: key,
            UpdateExpression: 'SET stock = stock - :q, updatedAt = :u',
            ConditionExpression: 'attribute_exists(PK) AND (stock >= :q)',
            ExpressionAttributeValues: { ':q': it.quantity, ':u': new Date().toISOString() },
            ReturnValues: 'UPDATED_NEW',
          })
        );
        reserved.push({ productId: it.productId, sku: it.sku, quantity: it.quantity });
      }

      // persist reservation
      await ddb.send(
        new PutCommand({
          TableName: config.reservationsTable,
          Item: {
            PK: `RESERVATION#${reservationId}`,
            SK: 'METADATA',
            reservationId,
            orderId: req.orderId,
            requestId: req.requestId ?? null,
            items: reserved,
            createdAt: new Date().toISOString(),
            ttl,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        })
      );

      return { success: true, reservationId, items: reserved };
    } catch (err) {
      logger.warn('Partial reservation failed, rolling back', { reservationId, error: (err as Error).message, reserved });
      // rollback previously reserved quantities
      await Promise.all(
        reserved.map((r) =>
          ddb.send(
            new UpdateCommand({
              TableName: config.inventoryTable,
              Key: { PK: `PRODUCT#${r.productId}`, SK: r.sku ? `SKU#${r.sku}` : 'META' },
              UpdateExpression: 'SET stock = stock + :q, updatedAt = :u',
              ExpressionAttributeValues: { ':q': r.quantity, ':u': new Date().toISOString() },
            })
          )
        )
      ).catch((rbErr) => logger.error('Rollback failed', { error: (rbErr as Error).message }));
      throw err;
    }
  }

  // Release by reservation id: increment back and mark reservation consumed
  private async release(req: ReleaseRequest) {
    const res = await ddb.send(new GetCommand({ TableName: config.reservationsTable, Key: { PK: `RESERVATION#${req.reservationId}`, SK: 'METADATA' } }));
    const record = res.Item as any;
    if (!record) return { success: false, message: 'reservation_not_found' };
    if (!record.items || record.released) return { success: true, message: 'already_released_or_empty' };

    await Promise.all(
      record.items.map((it: any) =>
        ddb.send(
          new UpdateCommand({
            TableName: config.inventoryTable,
            Key: { PK: `PRODUCT#${it.productId}`, SK: it.sku ? `SKU#${it.sku}` : 'META' },
            UpdateExpression: 'SET stock = if_not_exists(stock, :zero) + :q, updatedAt = :u',
            ExpressionAttributeValues: { ':q': it.quantity, ':u': new Date().toISOString(), ':zero': 0 },
          })
        )
      )
    );

    // mark reservation released (idempotent)
    await ddb.send(
      new UpdateCommand({
        TableName: config.reservationsTable,
        Key: { PK: `RESERVATION#${req.reservationId}`, SK: 'METADATA' },
        UpdateExpression: 'SET released = :t, releasedAt = :u',
        ExpressionAttributeValues: { ':t': true, ':u': new Date().toISOString() },
      })
    );

    return { success: true, reservationId: req.reservationId };
  }

  // Administrative adjustment (positive or negative)
  private async adjustStock(payload: AdjustRequest) {
    if (!payload || typeof payload.delta !== 'number') throw new Error('invalid adjust payload');
    const key = { PK: `PRODUCT#${payload.productId}`, SK: payload.sku ? `SKU#${payload.sku}` : 'META' };
    await ddb.send(
      new UpdateCommand({
        TableName: config.inventoryTable,
        Key: key,
        UpdateExpression: 'SET stock = if_not_exists(stock, :zero) + :d, updatedAt = :u',
        ExpressionAttributeValues: { ':d': payload.delta, ':u': new Date().toISOString(), ':zero': 0 },
        ReturnValues: 'UPDATED_NEW',
      })
    );
    return { success: true, productId: payload.productId, delta: payload.delta };
  }

  private ok(code: number, data: unknown): APIGatewayProxyResult {
    return {
      statusCode: code,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: true, data }),
    };
  }
  private error(code: number, errCode: string, message: string): APIGatewayProxyResult {
    return {
      statusCode: code,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: false, error: { code: errCode, message } }),
    };
  }
}

export const handler = async (event: APIGatewayProxyEvent, context: Context): Promise<APIGatewayProxyResult> => {
  const handlerInstance = new InventoryHandler();
  try {
    return await handlerInstance.handle(event, context);
  } catch (e) {
    return {
      statusCode: 500,
      body: JSON.stringify({
        success: false,
        error: { message: (e as Error).message }
      })
    };
  }
};
