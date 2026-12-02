import assert from 'node:assert/strict';
import test from 'node:test';
import { matchFields, searchTerms } from '../matching.mjs';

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
