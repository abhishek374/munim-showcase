import { describe, expect, it, vi } from "vitest";
import express, { type ErrorRequestHandler } from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  listBoards: vi.fn(),
  getBoardDetail: vi.fn(),
}));

vi.mock("./board-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./board-store.js")>();
  return {
    ...actual,
    listBoards: mocks.listBoards,
    getBoardDetail: mocks.getBoardDetail,
  };
});

import boardsRouter from "./routes/boards.js";
import {
  handleServiceUnavailableError,
  SERVICE_UNAVAILABLE_MESSAGE,
} from "../../lib/service-unavailable.js";

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: "user-1" };
    next();
  });
  app.use("/boards", boardsRouter);
  const errors: ErrorRequestHandler = (err, req, res, next) => {
    handleServiceUnavailableError(err, req, res, next);
  };
  app.use(errors);
  return app;
}

describe("board reads during a database reconnect", () => {
  it("returns a safe retryable 503 for a board-list outage", async () => {
    mocks.listBoards.mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));

    const res = await request(makeApp()).get("/boards?meta=1");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
  });

  it("returns a safe retryable 503 for a board-detail outage", async () => {
    mocks.getBoardDetail.mockRejectedValueOnce(
      Object.assign(new Error("database unavailable"), { code: "57P03" }),
    );

    const res = await request(makeApp()).get("/boards/network-pulse");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: SERVICE_UNAVAILABLE_MESSAGE });
  });

  it("still distinguishes a real missing board from an outage", async () => {
    mocks.getBoardDetail.mockResolvedValueOnce(undefined);

    const res = await request(makeApp()).get("/boards/not-real");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Board not found" });
  });
});