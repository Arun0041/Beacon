import type { ResponderRoleV2 } from "@beacon/shared";

declare global {
  namespace Express {
    interface Request {
      /** Set by optionalAuth/requireRole/requirePermission when a valid access token is present. */
      responderRole?: ResponderRoleV2;
      /** Subject (user id) from a verified access token. */
      responderId?: string;
      /** Region scope from the token ("" = unrestricted). */
      responderRegion?: string;
      /** Assigned by the requestId middleware. */
      requestId?: string;
    }
  }
}

export {};
