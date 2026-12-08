import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createQueryEpoch} from '../web/query-epoch.js';

test('筛选世代号只允许最新一代的响应写回',() => {
  const gate = createQueryEpoch();
  const first = gate.begin();
  assert.equal(first,1);
  assert.ok(gate.valid(first));
  const second = gate.begin();
  assert.equal(second,2);
  assert.equal(gate.latest(),2);
  assert.equal(gate.valid(first),false);
  assert.ok(gate.valid(second));
  // 继续浏览沿用当前世代；换类后旧的“下一段”令牌失效。
  const pageToken = gate.latest();
  const third = gate.begin();
  assert.equal(gate.valid(pageToken),false);
  assert.ok(gate.valid(third));
  assert.equal(gate.valid(99),false);
});
