import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export class DatabaseClient {
  private static instance: DynamoDBDocumentClient;

  static getInstance(): DynamoDBDocumentClient {
    if (!DatabaseClient.instance) {
      const ddb = new DynamoDBClient({
        maxAttempts: 3,
      });
      DatabaseClient.instance = DynamoDBDocumentClient.from(ddb, {
        marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: true },
        unmarshallOptions: { wrapNumbers: false },
      });
    }
    return DatabaseClient.instance;
  }
}

