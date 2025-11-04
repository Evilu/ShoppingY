import Joi from 'joi';

export const orderSchema = Joi.object({
  customerId: Joi.string().required(),
  items: Joi.array()
    .items(
      Joi.object({
        productId: Joi.string().required(),
        sku: Joi.string().required(),
        name: Joi.string().required(),
        quantity: Joi.number().integer().min(1).required(),
        unitPrice: Joi.number().positive().required(),
        attributes: Joi.object(),
      })
    )
    .min(1)
    .required(),
  shippingAddress: Joi.object({
    firstName: Joi.string().required(),
    lastName: Joi.string().required(),
    email: Joi.string().email().required(),
    phone: Joi.string().required(),
    addressLine1: Joi.string().required(),
    addressLine2: Joi.string().allow('', null),
    city: Joi.string().required(),
    state: Joi.string().required(),
    postalCode: Joi.string().required(),
    country: Joi.string().required(),
  }).required(),
  billingAddress: Joi.object({
    sameAsShipping: Joi.boolean(),
    addressLine1: Joi.string(),
    addressLine2: Joi.string().allow('', null),
    city: Joi.string(),
    state: Joi.string(),
    postalCode: Joi.string(),
    country: Joi.string(),
  }).required(),
  paymentMethod: Joi.object({
    type: Joi.string().valid('CARD', 'PAYPAL', 'APPLE_PAY').required(),
    provider: Joi.string().required(),
    tokenId: Joi.string().required(),
    lastFourDigits: Joi.string(),
    brand: Joi.string(),
  }).required(),
  shippingMethod: Joi.object({
    carrier: Joi.string().valid('FEDEX', 'UPS', 'DHL', 'USPS').required(),
    serviceType: Joi.string().valid('STANDARD', 'EXPRESS', 'OVERNIGHT').required(),
    estimatedDays: Joi.number().integer().min(1),
  }).required(),
  promotionCodes: Joi.array().items(Joi.string()),
  metadata: Joi.object(),
  preferences: Joi.object(),
});

