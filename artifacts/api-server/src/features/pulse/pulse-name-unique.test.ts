import { afterEach, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { db, pulse } from "@workspace/db";
import { ensurePulseEntitySchema } from "../../lib/ensure-schema.js";
import pulsesRouter from "./routes/pulses.js";

const createdIds: string[] = [];

function app() {
  const server = express();
  server.use(express.json());
  server.use("/pulses", pulsesRouter);
  return server;
}

beforeAll(async () => {
  await ensurePulseEntitySchema();
});

afterEach(async () => {
  for (const id of createdIds.splice(0)) {
    await db.delete(pulse).where(eq(pulse.id, id));
  }
});

describe("pulse name uniqueness", () => {
  it("rejects a duplicate name regardless of case or surrounding spaces", async () => {
    const name = `Unique Pulse ${crypto.randomUUID()}`;
    const server = app();

    const first = await request(server).post("/pulses").send({ name, cards: [] });
    expect(first.status).toBe(201);
    createdIds.push(first.body.id);

    const duplicate = await request(server)
      .post("/pulses")
      .send({ name: `  ${name.toUpperCase()}  `, cards: [] });

    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toContain("already exists");
  });
});