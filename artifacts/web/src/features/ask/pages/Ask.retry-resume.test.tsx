/**
 * Retry on a failed answer resumes the failed run from its checkpoint.
 *
 * Drives the REAL Ask.tsx through a mocked HTTP boundary (as the
 * conversation-transition tests do). A failed ask whose error carries a runId
 * (the server checkpointed the run) makes Retry call POST /api/ask/resume —
 * the run continues at the node that failed, nothing is asked twice. When
 * there is nothing to resume (404 / 409), the resume fails again, or the
 * failure had no runId, Retry falls back to today's behaviour: the question
 * is asked again.
 */
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Router } from 'wouter';
import { TooltipProvider } from '@/components/ui/tooltip';
import { memoryLocation } from 'wouter/memory-location';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import Ask from './Ask';

const THREAD = '11111111-1111-4111-8111-111111111111';
const RUN = `${THREAD}/22222222-2222-4222-8222-222222222222`;
const QUESTION = 'How did we trade last week?';
const ANSWER = 'Sales were 17.3 lakh last week.';
const FAILED = "Munim couldn't answer that right now.";

type Reply = { kind: 'error'; runId?: string } | { kind: 'result' } | { kind: 'nothing-to-resume' };

/** A fake Ask server: one open conversation, scripted replies for /api/ask and /api/ask/resume. */
function makeServer(script: { ask: Reply[]; resume: Reply[] }) {
  const messages: { id: string; role: string; text: string; createdAt: string }[] = [
    { id: 'a1', role: 'user', text: 'Earlier question', createdAt: '2026-09-15T09:00:00.000Z' },
    { id: 'a2', role: 'munim', text: 'Earlier answer.', createdAt: '2026-09-15T09:00:05.000Z' },
  ];
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const sse = (frames: [string, unknown][]) =>
    new Response(frames.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  const conversation = () => ({
    conversationId: 'conv-1',
    activeThreadId: THREAD,
    activeContext: null,
    messages: messages.map((m) => ({ ...m, context: null, answer: null })),
    threads: [
      {
        id: THREAD,
        title: 'Trading',
        summary: null,
        context: null,
        isActive: true,
        pinned: false,
        startedAt: '2026-09-15T09:00:00.000Z',
        lastMessageAt: '2026-09-15T09:00:05.000Z',
        messageCount: messages.length,
        preview: messages.at(-1)?.text ?? null,
      },
    ],
    threadsHasMore: false,
    threadsCursor: null,
  });
  const reply = (r: Reply) => {
    if (r.kind === 'result') {
      messages.push({ id: `m${messages.length + 1}`, role: 'munim', text: ANSWER, createdAt: new Date().toISOString() });
      return sse([
        ['stage', { stage: 'answering', detail: 'Writing the answer…', at: Date.now() }],
        ['result', { answer: ANSWER, answerType: 'prose', threadId: THREAD }],
      ]);
    }
    if (r.kind === 'error') {
      return sse([['error', { error: FAILED, reason: 'upstream-unavailable', retryable: true, threadId: THREAD, ...(r.runId ? { runId: r.runId } : {}) }]]);
    }
    return json({ error: 'There is no answer to resume for that run.', reason: 'no-checkpoint', retryable: true }, 404);
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, url, body });
    if (method === 'POST' && url.includes('/api/ask/resume')) return reply(script.resume.shift() ?? { kind: 'nothing-to-resume' });
    if (method === 'POST' && /\/api\/ask(\?|$)/.test(url)) {
      // The server persists the question before answering (and never twice in a row).
      const tail = messages.at(-1);
      if (!(tail?.role === 'user' && tail.text === body?.['question'])) {
        messages.push({ id: `m${messages.length + 1}`, role: 'user', text: String(body?.['question']), createdAt: new Date().toISOString() });
      }
      return reply(script.ask.shift() ?? { kind: 'result' });
    }
    if (method === 'GET' && url.includes('/api/conversation/threads')) return json({ threads: conversation().threads, hasMore: false, nextCursor: null });
    if (method === 'GET' && url.includes('/api/conversation')) return json(conversation());
    return json({ error: `unexpected ${method} ${url}` }, 500);
  });
  return { calls, fetchMock };
}

function renderAsk() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 }, mutations: { retry: false } } });
  const { hook } = memoryLocation({ path: '/ask', static: false });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Router hook={hook}>
          <Ask />
        </Router>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** Ask the question in the open conversation; it fails; return the failure's Retry button. */
async function askAndFail() {
  const user = userEvent.setup();
  renderAsk();
  await screen.findByText('Earlier answer.');
  await user.type(await screen.findByTestId('input-question'), `${QUESTION}{Enter}`);
  expect(await screen.findByText(FAILED)).toBeInTheDocument();
  return { user, retry: await screen.findByRole('button', { name: /^retry$/i }) };
}

/** The ask POSTs, in order, as paths. */
const asks = (server: ReturnType<typeof makeServer>) =>
  server.calls.filter((c) => c.method === 'POST' && c.url.includes('/api/ask')).map((c) => c.url.replace(/^.*?(\/api\/)/, '$1'));

let server: ReturnType<typeof makeServer>;

beforeEach(() => {
  localStorage.removeItem('munim.ask.historyOpen');
  sessionStorage.removeItem('munim.ask.historyOpen');
  // Open the current conversation, not the landing screen.
  sessionStorage.setItem('munim.ask.visited', 'true');
});

describe('Retry on a failed answer', () => {
  it('with a runId: resumes that run from its checkpoint — the question is not asked again', async () => {
    server = makeServer({ ask: [{ kind: 'error', runId: RUN }], resume: [{ kind: 'result' }] });
    vi.stubGlobal('fetch', server.fetchMock);
    const { user, retry } = await askAndFail();

    await user.click(retry);

    expect(await screen.findByText(ANSWER)).toBeInTheDocument();
    expect(asks(server)).toEqual(['/api/ask?stream=1', '/api/ask/resume?stream=1']);
    expect(server.calls.find((c) => c.url.includes('/api/ask/resume'))!.body).toEqual({ runId: RUN, threadId: THREAD });
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
  });

  it('with a runId but nothing to resume (404): falls back to asking the question again', async () => {
    server = makeServer({ ask: [{ kind: 'error', runId: RUN }, { kind: 'result' }], resume: [{ kind: 'nothing-to-resume' }] });
    vi.stubGlobal('fetch', server.fetchMock);
    const { user, retry } = await askAndFail();

    await user.click(retry);

    expect(await screen.findByText(ANSWER)).toBeInTheDocument();
    expect(asks(server)).toEqual(['/api/ask?stream=1', '/api/ask/resume?stream=1', '/api/ask?stream=1']);
    const reasked = server.calls.filter((c) => c.url.includes('/api/ask?stream=1'))[1]!;
    expect(reasked.body).toMatchObject({ question: QUESTION, threadId: THREAD });
  });

  it('with a runId whose resume fails again: falls back to asking the question again', async () => {
    server = makeServer({ ask: [{ kind: 'error', runId: RUN }, { kind: 'result' }], resume: [{ kind: 'error', runId: RUN }] });
    vi.stubGlobal('fetch', server.fetchMock);
    const { user, retry } = await askAndFail();

    await user.click(retry);

    expect(await screen.findByText(ANSWER)).toBeInTheDocument();
    expect(asks(server)).toEqual(['/api/ask?stream=1', '/api/ask/resume?stream=1', '/api/ask?stream=1']);
  });

  it('without a runId (the run was not checkpointed): asks the question again, never calls resume', async () => {
    server = makeServer({ ask: [{ kind: 'error' }, { kind: 'result' }], resume: [] });
    vi.stubGlobal('fetch', server.fetchMock);
    const { user, retry } = await askAndFail();

    await user.click(retry);

    expect(await screen.findByText(ANSWER)).toBeInTheDocument();
    expect(asks(server)).toEqual(['/api/ask?stream=1', '/api/ask?stream=1']);
  });
});
