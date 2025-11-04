# Tax Calculation Service

## Overview

The Tax Service is a dedicated Lambda microservice responsible for calculating accurate sales tax based on jurisdiction-specific rules, including state, county, city, and special district taxes.

## Features

- **Multi-jurisdiction support**: State, county, city, and special district tax rates
- **Category-based exemptions**: Food, prescriptions, clothing thresholds
- **Shipping taxability**: Configurable per jurisdiction
- **Database-backed rates**: DynamoDB table for real-time rate updates
- **Fallback mechanism**: Hardcoded rates when database is unavailable
- **Circuit breaker**: Resilient against service failures
- **Response caching**: 5-minute cache headers for efficiency

## API Contract

### Request

```json
POST /api/v1/taxes/calculate

{
  "subtotal": 100.00,
  "shipping": 10.00,
  "address": {
    "street": "123 Main St",
    "city": "San Francisco",
    "state": "CA",
    "zipCode": "94102",
    "country": "US"
  },
  "items": [
    {
      "productId": "prod_123",
      "category": "electronics",
      "amount": 50.00,
      "taxable": true
    },
    {
      "productId": "prod_456",
      "category": "groceries",
      "amount": 50.00,
      "taxable": false
    }
  ]
}
```

### Response

```json
{
  "success": true,
  "data": {
    "tax": 9.13,
    "taxRate": 0.0830,
    "breakdown": {
      "stateTax": 7.98,
      "stateTaxRate": 0.0725,
      "countyTax": 1.10,
      "countyTaxRate": 0.01,
      "cityTax": 0.28,
      "cityTaxRate": 0.0025,
      "specialDistrictTax": 0.55,
      "specialDistrictRate": 0.005
    },
    "taxableAmount": 110.00,
    "taxableSubtotal": 100.00,
    "taxableShipping": 10.00,
    "jurisdiction": {
      "state": "CA",
      "city": "San Francisco",
      "zipCode": "94102"
    },
    "metadata": {
      "requestId": "req_abc123",
      "timestamp": "2024-01-15T10:30:00Z",
      "version": "1.0.0"
    }
  }
}
```

## Tax Jurisdictions Table

### DynamoDB Schema

```
Table: TaxJurisdictions
PK: STATE#CA
SK: ZIP#94102 or DEFAULT

Attributes:
- state: string
- stateTaxRate: number
- countyTaxRate: number (optional)
- cityTaxRate: number (optional)
- specialDistrictRate: number (optional)
- rules: object
  - shippingTaxable: boolean
  - foodTaxExempt: boolean
  - clothingThreshold: number (optional)
- effectiveDate: string
- expiryDate: string (optional)
```

### Sample Data

```json
{
  "PK": "STATE#CA",
  "SK": "ZIP#94102",
  "state": "CA",
  "stateTaxRate": 0.0725,
  "countyTaxRate": 0.01,
  "cityTaxRate": 0.0025,
  "specialDistrictRate": 0.005,
  "rules": {
    "shippingTaxable": true,
    "foodTaxExempt": true
  },
  "effectiveDate": "2024-01-01T00:00:00Z"
}
```

## Tax Rules by State

### California (CA)
- State: 7.25%
- County: ~1.00%
- City: ~0.25%
- Special Districts: ~0.50%
- Combined: ~9.00%
- Shipping: Taxable
- Food: Exempt

### New York (NY)
- State: 4.00%
- County/City: 4.875%
- Combined: 8.875%
- Shipping: Taxable
- Food: Exempt
- Clothing: Exempt under $110

### Texas (TX)
- State: 6.25%
- Local: ~2.00%
- Combined: ~8.25%
- Shipping: Not taxable
- Food: Exempt

### Florida (FL)
- State: 6.00%
- County: ~1.00%
- Combined: ~7.00%
- Shipping: Taxable
- Food: Exempt

## Integration

### Environment Variables

```bash
TAX_SERVICE_FUNCTION_NAME=TaxService
TAX_TABLE_NAME=TaxJurisdictions
ENABLE_TAX_SERVICE=true
```

### IAM Permissions

```json
{
  "Effect": "Allow",
  "Action": [
    "dynamodb:GetItem",
    "dynamodb:Query"
  ],
  "Resource": "arn:aws:dynamodb:*:*:table/TaxJurisdictions"
}
```

### Calling from Order Service

```typescript
const taxResult = await lambda.invoke({
  FunctionName: 'TaxService',
  Payload: JSON.stringify({
    body: JSON.stringify({
      subtotal: 100,
      shipping: 10,
      address: { state: 'CA', zipCode: '94102' }
    })
  })
});
```

## Error Handling

### Circuit Breaker
- Threshold: 5 failures
- Timeout: 10 seconds
- Opens on consecutive failures
- Half-open state after cooldown

### Fallback Strategy
1. Try database lookup
2. Use hardcoded rates if database fails
3. Return default 7% if state not found

## Monitoring

### CloudWatch Metrics
- `TaxCalculationSuccess`
- `TaxCalculationFailure`
- `TaxDatabaseLookupLatency`
- `TaxFallbackUsed`

### Alarms
- High error rate (>5%)
- High latency (>1000ms)
- Circuit breaker open

## Testing

### Unit Tests
```bash
npm test src/functions/taxes/calculate/handler.test.ts
```

### Integration Tests
```bash
# Test CA calculation
curl -X POST https://api.example.com/api/v1/taxes/calculate \
  -H "Content-Type: application/json" \
  -d '{"subtotal": 100, "shipping": 10, "address": {"state": "CA"}}'

# Test with exempt items
curl -X POST https://api.example.com/api/v1/taxes/calculate \
  -H "Content-Type: application/json" \
  -d '{
    "subtotal": 100,
    "shipping": 10,
    "address": {"state": "NY"},
    "items": [
      {"category": "groceries", "amount": 50, "taxable": false},
      {"category": "electronics", "amount": 50, "taxable": true}
    ]
  }'
```

## Future Enhancements

- [ ] Integration with external tax services (Avalara, TaxJar)
- [ ] Real-time rate updates from government APIs
- [ ] Nexus determination (economic presence rules)
- [ ] International tax support (VAT, GST)
- [ ] Tax exemption certificate validation
- [ ] Historical rate tracking for audits
- [ ] Product-specific tax categories
- [ ] Marketplace facilitator rules

## References

- [California Sales Tax Rates](https://www.cdtfa.ca.gov/taxes-and-fees/sales-use-tax-rates.htm)
- [New York Tax Rates](https://www.tax.ny.gov/bus/st/stidx.htm)
- [Streamlined Sales Tax Project](https://www.streamlinedsalestax.org/)

