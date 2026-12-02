/**
 * Auth feature tests — requireAuth middleware and input validation.
 * No DB writes: only validation failures are exercised on the routes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express, { type ErrorRequestHandler } from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  compare: vi.fn(),
  hash: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("bcrypt", () => ({
  default: {
    compare: mocks.compare,
    hash: mocks.hash,
  },
}));

vi.mock("@workspace/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...actual,
    db: {
      select: mocks.select,
      insert: mocks.insert,
    },
    // Auth routes read/write through the critical pool's drizzle instance
    // (T3) — mock it the same way so route tests never touch a real pool.
    criticalDb: {
      select: mocks.select,
      insert: mocks.insert,
    },
  };
});

import { requireAuth, authRouter } from "./index.js";
import {
  handleServiceUnavailableError,
  SERVICE_UNAVAILABLE_MESSAGE,
} from "../../lib/service-unavailable.js";

function appWithSession(session: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).session = { save: (cb: (err?: unknown) => void) => cb(), ...session };
    next();
  });
  app.use("/auth", authRouter);
  const testErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
    handleServiceUnavailableError(err, req, res, (unhandledError) => {
      next(unhandledError);
    });
  };
  app.use(testErrorHandler);
  return app;
}

function mockSelect(result: () => unknown) {
  mocks.select.mockReturnValue({
    from: () => ({
      where: () => ({
        limit: result,
      }),
    }),
  });
}

function mockInsert(result: () => unknown) {
  mocks.insert.mockReturnValue({
    values: () => ({
      returning: result,
    }),
  });
}

describe("requireAuth middleware", () => {
  it("returns 401 when there is no session userId", () => {
    const req = { session: {} } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();
    requireAuth(req, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: "Authentication required" });
    expect(next).not.toHaveBeenCalled();
  });

  it("calls next() when the session's user belongs to this deployment (the demo)", async () => {
    const { _setUserBrandLookupForTest } = await import("./user-brand.js");
    _setUserBrandLookupForTest(async () => null);
    const req = { session: { userId: "u1" } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();
    requireAuth(req, res, next);
    await vi.waitFor(() => expect(next).toHaveBeenCalled());
    expect(res.status).not.toHaveBeenCalled();
    _setUserBrandLookupForTest(undefined);
  });

  it("refuses (403) a user who belongs to another brand", async () => {
    const { _setUserBrandLookupForTest } = await import("./user-brand.js");
    _setUserBrandLookupForTest(async () => "t_pilot");
    const req = { session: { userId: "u2" } } as any;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;
    const next = vi.fn();
    requireAuth(req, res, next);
    await vi.waitFor(() => expect(res.status).toHaveBeenCalledWith(403));
    expect(next).not.toHaveBeenCalled();
    _setUserBrandLookupForTest(undefined);
  });
});

describe("auth routes — self-registration is closed by default", () => {
  beforeEach(() => {
    mocks.select.mockReset();
    mocks.insert.mockReset();
    vi.stubEnv("SELF_REGISTRATION_ENABLED", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("403s /register when SELF_REGISTRATION_ENABLED is unset, before touching the database", async () => {
    const app = appWithSession({});
    const res = await request(app).post("/auth/register").send({ email: "a@b.com", password: "longenough" });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Self-registration is disabled/);
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });
});

describe("auth routes — input validation", () => {
  beforeEach(() => {
    mocks.compare.mockReset();
    mocks.hash.mockReset();
    mocks.select.mockReset();
    mocks.insert.mockReset();
    // /register is closed by default (80f91ddc); these exercise its validation
    // once an operator has reopened it.
    vi.stubEnv("SELF_REGISTRATION_ENABLED", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects registration with an invalid email", async () => {
    const app = appWithSession({});
    const res = await request(app).post("/auth/register").send({ email: "nope", password: "longenough" });
    expect(res.status).toBe(400);
  });

  it("rejects registration with a short password", async () => {
    const app = appWithSession({});
    const res = await request(app).post("/auth/register").send({ email: "a@b.com", password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/8 characters/);
  });

  it("rejects login with missing fields", async () => {
    const app = appWithSession({});
    const res = await request(app).post("/auth/login").send({ email: "a@b.com" });
    expect(res.status).toBe(400);
  });
});

describe("auth routes — temporary database outages", () => {
  beforeEach(() => {
    mocks.compare.mockReset();
    mocks.hash.mockReset();
    mocks.select.mockReset();
    mocks.insert.mockReset();
    // The registration outage cases need /register reopened (closed by default, 80f91ddc).
    vi.stubEnv("SELF_REGISTRATION_ENABLED", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns a safe 503 after retrying a login user lookup", async () => {
    const outage = Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });
    const lookup = vi.fn().mockRejectedValue(outage);
    mockSelect(lookup);

    const app = appWithSession({});
    const res = await request(app)
      .post("/auth/login")
      .send({ email: "a@b.com", password: "secret" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("completes login when a user lookup succeeds after one connection failure", async () => {
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection terminated unexpectedly"))
      .mockResolvedValue([{ id: "user-1", email: "a@b.com", passwordHash: "hash" }]);
    mockSelect(lookup);
    mocks.compare.mockResolvedValue(true);

    const app = appWithSession({});
    const res = await request(app)
      .post("/auth/login")
      .send({ email: "a@b.com", password: "secret" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "user-1", email: "a@b.com", isAdmin: false });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("returns a safe 503 when registration cannot look up a user", async () => {
    mockSelect(() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")));

    const app = appWithSession({});
    const res = await request(app)
      .post("/auth/register")
      .send({ email: "a@b.com", password: "longenough" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
  });

  it("does not replay account creation after an ambiguous database disconnect", async () => {
    mockSelect(() => Promise.resolve([]));
    mocks.hash.mockResolvedValue("hash");
    const createUser = vi.fn().mockRejectedValue(new Error("Connection terminated unexpectedly"));
    mockInsert(createUser);

    const app = appWithSession({});
    const res = await request(app)
      .post("/auth/register")
      .send({ email: "a@b.com", password: "longenough" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
    expect(createUser).toHaveBeenCalledTimes(1);
  });

  it("returns a safe 503 when saving a new login session fails", async () => {
    mockSelect(() =>
      Promise.resolve([{ id: "user-1", email: "a@b.com", passwordHash: "hash" }]),
    );
    mocks.compare.mockResolvedValue(true);
    const save = vi.fn((cb: (err?: unknown) => void) =>
      cb(new Error("Connection terminated due to connection timeout")),
    );

    const app = appWithSession({ save });
    const res = await request(app)
      .post("/auth/login")
      .send({ email: "a@b.com", password: "secret" });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
    expect(save).toHaveBeenCalledTimes(3);
  });

  it("completes login when session saving succeeds after one connection failure", async () => {
    mockSelect(() =>
      Promise.resolve([{ id: "user-1", email: "a@b.com", passwordHash: "hash" }]),
    );
    mocks.compare.mockResolvedValue(true);
    const save = vi
      .fn()
      .mockImplementationOnce((cb: (err?: unknown) => void) =>
        cb(new Error("Connection terminated due to connection timeout")),
      )
      .mockImplementation((cb: (err?: unknown) => void) => cb());

    const app = appWithSession({ save });
    const res = await request(app)
      .post("/auth/login")
      .send({ email: "a@b.com", password: "secret" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "user-1", email: "a@b.com", isAdmin: false });
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("returns a safe 503 instead of expiring a valid session when its user lookup fails", async () => {
    mockSelect(() => Promise.reject(new Error("connection timeout")));

    const app = appWithSession({ userId: "user-1" });
    const res = await request(app).get("/auth/me");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
  });
});

describe("GET /auth/control-plane-signout (one sign-out from d2c)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function appForSignout(destroy: ReturnType<typeof vi.fn>) {
    const app = express();
    app.use((req, _res, next) => {
      (req as any).session = { userId: "u1", destroy };
      next();
    });
    app.use("/auth", authRouter);
    return app;
  }

  it("ends the board session and returns only to the configured control plane's /signin", async () => {
    vi.stubEnv("CONTROL_PLANE_URL", "https://munim-d2c-web-dev.fly.dev/app");
    const destroy = vi.fn((cb: (err?: unknown) => void) => cb());
    const res = await request(appForSignout(destroy)).get(
      "/auth/control-plane-signout?return=https://evil.test/x&next=//evil.test",
    );
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://munim-d2c-web-dev.fly.dev/signin");
    expect(String(res.headers["set-cookie"])).toMatch(/connect\.sid=;/);
  });

  it("lands on the board's /login when no control plane is configured", async () => {
    vi.stubEnv("CONTROL_PLANE_URL", "");
    vi.stubEnv("MUNIM_D2C_URL", "");
    const destroy = vi.fn((cb: (err?: unknown) => void) => cb());
    const res = await request(appForSignout(destroy)).get("/auth/control-plane-signout");
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(res.headers.location).toBe("/login");
  });
});
