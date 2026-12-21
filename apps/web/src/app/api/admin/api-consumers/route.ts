/**
 * GET  /api/admin/api-consumers — list API consumer identities and tokens.
 * POST /api/admin/api-consumers — create identities, issue/rotate/revoke
 *                                   scoped tokens, or disable identities.
 *
 * Privileged admin boundary for issue #384. Uses the centralized admin policy
 * (`authorizeAdminRequest`) and returns plaintext tokens exactly once at
 * issuance/rotation with `Cache-Control: private, no-store, max-age=0`.
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeAdminRequest } from "@/lib/admin-auth";
import {
  API_CONSUMER_NETWORKS,
  API_CONSUMER_RATE_CLASSES,
  API_CONSUMER_SCOPES,
  ApiConsumerError,
  getApiConsumerRegistry,
  toPublicTokenMetadata,
  type ApiConsumerErrorCode,
} from "@/lib/api-consumer-identity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = "private, no-store, max-age=0";

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": NO_STORE },
  });
}

const scopeSchema = z.enum(API_CONSUMER_SCOPES);
const networkSchema = z.enum(API_CONSUMER_NETWORKS);
const rateClassSchema = z.enum(API_CONSUMER_RATE_CLASSES);
const actorSchema = z.string().trim().min(1).max(128);

const ActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create_identity"),
    owner: z.string().trim().min(1).max(256),
    name: z.string().trim().min(1).max(256),
    description: z.string().max(500).optional(),
    actor: actorSchema,
  }),
  z.object({
    action: z.literal("issue_token"),
    consumerId: z.string().min(1),
    actor: actorSchema,
    scopes: z.array(scopeSchema).min(1),
    networks: z.array(networkSchema).min(1),
    rateClass: rateClassSchema,
    label: z.string().max(128).optional(),
    expiresAt: z.number().int().optional(),
    ttlMs: z.number().int().optional(),
  }),
  z.object({
    action: z.literal("rotate_token"),
    tokenId: z.string().min(1),
    actor: actorSchema,
    overlapMs: z.number().int().optional(),
    scopes: z.array(scopeSchema).min(1).optional(),
    networks: z.array(networkSchema).min(1).optional(),
    rateClass: rateClassSchema.optional(),
    label: z.string().max(128).optional(),
    expiresAt: z.number().int().optional(),
    ttlMs: z.number().int().optional(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("revoke_token"),
    tokenId: z.string().min(1),
    actor: actorSchema,
    reason: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("disable_identity"),
    consumerId: z.string().min(1),
    actor: actorSchema,
    reason: z.string().max(500).optional(),
  }),
]);

function statusForError(code: ApiConsumerErrorCode): number {
  switch (code) {
    case "consumer_not_found":
    case "token_not_found":
      return 404;
    case "token_already_replaced":
    case "identity_disabled":
      return 409;
    default:
      return 400;
  }
}

export async function GET(request: Request): Promise<NextResponse> {
  const unauthorized = authorizeAdminRequest(request);
  if (unauthorized) return unauthorized;

  const registry = getApiConsumerRegistry();
  const identities = registry.listIdentities().map((identity) => ({
    ...identity,
    tokens: identity.tokenIds
      .map((tokenId) => registry.getToken(tokenId))
      .filter((record): record is NonNullable<typeof record> => record !== null)
      .map(toPublicTokenMetadata),
  }));
  return json({ data: { identities } });
}

export async function POST(request: Request): Promise<NextResponse> {
  const unauthorized = authorizeAdminRequest(request);
  if (unauthorized) return unauthorized;

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ error: { code: "invalid_json", message: "Request body must be valid JSON." } }, 400);
  }
  const parsed = ActionSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      {
        error: {
          code: "invalid_body",
          message: "Invalid request body.",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      },
      400,
    );
  }

  const registry = getApiConsumerRegistry();
  try {
    const body = parsed.data;
    switch (body.action) {
      case "create_identity": {
        const identity = registry.createIdentity({
          owner: body.owner,
          name: body.name,
          description: body.description,
          actor: body.actor,
        });
        return json({ data: { identity } }, 201);
      }
      case "issue_token": {
        const issued = registry.issueToken({
          consumerId: body.consumerId,
          actor: body.actor,
          scopes: body.scopes,
          networks: body.networks,
          rateClass: body.rateClass,
          label: body.label,
          expiresAt: body.expiresAt,
          ttlMs: body.ttlMs,
        });
        return json(
          {
            data: {
              token: issued.token,
              tokenMetadata: issued.metadata,
              identity: issued.identity,
            },
          },
          201,
        );
      }
      case "rotate_token": {
        const rotated = registry.rotateToken({
          tokenId: body.tokenId,
          actor: body.actor,
          overlapMs: body.overlapMs,
          scopes: body.scopes,
          networks: body.networks,
          rateClass: body.rateClass,
          label: body.label,
          expiresAt: body.expiresAt,
          ttlMs: body.ttlMs,
          reason: body.reason,
        });
        return json(
          {
            data: {
              token: rotated.token,
              tokenMetadata: rotated.metadata,
              identity: rotated.identity,
            },
          },
          201,
        );
      }
      case "revoke_token": {
        const record = registry.revokeToken({
          tokenId: body.tokenId,
          actor: body.actor,
          reason: body.reason,
        });
        return json({
          data: {
            tokenMetadata: toPublicTokenMetadata(record),
            identity: registry.getIdentity(record.consumerId),
          },
        });
      }
      case "disable_identity": {
        const identity = registry.disableIdentity({
          consumerId: body.consumerId,
          actor: body.actor,
          reason: body.reason,
        });
        return json({ data: { identity } });
      }
    }
  } catch (error) {
    if (error instanceof ApiConsumerError) {
      return json(
        { error: { code: error.code, message: error.message } },
        statusForError(error.code),
      );
    }
    return json(
      { error: { code: "internal_error", message: "Could not update API consumers." } },
      500,
    );
  }
}
