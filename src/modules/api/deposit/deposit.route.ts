import type { FastifyInstance } from "fastify";
import { createDeposit } from "./deposit.service.js";
import { authenticate } from "../../auth/auth.hook.js";

type AuthUser = {
  sub: string;
  email: string;
};

export async function depositRoutes(app: FastifyInstance) {
  app.post(
    "/deposits",
    {
      preHandler: authenticate,
      schema: {
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: {
            "idempotency-key": {
              type: "string",
              minLength: 1,
            },
          },
        },
        body: {
          type: "object",
          required: ["walletId", "amount"],
          properties: {
            walletId: { type: "integer" },
            amount: { type: "string", pattern: "^[1-9][0-9]*$" },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        walletId: number;
        amount: string;
      };

      const user = request.user as AuthUser;
      const idempotencyKey = request.headers["idempotency-key"] as string;

      const result = await createDeposit(
        Number(user.sub),
        Number(body.walletId),
        BigInt(body.amount),
        idempotencyKey,
      );

      return reply.code(201).send(result);
    },
  );
}
