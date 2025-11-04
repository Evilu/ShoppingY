// orderHandler.js
'use strict';

const AWS = require('aws-sdk');
const { v4: uuidv4 } = require('uuid');
const joi = require('joi');
const { Logger } = require('./utils/logger');
const { CircuitBreaker } = require('./utils/circuitBreaker');
const { RetryManager } = require('./utils/retryManager');
const { MetricsCollector } = require('./utils/metrics');

// AWS Services initialization
const dynamodb = new AWS.DynamoDB.DocumentClient();
const stepfunctions = new AWS.StepFunctions();
const eventbridge = new AWS.EventBridge();
const sns = new AWS.SNS();
const secretsManager = new AWS.SecretsManager();

// Configuration
const config = {
    orderTableName: process.env.ORDER_TABLE_NAME || 'Orders',
    eventBusName: process.env.EVENT_BUS_NAME || 'CommerceEventBus',
    orderStateMachineArn: process.env.ORDER_STATE_MACHINE_ARN,
    maxRetries: 3,
    retryDelay: 1000,
    circuitBreakerThreshold: 5,
    circuitBreakerTimeout: 60000
};

// Logger and Metrics
const logger = new Logger('OrderService');
const metrics = new MetricsCollector('OrderService');

// Circuit Breakers for external services
const paymentCircuitBreaker = new CircuitBreaker('PaymentService', {
    threshold: config.circuitBreakerThreshold,
    timeout: config.circuitBreakerTimeout
});

const inventoryCircuitBreaker = new CircuitBreaker('InventoryService', {
    threshold: config.circuitBreakerThreshold,
    timeout: config.circuitBreakerTimeout
});

// Validation Schema
const orderSchema = joi.object({
    customerId: joi.string().required(),
    items: joi.array().items(
        joi.object({
            productId: joi.string().required(),
            sku: joi.string().required(),
            name: joi.string().required(),
            quantity: joi.number().integer().min(1).required(),
            unitPrice: joi.number().positive().required(),
            attributes: joi.object()
        })
    ).min(1).required(),
    shippingAddress: joi.object({
        firstName: joi.string().required(),
        lastName: joi.string().required(),
        email: joi.string().email().required(),
        phone: joi.string().required(),
        addressLine1: joi.string().required(),
        addressLine2: joi.string().allow('', null),
        city: joi.string().required(),
        state: joi.string().required(),
        postalCode: joi.string().required(),
        country: joi.string().required()
    }).required(),
    billingAddress: joi.object({
        sameAsShipping: joi.boolean(),
        addressLine1: joi.string(),
        addressLine2: joi.string().allow('', null),
        city: joi.string(),
        state: joi.string(),
        postalCode: joi.string(),
        country: joi.string()
    }).required(),
    paymentMethod: joi.object({
        type: joi.string().valid('CARD', 'PAYPAL', 'APPLE_PAY').required(),
        provider: joi.string().required(),
        tokenId: joi.string().required(),
        lastFourDigits: joi.string(),
        brand: joi.string()
    }).required(),
    shippingMethod: joi.object({
        carrier: joi.string().valid('FEDEX', 'UPS', 'DHL', 'USPS').required(),
        serviceType: joi.string().valid('STANDARD', 'EXPRESS', 'OVERNIGHT').required(),
        estimatedDays: joi.number().integer().min(1)
    }).required(),
    promotionCodes: joi.array().items(joi.string()),
    metadata: joi.object(),
    preferences: joi.object()
});

/**
 * Main Order Creation Handler
 * This is the entry point for processing new orders
 */
class OrderHandler {
    constructor() {
        this.retryManager = new RetryManager(config.maxRetries, config.retryDelay);
    }

    /**
     * Process order creation request
     * @param {Object} event - API Gateway event
     * @param {Object} context - Lambda context
     * @returns {Object} API Gateway response
     */
    async createOrder(event, context) {
        const startTime = Date.now();
        const requestId = event.headers['X-Request-ID'] || uuidv4();
        const correlationId = uuidv4();

        // Set up request context
        const requestContext = {
            requestId,
            correlationId,
            customerId: null,
            orderId: null
        };

        logger.info('Order creation request received', { requestId, correlationId });
        metrics.increment('orders.create.requested');

        try {
            // 1. Parse and validate request
            const orderRequest = JSON.parse(event.body);
            const validationResult = await this.validateOrderRequest(orderRequest);

            if (validationResult.error) {
                logger.warn('Validation failed', {
                    requestId,
                    errors: validationResult.error.details
                });
                metrics.increment('orders.create.validation_failed');

                return this.createErrorResponse(400, 'VALIDATION_ERROR',
                    'Invalid request data', validationResult.error.details);
            }

            requestContext.customerId = orderRequest.customerId;

            // 2. Check for idempotency
            const existingOrder = await this.checkIdempotency(requestId);
            if (existingOrder) {
                logger.info('Idempotent request detected', { requestId, orderId: existingOrder.orderId });
                metrics.increment('orders.create.idempotent');
                return this.createSuccessResponse(200, existingOrder);
            }

            // 3. Generate order ID and initial order object
            const orderId = this.generateOrderId();
            const orderNumber = this.generateOrderNumber();
            requestContext.orderId = orderId;

            const order = {
                orderId,
                orderNumber,
                requestId,
                correlationId,
                customerId: orderRequest.customerId,
                status: 'PENDING',
                items: orderRequest.items,
                shippingAddress: orderRequest.shippingAddress,
                billingAddress: orderRequest.billingAddress,
                paymentMethod: orderRequest.paymentMethod,
                shippingMethod: orderRequest.shippingMethod,
                promotionCodes: orderRequest.promotionCodes || [],
                metadata: orderRequest.metadata || {},
                preferences: orderRequest.preferences || {},
                timestamps: {
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                },
                events: []
            };

            // 4. Start distributed transaction
            logger.info('Starting order processing', { orderId, customerId: order.customerId });

            // 4a. Reserve inventory (with circuit breaker)
            const inventoryReservation = await this.reserveInventory(order);
            if (!inventoryReservation.success) {
                throw new Error(`Inventory reservation failed: ${inventoryReservation.message}`);
            }
            order.inventoryReservationId = inventoryReservation.reservationId;

            // 4b. Calculate pricing
            const pricing = await this.calculatePricing(order);
            order.pricing = pricing;

            // 4c. Create order record in DynamoDB
            await this.saveOrder(order);

            // 4d. Start Step Functions workflow for orchestration
            const workflowExecution = await this.startOrderWorkflow(order);
            order.workflowExecutionArn = workflowExecution.executionArn;

            // 4e. Publish OrderCreated event
            await this.publishOrderEvent('OrderCreated', order);

            // 5. Prepare response
            const response = await this.prepareOrderResponse(order);

            logger.info('Order created successfully', {
                orderId,
                customerId: order.customerId,
                totalAmount: order.pricing.total,
                duration: Date.now() - startTime
            });

            metrics.increment('orders.create.success');
            metrics.timing('orders.create.duration', Date.now() - startTime);

            return this.createSuccessResponse(201, response);

        } catch (error) {
            logger.error('Order creation failed', {
                requestId,
                correlationId,
                error: error.message,
                stack: error.stack,
                customerId: requestContext.customerId,
                orderId: requestContext.orderId
            });

            metrics.increment('orders.create.failed');

            // Compensating transaction if needed
            if (requestContext.orderId) {
                await this.rollbackOrder(requestContext.orderId);
            }

            // Determine error type and response
            if (error.name === 'PaymentError') {
                return this.createErrorResponse(402, 'PAYMENT_FAILED', error.message);
            } else if (error.name === 'InventoryError') {
                return this.createErrorResponse(409, 'INSUFFICIENT_INVENTORY', error.message);
            } else {
                return this.createErrorResponse(500, 'INTERNAL_ERROR',
                    'An unexpected error occurred', { requestId });
            }
        }
    }

    /**
     * Validate order request against schema
     */
    async validateOrderRequest(orderRequest) {
        return orderSchema.validate(orderRequest, { abortEarly: false });
    }

    /**
     * Check if this is an idempotent request
     */
    async checkIdempotency(requestId) {
        try {
            const params = {
                TableName: config.orderTableName,
                IndexName: 'RequestIdIndex',
                KeyConditionExpression: 'requestId = :requestId',
                ExpressionAttributeValues: {
                    ':requestId': requestId
                }
            };

            const result = await dynamodb.query(params).promise();
            return result.Items && result.Items.length > 0 ? result.Items[0] : null;
        } catch (error) {
            logger.error('Idempotency check failed', { requestId, error: error.message });
            return null;
        }
    }

    /**
     * Reserve inventory for order items
     */
    async reserveInventory(order) {
        return inventoryCircuitBreaker.execute(async () => {
            const reservationRequest = {
                orderId: order.orderId,
                items: order.items.map(item => ({
                    productId: item.productId,
                    sku: item.sku,
                    quantity: item.quantity
                }))
            };

            // Call to Inventory Service (via EventBridge or direct Lambda)
            const event = {
                Source: 'OrderService',
                DetailType: 'InventoryReservationRequested',
                Detail: JSON.stringify(reservationRequest),
                EventBusName: config.eventBusName
            };

            await eventbridge.putEvents({ Entries: [event] }).promise();

            // In real implementation, this would wait for response via SQS or callback
            // For now, simulating success
            return {
                success: true,
                reservationId: `res_${uuidv4()}`,
                items: order.items
            };
        });
    }

    /**
     * Calculate order pricing including taxes and discounts
     */
    async calculatePricing(order) {
        const subtotal = order.items.reduce((sum, item) =>
            sum + (item.quantity * item.unitPrice), 0);

        // This would call Pricing Service
        const discount = await this.calculateDiscount(order.promotionCodes, subtotal);
        const tax = await this.calculateTax(order.shippingAddress, subtotal - discount);
        const shipping = await this.calculateShipping(order.shippingMethod, order.items);

        return {
            subtotal: this.roundToTwoDecimals(subtotal),
            discount: this.roundToTwoDecimals(discount),
            tax: this.roundToTwoDecimals(tax),
            shipping: this.roundToTwoDecimals(shipping),
            total: this.roundToTwoDecimals(subtotal - discount + tax + shipping),
            currency: 'USD'
        };
    }

    /**
     * Calculate discount based on promotion codes
     */
    async calculateDiscount(promotionCodes, subtotal) {
        if (!promotionCodes || promotionCodes.length === 0) {
            return 0;
        }

        // This would call Promotion Service
        // Simulating 20% discount for SUMMER20
        if (promotionCodes.includes('SUMMER20')) {
            return subtotal * 0.20;
        }
        return 0;
    }

    /**
     * Calculate tax based on shipping address
     */
    async calculateTax(address, taxableAmount) {
        // This would call Tax Service with real tax tables
        // Simplified tax calculation
        const taxRates = {
            'NY': 0.08,
            'CA': 0.0725,
            'TX': 0.0625,
            'FL': 0.06
        };

        const rate = taxRates[address.state] || 0.05;
        return taxableAmount * rate;
    }

    /**
     * Calculate shipping cost
     */
    async calculateShipping(shippingMethod, items) {
        // This would call Shipping Service
        const rates = {
            'STANDARD': 5.99,
            'EXPRESS': 15.99,
            'OVERNIGHT': 29.99
        };

        // Free shipping over $100
        const subtotal = items.reduce((sum, item) =>
            sum + (item.quantity * item.unitPrice), 0);

        if (subtotal > 100 && shippingMethod.serviceType === 'STANDARD') {
            return 0;
        }

        return rates[shippingMethod.serviceType] || 5.99;
    }

    /**
     * Save order to DynamoDB
     */
    async saveOrder(order) {
        const params = {
            TableName: config.orderTableName,
            Item: {
                PK: `ORDER#${order.orderId}`,
                SK: 'METADATA',
                ...order,
                TTL: Math.floor(Date.now() / 1000) + (90 * 24 * 60 * 60) // 90 days TTL
            },
            ConditionExpression: 'attribute_not_exists(PK)'
        };

        await dynamodb.put(params).promise();

        // Also save to event store
        await this.saveOrderEvent(order.orderId, 'OrderCreated', order);
    }

    /**
     * Save order event for event sourcing
     */
    async saveOrderEvent(orderId, eventType, eventData) {
        const params = {
            TableName: config.orderTableName,
            Item: {
                PK: `ORDER#${orderId}`,
                SK: `EVENT#${new Date().toISOString()}`,
                eventType,
                payload: eventData,
                timestamp: new Date().toISOString()
            }
        };

        await dynamodb.put(params).promise();
    }

    /**
     * Start Step Functions workflow for order orchestration
     */
    async startOrderWorkflow(order) {
        const params = {
            stateMachineArn: config.orderStateMachineArn,
            name: `order-${order.orderId}-${Date.now()}`,
            input: JSON.stringify({
                order,
                correlationId: order.correlationId
            })
        };

        return stepfunctions.startExecution(params).promise();
    }

    /**
     * Publish order event to EventBridge
     */
    async publishOrderEvent(eventType, order) {
        const event = {
            Source: 'OrderService',
            DetailType: eventType,
            Detail: JSON.stringify({
                orderId: order.orderId,
                customerId: order.customerId,
                orderNumber: order.orderNumber,
                totalAmount: order.pricing?.total,
                status: order.status,
                correlationId: order.correlationId
            }),
            EventBusName: config.eventBusName
        };

        await eventbridge.putEvents({ Entries: [event] }).promise();
    }

    /**
     * Prepare response object
     */
    async prepareOrderResponse(order) {
        return {
            orderId: order.orderId,
            orderNumber: order.orderNumber,
            status: order.status,
            customerId: order.customerId,
            items: order.items.map(item => ({
                ...item,
                subtotal: this.roundToTwoDecimals(item.quantity * item.unitPrice),
                status: 'CONFIRMED'
            })),
            pricing: order.pricing,
            invoice: {
                invoiceId: `inv_${uuidv4()}`,
                invoiceNumber: `INV-${order.orderNumber}`,
                downloadUrl: `https://api.commerce-platform.com/api/v1/invoices/inv_${order.orderId}/download`,
                issuedAt: new Date().toISOString()
            },
            payment: {
                paymentId: `pay_${uuidv4()}`,
                status: 'AUTHORIZED',
                amount: order.pricing.total,
                currency: order.pricing.currency,
                provider: order.paymentMethod.provider,
                authorizedAt: new Date().toISOString()
            },
            shipping: {
                shippingId: `ship_${uuidv4()}`,
                carrier: order.shippingMethod.carrier,
                serviceType: order.shippingMethod.serviceType,
                trackingNumber: null,
                estimatedDelivery: this.calculateEstimatedDelivery(order.shippingMethod.estimatedDays),
                status: 'PENDING'
            },
            timestamps: order.timestamps,
            links: {
                self: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}`,
                cancel: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}/cancel`,
                invoice: `https://api.commerce-platform.com/api/v1/invoices/${order.orderId}`,
                tracking: `https://api.commerce-platform.com/api/v1/orders/${order.orderId}/tracking`
            }
        };
    }

    /**
     * Rollback order in case of failure
     */
    async rollbackOrder(orderId) {
        try {
            logger.info('Rolling back order', { orderId });

            // Update order status to FAILED
            await this.updateOrderStatus(orderId, 'FAILED');

            // Publish compensation event
            await this.publishOrderEvent('OrderRollbackRequested', { orderId });

            // The actual rollback will be handled by each service
            // via saga pattern compensation

        } catch (error) {
            logger.error('Rollback failed', { orderId, error: error.message });
        }
    }

    /**
     * Update order status
     */
    async updateOrderStatus(orderId, status) {
        const params = {
            TableName: config.orderTableName,
            Key: {
                PK: `ORDER#${orderId}`,
                SK: 'METADATA'
            },
            UpdateExpression: 'SET #status = :status, #updatedAt = :updatedAt',
            ExpressionAttributeNames: {
                '#status': 'status',
                '#updatedAt': 'updatedAt'
            },
            ExpressionAttributeValues: {
                ':status': status,
                ':updatedAt': new Date().toISOString()
            }
        };

        await dynamodb.update(params).promise();
    }

    /**
     * Helper: Generate unique order ID
     */
    generateOrderId() {
        return `ord_${uuidv4().replace(/-/g, '')}`;
    }

    /**
     * Helper: Generate human-readable order number
     */
    generateOrderNumber() {
        const date = new Date();
        const year = date.getFullYear();
        const random = Math.floor(Math.random() * 1000000).toString().padStart(6, '0');
        return `ORD-${year}-${random}`;
    }

    /**
     * Helper: Calculate estimated delivery date
     */
    calculateEstimatedDelivery(days) {
        const date = new Date();
        date.setDate(date.getDate() + days);
        return date.toISOString().split('T')[0];
    }

    /**
     * Helper: Round to two decimal places
     */
    roundToTwoDecimals(num) {
        return Math.round(num * 100) / 100;
    }

    /**
     * Create success response
     */
    createSuccessResponse(statusCode, data) {
        return {
            statusCode,
            headers: {
                'Content-Type': 'application/json',
                'X-Request-ID': data.requestId || uuidv4(),
                'Cache-Control': 'no-cache'
            },
            body: JSON.stringify({
                success: true,
                data,
                metadata: {
                    requestId: data.requestId || uuidv4(),
                    timestamp: new Date().toISOString(),
                    version: '1.0.0'
                }
            })
        };
    }

    /**
     * Create error response
     */
    createErrorResponse(statusCode, code, message, details = null) {
        const requestId = uuidv4();
        return {
            statusCode,
            headers: {
                'Content-Type': 'application/json',
                'X-Request-ID': requestId,
                'Cache-Control': 'no-cache'
            },
            body: JSON.stringify({
                success: false,
                error: {
                    code,
                    message,
                    details,
                    requestId,
                    timestamp: new Date().toISOString()
                }
            })
        };
    }
}

// Lambda handler export
const orderHandler = new OrderHandler();

exports.handler = async (event, context) => {
    // Set X-Ray tracing
    const segment = AWS.XRay.getSegment();
    if (segment) {
        segment.addAnnotation('service', 'OrderService');
        segment.addAnnotation('operation', 'createOrder');
    }

    // Handle warm-up requests
    if (event.source === 'serverless-plugin-warmup') {
        return { statusCode: 200, body: 'Warm!' };
    }

    return orderHandler.createOrder(event, context);
};

// Export for testing
module.exports = { OrderHandler };