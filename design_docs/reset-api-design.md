# REST API Design - Order Management

## API Overview

Base URL: `https://api.commerce-platform.com`
Version: v1
Authentication: Bearer JWT Token

## Order Creation Endpoint

### Create Order
Creates a new order from shopping cart contents.

**Endpoint:** `POST /api/v1/orders`

**Headers:**
```http
Authorization: Bearer {jwt_token}
Content-Type: application/json
X-Request-ID: {uuid}  # For idempotency
X-Client-Version: 1.0.0
```

**Request Body:**
```json
{
  "customerId": "cust_123456",
  "items": [
    {
      "productId": "prod_789",
      "sku": "ABC-123-XL",
      "name": "Premium T-Shirt",
      "quantity": 2,
      "unitPrice": 29.99,
      "attributes": {
        "color": "blue",
        "size": "XL"
      }
    },
    {
      "productId": "prod_456",
      "sku": "DEF-456-M",
      "name": "Classic Jeans",
      "quantity": 1,
      "unitPrice": 79.99,
      "attributes": {
        "color": "dark blue",
        "size": "32x34"
      }
    }
  ],
  "shippingAddress": {
    "firstName": "John",
    "lastName": "Doe",
    "email": "john.doe@example.com",
    "phone": "+1-555-123-4567",
    "addressLine1": "123 Main Street",
    "addressLine2": "Apt 4B",
    "city": "New York",
    "state": "NY",
    "postalCode": "10001",
    "country": "US"
  },
  "billingAddress": {
    "sameAsShipping": true,
    "addressLine1": "123 Main Street",
    "addressLine2": "Apt 4B",
    "city": "New York",
    "state": "NY",
    "postalCode": "10001",
    "country": "US"
  },
  "paymentMethod": {
    "type": "CARD",
    "provider": "stripe",
    "tokenId": "tok_1234567890",
    "lastFourDigits": "4242",
    "brand": "visa"
  },
  "shippingMethod": {
    "carrier": "FEDEX",
    "serviceType": "STANDARD",
    "estimatedDays": 3
  },
  "promotionCodes": ["SUMMER20", "FREESHIP"],
  "metadata": {
    "source": "web",
    "campaign": "summer_sale_2024",
    "referrer": "email_campaign"
  },
  "preferences": {
    "giftWrap": false,
    "giftMessage": null,
    "leaveAtDoor": true,
    "signatureRequired": false
  }
}
```

**Success Response (201 Created):**
```json
{
  "success": true,
  "data": {
    "orderId": "ord_abc123def456",
    "orderNumber": "ORD-2024-001234",
    "status": "PROCESSING",
    "customerId": "cust_123456",
    "items": [
      {
        "orderItemId": "item_001",
        "productId": "prod_789",
        "sku": "ABC-123-XL",
        "name": "Premium T-Shirt",
        "quantity": 2,
        "unitPrice": 29.99,
        "subtotal": 59.98,
        "status": "CONFIRMED"
      },
      {
        "orderItemId": "item_002",
        "productId": "prod_456",
        "sku": "DEF-456-M",
        "name": "Classic Jeans",
        "quantity": 1,
        "unitPrice": 79.99,
        "subtotal": 79.99,
        "status": "CONFIRMED"
      }
    ],
    "pricing": {
      "subtotal": 139.97,
      "discount": 28.00,
      "tax": 9.80,
      "shipping": 0.00,
      "total": 121.77,
      "currency": "USD"
    },
    "invoice": {
      "invoiceId": "inv_xyz789",
      "invoiceNumber": "INV-2024-001234",
      "downloadUrl": "https://api.commerce-platform.com/api/v1/invoices/inv_xyz789/download",
      "issuedAt": "2024-11-04T10:30:00Z"
    },
    "payment": {
      "paymentId": "pay_qwe456",
      "status": "AUTHORIZED",
      "amount": 121.77,
      "currency": "USD",
      "provider": "stripe",
      "transactionId": "ch_1234567890",
      "authorizedAt": "2024-11-04T10:30:05Z"
    },
    "shipping": {
      "shippingId": "ship_rty789",
      "carrier": "FEDEX",
      "serviceType": "STANDARD",
      "trackingNumber": null,
      "estimatedDelivery": "2024-11-07",
      "status": "PENDING"
    },
    "timestamps": {
      "createdAt": "2024-11-04T10:30:00Z",
      "updatedAt": "2024-11-04T10:30:05Z",
      "estimatedCompletion": "2024-11-07T18:00:00Z"
    },
    "links": {
      "self": "https://api.commerce-platform.com/api/v1/orders/ord_abc123def456",
      "cancel": "https://api.commerce-platform.com/api/v1/orders/ord_abc123def456/cancel",
      "invoice": "https://api.commerce-platform.com/api/v1/invoices/inv_xyz789",
      "tracking": "https://api.commerce-platform.com/api/v1/orders/ord_abc123def456/tracking"
    }
  },
  "metadata": {
    "requestId": "req_uuid_12345",
    "timestamp": "2024-11-04T10:30:05Z",
    "version": "1.0.0"
  }
}
```

**Error Responses:**

**400 Bad Request - Validation Error:**
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request data",
    "details": [
      {
        "field": "items[0].quantity",
        "message": "Quantity must be greater than 0",
        "code": "INVALID_QUANTITY"
      },
      {
        "field": "shippingAddress.postalCode",
        "message": "Invalid postal code format",
        "code": "INVALID_POSTAL_CODE"
      }
    ],
    "requestId": "req_uuid_12345",
    "timestamp": "2024-11-04T10:30:00Z"
  }
}
```

**402 Payment Required:**
```json
{
  "success": false,
  "error": {
    "code": "PAYMENT_FAILED",
    "message": "Payment authorization failed",
    "details": {
      "provider": "stripe",
      "providerError": "insufficient_funds",
      "providerMessage": "Your card has insufficient funds",
      "declineCode": "insufficient_funds"
    },
    "requestId": "req_uuid_12345",
    "timestamp": "2024-11-04T10:30:00Z"
  }
}
```

**409 Conflict - Inventory Issue:**
```json
{
  "success": false,
  "error": {
    "code": "INSUFFICIENT_INVENTORY",
    "message": "One or more items are out of stock",
    "details": {
      "unavailableItems": [
        {
          "productId": "prod_789",
          "sku": "ABC-123-XL",
          "requestedQuantity": 2,
          "availableQuantity": 1
        }
      ]
    },
    "requestId": "req_uuid_12345",
    "timestamp": "2024-11-04T10:30:00Z"
  }
}
```

**429 Too Many Requests:**
```json
{
  "success": false,
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests",
    "details": {
      "limit": 100,
      "window": "1m",
      "retryAfter": 45
    },
    "headers": {
      "X-RateLimit-Limit": "100",
      "X-RateLimit-Remaining": "0",
      "X-RateLimit-Reset": "1699095645"
    }
  }
}
```

**500 Internal Server Error:**
```json
{
  "success": false,
  "error": {
    "code": "INTERNAL_ERROR",
    "message": "An unexpected error occurred",
    "requestId": "req_uuid_12345",
    "timestamp": "2024-11-04T10:30:00Z",
    "support": "Please contact support with request ID"
  }
}
```

## Additional Order Endpoints

### Get Order Status
**Endpoint:** `GET /api/v1/orders/{orderId}`

**Response:**
```json
{
  "success": true,
  "data": {
    "orderId": "ord_abc123def456",
    "orderNumber": "ORD-2024-001234",
    "status": "SHIPPED",
    "tracking": {
      "carrier": "FEDEX",
      "trackingNumber": "1234567890",
      "trackingUrl": "https://fedex.com/track?n=1234567890",
      "currentStatus": "IN_TRANSIT",
      "estimatedDelivery": "2024-11-07",
      "events": [
        {
          "status": "PICKED_UP",
          "location": "New York, NY",
          "timestamp": "2024-11-05T08:00:00Z"
        },
        {
          "status": "IN_TRANSIT",
          "location": "Philadelphia, PA",
          "timestamp": "2024-11-05T14:30:00Z"
        }
      ]
    }
  }
}
```

### Cancel Order
**Endpoint:** `POST /api/v1/orders/{orderId}/cancel`

**Request:**
```json
{
  "reason": "CUSTOMER_REQUEST",
  "comments": "Found better price elsewhere"
}
```

### List Orders
**Endpoint:** `GET /api/v1/orders`

**Query Parameters:**
- `customerId` (required): Customer ID
- `status`: Filter by status (PENDING, PROCESSING, SHIPPED, DELIVERED, CANCELLED)
- `fromDate`: ISO 8601 date
- `toDate`: ISO 8601 date
- `limit`: Number of results (default: 20, max: 100)
- `cursor`: Pagination cursor

### Get Order Tracking
**Endpoint:** `GET /api/v1/orders/{orderId}/tracking`

### Download Invoice
**Endpoint:** `GET /api/v1/invoices/{invoiceId}/download`

## Webhook Events

The system sends webhooks for the following events:

### Order Status Updated
```json
{
  "event": "order.status.updated",
  "timestamp": "2024-11-04T10:30:00Z",
  "data": {
    "orderId": "ord_abc123def456",
    "previousStatus": "PROCESSING",
    "currentStatus": "SHIPPED",
    "trackingNumber": "1234567890"
  }
}
```

### Payment Captured
```json
{
  "event": "payment.captured",
  "timestamp": "2024-11-04T10:30:00Z",
  "data": {
    "orderId": "ord_abc123def456",
    "paymentId": "pay_qwe456",
    "amount": 121.77,
    "currency": "USD"
  }
}
```

## API Rate Limits

- **Standard Tier**: 100 requests/minute
- **Premium Tier**: 1000 requests/minute
- **Enterprise Tier**: Custom limits

## API Versioning Strategy

- URL versioning: `/api/v1/`, `/api/v2/`
- Deprecation notice: 6 months
- Sunset period: 12 months
- Version support: Latest 2 major versions

## Security Considerations

1. **Authentication**: OAuth 2.0 with JWT tokens
2. **Authorization**: Role-based access control (RBAC)
3. **Encryption**: TLS 1.3 minimum
4. **Input Validation**: Strict schema validation
5. **Rate Limiting**: Per-client and per-endpoint
6. **CORS**: Configurable allowed origins
7. **API Keys**: Rotate every 90 days
8. **Audit Logging**: All API calls logged

## SDK Support

- Node.js: `npm install @commerce-platform/sdk`
- Python: `pip install commerce-platform-sdk`
- Java: Maven/Gradle support
- PHP: Composer package
- Go: Go modules