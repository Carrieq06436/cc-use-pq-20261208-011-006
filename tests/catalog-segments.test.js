import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {catalogueWithExtra,CATALOG_PAGE_SIZE} from '../market/catalog.js';
import {build} from '../ops/build.js';
import {startMarket} from '../market/http.js';

async function project(t,extra=0) {
  const root = await mkdtemp(join(tmpdir(),'harvest-segments-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const manifest = await build(root);
  const server = await startMarket(root,{extra});
  t.after(() => server.close());
  return {server,manifest};
}

function post(server,path,data) {
  return fetch(server.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
}

test('分段查品返回有序首段、下一段位置与到底标记',() => {
  const catalog = catalogueWithExtra(100);
  const full = catalog.browse();
  const first = catalog.page({limit:CATALOG_PAGE_SIZE,offset:0});
  assert.equal(first.records.length,12);
  assert.equal(first.total,106);
  assert.equal(first.matched,106);
  assert.equal(first.soldOut,0);
  assert.equal(first.hasMore,true);
  assert.equal(first.nextOffset,12);
  assert.deepEqual(first.records.map(row => row.sku),full.slice(0,12).map(row => row.sku));
  const second = catalog.page({limit:12,offset:12});
  assert.equal(second.records[0].sku,'sample-7');
  assert.equal(second.hasMore,true);
  const last = catalog.page({limit:12,offset:102});
  assert.equal(last.records.length,4);
  assert.equal(last.hasMore,false);
  assert.equal(last.nextOffset,106);
  const beyond = catalog.page({limit:12,offset:106});
  assert.equal(beyond.records.length,0);
  assert.equal(beyond.hasMore,false);
  assert.equal(beyond.total,106);
  assert.throws(() => catalog.page({group:'nope'}),{code:'INVALID_QUERY'});
});

test('百件目录首段响应体不足全量请求的一半，且不携带批次明细',() => {
  const catalog = catalogueWithExtra(100);
  const fullBody = Buffer.byteLength(JSON.stringify({records:catalog.browse()}));
  const first = catalog.page({limit:12,offset:0});
  const firstBody = Buffer.byteLength(JSON.stringify(first));
  assert.ok(firstBody < fullBody/2,`首段 ${firstBody} 字节应小于全量 ${fullBody} 字节的一半`);
  assert.ok(firstBody < 4000);
  assert.ok(first.records.every(row => !('lots' in row) && Number.isInteger(row.remaining)));
});

test('默认只保留账面合计余量达到起订量的商品，售罄计入计数但不进段',() => {
  const catalog = catalogueWithExtra(0);
  const inventory = catalog.inventory();
  const fresh = catalog.page({group:'fresh',inventory});
  assert.deepEqual(fresh.records.map(row => row.sku),['corn','white-corn']);
  assert.equal(fresh.total,2);
  assert.equal(fresh.soldOut,0);
  assert.equal(fresh.records[0].remaining,14);

  inventory.set('corn-early',0);
  inventory.set('corn-late',0);
  const depleted = catalog.page({group:'fresh',inventory});
  assert.deepEqual(depleted.records.map(row => row.sku),['white-corn']);
  assert.equal(depleted.total,1);
  assert.equal(depleted.matched,2);
  assert.equal(depleted.soldOut,1);
  assert.equal(depleted.records[0].remaining,9);

  inventory.set('corn-late',2);
  const atMin = catalog.page({group:'fresh',inventory});
  assert.deepEqual(atMin.records.map(row => row.sku),['corn','white-corn']);
  assert.equal(atMin.records[0].remaining,2);
  assert.equal(atMin.soldOut,0);

  inventory.set('corn-late',1);
  const belowMin = catalog.page({group:'fresh',inventory});
  assert.deepEqual(belowMin.records.map(row => row.sku),['white-corn']);
  assert.equal(belowMin.soldOut,1);

  const unfiltered = catalog.page({group:'fresh',inventory,availableOnly:false});
  assert.equal(unfiltered.records.length,2);
});

test('HTTP 分段与并发售罄：下一段计数反映售罄，商品详情仍按编号可查',async t => {
  const {server} = await project(t,100);
  const first = await (await fetch(server.url+'/api/catalog?group=fresh&limit=12&offset=0')).json();
  assert.equal(first.total,35);
  assert.equal(first.soldOut,0);
  assert.equal(first.records[0].sku,'corn');
  const pageTwo = await (await fetch(server.url+'/api/catalog?group=fresh&limit=12&offset=12')).json();
  assert.equal(pageTwo.records.length,12);
  assert.equal(pageTwo.records[0].sku,'sample-32');

  // 另一个买手把鲜食玉米的两批全部订走（corn×14 覆盖 6+8）。
  const pickup = {destination:'expo',day:1,lines:[{sku:'corn',quantity:14}]};
  const quote = await (await post(server,'/api/quote',pickup)).json();
  assert.equal(quote.ready,true);
  const confirmed = await post(server,'/api/orders',{requestId:'rival-corn-clear',pickup,proof:quote.proof});
  assert.equal(confirmed.status,201);

  const after = await (await fetch(server.url+'/api/catalog?group=fresh&limit=12&offset=0')).json();
  assert.equal(after.matched,35);
  assert.equal(after.soldOut,1);
  assert.equal(after.total,34);
  assert.ok(!after.records.some(row => row.sku === 'corn'));
  const last = await (await fetch(server.url+'/api/catalog?group=fresh&limit=12&offset=24')).json();
  assert.equal(last.records.length,10);
  assert.ok(!last.records.some(row => row.sku === 'corn'));

  const detail = await (await fetch(server.url+'/api/product/corn')).json();
  assert.equal(detail.sku,'corn');
  assert.equal(detail.name,'真空甜糯玉米');
  assert.deepEqual(detail.lots.map(lot => lot.quantity),[0,0]);
  assert.equal((await fetch(server.url+'/api/product/corn')).status,200);

  const logged = server.requests.filter(item => item.path === '/api/catalog');
  assert.ok(logged.every(item => item.bytes > 0));
  const firstLog = logged[0];
  assert.match(firstLog.search,/limit=12/);
  assert.ok(firstLog.bytes < 13150/2);
});

test('售罄商品留在采购单时，报价保留该行并给出当前可用结果',async t => {
  const {server} = await project(t,0);
  const clear = async (requestId,quantity) => {
    const pickup = {destination:'expo',day:1,lines:[{sku:'corn',quantity}]};
    const quote = await (await post(server,'/api/quote',pickup)).json();
    assert.ok(quote.ready);
    const response = await post(server,'/api/orders',{requestId,pickup,proof:quote.proof});
    assert.equal(response.status,201);
  };
  await clear('rival-one',6);
  await clear('rival-two',8);
  const retained = {destination:'expo',day:1,lines:[{sku:'corn',quantity:6},{sku:'oat',quantity:2}]};
  const quote = await (await post(server,'/api/quote',retained)).json();
  assert.equal(quote.ready,false);
  const corn = quote.lines.find(row => row.sku === 'corn');
  assert.equal(corn.quantity,6);
  assert.equal(corn.issue,'UNAVAILABLE');
  assert.equal(corn.available,0);
  const oat = quote.lines.find(row => row.sku === 'oat');
  assert.ok(!oat.issue);
  assert.deepEqual(oat.lots.map(lot => lot.id),['oat-early']);
  assert.equal(oat.lots[0].quantity,2);
});
