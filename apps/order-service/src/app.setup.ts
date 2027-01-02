import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { swaggerContentSecurityPolicy } from '@jcool/platform/interface';
import { LoadSheddingMiddleware } from '@jcool/platform/resilience';
import { CheckoutAdmissionMiddleware } from './modules/order/interface/checkout-admission.middleware';

/** What main.ts adds on top of the module graph, shared so the e2e app is the one that ships. */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get(ConfigService);

  // `req.ip` keys the IP throttle tiers, so it stays off unless the deployment names its proxies.
  const trustProxy = config.get<boolean | number | string>('app.trustProxy');
  if (trustProxy !== false) {
    app.set('trust proxy', trustProxy);
  }

  const swaggerEnabled = config.get<boolean>('app.swaggerEnabled');
  app.use(helmet({ contentSecurityPolicy: swaggerEnabled ? swaggerContentSecurityPolicy : undefined }));

  const corsOrigins = config.get<string[]>('app.corsOrigins') ?? [];
  app.enableCors({
    origin: corsOrigins.length > 0 ? corsOrigins : false,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    // `POST /orders` requires the key, so a browser that may not send it cannot check out.
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'Prefer'],
    // Without `Location` it could queue a checkout and never find it again.
    exposedHeaders: ['Retry-After', 'Location', 'Preference-Applied'],
  });

  // Ahead of every Nest middleware: a refused checkout must leave no order, key or saga behind.
  app.use(app.get(LoadSheddingMiddleware).handle);
  app.use(app.get(CheckoutAdmissionMiddleware).handle);

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
}

export function createOpenApiDocument(app: NestExpressApplication): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('JCool Order Service')
    .setDescription(
      'Checkout and orders. The order, not the cart, is the source of truth for a transaction: stock is held by the inventory-service, the money by the payment-service.',
    )
    .addBearerAuth()
    .build();
  return SwaggerModule.createDocument(app, swaggerConfig);
}
