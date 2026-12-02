/**
 * Private boards (live test, 15-Sep): board-store's getBoardDetail hides a
 * private board from anyone but its owner, and the Ask lookups called it
 * WITHOUT the user — so a private board had no stored tile plan, no editable
 * tiles for a proposal, and no card numbers. The lookups now run as the
 * requesting user. The stores are mocked; no database.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../boards/board-store.js", () => ({ getBoardDetail: vi.fn() }));
vi.mock("../pulse/pulse-store.js", () => ({ getPulse: vi.fn() }));

import { getBoardDetail } from "../boards/board-store.js";
import { getPulse } from "../pulse/pulse-store.js";
import { boardDepsForUser, findBoardTile } from "./card-proposals.js";
import { resolveCardNumbers, type CardNumbersDeps } from "./card-numbers.js";

const mBoard = vi.mocked(getBoardDetail);
const mPulse = vi.mocked(getPulse);

beforeEach(() => vi.resetAllMocks());

describe("card-proposals — boardDepsForUser", () => {
  it("looks boards up as the user, pulses as before; no user → the default lookups (undefined)", async () => {
    mBoard.mockResolvedValue({ slug: "mine", cards: [{ cardId: "c1", title: "Stock cover" }] } as never);
    const deps = boardDepsForUser("u-owner")!;
    expect(await findBoardTile("mine", "c1", deps)).toEqual({ cardId: "c1", title: "Stock cover" });
    expect(mBoard).toHaveBeenCalledWith("mine", "u-owner");
    await deps.getPulse("p1");
    expect(mPulse).toHaveBeenCalledWith("p1");
    expect(boardDepsForUser(undefined)).toBeUndefined();
  });
});

describe("card-numbers — resolveCardNumbers with the user", () => {
  const fake = (): CardNumbersDeps =>
    ({
      getPulse: vi.fn(),
      getBoardDetail: vi.fn(async () => undefined),
      getBoardSpec: vi.fn(() => undefined),
      resolveSources: vi.fn(),
      buildCardModel: vi.fn(),
      buildCaption: vi.fn(),
      cardForRef: vi.fn(),
    }) as unknown as CardNumbersDeps;

  it("a tile's board is read as the user", async () => {
    const deps = fake();
    await resolveCardNumbers({ kind: "tile", ref: "mine:c1", label: "Stock cover" }, deps, "u-owner");
    expect(deps.getBoardDetail).toHaveBeenCalledWith("mine", "u-owner");
  });

  it("without a user the lookup is unchanged", async () => {
    const deps = fake();
    await resolveCardNumbers({ kind: "board", ref: "mine", label: "Mine" }, deps);
    expect(deps.getBoardDetail).toHaveBeenCalledWith("mine");
  });
});
