import {chromium} from 'playwright-core';
import {access,readFile} from 'node:fs/promises';
import {strict as assert} from 'node:assert';
import {boundStage,collectPage,interactiveEvidence,catalogGate,catalogCalls} from './trace.js';
import {startMarket} from '../market/http.js';
import {catalogueWithExtra} from '../market/catalog.js';

const stepLog = (...args) => {
  if (process.env.HARVEST_ACCEPT_LOG) {
    console.error('[accept '+new Date().toISOString().slice(11,23)+']',...args);
  }
};

export async function openChromium() {
  const executablePath = process.env.HARVEST_CHROMIUM ?? '/ms-playwright/chromium-1194/chrome-linux/chrome';
  await access(executablePath);
  return chromium.launch({headless:true,executablePath,timeout:15000,
    args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
}

// 少量目录与百件以上目录都使用同一台窄屏 Chromium、同一套慢网与 CPU 节流。
export async function view(browser, url, errors = []) {
  const context = await browser.newContext({
    viewport:{width:390,height:844},
    serviceWorkers:'block',acceptDownloads:true,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror',error => errors.push(error.message));
    await page.addInitScript(collectPageInit);
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.setCacheDisabled',{cacheDisabled:true});
    await session.send('Network.emulateNetworkConditions',{
      offline:false,latency:120,
      downloadThroughput:100000,uploadThroughput:45000,
    });
    await session.send('Emulation.setCPUThrottlingRate',{rate:4});
    const navigation = await page.goto(url);
    assert.equal(navigation.status(),200);
    return {page,context,session,release:await navigation.headerValue('x-release')};
  } catch (error) {
    await context.close();
    throw error;
  }
}

// 与 trace.observePage 等价的浏览器侧初始化（addInitScript 不能引用 Node 模块）。
function collectPageInit() {
  performance.setResourceTimingBufferSize(2000);
  globalThis.blocked = [];
  new PerformanceObserver(list => {
    for (const item of list.getEntries()) {
      globalThis.blocked.push({start:item.startTime,duration:item.duration});
    }
  }).observe({type:'longtask',buffered:true});
}

function legacyFullBytes(extra) {
  const catalog = catalogueWithExtra(extra);
  return Buffer.byteLength(JSON.stringify({records:catalog.browse()}),'utf8');
}

async function loadAllSegments(page) {
  const infos = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const button = page.locator('#load-more');
    if (await button.isHidden().catch(() => true)) break;
    await button.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('#load-more');
      return Boolean(btn) && (btn.hidden || (!btn.disabled && btn.textContent.includes('加载下一段')));
    }, null,{timeout:15000});
    infos.push(await page.locator('#page-info').textContent());
  }
  return infos;
}

async function quoteCorn(page,quantity,destination='expo',day='1') {
  await page.locator('[data-add="corn"]').first().click();
  await page.locator('#cart-open').click();
  await page.locator('#quote:not([disabled])').waitFor();
  const quantityInput = page.locator('[data-quantity="corn"]');
  await quantityInput.fill(String(quantity));
  await quantityInput.press('Tab');
  await page.locator('#destination').selectOption(destination);
  await page.locator('#delivery-day').selectOption(day);
  await page.locator('#quote').click();
  await page.locator('#quote-result[data-feasible="true"]').waitFor({timeout:15000});
  return page.locator('#quote-result').textContent();
}

export async function exercise(browser,directory,workload) {
  const large = workload === 'narrow-large';
  const extra = large ? 100 : 0;
  const expectedFresh = large ? 35 : 2;
  const expectedDefaultCards = Math.min(12,extra+6);
  const fullBytes = legacyFullBytes(extra);
  const server = await startMarket(directory,{extra});
  const contexts = [];
  const errors = [];
  const evidence = {workload,extra,pageSize:12,fullCatalogBytes:fullBytes};
  stepLog('start',workload,'extra='+extra,'fullBytes='+fullBytes);
  try {
    const buyer = await view(browser,server.url,errors);
    contexts.push(buyer.context);
    const page = buyer.page;
    stepLog('buyer page open');

    // 0) 首屏就绪：第一段即可操作，corn 按自身编号排在首段。
    await page.locator('body[data-ready="true"]').waitFor({timeout:15000});
    await page.locator('[data-sku="corn"]').first().waitFor();
    const cards = await page.locator('[data-sku]').count();
    assert.equal(cards,expectedDefaultCards,'首段卡片数应等于页长或目录总数');
    await new Promise(resolve => setTimeout(resolve,120));
    const initialLogs = server.requests.filter(item => item.path === '/api/catalog');
    assert.equal(initialLogs.length,1,'首屏只应发出一次目录请求');
    const firstLog = initialLogs[0];
    assert.equal(firstLog.status,200);
    assert.ok(firstLog.bytes > 0,'目录响应字节必须被记录');
    assert.match(firstLog.search,/limit=12/);
    assert.match(firstLog.search,/offset=0/);
    evidence.firstSegment = {bytes:firstLog.bytes,search:firstLog.search,fullBytes};
    if (large) {
      assert.ok(firstLog.bytes < fullBytes/2,
        '百件工况首段 '+firstLog.bytes+' B 应少于全量 '+fullBytes+' B 的一半');
      evidence.byteHalfGate = {pass:true,ratio:firstLog.bytes/fullBytes};
    } else {
      evidence.byteHalfGate = {pass:null,note:'少量目录首段即全量，不适用半额门槛'};
    }
    const readyTrace = await page.evaluate(collectPage);
    evidence.browserGateAtReady = catalogGate(readyTrace,{fullBytes});
    assert.equal(evidence.browserGateAtReady.prefetchedSegments,0,'首段可操作前不得预取后续段');
    assert.equal(evidence.browserGateAtReady.beforeReady,1);
    stepLog('0 first segment ready cards='+cards,'firstBytes='+firstLog.bytes);

    // 买手先选杂粮（首屏第一张就是 oat）并加入采购单。
    await page.locator('[data-add="oat"]').click();
    assert.equal(await page.locator('#count').textContent(),'1');
    stepLog('1 oat added to cart');

    // 1) 快速换类竞态：把旧的 grain 首段响应故意延迟，再立刻切到 fresh。
    let settleStaleGrain = () => {};
    const staleGrainSettled = new Promise(resolve => { settleStaleGrain = resolve; });
    let raceArmed = false;
    await page.route('**/api/catalog**',async route => {
      const url = new URL(route.request().url());
      const stale = raceArmed && url.searchParams.get('group') === 'grain' &&
        url.searchParams.get('offset') === '0';
      if (stale) await new Promise(resolve => setTimeout(resolve,500));
      try {
        await route.continue();
      } catch {
        // 新筛选已中止旧请求时路由继续可能失败，正是竞态保护的一部分。
      } finally {
        if (stale) settleStaleGrain();
      }
    });
    raceArmed = true;
    await page.locator('#group').selectOption('grain');
    await page.locator('#search-form button').click();
    await page.waitForTimeout(160);
    await page.locator('#group').selectOption('fresh');
    await page.locator('#search-form button').click();
    await page.locator('#products [data-sku="corn"]').first().waitFor({timeout:15000});
    await assertOnlyGroup(page,'fresh');
    await Promise.race([staleGrainSettled,new Promise(resolve => setTimeout(resolve,3000))]);
    await page.waitForTimeout(300);
    await assertOnlyGroup(page,'fresh');
    raceArmed = false;
    const raceStatus = await page.locator('#status').textContent();
    assert.match(raceStatus,new RegExp('找到 '+expectedFresh+' 件可订展品'));
    evidence.race = {
      delayedStaleGrain:true,staleReintroduced:false,
      finalGroups:await page.locator('#products [data-sku]').evaluateAll(
        nodes => [...new Set(nodes.map(node => node.dataset.group))]),
      status:raceStatus,
    };
    stepLog('2 race settled groups='+JSON.stringify(evidence.race.finalGroups));

    // 2) 继续浏览：逐段加载直到没有下一段，过程中不替换已有卡片。
    const segmentInfos = await loadAllSegments(page);
    let freshCards = await page.locator('#products [data-sku]').count();
    assert.equal(freshCards,expectedFresh,'鲜食玉米分类应逐段显示全部 '+expectedFresh+' 件');
    assert.ok(await page.locator('#pager-end').isVisible());
    assert.equal(await page.locator('#load-more').isVisible(),false);
    assert.ok((await page.locator('#page-info').textContent()).includes('共 '+expectedFresh+' 件可订'));
    evidence.paging = {segmentsLoaded:segmentInfos.length+1,totalCards:freshCards,
      pageInfos:segmentInfos,pagerEnd:true};
    stepLog('3 paging done cards='+freshCards,'segments='+(segmentInfos.length+1));

    // 3) 跨类采购：杂粮 oat 与鲜食 corn 同在采购单，报价同时给出两批分配。
    await page.locator('[data-add="corn"]').first().click();
    assert.equal(await page.locator('#count').textContent(),'2');
    await page.locator('#cart-open').click();
    await page.locator('#cart-lines [data-quantity="oat"]').waitFor();
    await page.locator('#quote:not([disabled])').waitFor();
    const cornInput = page.locator('[data-quantity="corn"]');
    await cornInput.fill('6');
    await cornInput.press('Tab');
    await page.locator('#destination').selectOption('expo');
    await page.locator('#delivery-day').selectOption('1');
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="true"]').waitFor({timeout:15000});
    const crossQuote = await page.locator('#quote-result').textContent();
    assert.match(crossQuote,/corn-early × 6/);
    assert.match(crossQuote,/oat-early × 2/);
    evidence.crossCategory = {cartSkus:['oat','corn'],quoteLots:['corn-early×6','oat-early×2']};
    stepLog('4 cross-category quote ready');

    // 4) 第二个窄屏买手打开同一商品、同一报价并先确认，抢走 corn-early 整批。
    const rival = await view(browser,server.url,errors);
    contexts.push(rival.context);
    const rp = rival.page;
    stepLog('5 rival page open');
    await rp.locator('body[data-ready="true"]').waitFor({timeout:15000});
    await rp.locator('[data-sku="corn"]').first().waitFor();
    await rp.locator('[data-detail="corn"]').click();
    await rp.locator('#batch-detail[data-ready="true"]').waitFor({timeout:15000});
    assert.match(await rp.locator('#batch-detail').textContent(),/corn-early.*corn-late/);
    await rp.locator('#close-panel').click();
    const rivalQuote = await quoteCorn(rp,6);
    assert.match(rivalQuote,/corn-early × 6/);
    stepLog('6 rival quote ready');

    const started = performance.now();
    await rp.locator('#confirm').click();
    await rp.locator('#receipt[data-number="order-1"]').waitFor({timeout:20000});
    stepLog('7 rival order-1 confirmed');

    // 5) 主买手用旧证明确认 → 409；报价保留两项选择并给出晚批次的当前结果。
    await page.locator('#confirm').click();
    await page.getByText('报价已变化，请核算后再次确认').waitFor({timeout:20000});
    const changedQuote = await page.locator('#quote-result').textContent();
    assert.match(changedQuote,/corn-late × 6/);
    assert.match(changedQuote,/oat-early × 2/);
    assert.equal(await page.locator('#confirm').isDisabled(),true);
    assert.equal(await page.locator('[data-quantity="oat"]').count(),1);
    assert.equal(await page.locator('[data-quantity="corn"]').count(),1);
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="true"]').waitFor({timeout:15000});
    assert.match(await page.locator('#quote-result').textContent(),/corn-late × 6/);
    await page.locator('#confirm:not([disabled])').waitFor({timeout:10000});
    await page.locator('#confirm').click();
    await page.locator('#receipt[data-number="order-2"]').waitFor({timeout:20000});
    const commitMs = performance.now()-started;
    const key = await page.locator('#order-key').inputValue();
    assert.ok(key.startsWith('req-'),'确认编号应来自本次采购承诺');
    stepLog('8 main 409->requote->order-2 commitMs='+commitMs.toFixed(0));

    // 6) 另一个买手通过真实 HTTP 订走 corn 最后 2 件（corn-late 余量），玉米彻底售罄。
    const lastPickup = {destination:'expo',day:1,lines:[{sku:'corn',quantity:2}]};
    const lastQuoteResponse = await rival.context.request.post(server.url+'/api/quote',
      {data:lastPickup});
    const lastQuote = await lastQuoteResponse.json();
    assert.equal(lastQuote.ready,true);
    const lastOrderResponse = await rival.context.request.post(server.url+'/api/orders',
      {data:{requestId:'rival-corn-last',pickup:lastPickup,proof:lastQuote.proof}});
    assert.equal(lastOrderResponse.status(),201);
    stepLog('9 rival final depletion order-3');

    // 7) 重新查鲜食：下一段与目录计数反映售罄；玉米卡片不再进默认目录。
    await page.locator('#close-panel').click();
    await page.locator('#panel').waitFor({state:'hidden'});
    const refreshResponse = page.waitForResponse(response =>
      response.url().includes('/api/catalog') && response.url().includes('offset=0'),
      {timeout:15000});
    await page.locator('#search-form button').click();
    const refreshed = await (await refreshResponse).json();
    assert.equal(refreshed.matched,expectedFresh);
    assert.equal(refreshed.soldOut,1);
    assert.equal(refreshed.total,expectedFresh-1);
    assert.ok(!refreshed.records.some(row => row.sku === 'corn'));
    assert.equal(await page.locator('#products [data-sku="corn"]').count(),0);
    const soldStatus = await page.locator('#status').textContent();
    assert.match(soldStatus,new RegExp('找到 '+(expectedFresh-1)+' 件可订展品'));
    assert.match(soldStatus,/另有 1 件已售罄/);
    assert.match(await page.locator('#page-info').textContent(),
      new RegExp('共 '+(expectedFresh-1)+' 件可订'));
    await loadAllSegments(page);
    assert.equal(await page.locator('#products [data-sku]').count(),expectedFresh-1);
    assert.equal(await page.locator('#products [data-sku="corn"]').count(),0);
    assert.ok(await page.locator('#pager-end').isVisible());

    // 服务端目录与详情的独立核验：计数一致，售罄商品详情仍按自己的编号 200。
    const apiFresh = await fetch(server.url+'/api/catalog?group=fresh&limit=12&offset=0')
      .then(response => response.json());
    assert.equal(apiFresh.total,expectedFresh-1);
    assert.equal(apiFresh.soldOut,1);
    const cornDetailResponse = await fetch(server.url+'/api/product/corn');
    assert.equal(cornDetailResponse.status,200);
    const cornDetail = await cornDetailResponse.json();
    assert.deepEqual(cornDetail.lots.map(lot => lot.quantity),[0,0]);
    evidence.soldout = {
      freshMatched:expectedFresh,freshAvailable:expectedFresh-1,soldOutSkus:['corn'],
      catalogCountReflectsSoldOut:true,
      detail:{status:200,sku:cornDetail.sku,lots:cornDetail.lots.map(lot => ({id:lot.id,quantity:lot.quantity}))},
    };
    stepLog('10 soldout reflected total='+refreshed.total+' detailLots='+JSON.stringify(cornDetail.lots.map(l=>l.quantity)));

    // 8) 已选玉米不在屏幕中，仍可从采购单按编号打开它自己的批次详情。
    await page.locator('#cart-open').click();
    await page.locator('#cart-lines [data-quantity="corn"]').waitFor();
    assert.equal(await page.locator('[data-quantity="oat"]').inputValue(),'2');
    assert.equal(await page.locator('[data-quantity="corn"]').inputValue(),'6');
    await page.locator('[data-cart-detail="corn"]').click();
    await page.locator('#batch-detail[data-ready="true"]').waitFor({timeout:15000});
    const soldDetailText = await page.locator('#batch-detail').textContent();
    assert.match(soldDetailText,/corn-early/);
    assert.match(soldDetailText,/corn-late/);
    assert.match(soldDetailText,/0 盒/);
    const productLogs = server.requests.filter(item => item.path === '/api/product/corn');
    assert.ok(productLogs.at(-1).status === 200 && productLogs.at(-1).bytes > 0);
    evidence.cartDetailBySku = {request:'/api/product/corn',status:productLogs.at(-1).status};
    await page.locator('#close-panel').click();
    stepLog('11 cart line detail by sku verified');

    // 9) 报价保留售罄选择并给出当前可办结果：不可报行带可用 0；移除后杂粮报价恢复可承诺。
    await page.locator('#cart-open').click();
    await page.locator('#quote:not([disabled])').waitFor();
    await page.locator('#destination').selectOption('expo');
    await page.locator('#delivery-day').selectOption('1');
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="false"]').waitFor({timeout:15000});
    const unavailableQuote = await page.locator('#quote-result').textContent();
    assert.match(unavailableQuote,/真空甜糯玉米/);
    assert.match(unavailableQuote,/6 盒/);
    assert.match(unavailableQuote,/可用 0 盒/);
    assert.equal(await page.locator('#confirm').isDisabled(),true);
    await page.locator('button[aria-label="移除真空甜糯玉米"]').click();
    assert.equal(await page.locator('#count').textContent(),'1');
    await page.locator('#quote').click();
    await page.locator('#quote-result[data-feasible="true"]').waitFor({timeout:15000});
    assert.match(await page.locator('#quote-result').textContent(),/oat-early × 2/);
    await page.locator('#confirm:not([disabled])').waitFor({timeout:10000});
    evidence.quoteRetention = {
      soldOutLineRetained:true,issue:'UNAVAILABLE',available:0,
      afterRemoval:{sku:'oat',lots:['oat-early×2'],feasible:true},
    };
    stepLog('12 retention quote + oat recovery quote ready');

    // 10) 找回 order-2 并下载供货清单（含晚批次玉米与杂粮，不含被抢走的 corn-early）。
    await page.locator('#order-key').fill(key);
    await page.locator('#recover').click();
    await page.locator('#receipt[data-number="order-2"]').waitFor({timeout:15000});
    const attachmentPromise = page.waitForEvent('download');
    await page.locator('#packing-download').click();
    const download = await attachmentPromise;
    assert.equal(download.suggestedFilename(),'order-2.csv');
    const packing = await readFile(await download.path(),'utf8');
    assert.match(packing,/corn-late/);
    assert.match(packing,/oat-early/);
    assert.doesNotMatch(packing,/corn-early/);
    const recoveryLog = server.requests.find(item => item.path.startsWith('/api/order/'));
    assert.equal(recoveryLog?.status,200);

    // 11) 采集主线程时序证据（在两次缓存重载之前，保留完整交互标记）。
    const activeTrace = await page.evaluate(collectPage);
    const metrics = boundStage(activeTrace,server.manifest);
    const phases = interactiveEvidence(activeTrace,server.manifest);
    const catalogTimeline = catalogCalls(activeTrace);
    stepLog('13 trace collected firstViewMs='+metrics.firstViewMs.toFixed(0)+
      ' catalogCalls='+catalogTimeline.length);

    // 12) 缓存证据：在没有注册路由的第二个窄屏买手页上开启缓存，
    //     两次重载验证不可变首屏资源命中缓存（Playwright 路由拦截会绕过缓存，故不用主页面）。
    await rival.session.send('Network.setCacheDisabled',{cacheDisabled:false});
    await rival.page.reload({waitUntil:'load'});
    await rival.page.locator('body[data-ready="true"]').waitFor({timeout:15000});
    await rival.page.waitForTimeout(400);
    await rival.page.reload({waitUntil:'load'});
    await rival.page.locator('body[data-ready="true"]').waitFor({timeout:15000});
    await rival.page.waitForTimeout(400);
    const cacheTrace = await rival.page.evaluate(collectPage);
    const cachedAssets = cacheTrace.assets
      .filter(asset => asset.path.startsWith('/assets/') && asset.network === 0 && asset.decoded > 0)
      .map(asset => asset.path.slice('/assets/'.length));
    const reloadCatalog = cacheTrace.assets.filter(asset => asset.path === '/api/catalog');
    evidence.cache = {
      page:'rival',cachedAssets,catalogReloadCalls:reloadCatalog.length,
      catalogNetworkOnReload:reloadCatalog.map(asset => asset.network),
    };
    assert.ok(cachedAssets.some(name => name === server.manifest.entry),
      '缓存开启后重载，首屏入口脚本应命中缓存');
    stepLog('14 cache evidence cached='+JSON.stringify(cachedAssets));

    assert.deepEqual(errors,[],'浏览器不应产生未捕获页面错误');
    const api = server.requests.filter(item => item.path.startsWith('/api/'));
    stepLog('15 exercise complete apiCalls='+api.length);
    return {
      workload,cards,mode:server.manifest.mode,browser:browser.version(),commitMs,
      metrics,phases,catalogTimeline,evidence,
      recovery:{path:recoveryLog.path,status:recoveryLog.status,key,
        packing:download.suggestedFilename()},
      api,
      observed:'窄屏慢网下完成分段首屏、快速换类竞态、逐段浏览、杂粮→鲜食跨类采购、' +
        '并发抢批 409 重核、末批售罄计数与详情、采购单保留售罄项报价、编号详情、找回与清单、缓存重载',
    };
  } finally {
    for (const context of contexts) await context.close();
    await server.close();
  }
}

async function assertOnlyGroup(page,group) {
  const groups = await page.locator('#products [data-sku]').evaluateAll(
    nodes => [...new Set(nodes.map(node => node.dataset.group))]);
  assert.deepEqual(groups,[group],'旧分类响应不得把其他分类卡片加回当前结果');
}
