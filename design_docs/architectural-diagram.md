graph TB
subgraph "Client Layer"
WEB[Web Client]
MOB[Mobile App]
API_CLI[API Client]
end

    subgraph "AWS Cloud - API Layer"
        AGW[AWS API Gateway<br/>Rate Limiting, Auth]
        WAF[AWS WAF<br/>Security]
        CF[CloudFront CDN]
    end

    subgraph "Authentication"
        COG[AWS Cognito<br/>JWT Auth]
    end

    subgraph "Orchestration Layer"
        SF[AWS Step Functions<br/>Order Workflow]
        EB[EventBridge<br/>Event Bus]
    end

    subgraph "Microservices - Lambda Functions"
        OS[Order Service<br/>Lambda]
        PS[Pricing Service<br/>Lambda]
        IS[Inventory Service<br/>Lambda]
        INV[Invoice Service<br/>Lambda]
        PMS[Payment Service<br/>Lambda]
        SS[Shipping Service<br/>Lambda]
        NS[Notification Service<br/>Lambda]
        US[User Service<br/>Lambda]
    end

    subgraph "Message Queuing"
        SQS1[SQS - Order Queue]
        SQS2[SQS - Notification Queue]
        DLQ[Dead Letter Queue]
        SNS[SNS Topics]
    end

    subgraph "Data Layer"
        DDB1[(DynamoDB<br/>Orders)]
        DDB2[(DynamoDB<br/>Products)]
        DDB3[(DynamoDB<br/>Users)]
        S3[(S3<br/>Invoices/Documents)]
        CACHE[ElastiCache<br/>Redis]
    end

    subgraph "External Services"
        STRIPE[Stripe API]
        PAYPAL[PayPal API]
        FEDEX[FedEx API]
        DHL[DHL API]
        SES[AWS SES<br/>Email]
    end

    subgraph "Monitoring & Observability"
        CW[CloudWatch<br/>Metrics/Logs]
        XRAY[X-Ray<br/>Tracing]
        ALARM[CloudWatch<br/>Alarms]
    end

    subgraph "Security"
        SM[Secrets Manager<br/>API Keys]
        KMS[KMS<br/>Encryption]
    end

    %% Client connections
    WEB --> CF
    MOB --> CF
    API_CLI --> CF
    CF --> WAF
    WAF --> AGW
    AGW --> COG

    %% Main flow
    AGW --> OS
    OS --> SF
    OS --> EB
    SF --> PS
    SF --> IS
    SF --> INV
    SF --> PMS
    SF --> SS
    SF --> NS

    %% Service to Database
    OS --> DDB1
    PS --> DDB2
    PS --> CACHE
    IS --> DDB2
    INV --> S3
    US --> DDB3

    %% Event-driven connections
    EB --> SQS1
    EB --> SNS
    SNS --> SQS2
    SQS2 --> NS
    SQS1 --> DLQ

    %% External service connections
    PMS --> STRIPE
    PMS --> PAYPAL
    SS --> FEDEX
    SS --> DHL
    NS --> SES

    %% Security connections
    PMS --> SM
    SS --> SM
    DDB1 --> KMS
    S3 --> KMS

    %% Monitoring connections
    OS -.-> CW
    PS -.-> CW
    IS -.-> CW
    PMS -.-> CW
    SS -.-> CW
    NS -.-> CW
    OS -.-> XRAY
    CW --> ALARM

    classDef awsService fill:#FF9900,stroke:#333,stroke-width:2px
    classDef microservice fill:#48C9B0,stroke:#333,stroke-width:2px
    classDef external fill:#85C1E2,stroke:#333,stroke-width:2px
    classDef database fill:#F7DC6F,stroke:#333,stroke-width:2px
    classDef client fill:#D2B4DE,stroke:#333,stroke-width:2px

    class AGW,SF,EB,SQS1,SQS2,DLQ,SNS,COG,CW,XRAY,ALARM,SM,KMS,WAF,CF,SES awsService
    class OS,PS,IS,INV,PMS,SS,NS,US microservice
    class STRIPE,PAYPAL,FEDEX,DHL external
    class DDB1,DDB2,DDB3,S3,CACHE database
    class WEB,MOB,API_CLI client