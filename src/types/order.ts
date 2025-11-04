export type OrderStatus =
  | 'PENDING'
  | 'CONFIRMED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export type PaymentMethodType = 'CARD' | 'PAYPAL' | 'APPLE_PAY';
export type ShippingServiceType = 'STANDARD' | 'EXPRESS' | 'OVERNIGHT';
export type CarrierType = 'FEDEX' | 'UPS' | 'DHL' | 'USPS';

export interface OrderItem {
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
  attributes?: Record<string, unknown>;
}

export interface Address {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  addressLine1: string;
  addressLine2?: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface BillingAddress {
  sameAsShipping?: boolean;
  addressLine1?: string;
  addressLine2?: string | null;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
}

export interface PaymentMethod {
  type: PaymentMethodType;
  provider: string;
  tokenId: string;
  lastFourDigits?: string;
  brand?: string;
}

export interface ShippingMethod {
  carrier: CarrierType;
  serviceType: ShippingServiceType;
  estimatedDays?: number;
}

export interface Pricing {
  subtotal: number;
  discount: number;
  tax: number;
  shipping: number;
  total: number;
  currency: string;
}

export interface Timestamps {
  createdAt: string;
  updatedAt: string;
}

export interface OrderRequest {
  customerId: string;
  items: OrderItem[];
  shippingAddress: Address;
  billingAddress: BillingAddress;
  paymentMethod: PaymentMethod;
  shippingMethod: ShippingMethod;
  promotionCodes?: string[];
  metadata?: Record<string, unknown>;
  preferences?: Record<string, unknown>;
}

export interface Order extends OrderRequest {
  orderId: string;
  orderNumber: string;
  requestId: string;
  correlationId: string;
  status: OrderStatus;
  pricing?: Pricing;
  inventoryReservationId?: string;
  workflowExecutionArn?: string;
  timestamps: Timestamps;
  events: Array<{
    eventType: string;
    payload: unknown;
    timestamp: string;
  }>;
}

export interface OrderPK {
  PK: string; // ORDER#{orderId}
  SK: string; // METADATA or EVENT#{timestamp}
  TTL?: number;
}


