import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import {OrderHandler} from "./functions/orders/create/handler";

const handlerInstance = new OrderHandler();

export const handler = async (event: APIGatewayProxyEvent, context: Context): Promise<APIGatewayProxyResult> => {
    try {
        return handlerInstance.createOrder(event, context);
    } catch (e) {
        return {
            statusCode: 500,
            body: JSON.stringify({
                message: (e as Error).message
            })
        };
    }
};

