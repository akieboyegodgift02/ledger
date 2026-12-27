import "dotenv/config";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyError } from "fastify";
import fastifyJwt from "@fastify/jwt";

import { sql } from "./db/index.js";

// Error Handlers
import { EmailAlreadyExistsError } from "./errors/email-already-exists-error.js";
import { InvalidCredentialsError } from "./errors/invalid-credentials-error.js";
import { WalletOwnershipError } from "./errors/wallet-ownership-error.js";
import { InsufficientBalanceError } from "./errors/insufficient-balance-error.js";
import { WalletNotFoundError } from "./errors/wallet-not-found-error.js";
import { FraudBlockedError } from "./errors/fraud-blocked-error.js";

// Routes
import { authRoutes } from "./modules/auth/auth.route.js";
import { transferRoutes } from "./modules/api/transfer/transfer.route.js";
import { depositRoutes } from "./modules/api/deposit/deposit.route.js";
import { walletRoutes } from "./modules/api/wallet/wallet.route.js";

export async function buildApp() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not defined");
  }

  if (!process.env.JWT_SECRET) {
    throw new Error("JWT_SECRET is not defined");
  }

  const app = Fastify({
    logger: true,
  });

  app.addHook("onRequest", async (request) => {
    request.log.info(
      {
        method: request.method,
        url: request.url,
      },
      "Incoming request",
    );
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Invalid request",
      });
    }

    if (error instanceof InsufficientBalanceError) {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: error.message,
      });
    }

    if (error instanceof EmailAlreadyExistsError) {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: error.message,
      });
    }

    if (error instanceof InvalidCredentialsError) {
      return reply.status(401).send({
        statusCode: 401,
        error: "Unauthorized",
        message: error.message,
      });
    }

    if (error instanceof WalletOwnershipError) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: error.message,
      });
    }

    if (error instanceof WalletNotFoundError) {
      return reply.status(404).send({
        statusCode: 404,
        error: "Not Found",
        message: error.message,
      });
    }

    if (error instanceof FraudBlockedError) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: error.message,
        riskScore: error.riskScore,
        reasons: error.reasons,
      });
    }

    request.log.error(error);

    return reply.status(500).send({
      statusCode: 500,
      error: "Internal Server Error",
      message: "Internal server error",
    });
  });

  app.get("/health", async () => {
    const result = await sql`
      SELECT NOW() AS current_time
    `;

    return {
      status: "ok",
      database: result[0],
    };
  });

  await app.register(fastifyJwt, {
    secret: process.env.JWT_SECRET,
  });

  await app.register(authRoutes);
  await app.register(transferRoutes);
  await app.register(depositRoutes);
  await app.register(walletRoutes);

  return app;
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const start = async () => {
    try {
      const app = await buildApp();
      const port = Number(process.env.PORT ?? 3000);
      const host = process.env.HOST ?? "127.0.0.1";
      await app.listen({ port, host });
    } catch (err) {
      console.error(err);
      process.exit(1);
    }
  };

  void start();
}
