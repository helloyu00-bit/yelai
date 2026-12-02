import assert from 'node:assert/strict';
import test from 'node:test';
import { ensurePinyin, matchFields, searchTerms } from '../matching.mjs';

test('literal and Chinese ideograph skip matching work without loading pinyin-pro', async () => {
  const cold = await import('../matching.mjs?cold');
  await cold.ensurePinyin(cold.searchTerms('工厂'));
  await cold.ensurePinyin(cold.searchTerms('数工'));
  assert.equal(cold.matchFields([['数据工厂', 5]], cold.searchTerms('工厂'))?.tier, 0);
  assert.equal(cold.matchFields([['数据工厂', 5]], cold.searchTerms('数工'))?.tier, 2);
  assert.equal(cold.matchFields([['数据工厂', 5]], cold.searchTerms('sjgc')), null);
});

assert.equal(matchFields([['数据工厂', 5]], searchTerms('工厂'))?.tier, 0);
assert.equal(matchFields([['数据工厂', 5]], searchTerms('数工'))?.tier, 2);
await ensurePinyin();

test('search ranks literal, contiguous readings and compact skips in that order', () => {
  const tier = (text, query, weight = 5) => matchFields([[text, weight]], searchTerms(query))?.tier;
  assert.equal(tier('数据工厂', '工厂'), 0);
  for (const [label, query] of [
    ['数据工厂', 'sjgc'], ['数据工厂', 'gc'], ['数据工厂', 'gongchang'],
    ['重庆银行', 'cqyh'], ['google ai studio', 'gas'], ['h5 数据看板', 'h5sj'],
  ]) assert.equal(tier(label, query), 1, query);
  assert.equal(tier('数据工厂', 'sgc'), 2);
  assert.equal(tier('数据工厂', 'sg'), 2);
  assert.equal(tier('数据工厂', '数工'), 2);
  for (const query of ['sc', 's', 'gcs', '厂据', '数厂', '工厂 不存在'])
    assert.equal(tier('数据工厂', query), undefined, query);
  assert.equal(tier('数甲乙丙丁戊工厂', 'sgc'), undefined);
  assert.equal(tier('https://example.test/数据工厂', 'sjgc'), undefined);
  assert.equal(tier('数据工厂', 'sjgc', 1), undefined);
});

test('a query can mix initials, partial syllables and full pinyin in the same name', () => {
  const rank = q => matchFields([['户型聚类指标 | 看板 户型聚类', 5]], searchTerms(q))?.tier;
  for (const query of ['hx', 'hxingjl', 'huxjl', 'hxijul', 'huxingjulei', 'xingjl'])
    assert.equal(rank(query), 1, query);
  assert.equal(rank('hxinglei'), 2);
  for (const query of ['hxignjl', 'hxlj', 'xinghujl', 'hingjl'])
    assert.equal(rank(query), undefined, query);
  assert.equal(matchFields([['hxingjl', 5]], searchTerms('hxingjl')).tier, 0);
  assert.equal(matchFields([['https://example.test/户型聚类', 5]], searchTerms('hxingjl')), null);
});

test('CamelCase, PascalCase and raw-cased tuples preserve word boundaries', () => {
  const tier = (text, query) => matchFields([[text, 5]], searchTerms(query))?.tier;
  assert.equal(tier('DataWorks 看板', 'dataw'), 0);
  assert.equal(tier('DataWorks', 'dataworks'), 0);
  for (const [label, query] of [
    ['DataWorks 看板', 'dw'], ['DataWorks 看板', 'dwkb'],
    ['GitHub Actions', 'gha'], ['GitHub Actions', 'gh'],
  ]) assert.equal(tier(label, query), 1, `${label}: ${query}`);
  assert.equal(matchFields([['dataworks 看板', 5, 'DataWorks 看板']], searchTerms('dwkb'))?.tier, 1);
});

test('high-frequency Chinese polyphones match alternative readings', () => {
  const tier = (text, query) => matchFields([[text, 5]], searchTerms(query))?.tier;
  for (const [label, query] of [
    ['调表工具', 'dbgj'], ['调表工具', 'diaobiao'], ['调表工具', 'tbgj'],
    ['重庆银行', 'cqyh'], ['重庆银行', 'zqyh'], ['重庆银行', 'cqyx'],
    ['会计报表', 'kjbb'], ['会计报表', 'hjbb'],
    ['单据中心', 'djzx'], ['单据中心', 'sjzx'],
  ]) assert.equal(tier(label, query), 1, `${label}: ${query}`);
});
