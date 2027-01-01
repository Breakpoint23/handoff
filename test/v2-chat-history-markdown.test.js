import test from 'node:test';
import assert from 'node:assert/strict';
import { DbStore } from '../src/core/db-store.js';
import { createAppServer } from '../src/server.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';

/**
 * Fake pg pool tailored to verify DbStore.listMessages SQL shapes & ordering
 * across default latest-window, beforeId pagination, and afterId incremental fetch.
 */
function createMessagesTestPool(itemId, rows) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/FROM items i/i.test(sql)) {
        return {
          rows: [
            {
              id: itemId,
              project_slug: 'handoff',
              type: 'bug',
              title: 'Long ongoing chat',
              status: 'in_progress',
              priority: 'medium',
              labels: [],
              author: 'user',
              body: '',
              code_branch: '',
              code_pr: '',
              chat_id: '',
              created_at: new Date(),
              updated_at: new Date(),
              messages_count: rows.length,
              pending_proposals_count: 1,
            },
          ],
        };
      }

      if (/FROM messages/i.test(sql)) {
        const targetItemId = params[0];
        let filtered = rows.filter((r) => r.item_id === targetItemId);

        if (/id\s*>\s*\$2/i.test(sql)) {
          const afterId = Number(params[1]);
          const limit = Number(params[2]);
          filtered = filtered
            .filter((r) => r.id > afterId)
            .sort((a, b) => a.id - b.id)
            .slice(0, limit);
          return { rows: filtered };
        }

        if (/id\s*<\s*\$2/i.test(sql)) {
          assert.match(sql, /ORDER BY id DESC/i, 'beforeId query must select newest rows before cursor');
          assert.match(sql, /ORDER BY id ASC\s*$/i, 'beforeId outer query must return rows ascending');
          const beforeId = Number(params[1]);
          const limit = Number(params[2]);
          filtered = filtered
            .filter((r) => r.id < beforeId)
            .sort((a, b) => b.id - a.id)
            .slice(0, limit)
            .sort((a, b) => a.id - b.id);
          return { rows: filtered };
        }

        // Default latest window query
        assert.match(sql, /ORDER BY id DESC/i, 'default listMessages must fetch most recent rows first');
        assert.match(sql, /ORDER BY id ASC\s*$/i, 'default listMessages outer query must return rows ascending');
        const limit = Number(params[1]);
        filtered = filtered
          .sort((a, b) => b.id - a.id)
          .slice(0, limit)
          .sort((a, b) => a.id - b.id);
        return { rows: filtered };
      }

      return { rows: [] };
    },
  };
}

test('DbStore.listMessages returns the latest messages (including user messages & approvals) on chats with >300 rows', async () => {
  const itemId = 'BUG-001';
  const now = new Date();
  const rows = [];
  for (let i = 1; i <= 350; i++) {
    const isLatestUser = i === 349;
    const isLatestApproval = i === 350;
    rows.push({
      id: i,
      item_id: itemId,
      session_id: null,
      sender_type: isLatestUser ? 'user' : 'agent',
      sender_name: isLatestUser ? 'admin' : isLatestApproval ? 'agent:agy' : 'tool',
      kind: isLatestUser ? 'text' : isLatestApproval ? 'approval_request' : 'tool_call',
      content: isLatestUser
        ? 'Latest user message'
        : isLatestApproval
          ? 'Please approve command'
          : `Tool call #${i}`,
      metadata: isLatestApproval ? { proposal_id: 'prop-350', status: 'pending' } : {},
      created_at: now,
    });
  }

  const pool = createMessagesTestPool(itemId, rows);
  const store = new DbStore(pool);

  // 1. Default fetch returns latest 300 messages (51..350) in ascending order
  const latest = await store.listMessages(itemId);
  assert.equal(latest.length, 300);
  assert.equal(latest[0].id, 51);
  assert.equal(latest[latest.length - 2].id, 349);
  assert.equal(latest[latest.length - 2].content, 'Latest user message');
  assert.equal(latest[latest.length - 1].id, 350);
  assert.equal(latest[latest.length - 1].kind, 'approval_request');

  // 2. beforeId pagination returns the older slice in ascending order
  const older = await store.listMessages(itemId, { beforeId: 51, limit: 30 });
  assert.equal(older.length, 30);
  assert.equal(older[0].id, 21);
  assert.equal(older[older.length - 1].id, 50);

  // 3. afterId incremental fetch returns newer messages ascending
  const newer = await store.listMessages(itemId, { afterId: 345, limit: 20 });
  assert.deepEqual(
    newer.map((m) => m.id),
    [346, 347, 348, 349, 350]
  );
});

test('GET /api/items/:id/chat and /messages support latest-window and before/after pagination', async () => {
  const item = {
    id: 'BUG-001',
    project: 'handoff',
    type: 'bug',
    title: 'Ongoing chat with many tool calls',
    status: 'in_progress',
    priority: 'medium',
    labels: [],
    author: 'user',
    body: '',
    code_branch: '',
    code_pr: '',
    chat_id: '',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const messages = [];
  for (let i = 1; i <= 325; i++) {
    messages.push({
      id: i,
      item_id: item.id,
      session_id: null,
      sender_type: i === 324 ? 'user' : 'agent',
      sender_name: i === 324 ? 'admin' : 'agy',
      kind: i === 325 ? 'approval_request' : i === 324 ? 'text' : 'tool_call',
      content: i === 324 ? 'Are you there?' : i === 325 ? 'Permission needed' : `tool ${i}`,
      metadata: i === 325 ? { proposal_id: 'p-last', status: 'pending' } : {},
      created_at: new Date().toISOString(),
    });
  }

  const proposals = [
    {
      id: 'p-last',
      item_id: item.id,
      session_id: null,
      message_id: 325,
      mode: 'approval',
      title: 'Permission: git push',
      summary: 'Permission needed',
      author: 'agent:agy',
      payload: { kind: 'acp_permission', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] },
      status: 'pending',
      created_at: new Date().toISOString(),
    },
  ];

  const store = {
    async getItem(id) {
      if (id.toLowerCase() !== item.id.toLowerCase()) return null;
      return { ...item, messages_count: messages.length, pending_proposals_count: 1 };
    },
    async listMessages(_itemId, { afterId = 0, beforeId = 0, limit = 300 } = {}) {
      if (afterId > 0) {
        return messages.filter((m) => m.id > afterId).slice(0, limit);
      }
      if (beforeId > 0) {
        return messages.filter((m) => m.id < beforeId).slice(-limit);
      }
      return messages.slice(-limit);
    },
    async listSessions() {
      return [];
    },
    async listProposals() {
      return proposals;
    },
  };

  const server = createAppServer({
    store,
    customConfig: { auth: { passwordHash: '', password: '' }, runnerToken: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Default /chat returns latest 300 messages (26..325) with hasMoreMessages=true
    const chatRes = await fetch(`${baseUrl}/api/items/BUG-001/chat`);
    assert.equal(chatRes.status, 200);
    const chat = await chatRes.json();
    assert.equal(chat.messages.length, 300);
    assert.equal(chat.messages[0].id, 26);
    assert.equal(chat.messages[chat.messages.length - 2].content, 'Are you there?');
    assert.equal(chat.messages[chat.messages.length - 1].kind, 'approval_request');
    assert.equal(chat.hasMoreMessages, true);
    assert.equal(chat.totalMessages, 325);

    // Paginate earlier messages with ?before=26&limit=15 -> returns 11..25, hasMore=true
    const page1Res = await fetch(`${baseUrl}/api/items/BUG-001/messages?before=26&limit=15`);
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.equal(page1.messages.length, 15);
    assert.equal(page1.messages[0].id, 11);
    assert.equal(page1.messages[14].id, 25);
    assert.equal(page1.hasMore, true);

    // Final earlier page with ?before=11&limit=15 -> returns 1..10, hasMore=false
    const page2Res = await fetch(`${baseUrl}/api/items/BUG-001/messages?before=11&limit=15`);
    assert.equal(page2Res.status, 200);
    const page2 = await page2Res.json();
    assert.equal(page2.messages.length, 10);
    assert.equal(page2.messages[0].id, 1);
    assert.equal(page2.messages[9].id, 10);
    assert.equal(page2.hasMore, false);

    // Forward incremental fetch with ?after=323&limit=10 -> returns 324..325, hasMore=false
    const incRes = await fetch(`${baseUrl}/api/items/BUG-001/messages?after=323&limit=10`);
    assert.equal(incRes.status, 200);
    const inc = await incRes.json();
    assert.deepEqual(
      inc.messages.map((m) => m.id),
      [324, 325]
    );
    assert.equal(inc.hasMore, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('renderMarkdown preserves ordered list numbering across nested bullets, blank lines, and code blocks', () => {
  // 1. Ordered list with nested unordered sub-bullets must produce ONE <ol> (items 1, 2, 3, 4)
  const nestedMd = [
    '1. **Fix DbStore**:',
    '   - Fetch latest messages first',
    '   - Add pagination',
    '2. **Guarantee pending approvals**:',
    '   - Render fallback cards',
    '3. **Harden chat sync**:',
    '   - Re-sync on reconnect',
    '4. **Add regression tests**',
  ].join('\n');

  const nestedHtml = renderMarkdown(nestedMd);
  const olOpens = nestedHtml.match(/<ol\b[^>]*>/g) || [];
  assert.equal(olOpens.length, 1, `Expected 1 outer <ol>, got ${olOpens.length}:\n${nestedHtml}`);
  assert.match(nestedHtml, /<li><strong>Fix DbStore<\/strong>:\n<ul>/);
  assert.match(nestedHtml, /<li><strong>Guarantee pending approvals<\/strong>:\n<ul>/);
  assert.match(nestedHtml, /<li><strong>Harden chat sync<\/strong>:\n<ul>/);
  assert.match(nestedHtml, /<li><strong>Add regression tests<\/strong>/);

  // 2. Ordered list interrupted by a non-indented code block preserves start="2"
  const interruptedMd = [
    '1. First step',
    '',
    '```sql',
    'SELECT 1;',
    '```',
    '',
    '2. Second step',
    '',
    '3. Third step',
  ].join('\n');

  const interruptedHtml = renderMarkdown(interruptedMd);
  assert.match(interruptedHtml, /<ol>\n<li>First step/);
  assert.match(interruptedHtml, /<div class="md-code-block" data-lang="sql">/);
  assert.match(interruptedHtml, /<pre><code class="language-sql">.*SELECT.*1.*<\/code><\/pre>/);
  assert.match(interruptedHtml, /<ol start="2">\n<li>Second step/);
  assert.match(interruptedHtml, /<li>Third step/);

  // 3. Explicit starting number > 1 renders <ol start="5">
  const customStartHtml = renderMarkdown('5. Fifth item\n6. Sixth item');
  assert.match(customStartHtml, /<ol start="5">/);

  // 4. Loose ordered list separated by blank lines stays a single <ol>
  const looseHtml = renderMarkdown('1. Alpha\n\n2. Beta\n\n3. Gamma');
  assert.equal((looseHtml.match(/<ol\b[^>]*>/g) || []).length, 1);
});

test('renderMarkdown parses CommonMark §4.5 fenced code blocks without inline-backtick inversion (BUG-023)', () => {
  // 1. Inline triple-backtick mentions in prose & list items must NOT invert subsequent fenced blocks
  const md = [
    'Describe a fenced ```` ```clarify ```` block in prose, or mention ```json``` inline.',
    '',
    '- List item referencing ```` ```clarify ```` and ```` ```bash ```` fences.',
    '',
    '```json```',
    '',
    '```json',
    '{"ok": true, "mode": "strict"}',
    '```',
    '',
    '```bash',
    'npm test',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('<code>```clarify</code>'), `Expected inline clarify code span:\n${html}`);
  assert.ok(html.includes('<p><code>json</code></p>'), `Expected line-start inline code span:\n${html}`);
  assert.equal((html.match(/class="md-code-block"/g) || []).length, 2, `Expected exactly 2 code blocks:\n${html}`);
  assert.ok(html.includes('<div class="md-code-block" data-lang="json">'));
  assert.ok(html.includes('<div class="md-code-block" data-lang="bash">'));
  assert.ok(html.includes('&quot;mode&quot;'));
  assert.ok(html.includes('npm test'));

  // 2. 4-backtick outer fence containing inner 3-backtick lines renders as a single block
  const nestedBacktickMd = [
    '````markdown',
    'Example fence:',
    '```json',
    '{"nested": true}',
    '```',
    '````',
  ].join('\n');

  const nestedBacktickHtml = renderMarkdown(nestedBacktickMd);
  assert.equal((nestedBacktickHtml.match(/class="md-code-block"/g) || []).length, 1);
  assert.ok(nestedBacktickHtml.includes('data-lang="markdown"'));
  assert.ok(nestedBacktickHtml.includes('```json'));
  assert.ok(nestedBacktickHtml.includes('{&quot;nested&quot;: true}'));

  // 3. Tilde fences (~~~ and ~~~~ with inner ~~~ / ``` and backtick in info string)
  const tildeMd = [
    '~~~js',
    'const a = 1;',
    '```',
    '~~~',
    '',
    '~~~~md `quoted`',
    '~~~',
    'inner tilde',
    '~~~',
    '~~~~',
  ].join('\n');

  const tildeHtml = renderMarkdown(tildeMd);
  assert.equal((tildeHtml.match(/class="md-code-block"/g) || []).length, 2);
  assert.ok(tildeHtml.includes('data-lang="js"'));
  assert.ok(tildeHtml.includes('data-lang="md"'));
  assert.ok(tildeHtml.includes('inner tilde'));

  // 4. List-nested fenced blocks (tight and loose with blank lines) stay inside <li> and strip fence indent
  const listNestedMd = [
    '1. Tight code block:',
    '   ```js',
    '   const tight = 1;',
    '     const indented = 2;',
    '   ```',
    '2. Loose code block:',
    '',
    '   ```js',
    '   const loose = 3;',
    '   ```',
    '',
    '3. Final step',
  ].join('\n');

  const listNestedHtml = renderMarkdown(listNestedMd);
  assert.equal((listNestedHtml.match(/<ol\b[^>]*>/g) || []).length, 1, `Expected 1 <ol>:\n${listNestedHtml}`);
  assert.equal((listNestedHtml.match(/class="md-code-block"/g) || []).length, 2);
  assert.ok(!listNestedHtml.includes('<ol start="3">'));
  assert.ok(listNestedHtml.includes('const</span> tight'));
  assert.ok(listNestedHtml.includes('\n  <span class="md-tok-keyword">const</span> indented'));

  // 5. Unclosed streaming fence at EOF preserves preceding content and escapes HTML safely
  const streamingMd = [
    '## Streaming Reply',
    '',
    'Preceding paragraph stays intact.',
    '',
    '```js',
    'const partial = "<script>alert(1)</script>";',
  ].join('\n');

  const streamingHtml = renderMarkdown(streamingMd);
  assert.ok(streamingHtml.includes('<h2>Streaming Reply</h2>'));
  assert.ok(streamingHtml.includes('<p>Preceding paragraph stays intact.</p>'));
  assert.ok(streamingHtml.includes('<div class="md-code-block" data-lang="js">'));
  assert.ok(!streamingHtml.includes('<script>'));
  assert.ok(streamingHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('renderMarkdown supports CommonMark §6.1 multi-backtick inline code spans (BUG-023)', () => {
  const md = [
    'Literal backtick: ``foo ` bar`` and single tick: `` ` ``.',
    'All-space spans: ` ` and `  `.',
    'Unmatched run: ``unmatched `valid` text.',
    'Protected tokens: ``**not bold** BUG-023 file:///tmp/demo.js`` and **real bold**.',
  ].join('\r\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('<code>foo ` bar</code>'), html);
  assert.ok(html.includes('<code>`</code>'), html);
  assert.ok(html.includes('<code> </code>'), html);
  assert.ok(html.includes('<code>  </code>'), html);
  assert.ok(html.includes('``unmatched <code>valid</code> text.'), html);
  assert.ok(html.includes('<code>**not bold** BUG-023 file:///tmp/demo.js</code>'), html);
  assert.ok(html.includes('<strong>real bold</strong>'), html);
  assert.ok(!html.includes('data-md-open-item="BUG-023"'), html);
  assert.ok(!html.includes('data-file-path="/tmp/demo.js"'), html);
});
