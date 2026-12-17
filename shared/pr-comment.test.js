const test = require('node:test');
const assert = require('node:assert/strict');

const { upsertComment } = require('./pr-comment');

const marker = '<!-- test-marker -->';
const repo = { owner: 'acme', repo: 'app' };
const bot = { login: 'github-actions[bot]' };

/** A fake Octokit whose paginate returns `comments`, recording what upsertComment does. */
const fakeGithub = (comments) => {
  const calls = { paginated: [], created: [], updated: [] };
  const github = {
    paginate: async (method, params) => {
      calls.paginated.push({ method, params });
      return comments;
    },
    rest: {
      issues: {
        listComments: 'listComments',
        createComment: async ({ body }) => {
          calls.created.push(body);
          return { data: { id: 2 } };
        },
        updateComment: async ({ comment_id: id, body }) => calls.updated.push({ id, body }),
      },
    },
  };
  return { github, calls };
};

test('upsertComment reads every page and updates the bot comment with the marker', async () => {
  const { github, calls } = fakeGithub([
    { id: 1, user: { login: 'someone' }, body: marker },
    { id: 9, user: bot, body: `${marker}\nold` },
  ]);
  const id = await upsertComment({ github, prNumber: 5, repo, marker, body: 'new' });
  assert.equal(id, 9);
  assert.deepEqual(calls.updated, [{ id: 9, body: 'new' }]);
  assert.equal(calls.paginated[0].method, 'listComments');
  assert.equal(calls.paginated[0].params.per_page, 100);
});

test('upsertComment creates a comment when there is none, unless create is false', async () => {
  const created = fakeGithub([]);
  assert.equal(await upsertComment({ github: created.github, prNumber: 5, repo, marker, body: 'new' }), 2);
  assert.deepEqual(created.calls.created, ['new']);

  const skipped = fakeGithub([]);
  assert.equal(await upsertComment({ github: skipped.github, prNumber: 5, repo, marker, body: 'new', create: false }), null);
  assert.deepEqual(skipped.calls.created, []);
});
