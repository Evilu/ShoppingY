# Deployment Guide - Order Service Refactor

## Prerequisites

### DynamoDB Configuration

1. **Add RequestIdIndex GSI** to Orders table:
```json
{
  "IndexName": "RequestIdIndex",
  "KeySchema": [
    {
      "AttributeName": "requestId",
      "KeyType": "HASH"
    }
  ],
  "Projection": {
    "ProjectionType": "ALL"
  },
  "ProvisionedThroughput": {
    "ReadCapacityUnits": 5,
    "WriteCapacityUnits": 5
  }
}
```

2. **Backfill existing orders** with requestId if needed:
```bash
aws dynamodb scan --table-name Orders \
  --filter-expression "attribute_not_exists(requestId)" \
  | jq -r '.Items[] | .PK.S' \
  | xargs -I {} aws dynamodb update-item \
    --table-name Orders \
    --key '{"PK": {"S": "{}"}, "SK": {"S": "METADATA"}}' \
    --update-expression "SET requestId = :rid" \
    --expression-attribute-values '{":rid": {"S": "backfill-'$(uuidgen)'"}}'
```

### Environment Variables

Update Lambda function configuration:

```bash
ORDER_TABLE_NAME=Orders
EVENT_BUS_NAME=CommerceEventBus
ORDER_STATE_MACHINE_ARN=arn:aws:states:us-east-1:123456789:stateMachine:OrderWorkflow
INVENTORY_FUNCTION_NAME=InventoryService
ENABLE_SYNC_INVENTORY=true  # Feature flag for synchronous inventory
```

### IAM Permissions

Add required permissions to Order Lambda execution role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:Query",
        "dynamodb:GetItem",
        "dynamodb:UpdateItem"
      ],
      "Resource": [
        "arn:aws:dynamodb:*:*:table/Orders",
        "arn:aws:dynamodb:*:*:table/Orders/index/RequestIdIndex"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:*:*:function:InventoryService"
    },
    {
      "Effect": "Allow",
      "Action": "states:StartExecution",
      "Resource": "arn:aws:states:*:*:stateMachine:OrderWorkflow"
    },
    {
      "Effect": "Allow",
      "Action": "events:PutEvents",
      "Resource": "arn:aws:events:*:*:event-bus/CommerceEventBus"
    },
    {
      "Effect": "Allow",
      "Action": [
        "xray:PutTraceSegments",
        "xray:PutTelemetryRecords"
      ],
      "Resource": "*"
    }
  ]
}
```

## Deployment Steps

### 1. Deploy Infrastructure Changes

```bash
# Using CDK
cdk deploy OrderServiceStack --require-approval never

# Or using Terraform
terraform apply -target=module.orders_table_gsi
terraform apply -target=module.order_lambda_permissions
```

### 2. Deploy Inventory Service (if not exists)

```bash
# Build and deploy inventory Lambda
npm run build:inventory
aws lambda update-function-code \
  --function-name InventoryService \
  --zip-file fileb://dist/inventory.zip
```

### 3. Deploy Order Service

```bash
# Build
npm run build

# Run tests
npm test

# Deploy
aws lambda update-function-code \
  --function-name OrderService \
  --zip-file fileb://dist/orders.zip

# Update environment variables
aws lambda update-function-configuration \
  --function-name OrderService \
  --environment Variables="{
    ORDER_TABLE_NAME=Orders,
    EVENT_BUS_NAME=CommerceEventBus,
    ORDER_STATE_MACHINE_ARN=arn:aws:states:us-east-1:123456789:stateMachine:OrderWorkflow,
    INVENTORY_FUNCTION_NAME=InventoryService,
    ENABLE_SYNC_INVENTORY=false
  }"
```

### 4. Canary Deployment

Enable synchronous inventory gradually:

```bash
# Stage 1: 10% traffic with sync inventory
aws lambda create-alias \
  --function-name OrderService \
  --name canary \
  --function-version $LATEST \
  --routing-config AdditionalVersionWeights={"1"=0.1}

# Update canary env
aws lambda update-function-configuration \
  --function-name OrderService:canary \
  --environment Variables="{ENABLE_SYNC_INVENTORY=true, ...}"

# Monitor CloudWatch metrics for 1 hour
# - Error rate
# - Latency p99
# - 409 response rate

# Stage 2: 50% traffic
aws lambda update-alias \
  --function-name OrderService \
  --name canary \
  --routing-config AdditionalVersionWeights={"1"=0.5}

# Stage 3: 100% traffic
aws lambda update-function-configuration \
  --function-name OrderService \
  --environment Variables="{ENABLE_SYNC_INVENTORY=true, ...}"
```

### 5. Deploy Step Functions

```bash
# Update state machine definition
aws stepfunctions update-state-machine \
  --state-machine-arn arn:aws:states:us-east-1:123456789:stateMachine:OrderWorkflow \
  --definition file://infra/stepfunctions/order-workflow.json
```

## Monitoring

### CloudWatch Metrics

Create custom metrics:
- `OrderCreationSuccess`
- `OrderCreationFailure`
- `InventoryReservationSync`
- `InventoryReservationAsync`
- `IdempotentRequest`

### CloudWatch Alarms

```bash
# High error rate alarm
aws cloudwatch put-metric-alarm \
  --alarm-name OrderService-HighErrorRate \
  --alarm-description "Alert when error rate exceeds 5%" \
  --metric-name Errors \
  --namespace AWS/Lambda \
  --statistic Average \
  --period 300 \
  --threshold 0.05 \
  --comparison-operator GreaterThanThreshold

# High latency alarm
aws cloudwatch put-metric-alarm \
  --alarm-name OrderService-HighLatency \
  --metric-name Duration \
  --namespace AWS/Lambda \
  --statistic Average \
  --period 300 \
  --threshold 3000 \
  --comparison-operator GreaterThanThreshold
```

### X-Ray Tracing

Enable X-Ray tracing:
```bash
aws lambda update-function-configuration \
  --function-name OrderService \
  --tracing-config Mode=Active
```

## Rollback Plan

If issues are detected:

```bash
# Immediate: Disable sync inventory
aws lambda update-function-configuration \
  --function-name OrderService \
  --environment Variables="{ENABLE_SYNC_INVENTORY=false, ...}"

# Revert to previous version
aws lambda update-alias \
  --function-name OrderService \
  --name prod \
  --function-version <previous-version>
```

## Verification

### Smoke Tests

```bash
# Test idempotency
curl -X POST https://api.commerce-platform.com/api/v1/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Request-ID: smoke-test-$(uuidgen)" \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/valid-order.json

# Verify response is 201 with PROCESSING status

# Test duplicate request
curl -X POST https://api.commerce-platform.com/api/v1/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Request-ID: smoke-test-duplicate" \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/valid-order.json

# Verify response is 200 (idempotent)

# Test insufficient inventory
curl -X POST https://api.commerce-platform.com/api/v1/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Request-ID: smoke-test-$(uuidgen)" \
  -H "Content-Type: application/json" \
  -d @tests/fixtures/out-of-stock-order.json

# Verify response is 409 with unavailableItems
```

## Post-Deployment

1. Monitor CloudWatch Logs for errors
2. Check X-Ray traces for bottlenecks
3. Verify Step Functions executions are starting correctly
4. Confirm EventBridge events are being published
5. Review DynamoDB metrics for throttling

## Troubleshooting

### Common Issues

**Conditional write failures:**
- Check RequestIdIndex is properly configured
- Verify requestId is being set correctly

**Inventory timeouts:**
- Adjust circuit breaker threshold
- Check Inventory Lambda concurrency limits

**Step Functions not starting:**
- Verify IAM permissions
- Check state machine ARN configuration

**High latency:**
- Enable Lambda provisioned concurrency
- Review DynamoDB capacity settings

