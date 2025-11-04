import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { v4 as uuidv4 } from 'uuid';
import { Logger } from '../../../shared/utils/logger';
import { DatabaseClient } from '../../../shared/utils/databaseClient';
import { GetCommand } from '@aws-sdk/lib-dynamodb';

const logger = new Logger('TaxService');
const ddb = DatabaseClient.getInstance();

interface TaxCalculationRequest {
  subtotal: number;
  shipping: number;
  address: {
    street: string;
    city: string;
    state: string;
    zipCode: string;
    country: string;
  };
  items?: Array<{
    productId: string;
    category?: string;
    amount: number;
    taxable?: boolean;
  }>;
}

interface TaxJurisdiction {
  state: string;
  stateTaxRate: number;
  countyTaxRate?: number;
  cityTaxRate?: number;
  specialDistrictRate?: number;
  rules?: {
    shippingTaxable: boolean;
    foodTaxExempt: boolean;
    clothingThreshold?: number;
  };
}

export class TaxHandler {
  private readonly TAX_TABLE_NAME = process.env.TAX_TABLE_NAME || 'TaxJurisdictions';

  async calculateTax(event: APIGatewayProxyEvent, _context: Context): Promise<APIGatewayProxyResult> {
    const requestId = event.headers?.['X-Request-ID'] || event.headers?.['x-request-id'] || uuidv4();

    logger.info('Tax calculation request received', { requestId });

    try {
      const request = JSON.parse(event.body || '{}') as TaxCalculationRequest;

      // Validate request
      if (!request.subtotal || !request.address?.state) {
        return this.error(400, 'VALIDATION_ERROR', 'Missing required fields: subtotal and address.state');
      }

      // Get tax jurisdiction data
      const jurisdiction = await this.getTaxJurisdiction(request.address.state, request.address.zipCode);

      // Calculate tax components
      const taxableSubtotal = this.calculateTaxableSubtotal(request);
      const taxableShipping = jurisdiction.rules?.shippingTaxable ? request.shipping : 0;
      const taxableAmount = taxableSubtotal + taxableShipping;

      const stateTax = this.round2(taxableAmount * jurisdiction.stateTaxRate);
      const countyTax = jurisdiction.countyTaxRate
        ? this.round2(taxableAmount * jurisdiction.countyTaxRate)
        : 0;
      const cityTax = jurisdiction.cityTaxRate
        ? this.round2(taxableAmount * jurisdiction.cityTaxRate)
        : 0;
      const specialDistrictTax = jurisdiction.specialDistrictRate
        ? this.round2(taxableAmount * jurisdiction.specialDistrictRate)
        : 0;

      const totalTax = this.round2(stateTax + countyTax + cityTax + specialDistrictTax);
      const effectiveRate = taxableAmount > 0 ? totalTax / taxableAmount : 0;

      const response = {
        tax: totalTax,
        taxRate: this.round4(effectiveRate),
        breakdown: {
          stateTax,
          stateTaxRate: jurisdiction.stateTaxRate,
          countyTax,
          countyTaxRate: jurisdiction.countyTaxRate || 0,
          cityTax,
          cityTaxRate: jurisdiction.cityTaxRate || 0,
          specialDistrictTax,
          specialDistrictRate: jurisdiction.specialDistrictRate || 0,
        },
        taxableAmount,
        taxableSubtotal,
        taxableShipping,
        jurisdiction: {
          state: jurisdiction.state,
          city: request.address.city,
          zipCode: request.address.zipCode,
        },
        metadata: {
          requestId,
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        },
      };

      logger.info('Tax calculated successfully', {
        requestId,
        state: request.address.state,
        totalTax,
        effectiveRate: this.round4(effectiveRate),
      });

      return this.ok(200, response, requestId);

    } catch (error) {
      const err = error as Error;
      logger.error('Tax calculation failed', {
        requestId,
        error: err.message,
        stack: err.stack,
      });

      return this.error(500, 'INTERNAL_ERROR', 'Tax calculation failed', { message: err.message });
    }
  }

  private async getTaxJurisdiction(state: string, zipCode?: string): Promise<TaxJurisdiction> {
    try {
      // Try to get specific jurisdiction data from DynamoDB
      const result = await ddb.send(
        new GetCommand({
          TableName: this.TAX_TABLE_NAME,
          Key: {
            PK: `STATE#${state}`,
            SK: zipCode ? `ZIP#${zipCode}` : 'DEFAULT',
          },
        })
      );

      if (result.Item) {
        return result.Item as TaxJurisdiction;
      }
    } catch (error) {
      logger.warn('Failed to fetch jurisdiction from database, using fallback', {
        state,
        zipCode,
        error: (error as Error).message,
      });
    }

    // Fallback to hardcoded rates (these should be kept up-to-date or moved to external service)
    return this.getFallbackJurisdiction(state);
  }

  private getFallbackJurisdiction(state: string): TaxJurisdiction {
    const jurisdictions: Record<string, TaxJurisdiction> = {
      'CA': {
        state: 'CA',
        stateTaxRate: 0.0725,
        countyTaxRate: 0.01,
        cityTaxRate: 0.0025,
        specialDistrictRate: 0.005,
        rules: {
          shippingTaxable: true,
          foodTaxExempt: true,
        },
      },
      'NY': {
        state: 'NY',
        stateTaxRate: 0.04,
        countyTaxRate: 0.04875,
        rules: {
          shippingTaxable: true,
          foodTaxExempt: true,
          clothingThreshold: 110,
        },
      },
      'TX': {
        state: 'TX',
        stateTaxRate: 0.0625,
        countyTaxRate: 0.01,
        cityTaxRate: 0.01,
        rules: {
          shippingTaxable: false,
          foodTaxExempt: true,
        },
      },
      'FL': {
        state: 'FL',
        stateTaxRate: 0.06,
        countyTaxRate: 0.01,
        rules: {
          shippingTaxable: true,
          foodTaxExempt: true,
        },
      },
      'WA': {
        state: 'WA',
        stateTaxRate: 0.065,
        countyTaxRate: 0.015,
        cityTaxRate: 0.036,
        rules: {
          shippingTaxable: true,
          foodTaxExempt: true,
        },
      },
      'IL': {
        state: 'IL',
        stateTaxRate: 0.0625,
        countyTaxRate: 0.0175,
        cityTaxRate: 0.0125,
        rules: {
          shippingTaxable: false,
          foodTaxExempt: true,
        },
      },
    };

    return jurisdictions[state] || {
      state,
      stateTaxRate: 0.07, // Default 7% for unknown states
      rules: {
        shippingTaxable: true,
        foodTaxExempt: false,
      },
    };
  }

  private calculateTaxableSubtotal(request: TaxCalculationRequest): number {
    // If no items provided, assume entire subtotal is taxable
    if (!request.items || request.items.length === 0) {
      return request.subtotal;
    }

    // Calculate taxable amount based on item categories
    return request.items.reduce((sum, item) => {
      // Items marked as non-taxable (e.g., food, prescription drugs)
      if (item.taxable === false) {
        return sum;
      }

      // Category-based exemptions (example)
      const exemptCategories = ['groceries', 'prescriptions', 'medical'];
      if (item.category && exemptCategories.includes(item.category.toLowerCase())) {
        return sum;
      }

      return sum + item.amount;
    }, 0);
  }

  private round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  private round4(n: number): number {
    return Math.round(n * 10000) / 10000;
  }

  private ok(code: number, data: unknown, requestId?: string): APIGatewayProxyResult {
    return {
      statusCode: code,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': requestId || uuidv4(),
        'Cache-Control': 'public, max-age=300', // Cache tax rates for 5 minutes
      },
      body: JSON.stringify({ success: true, data }),
    };
  }

  private error(code: number, errCode: string, message: string, details?: unknown): APIGatewayProxyResult {
    const requestId = uuidv4();
    return {
      statusCode: code,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-ID': requestId,
      },
      body: JSON.stringify({
        success: false,
        error: {
          code: errCode,
          message,
          details,
          requestId,
          timestamp: new Date().toISOString(),
        },
      }),
    };
  }
}

const handler = new TaxHandler();
export const calculateTax = handler.calculateTax.bind(handler);

