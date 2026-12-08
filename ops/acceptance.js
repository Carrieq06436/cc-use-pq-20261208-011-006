import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {build} from './build.js';
import {exercise,openChromium} from './browser.js';
import {checkBudget} from './trace.js';
import {compareProfiles} from './compare.js';

const WORKLOADS = ['narrow-small','narrow-large'];

export async function measure(root) {
  const manifests = [];
  const profiles = [];
  await mkdir(root,{recursive:true});
  const browser = await openChromium();
  try {
    for (const mode of ['full','split']) {
      const directory = join(root,mode);
      const manifest = await build(directory,mode);
      manifests.push(manifest);
      for (const workload of WORKLOADS) {
        profiles.push(await exercise(browser,directory,workload));
      }
    }
  } finally {
    await browser.close();
  }
  const comparisons = compareProfiles(manifests,profiles);
  checkBudget(manifests,profiles);
  const gates = collectGates(profiles);
  if (gates.failures.length) {
    const report = join(root,'browser-report.json');
    await writeFile(report,JSON.stringify({manifests,profiles,comparisons,gates},null,2)+'\n');
    throw new Error('查品分段验收未通过：\n- '+gates.failures.join('\n- '));
  }
  const result = {manifests,profiles,comparisons,gates};
  const report = join(root,'browser-report.json');
  await writeFile(report,JSON.stringify(result,null,2)+'\n');
  for (const manifest of manifests) {
    console.log(manifest.mode+' 首屏 JavaScript gzip '+manifest.initialGzip+' 字节');
  }
  for (const profile of profiles) {
    const metrics = profile.metrics;
    const gate = profile.evidence.byteHalfGate;
    console.log([
      profile.mode,profile.workload,'Chromium '+profile.browser,
      profile.cards+' 件首段',
      '目录首段 '+profile.evidence.firstSegment.bytes+' B / 全量 '+profile.evidence.fullCatalogBytes+' B'+
        (gate.pass === true ? '（< 一半 ✓）' : gate.pass === null ? '（小目录不适用半额）' : '（超半额 ✗）'),
      '可查目录 '+metrics.firstViewMs.toFixed(1)+' ms',
      '首屏传输 '+metrics.firstViewBytes+' B',
      '换类竞态 '+(profile.evidence.race.staleReintroduced ? '旧响应回灌 ✗' : '旧响应未回灌 ✓'),
      '分段 '+profile.evidence.paging.totalCards+' 件',
      '售罄计数 '+profile.evidence.soldout.freshAvailable+'/'+profile.evidence.soldout.freshMatched,
      '竞争确认 '+profile.commitMs.toFixed(1)+' ms',
      '主线程阻塞 '+metrics.blocking.toFixed(1)+' ms',
    ].join(' · '));
  }
  for (const entry of comparisons) {
    console.log(entry.workload+' 实际首屏节省 '+entry.savedBytes+' B · 批次打开差值 '+
      entry.detailDifference.toFixed(1)+' ms · 采购单打开差值 '+entry.cartDifference.toFixed(1)+' ms');
  }
  console.log('详细浏览器及网络证据 '+report);
  return result;
}

function collectGates(profiles) {
  const failures = [];
  const summary = [];
  for (const profile of profiles) {
    const e = profile.evidence;
    const freshTotal = e.extra === 100 ? 35 : 2;
    const entryName = profile.metrics.startupJavaScript[0];
    const checks = [
      ['首段无预取',e.browserGateAtReady.prefetchedSegments === 0 && e.browserGateAtReady.beforeReady === 1],
      ['快速换类旧响应不回灌',Boolean(e.race) && e.race.staleReintroduced === false],
      ['逐段浏览到底',Boolean(e.paging) && e.paging.pagerEnd && e.paging.totalCards === freshTotal],
      ['跨类采购保留两项',Boolean(e.crossCategory) && e.crossCategory.cartSkus.length === 2],
      ['售罄计数与详情',Boolean(e.soldout) && e.soldout.catalogCountReflectsSoldOut &&
        e.soldout.detail.status === 200 &&
        e.soldout.detail.lots.every(lot => lot.quantity === 0)],
      ['采购单按编号打开详情',Boolean(e.cartDetailBySku) && e.cartDetailBySku.status === 200],
      ['售罄报价保留选择',Boolean(e.quoteRetention) && e.quoteRetention.soldOutLineRetained &&
        e.quoteRetention.available === 0 && e.quoteRetention.afterRemoval.feasible],
      ['缓存重载命中入口',Array.isArray(e.cache?.cachedAssets) &&
        e.cache.cachedAssets.includes(entryName)],
    ];
    if (profile.workload === 'narrow-large') {
      checks.push(['百件首段字节少于全量一半',e.byteHalfGate.pass === true]);
    }
    const failed = checks.filter(([,ok]) => !ok).map(([name]) => name);
    if (failed.length) failures.push(profile.mode+'/'+profile.workload+'：'+failed.join('、'));
    summary.push({mode:profile.mode,workload:profile.workload,checks:Object.fromEntries(checks)});
  }
  return {summary,failures};
}
