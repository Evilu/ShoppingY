// utils/logger.js
'use strict';

const winston = require('winston');
const AWS = require('aws-sdk');

class Logger {
    constructor(serviceName) {
        this.serviceName = serviceName;
        this.logger = winston.createLogger({
            level: process.env.LOG_LEVEL || 'info',
            format: winston.format.combine(
                winston.format.timestamp(),
                winston.format.errors({ stack: true }),
                winston.format.json()
            ),
            defaultMeta: {
                service: serviceName,
                environment: process.env.ENVIRONMENT || 'development',
                region: process.env.AWS_REGION || 'us-east-1'
            },
            transports: [
                new winston.transports.Console({
                    format: winston.format.combine(
                        winston.format.colorize(),
                        winston.format.simple()
                    )
                })
            ]
        });

        // Add CloudWatch transport in production
        if (process.env.ENVIRONMENT === 'production') {
            const cloudwatchConfig = {
                logGroupName: `/aws/lambda/${serviceName}`,
                logStreamName: new Date().toISOString().split('T')[0],
                awsRegion: process.env.AWS_REGION || 'us-east-1',
                messageFormatter: (logObject) => JSON.stringify(logObject)
            };

            // CloudWatch transport would be added here
        }
    }

    info(message, meta = {}) {
        this.logger.info(message, this.enrichMetadata(meta));
    }

    warn(message, meta = {}) {
        this.logger.warn(message, this.enrichMetadata(meta));
    }

    error(message, meta = {}) {
        this.logger.error(message, this.enrichMetadata(meta));
    }

    debug(message, meta = {}) {
        this.logger.debug(message, this.enrichMetadata(meta));
    }

    enrichMetadata(meta) {
        return {
            ...meta,
            timestamp: new Date().toISOString(),
            correlationId: meta.correlationId || 'unknown',
            requestId: meta.requestId || 'unknown'
        };
    }
}

// utils/circuitBreaker.js
class CircuitBreaker {
    constructor(name, options = {}) {
        this.name = name;
        this.threshold = options.threshold || 5;
        this.timeout = options.timeout || 60000;
        this.resetTimeout = options.resetTimeout || 30000;

        this.state = 'CLOSED';
        this.failures = 0;
        this.nextAttempt = Date.now();
        this.successCount = 0;
        this.lastFailureTime = null;
    }

    async execute(operation) {
        if (this.state === 'OPEN') {
            if (Date.now() < this.nextAttempt) {
                throw new Error(`Circuit breaker is OPEN for ${this.name}`);
            }
            this.state = 'HALF_OPEN';
        }

        try {
            const result = await operation();
            this.onSuccess();
            return result;
        } catch (error) {
            this.onFailure();
            throw error;
        }
    }

    onSuccess() {
        this.failures = 0;
        if (this.state === 'HALF_OPEN') {
            this.successCount++;
            if (this.successCount >= 3) {
                this.state = 'CLOSED';
                this.successCount = 0;
            }
        }
    }

    onFailure() {
        this.failures++;
        this.lastFailureTime = Date.now();

        if (this.failures >= this.threshold) {
            this.state = 'OPEN';
            this.nextAttempt = Date.now() + this.timeout;
            this.successCount = 0;
        }
    }

    getState() {
        return {
            name: this.name,
            state: this.state,
            failures: this.failures,
            lastFailureTime: this.lastFailureTime
        };
    }

    reset() {
        this.state = 'CLOSED';
        this.failures = 0;
        this.successCount = 0;
        this.lastFailureTime = null;
    }
}

// utils/retryManager.js
class RetryManager {
    constructor(maxRetries = 3, initialDelay = 1000) {
        this.maxRetries = maxRetries;
        this.initialDelay = initialDelay;
    }

    async executeWithRetry(operation, options = {}) {
        const maxAttempts = options.maxRetries || this.maxRetries;
        const delay = options.initialDelay || this.initialDelay;
        const backoffMultiplier = options.backoffMultiplier || 2;
        const shouldRetry = options.shouldRetry || this.defaultShouldRetry;

        let lastError;
        let currentDelay = delay;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                const result = await operation();
                return result;
            } catch (error) {
                lastError = error;

                if (attempt === maxAttempts || !shouldRetry(error, attempt)) {
                    throw error;
                }

                // Exponential backoff with jitter
                const jitter = Math.random() * 1000;
                await this.sleep(currentDelay + jitter);
                currentDelay *= backoffMultiplier;
            }
        }

        throw lastError;
    }

    defaultShouldRetry(error, attempt) {
        // Retry on network errors and 5xx status codes
        if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
            return true;
        }

        if (error.statusCode && error.statusCode >= 500) {
            return true;
        }

        // Don't retry on client errors (4xx)
        if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
            return false;
        }

        return attempt < 3;
    }

    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

// utils/metrics.js
class MetricsCollector {
    constructor(namespace) {
        this.namespace = namespace;
        this.cloudwatch = new AWS.CloudWatch();
        this.buffer = [];
        this.flushInterval = 10000; // 10 seconds

        // Start periodic flush
        if (process.env.ENVIRONMENT === 'production') {
            setInterval(() => this.flush(), this.flushInterval);
        }
    }

    increment(metricName, value = 1, unit = 'Count') {
        this.buffer.push({
            MetricName: metricName,
            Value: value,
            Unit: unit,
            Timestamp: new Date(),
            Dimensions: [
                {
                    Name: 'Environment',
                    Value: process.env.ENVIRONMENT || 'development'
                },
                {
                    Name: 'Service',
                    Value: this.namespace
                }
            ]
        });

        // Auto-flush if buffer is getting large
        if (this.buffer.length > 20) {
            this.flush();
        }
    }

    timing(metricName, duration) {
        this.increment(metricName, duration, 'Milliseconds');
    }

    gauge(metricName, value, unit = 'None') {
        this.increment(metricName, value, unit);
    }

    async flush() {
        if (this.buffer.length === 0) return;

        const metrics = [...this.buffer];
        this.buffer = [];

        try {
            const params = {
                Namespace: `Commerce/${this.namespace}`,
                MetricData: metrics
            };

            if (process.env.ENVIRONMENT === 'production') {
                await this.cloudwatch.putMetricData(params).promise();
            } else {
                console.log('Metrics:', JSON.stringify(metrics));
            }
        } catch (error) {
            console.error('Failed to flush metrics:', error);
            // Re-add metrics to buffer for retry
            this.buffer.unshift(...metrics);
        }
    }
}

module.exports = {
    Logger,
    CircuitBreaker,
    RetryManager,
    MetricsCollector
};