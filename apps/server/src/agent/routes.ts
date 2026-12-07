import type { FastifyInstance } from 'fastify';
import type { AuthContext, RouteContext } from '../http/context.js';
export function registerAgentRoutes(_app: FastifyInstance, _ctx: RouteContext, _authToken: (t: string) => Promise<AuthContext>): void {}
