import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupOmnibox } from '../omnibox.mjs';

function omniboxFixture() {
  const handlers = {};
  let label;
  const omnibox = { setDefaultSuggestion: ({ description }) => { label = description; } };
  for (const event of ['onInputStarted', 'onInputChanged', 'onInputEntered', 'onInputCancelled'])
    omnibox[event] = { addListener: fn => { handlers[event] = fn; } };
  globalThis.chrome = { omnibox, windows: { getLastFocused: async () => ({ id: 8 }) } };
  return { handlers, readLabel: () => label };
}

test('Return follows the visible result after rapidly editing, arrows choose an explicit URL', async () => {
  const { handlers, readLabel } = omniboxFixture();
  const row = n => ({ key: String(n), title: '工厂 <' + n + '>', url: 'https://example.test/' + n, open: n === 2 });
  let resolveSlow, suggested;
  const picks = [];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    setupOmnibox(q => q === '工' ? new Promise(r => { resolveSlow = r; }) : [row(2), row(3)],
      async (choice, id, options) => picks.push([choice.url, id, options.active]));
    handlers.onInputStarted();
    handlers.onInputChanged('工', () => assert.fail('stale query reached Chrome'));
    await tick();
    handlers.onInputChanged('工厂', rows => { suggested = rows; });
    await tick();
    resolveSlow([row(1)]);
    await tick();
    assert.match(readLabel(), /&lt;2&gt;/);
    assert.equal(suggested[0].content, row(3).url);
    handlers.onInputEntered('工厂','currentTab');
    await tick();
    handlers.onInputChanged('工厂', () => {});
    await tick();
    handlers.onInputEntered(row(3).url, 'newBackgroundTab');
    await tick();
    assert.deepEqual(picks, [[row(2).url, 8, true], [row(3).url, 8, false]]);
  } finally { delete globalThis.chrome; }
});

test('same-title projects display distinct URL details in the default and the next suggestion', async () => {
  const { handlers, readLabel } = omniboxFixture();
  const row = project => ({
    key: project, title: '项目看板', group: '工作', open: true,
    url: 'https://work.example/reports/overview?view=team&project=' + project,
  });
  try {
    setupOmnibox(async () => [row('north'), row('south')], async () => {});
    const suggestions = await new Promise(resolve => handlers.onInputChanged('看板', resolve));
    assert.match(readLabel(), /工作 · work\.example …&amp;project=north/);
    assert.match(suggestions[0].description, /工作 · work\.example …&amp;project=south/);
    assert.equal(suggestions[0].content, row('south').url);
  } finally { delete globalThis.chrome; }
});
