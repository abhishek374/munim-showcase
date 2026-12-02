/**
 * Conversation-transition regression tests for Task #156.
 *
 * These drive the REAL Ask.tsx through a mocked HTTP boundary. That distinction
 * is the whole point: the pre-existing resume-switching tests model a
 * hand-written replica of the state machine, and every one of them passed while
 * the shipped component had a deterministic hang — a replica encodes the
 * author's mental model, so a divergence between `t.isActive` and
 * `data.activeThreadId` simply was not represented in it. Only the component
 * itself can prove the component is correct.
 *
 * The invariant under test: every intent either commits or releases the
 * transition. "Opening conversation…" must never be terminal.
 */
import * as React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Router } from 'wouter';
import { TooltipProvider } from '@/components/ui/tooltip';
import { memoryLocation } from 'wouter/memory-location';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import Ask from './Ask';

const OPENING = /Opening conversation/i;

/**
 * `useResumeThread` keeps TanStack mutation retry disabled (see
 * MUTATION_RETRY_IS_BROKEN in api.ts). Resume changes the account-wide active
 * pointer, so one queued failure exhausts the attempt and surfaces the Retry UI
 * instead of risking an ambiguous replay over a newer cross-tab selection.
 */
const ALL_ATTEMPTS = 1;

interface FakeThread {
  id: string;
  title: string;
  /** [0] is asserted on; the LAST one becomes the rail preview, so they must differ. */
  messages: { id: string; role: string; text: string; createdAt: string }[];
}

/**
 * A fake conversation server.
 *
 * The account-wide pointer and the per-tab view thread are modelled SEPARATELY
 * on purpose. The production bug lives exactly in the gap between them:
 * `threads[].isActive` is the account-wide database pointer, while
 * `activeThreadId` is this tab's view. A fake that collapses them into one
 * value cannot reproduce it.
 */
function makeServer(threads: FakeThread[], accountActiveId: string, pageSize = 40) {
  const state = {
    accountActiveId,
    /** What the server serves as this tab's view when no ?threadId is sent. */
    servedViewId: accountActiveId,
    resumeFailures: new Map<string, number>(),
    startFailures: 0,
    conversationFailures: 0,
    threadPageFailures: 0,
    calls: [] as string[],
  };

  const summary = (t: FakeThread) => ({
    id: t.id,
    title: t.title,
    summary: null,
    context: null,
    // Account-wide pointer — deliberately NOT the per-tab view.
    isActive: t.id === state.accountActiveId,
    pinned: false,
    startedAt: '2026-08-20T10:00:00.000Z',
    lastMessageAt: '2026-08-20T10:00:00.000Z',
    messageCount: t.messages.length,
    preview: t.messages.at(-1)?.text ?? null,
  });

  const withMessages = () => threads.filter((t) => t.messages.length > 0);

  /** One page of history, mirroring the server's keyset paging. */
  const pageFrom = (cursor: string | null, search: string | null) => {
    let rows = withMessages();
    if (search) {
      const q = search.toLowerCase();
      rows = rows.filter((t) => t.title.toLowerCase().includes(q));
    }
    const start = cursor ? rows.findIndex((t) => t.id === cursor) + 1 : 0;
    const slice = rows.slice(start, start + pageSize);
    const last = slice[slice.length - 1];
    const hasMore = start + pageSize < rows.length;
    return { threads: slice.map(summary), hasMore, nextCursor: hasMore && last ? last.id : null };
  };

  /** The OPEN conversation only — no history list, exactly like /resume. */
  const openFor = (viewId: string) => {
    const view = threads.find((t) => t.id === viewId) ?? threads[0]!;
    return {
      conversationId: 'conv-1',
      activeThreadId: view.id,
      activeContext: null,
      messages: view.messages.map((m) => ({ ...m, context: null, answer: null })),
    };
  };

  const stateFor = (viewId: string) => {
    const page = pageFrom(null, null);
    return {
      ...openFor(viewId),
      threads: page.threads,
      threadsHasMore: page.hasMore,
      threadsCursor: page.nextCursor,
    };
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    state.calls.push(`${method} ${url}`);

    const resume = /\/api\/conversation\/([^/]+)\/resume$/.exec(url);
    if (method === 'POST' && resume) {
      const id = resume[1]!;
      const remaining = state.resumeFailures.get(id) ?? 0;
      if (remaining > 0) {
        state.resumeFailures.set(id, remaining - 1);
        // Exactly what the fixed backend now returns for a database outage.
        return json({ error: 'Service temporarily unavailable. Please try again shortly.' }, 503);
      }
      if (!threads.some((t) => t.id === id)) return json({ error: 'Thread not found' }, 404);
      state.accountActiveId = id;
      state.servedViewId = id;
      // Deliberately WITHOUT the history list — the client must merge.
      return json(openFor(id));
    }

    if (method === 'POST' && url.endsWith('/api/conversation/threads')) {
      if (state.startFailures > 0) {
        state.startFailures -= 1;
        return json({ error: 'Service temporarily unavailable. Please try again shortly.' }, 503);
      }
      return json({ ...stateFor(state.servedViewId), startedThreadId: state.servedViewId }, 201);
    }

    if (method === 'GET' && url.includes('/api/conversation/threads')) {
      if (state.threadPageFailures > 0) {
        state.threadPageFailures -= 1;
        return json({ error: 'Service temporarily unavailable. Please try again shortly.' }, 503);
      }
      const q = new URL(url, 'http://localhost').searchParams;
      return json(pageFrom(q.get('cursor'), q.get('search')));
    }

    if (method === 'GET' && url.includes('/api/conversation')) {
      if (state.conversationFailures > 0) {
        state.conversationFailures -= 1;
        return json({ error: 'Service temporarily unavailable. Please try again shortly.' }, 503);
      }
      const requested = new URL(url, 'http://localhost').searchParams.get('threadId');
      const viewId = requested && threads.some((t) => t.id === requested) ? requested : state.servedViewId;
      return json(stateFor(viewId));
    }

    return json({ error: `unexpected ${method} ${url}` }, 500);
  });

  return { state, fetchMock };
}

/**
 * `staleTime` is a parameter because it changes what these tests can prove.
 *
 * At 0, committing a thread seeds a new query key and React Query immediately
 * refetches it — which conveniently repopulates the history rail even if the
 * merge is broken. The app runs with staleTime 60s (App.tsx), where a seeded
 * cache never refetches and a broken merge blanks the rail. Merge coverage
 * therefore runs app-like; the fence test keeps 0 because it proves the fence
 * released by observing the follow-up read actually happen.
 */
function renderAsk(staleTime = 0) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime }, mutations: { retry: false } },
  });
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

/** The history rail starts collapsed, so every test opens it first. */
async function setup(staleTime = 0) {
  const user = userEvent.setup();
  renderAsk(staleTime);
  await user.click(await screen.findByRole('button', { name: /show conversations/i }));
  return user;
}

/**
 * Click a rail row. Row titles can also appear in the pane header once a
 * conversation is open, and the rail precedes the header in DOM order, so the
 * first match is the row.
 */
async function clickRow(user: ReturnType<typeof userEvent.setup>, title: string) {
  const rows = await screen.findAllByText(title);
  await user.click(rows[0]!);
}

const THREAD_A_ID = '11111111-1111-4111-8111-111111111111';
const THREAD_B_ID = '22222222-2222-4222-8222-222222222222';

const THREADS: FakeThread[] = [
  {
    id: THREAD_A_ID,
    title: 'Sales last week',
    messages: [
      { id: 'a1', role: 'user', text: 'How were sales last week?', createdAt: '2026-08-20T10:00:00.000Z' },
      { id: 'a2', role: 'munim', text: 'Sales rose 12% week on week.', createdAt: '2026-08-20T10:00:05.000Z' },
    ],
  },
  {
    id: THREAD_B_ID,
    title: 'Inventory cover',
    messages: [
      { id: 'b1', role: 'user', text: 'Which SKUs are short?', createdAt: '2026-08-20T11:00:00.000Z' },
      { id: 'b2', role: 'munim', text: 'Three SKUs are below cover.', createdAt: '2026-08-20T11:00:05.000Z' },
    ],
  },
];

/** Text unique to each pane — the LAST message is what the rail shows as preview. */
const A_BODY = 'How were sales last week?';
const B_BODY = 'Which SKUs are short?';

let server: ReturnType<typeof makeServer>;

beforeEach(() => {
  localStorage.removeItem('munim.ask.historyOpen');
  localStorage.removeItem('munim.ask.visited');
  sessionStorage.removeItem('munim.ask.historyOpen');
  sessionStorage.removeItem('munim.ask.visited');
  // This tab views A while the ACCOUNT-wide pointer sits on B — exactly the
  // divergence another tab, or a redeploy, produces in production.
  server = makeServer(THREADS, THREAD_B_ID);
  server.state.servedViewId = THREAD_A_ID;
  vi.stubGlobal('fetch', server.fetchMock);
});

describe('opening a conversation from history', () => {
  it('recovers the current conversation after a short idle reconnect window', async () => {
    sessionStorage.setItem('munim.ask.visited', 'true');
    server.state.conversationFailures = 2;

    await setup();

    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
    expect(
      server.state.calls.filter((call) => call.startsWith('GET') && call.includes('/api/conversation')),
    ).toHaveLength(4);
  });

  it('offers a reliable retry when conversation recovery is exhausted', async () => {
    sessionStorage.setItem('munim.ask.visited', 'true');
    server.state.conversationFailures = 3;
    const user = userEvent.setup();
    renderAsk();

    const retry = await screen.findByRole('button', { name: /^retry$/i }, { timeout: 4_000 });
    server.state.conversationFailures = 0;
    await user.click(retry);

    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
  });

  it('replays one transiently failed new-conversation start before surfacing an error', async () => {
    // A PostgreSQL connection reset can happen after the first request reaches
    // the service. Starting is replay-safe because the server reuses its empty
    // active thread rather than creating a duplicate.
    server.state.startFailures = 1;
    const user = await setup();

    await user.click(screen.getByRole('button', { name: /^new conversation$/i }));

    await waitFor(() =>
      expect(
        server.state.calls.filter((call) => call === 'POST /api/conversation/threads'),
      ).toHaveLength(2),
    );
    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
  });

  it('opens a row whose account-wide isActive is true but which this tab is not viewing', async () => {
    // THE REGRESSION. B.isActive is true (account pointer) but this tab views A.
    // The old code branched on t.isActive, returned without dispatching any
    // request, and left the pane on "Opening conversation…" with nothing in
    // flight that could ever settle it.
    const user = await setup();

    await clickRow(user, 'Inventory cover');

    expect(await screen.findByText(B_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
    expect(server.state.calls.some((c) => c.includes(`/api/conversation/${THREAD_B_ID}/resume`))).toBe(true);
  });

  it('releases the query fence once the open succeeds', async () => {
    // The fence is invisible in the DOM, so prove it behaviourally: committing
    // the new thread moves this tab's pin, and the follow-up read for that new
    // key can only be issued while conversation queries are enabled again.
    const user = await setup();

    await clickRow(user, 'Inventory cover');
    await screen.findByText(B_BODY);

    await waitFor(() =>
      expect(
        server.state.calls.some((c) => c.startsWith('GET') && c.includes(`threadId=${THREAD_B_ID}`)),
      ).toBe(true),
    );
  });

  it('never leaves the pane on "Opening conversation…" when the resume fails', async () => {
    server.state.resumeFailures.set(THREAD_B_ID, ALL_ATTEMPTS);
    const user = await setup();

    await clickRow(user, 'Inventory cover');

    // Terminal outcome: transition released, explicit error, retry offered.
    expect(await screen.findByRole('button', { name: /^retry$/i })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
  });

  it('recovers when the user retries after a transient failure', async () => {
    server.state.resumeFailures.set(THREAD_B_ID, ALL_ATTEMPTS);
    const user = await setup();

    await clickRow(user, 'Inventory cover');
    const retry = await screen.findByRole('button', { name: /^retry$/i });

    // The outage clears, exactly as a transient database failure would.
    server.state.resumeFailures.set(THREAD_B_ID, 0);
    await user.click(retry);

    expect(await screen.findByText(B_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
  });

  it('lets a different conversation be opened after a failed one', async () => {
    // A failure must not fence the page: the user has to be able to give up on
    // that conversation and open another.
    server.state.resumeFailures.set(THREAD_B_ID, ALL_ATTEMPTS);
    const user = await setup();

    await clickRow(user, 'Inventory cover');
    await screen.findByRole('button', { name: /^retry$/i });

    await clickRow(user, 'Sales last week');

    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
  });

  it('settles on the last selection when conversations are switched rapidly', async () => {
    const user = await setup();

    await clickRow(user, 'Inventory cover');
    await clickRow(user, 'Sales last week');

    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
  });

  it('keeps the history list when a resume omits it', async () => {
    // /resume no longer re-sends 293 rows on every click. "Absent" means
    // "unchanged", so the rail must merge rather than replace — replacing
    // would blank the history the moment a conversation was opened.
    const user = await setup(60_000);

    await clickRow(user, 'Inventory cover');
    expect(await screen.findByText(B_BODY)).toBeInTheDocument();

    expect(await screen.findAllByText('Sales last week')).not.toHaveLength(0);
    expect(await screen.findAllByText('Inventory cover')).not.toHaveLength(0);
  });

  it('clicking the conversation this tab already displays settles without a request', async () => {
    const user = await setup();
    const before = server.state.calls.filter((c) => c.includes('/resume')).length;

    await clickRow(user, 'Sales last week');

    expect(await screen.findByText(A_BODY)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(OPENING)).not.toBeInTheDocument());
    expect(server.state.calls.filter((c) => c.includes('/resume')).length).toBe(before);
  });

  it('keeps history open after starting a new conversation', async () => {
    const user = await setup();

    await user.click(screen.getByRole('button', { name: /^new conversation$/i }));

    expect(await screen.findByRole('button', { name: /collapse conversations/i })).toBeInTheDocument();
  });

  it('restores the last conversation and history visibility when Ask is remounted', async () => {
    const user = userEvent.setup();
    const view = renderAsk(60_000);

    await user.click(await screen.findByRole('button', { name: /show conversations/i }));
    await clickRow(user, 'Inventory cover');
    expect(await screen.findByText(B_BODY)).toBeInTheDocument();

    view.unmount();
    renderAsk(60_000);

    expect(await screen.findByText(B_BODY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /collapse conversations/i })).toBeInTheDocument();
  });
});

describe('history paging and search', () => {
  const MANY: FakeThread[] = Array.from({ length: 5 }, (_, i) => ({
    id: `3333333${i}-3333-4333-8333-333333333333`,
    title: `Conversation ${i}`,
    messages: [
      { id: `q${i}`, role: 'user', text: `Question number ${i}?`, createdAt: '2026-08-20T09:00:00.000Z' },
      { id: `a${i}`, role: 'munim', text: `Answer number ${i}.`, createdAt: '2026-08-20T09:00:05.000Z' },
    ],
  }));

  beforeEach(() => {
    // Page size 2 over 5 conversations — enough to need three pages.
    server = makeServer(MANY, MANY[0]!.id, 2);
    server.state.servedViewId = MANY[0]!.id;
    vi.stubGlobal('fetch', server.fetchMock);
  });

  it('shows only the first page, then loads older conversations on demand', async () => {
    const user = await setup(60_000);

    expect(await screen.findByText('Conversation 0')).toBeInTheDocument();
    expect(screen.getByText('Conversation 1')).toBeInTheDocument();
    expect(screen.queryByText('Conversation 2')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /load older conversations/i }));

    expect(await screen.findByText('Conversation 2')).toBeInTheDocument();
    expect(screen.getByText('Conversation 0')).toBeInTheDocument();
  });

  it('retries a short reconnect while loading older conversations', async () => {
    const user = await setup(60_000);
    await screen.findByText('Conversation 0');
    server.state.threadPageFailures = 2;

    await user.click(screen.getByRole('button', { name: /load older conversations/i }));

    expect(await screen.findByText('Conversation 2', {}, { timeout: 4_000 })).toBeInTheDocument();
    expect(
      server.state.calls.filter(
        (call) => call.startsWith('GET') && call.includes('/api/conversation/threads?cursor='),
      ),
    ).toHaveLength(3);
  });

  it('searches the whole history on the server, not just the loaded pages', async () => {
    // "Conversation 4" is on the THIRD page and has never been loaded. A
    // client-side filter over loaded rows could not possibly find it.
    const user = await setup(60_000);

    await screen.findByText('Conversation 0');
    expect(screen.queryByText('Conversation 4')).not.toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/search conversations/i), 'Conversation 4');

    expect(await screen.findByText('Conversation 4')).toBeInTheDocument();
    expect(
      server.state.calls.some((c) => c.startsWith('GET') && c.includes('search=')),
    ).toBe(true);
  });
});
