import awsLambdaFastify from "@fastify/aws-lambda";
import { buildApp } from "../../src/app.js";

type LambdaEvent = {
  path?: string;
  rawPath?: string;
  [key: string]: unknown;
};

let cachedProxy: ReturnType<typeof awsLambdaFastify> | null = null;

function normalizeEvent(event: LambdaEvent): LambdaEvent {
  const prefix = "/.netlify/functions/api";
  const normalized = { ...event };

  if (typeof normalized.path === "string" && normalized.path.startsWith(prefix)) {
    normalized.path = normalized.path.slice(prefix.length) || "/";
  }

  if (typeof normalized.rawPath === "string" && normalized.rawPath.startsWith(prefix)) {
    normalized.rawPath = normalized.rawPath.slice(prefix.length) || "/";
  }

  return normalized;
}

export const handler = async (event: LambdaEvent, context: unknown) => {
  if (!cachedProxy) {
    const app = await buildApp();
    // Register awsLambdaFastify BEFORE app.ready() so its request decorator is allowed.
    const proxy = awsLambdaFastify(app);
    await app.ready();
    cachedProxy = proxy;
  }

  return cachedProxy(normalizeEvent(event) as any, context as any);
};
