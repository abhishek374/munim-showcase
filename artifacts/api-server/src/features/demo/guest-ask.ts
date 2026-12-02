/**
 * Live Ask for a visitor-demo guest (POST /api/ask): the gate that runs BEFORE
 * any model call or stream opens. Off (DEMO_ASK=off), past a limit
 * (guest-quota.ts), or with an attachment, the guest gets a plain JSON refusal
 * the Ask page renders as "Today's demo questions are used up", with the saved
 * sample questions and the check-up form. Every allowed question has already
 * been counted when the model starts, so a cap holds however many tabs or
 * machines a visitor uses.
 */
import type { Request } from "express";
import { askQuestions } from "./fixtures.js";
import { guestOf, DEMO_READ_ONLY_MESSAGE } from "./guest-access.js";
import { demoConfig, reserveDemoQuestion } from "./guest-quota.js";

export const DEMO_ASK_LIMIT_MESSAGE = "Today's demo questions are used up.";

export interface DemoAskRefusal {
  status: number;
  body: {
    error: string;
    code: "demo_ask_limit" | "demo_ask_off" | "demo_read_only";
    demo: true;
    /** Which limit: this visitor, this address, or the demo's whole day. */
    limit?: "visitor" | "address" | "daily";
    /** The saved sample questions (the public /demo page replays their answers). */
    sampleQuestions: { id: string; question: string }[];
    /** "Ask Abhishek for your own store": the website's check-up form (DEMO_CONTACT_URL). */
    contactUrl: string;
  };
}

function samples(): { id: string; question: string }[] {
  try {
    return askQuestions().map((q) => ({ id: q.id, question: q.question }));
  } catch {
    return [];
  }
}

/**
 * null: not a guest, or a guest whose question was counted and may run.
 * Otherwise the refusal to send.
 */
export async function demoAskGate(
  req: Request,
  opts: { hasAttachments: boolean; isSkillSave: boolean },
): Promise<DemoAskRefusal | null> {
  const guest = guestOf(req);
  if (!guest) return null;
  const cfg = demoConfig();
  const base = { demo: true as const, sampleQuestions: samples(), contactUrl: cfg.contactUrl };
  if (!cfg.askOn) {
    return {
      status: 403,
      body: { ...base, error: "Live questions are paused in the demo. The sample questions below show saved answers.", code: "demo_ask_off" },
    };
  }
  // Attachments are uploads, and saving a skill is a write: neither is part of the demo.
  if (opts.hasAttachments || opts.isSkillSave) {
    return { status: 403, body: { ...base, error: DEMO_READ_ONLY_MESSAGE, code: "demo_read_only" } };
  }
  const r = await reserveDemoQuestion(guest.vid, req.ip, cfg);
  if (r.ok) return null;
  return { status: 429, body: { ...base, error: DEMO_ASK_LIMIT_MESSAGE, code: "demo_ask_limit", limit: r.which } };
}
