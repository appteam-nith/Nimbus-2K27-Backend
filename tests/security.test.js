import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  createCorsMiddleware,
  securityHeaders,
} from "../src/middleware/security.middleware.js";

function makeRes() {
  return {
    headers: {},
    statusCode: 200,
    ended: false,
    set(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    end() {
      this.ended = true;
    },
  };
}

describe("security.middleware", () => {
  it("sets standard security headers", () => {
    const res = makeRes();
    let nextCalled = false;
    securityHeaders({}, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(res.headers["X-Frame-Options"], "DENY");
    assert.equal(res.headers["Referrer-Policy"], "no-referrer");
  });

  it("handles CORS origins and OPTIONS preflight cleanly", () => {
    const prodCors = createCorsMiddleware({
      allowedOrigins: "https://app.nimbus.local,https://admin.nimbus.local",
      isProd: true,
    });

    const allowedRes = makeRes();
    let next1 = false;
    prodCors(
      { method: "GET", get: (h) => (h === "origin" ? "https://app.nimbus.local" : undefined) },
      allowedRes,
      () => {
        next1 = true;
      }
    );
    assert.equal(next1, true);
    assert.equal(allowedRes.headers["Access-Control-Allow-Origin"], "https://app.nimbus.local");
    assert.equal(allowedRes.headers.Vary, "Origin");

    const blockedRes = makeRes();
    prodCors(
      { method: "GET", get: (h) => (h === "origin" ? "https://evil.example.com" : undefined) },
      blockedRes,
      () => {}
    );
    assert.equal(blockedRes.headers["Access-Control-Allow-Origin"], undefined);

    const preflightRes = makeRes();
    let nextPreflight = false;
    prodCors(
      { method: "OPTIONS", get: () => "https://app.nimbus.local" },
      preflightRes,
      () => {
        nextPreflight = true;
      }
    );
    assert.equal(nextPreflight, false);
    assert.equal(preflightRes.statusCode, 204);
    assert.equal(preflightRes.ended, true);
    assert.ok(preflightRes.headers["Access-Control-Allow-Methods"].split(",").includes("PUT"));
  });
});
