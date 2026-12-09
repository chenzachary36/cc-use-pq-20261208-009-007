import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {compile,releaseSize} from './publish.js';
import {launch} from './journey.js';
import {startMill} from '../mill/server.js';
import {renderPreview,renderTile,previewShape,makeRoll} from '../mill/pattern.js';
import {distribution} from './audit.js';

// 两种网络工况：小屏弱网（教学机房繁忙的保守估计）与正常网络。
export const COMPARE_CONDITIONS = [
  {name:'weak-small',label:'小屏弱网 390×844 / 1000kbps / 120ms / CPU×4',
    width:390,height:844,throughput:1000,latency:120,cpu:4},
  {name:'normal',label:'正常网络 1280×800 / 20000kbps / 20ms / CPU×1',
    width:1280,height:800,throughput:20000,latency:20,cpu:1},
];

// 覆盖三种布面与全部六种尺寸组合中的代表图块，且每个目标都带一个已知瑕疵。
export const COMPARE_TARGETS = [
  {key:'twill-swatch-02-break',version:'twill',count:8,tileIndex:1},
  {key:'plain-swatch-03-stain',version:'plain',count:8,tileIndex:2},
  {key:'dense-swatch-04-knot',version:'dense',count:12,tileIndex:3},
];

export const COMPARE_FLOWS = ['browse','detail'];

// 测量预算（毫秒为最近排名 p90，少样本时相当于最大值）。
// 阈值相对实测留有约 3–6 倍裕量，用于捕获回归而不把本机抖动误判为失败。
export const previewBudgets = Object.freeze({
  'weak-small:browse:firstRecognizableMs':2000,
  'weak-small:detail:fullAvailableMs':5000,
  'normal:browse:firstRecognizableMs':800,
  'normal:detail:fullAvailableMs':1500,
  previewRatio:0.25,
});

function fail(message) {
  throw new Error('预览比对失败：' + message);
}

async function now(page) {
  return page.evaluate(() => performance.now());
}

async function waitPrecision(page,tileId,precision) {
  await page.waitForFunction(([id,mode]) => {
    const canvas = document.querySelector('#swatch');
    return canvas.dataset.tile === id && canvas.dataset.precision === mode;
  },[tileId,precision]);
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
}

async function canvasCenter(page,selector) {
  return page.locator(selector).evaluate(canvas => {
    const pixel = canvas.getContext('2d').getImageData(
      Math.floor(canvas.width / 2),Math.floor(canvas.height / 2),1,1).data;
    return [canvas.width,canvas.height,pixel[0],pixel[1],pixel[2],pixel[3]];
  });
}

async function clickBackingPixel(page,selector,px,py) {
  const point = await page.locator(selector).evaluate((canvas,[x,y]) => {
    const box = canvas.getBoundingClientRect();
    return {x:box.left + (x + 0.5) / canvas.width * box.width,
      y:box.top + (y + 0.5) / canvas.height * box.height};
  },[px,py]);
  await page.mouse.click(point.x,point.y);
}

async function clickFraction(page,selector,fx,fy) {
  const locator = page.locator(selector);
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.click(box.x + box.width * fx,box.y + box.height * fy);
}

function summarizeResources(resources) {
  const map = new Map();
  for (const item of resources) {
    const row = map.get(item.name) ?? {name:item.name,duration:item.duration,transfer:item.bytes,decoded:item.decoded};
    map.set(item.name,row);
  }
  return [...map.values()];
}

// 运行一个真实浏览器单元：一种工况 × 一个布面图块 × 一种操作流。
export async function runPreviewCell(browser,folder,spec) {
  const {condition,target,flow,sequence = 1} = spec;
  const source = await startMill(folder,{version:target.version,count:target.count});
  let context;
  const checks = [];
  const expect = (name,conditionValue,detail) => {
    checks.push({name,passed:Boolean(conditionValue),detail:detail ?? null});
    if (!conditionValue) fail(name + ' ' + JSON.stringify(detail ?? {}));
  };
  try {
    context = await browser.newContext({
      viewport:{width:condition.width,height:condition.height},serviceWorkers:'block',
    });
    await context.route('**/*',route => new URL(route.request().url()).origin === source.url ?
      route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    page.on('requestfailed',request => errors.push(request.url() + ' ' + request.failure()?.errorText));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await cdp.send('Network.emulateNetworkConditions',{
      offline:false,latency:condition.latency,
      downloadThroughput:condition.throughput * 125,
      uploadThroughput:condition.throughput * 125,
    });
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:condition.cpu});
    const station = flow === 'detail' ? '/review' : '/';
    const response = await page.goto(source.url + station,{waitUntil:'domcontentloaded'});
    expect('build-identity',(await response.headerValue('x-loom-build')) === source.manifest.id);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.waitForFunction(count => document.querySelectorAll('#tiles button').length === count,
      source.roll.tiles.length);

    const tile = source.roll.tiles[target.tileIndex];
    const witness = tile.witnesses[0];
    const shape = previewShape(tile);
    const preview = renderPreview(source.roll,tile.id);
    const previewCenterIndex = Math.floor(shape.height / 2) * shape.width + Math.floor(shape.width / 2);
    const previewCenterValue = preview[previewCenterIndex];
    const targetPreviewPath = '/previews/' + source.roll.id + '/' + tile.id;
    const targetTilePath = '/tiles/' + source.roll.id + '/' + tile.id;

    // —— 选择目标图块：首个可辨识预览出现的时刻 ——
    const tSelectBegin = await now(page);
    await page.locator('[data-tile="' + tile.id + '"]').first().click();
    await waitPrecision(page,tile.id,'preview');
    const tPreviewReady = await now(page);
    const firstRecognizableMs = tPreviewReady - tSelectBegin;
    expect('preview-pixels-match',
      JSON.stringify(await canvasCenter(page,'#swatch')) ===
        JSON.stringify([shape.width,shape.height,previewCenterValue,previewCenterValue,previewCenterValue,255]),
      {shape,previewCenterValue});

    // 预览中选中两个待查位置（候选点不是正式标记）。
    await clickFraction(page,'#swatch',0.26,0.34);
    await clickFraction(page,'#swatch',0.66,0.60);
    expect('preview-candidates-only',
      Number(await page.locator('#candidate-count').getAttribute('data-amount')) === 2 &&
      await page.locator('#mark-count').getAttribute('data-amount') === '0',
      {candidates:await page.locator('#candidate-count').getAttribute('data-amount'),
        marks:await page.locator('#mark-count').getAttribute('data-amount')});

    // 浏览另一张图（选一张启动时未预载的图块）再切回，验证不串图、缓存不重复传输。
    const other = source.roll.tiles.find(item => item.id !== tile.id && item.id !== source.roll.tiles[0].id)
      ?? source.roll.tiles.find(item => item.id !== tile.id);
    const otherShape = previewShape(other);
    const otherPreview = renderPreview(source.roll,other.id);
    const otherCenter = otherPreview[Math.floor(otherShape.height / 2) * otherShape.width + Math.floor(otherShape.width / 2)];
    await page.locator('[data-tile="' + other.id + '"]').click();
    await waitPrecision(page,other.id,'preview');
    expect('switch-preview-belongs-to-other',
      JSON.stringify(await canvasCenter(page,'#swatch')) ===
        JSON.stringify([otherShape.width,otherShape.height,otherCenter,otherCenter,otherCenter,255]),
      {other:other.id});
    await page.locator('[data-tile="' + tile.id + '"]').click();
    await waitPrecision(page,tile.id,'preview');
    expect('switch-back-preview-no-leak',
      JSON.stringify(await canvasCenter(page,'#swatch')) ===
        JSON.stringify([shape.width,shape.height,previewCenterValue,previewCenterValue,previewCenterValue,255]),
      {tile:tile.id});

    let originalLoadMs = null;
    let fullAvailableMs = firstRecognizableMs;
    let wallToOriginalMs = null;
    let evidence = null;
    let submissionId = null;

    if (flow === 'detail') {
      // —— 继续确认原始细节：显式升级到原始精度 ——
      if (witness) await page.locator('#classify').selectOption(witness.kind);
      const tDetailBegin = await now(page);
      await page.locator('#detail-open').click();
      await waitPrecision(page,tile.id,'original');
      const tOriginalReady = await now(page);
      originalLoadMs = tOriginalReady - tDetailBegin;
      fullAvailableMs = firstRecognizableMs + originalLoadMs;
      wallToOriginalMs = tOriginalReady - tSelectBegin;
      const originalValue = renderTile(source.roll,tile.id)[
        Math.floor(tile.height / 2) * tile.width + Math.floor(tile.width / 2)];
      expect('original-pixels-match',
        JSON.stringify(await canvasCenter(page,'#swatch')) ===
          JSON.stringify([tile.width,tile.height,originalValue,originalValue,originalValue,255]),
        {tile:{width:tile.width,height:tile.height},originalValue});

      // 在原始画布上按瑕疵真值位置点击，坐标属于原始坐标系。
      await clickBackingPixel(page,'#swatch',witness.x,witness.y);
      expect('one-original-mark',
        await page.locator('#mark-count').getAttribute('data-amount') === '1');

      // 再次切换图块并切回：原始像素已缓存，应直接回到原始精度且不产生新请求。
      await page.locator('[data-tile="' + other.id + '"]').click();
      await waitPrecision(page,other.id,'preview');
      await page.locator('[data-tile="' + tile.id + '"]').click();
      await waitPrecision(page,tile.id,'original');
      expect('cached-original-restored',
        await page.locator('#swatch').getAttribute('data-precision') === 'original');

      // 提交并由教师在同一页面完成复核（教师打开同一图块也命中页面内像素缓存）。
      await page.locator('#submit').click();
      await page.waitForFunction(() => Boolean(document.querySelector('#status').dataset.receipt));
      submissionId = await page.locator('#status').getAttribute('data-receipt');
      const record = source.records.get(submissionId);
      const mark = record.marks[0];
      const distance = Math.hypot(mark.x - witness.x,mark.y - witness.y);
      evidence = {
        submissionId,state:record.state,revision:record.revision,
        mark:{tile:mark.tile,kind:mark.kind,x:mark.x,y:mark.y},
        witness:{tile:tile.id,kind:witness.kind,x:witness.x,y:witness.y,radius:witness.radius},
        distance,accuracy:record.accuracy,
      };
      expect('submitted-mark-is-original-evidence',
        record.state === 'submitted' && record.marks.length === 1 &&
        mark.tile === tile.id && mark.kind === witness.kind &&
        distance <= witness.radius + 5 && record.accuracy.matched === 1,
        evidence);

      await page.locator('#review-open').click();
      await page.locator('[data-review]').click();
      await page.waitForFunction(id => document.querySelector('#review-detail')?.dataset.record === id,submissionId);
      await page.locator('[data-preview="' + tile.id + '"]').click();
      await page.waitForFunction(id => document.querySelector('#review-canvas')?.dataset.tile === id,tile.id);
      expect('teacher-canvas-original-pixels',
        JSON.stringify(await canvasCenter(page,'#review-canvas')) ===
          JSON.stringify([tile.width,tile.height,originalValue,originalValue,originalValue,255]));
      await page.locator('#teacher-note').fill('预览筛选后原始定位准确，复核通过');
      await page.locator('#decision-accepted').click();
      await page.locator('#review-list [data-state="accepted"]').waitFor();
      const reviewed = source.records.get(submissionId);
      evidence.reviewState = reviewed.state;
      evidence.revision = reviewed.revision;
      evidence.note = reviewed.decision.note;
      evidence.marksUnchanged = JSON.stringify(reviewed.marks) === JSON.stringify(record.marks);
      expect('teacher-accepted-with-identical-evidence',
        reviewed.state === 'accepted' && reviewed.revision === 2 &&
        reviewed.decision.note === '预览筛选后原始定位准确，复核通过' && evidence.marksUnchanged,
        {state:reviewed.state,revision:reviewed.revision});
    }

    const resources = summarizeResources(await page.evaluate(() =>
      performance.getEntriesByType('resource').map(entry => ({
        name:new URL(entry.name).pathname,duration:entry.duration,
        bytes:entry.transferSize,decoded:entry.decodedBodySize,
      }))));
    const http = source.requests.map(row => ({
      path:row.path,method:row.method,status:row.status,bytes:row.bytes,elapsed:row.elapsed,
    }));
    const previewRows = http.filter(row => row.path.startsWith('/previews/'));
    const tileRows = http.filter(row => row.path.startsWith('/tiles/'));
    const targetPreviewRows = previewRows.filter(row => row.path === targetPreviewPath);
    const targetTileRows = tileRows.filter(row => row.path === targetTilePath);
    const targetPreviewBytes = targetPreviewRows.reduce((sum,row) => sum + row.bytes,0);
    const targetOriginalBytes = targetTileRows.reduce((sum,row) => sum + row.bytes,0);
    const previewResource = resources.find(row => row.name === targetPreviewPath);
    const tileResource = resources.find(row => row.name === targetTilePath);

    expect('all-requests-successful',http.every(row => [200,204].includes(row.status)),
      http.filter(row => ![200,204].includes(row.status)));
    expect('no-browser-errors',errors.length === 0,errors);

    if (flow === 'browse') {
      expect('browse-never-fetches-original',tileRows.length === 0,
        tileRows.map(row => row.path));
      expect('browse-fetches-preview',targetPreviewRows.length >= 1 && targetPreviewBytes > 0);
    } else {
      expect('detail-fetches-original-once',targetTileRows.length === 1 && targetOriginalBytes === tile.width * tile.height,
        {count:targetTileRows.length,targetOriginalBytes});
      expect('detail-also-fetched-preview',targetPreviewRows.length >= 1 && targetPreviewBytes > 0);
    }
    const ratio = targetPreviewBytes / (tile.width * tile.height);
    expect('preview-byte-savings',ratio <= previewBudgets.previewRatio,{ratio});

    return {
      sequence,flow,
      condition:{name:condition.name,label:condition.label},
      target:{key:target.key,version:target.version,count:target.count,tileId:tile.id,
        width:tile.width,height:tile.height},
      timings:{
        firstRecognizableMs:Math.round(firstRecognizableMs * 100) / 100,
        originalLoadMs:originalLoadMs === null ? null : Math.round(originalLoadMs * 100) / 100,
        fullAvailableMs:Math.round(fullAvailableMs * 100) / 100,
        wallToOriginalMs:wallToOriginalMs === null ? null : Math.round(wallToOriginalMs * 100) / 100,
        previewResourceMs:previewResource ? Math.round(previewResource.duration * 100) / 100 : null,
        originalResourceMs:tileResource ? Math.round(tileResource.duration * 100) / 100 : null,
      },
      bytes:{
        targetPreviewBody:targetPreviewBytes,
        targetOriginalBody:targetOriginalBytes,
        previewRatio:Math.round(ratio * 10000) / 10000,
        previewSessionBody:previewRows.reduce((sum,row) => sum + row.bytes,0),
        originalSessionBody:tileRows.reduce((sum,row) => sum + row.bytes,0),
        previewTransferSize:previewResource?.bytes ?? 0,
        originalTransferSize:tileResource?.bytes ?? 0,
      },
      requestCounts:{previews:previewRows.length,tiles:tileRows.length,targetTile:targetTileRows.length},
      evidence,checks,http,resources,
      passed:checks.every(check => check.passed),
    };
  } finally {
    try {
      if (context) await context.close();
    } finally {
      await source.close();
    }
  }
}

function stats(values) {
  const d = distribution(values);
  return {count:d.count,minimum:Math.round(d.minimum * 100) / 100,
    median:Math.round(d.median * 100) / 100,p90:Math.round(d.p90 * 100) / 100,
    maximum:Math.round(d.maximum * 100) / 100};
}

function gate(metric,scope,value,limit,{lowerBetter=true}={}) {
  return {metric,scope,value,limit,passed:lowerBetter ? value <= limit : value >= limit};
}

export function buildComparisonReport({build,chromium,samples,runs}) {
  const cells = [];
  const gates = [];
  for (const condition of COMPARE_CONDITIONS) {
    for (const target of COMPARE_TARGETS) {
      for (const flow of COMPARE_FLOWS) {
        const key = condition.name + ':' + target.key + ':' + flow;
        const cellRuns = runs.filter(run => run.condition.name === condition.name &&
          run.target.key === target.key && run.flow === flow);
        if (cellRuns.length !== samples) fail('单元样本不完整 ' + key);
        const timingKeys = ['firstRecognizableMs','originalLoadMs','fullAvailableMs','wallToOriginalMs'];
        const timing = Object.fromEntries(timingKeys.map(key => {
          const values = cellRuns.map(run => run.timings[key]).filter(value => value !== null);
          return [key,values.length ? stats(values) : null];
        }));
        const byteValues = {
          targetPreviewBody:cellRuns.map(run => run.bytes.targetPreviewBody),
          targetOriginalBody:cellRuns.map(run => run.bytes.targetOriginalBody),
          previewRatio:cellRuns.map(run => run.bytes.previewRatio),
        };
        const cell = {
          key,condition:condition.name,target:target.key,flow,samples:cellRuns.length,
          timings:timing,
          bytes:{
            targetPreviewBody:byteValues.targetPreviewBody[0],
            targetOriginalBody:byteValues.targetOriginalBody[0],
            previewRatio:byteValues.previewRatio[0],
          },
          runs:cellRuns.map(({http,resources,...rest}) => rest),
          passed:cellRuns.every(run => run.passed),
        };
        cells.push(cell);

        const budgetKey = condition.name + ':' + flow + ':firstRecognizableMs';
        if (flow === 'browse') {
          gates.push(gate('firstRecognizableMs.p90',key,timing.firstRecognizableMs.p90,
            previewBudgets[budgetKey]));
          gates.push(gate('originalBytes',key,cell.bytes.targetOriginalBody,0));
        } else {
          gates.push(gate('fullAvailableMs.p90',key,timing.fullAvailableMs.p90,
            previewBudgets[condition.name + ':detail:fullAvailableMs']));
          gates.push(gate('originalRequestCount',key,
            Math.max(...cellRuns.map(run => run.requestCounts.targetTile)),1));
          gates.push(gate('evidenceMatchedAndReviewed',key,
            cellRuns.every(run => run.evidence && run.evidence.reviewState === 'accepted' &&
              run.evidence.revision === 2 && run.evidence.accuracy.matched === 1) ? 1 : 0,1,
            {lowerBetter:false}));
        }
        gates.push(gate('previewRatio',key,cell.bytes.previewRatio,previewBudgets.previewRatio));
      }
    }
  }
  const passed = gates.every(item => item.passed) && cells.every(cell => cell.passed);
  return {
    schema:'loom-preview-comparison/1',
    createdAt:new Date().toISOString(),
    chromium,
    build,
    conditions:COMPARE_CONDITIONS,
    targets:COMPARE_TARGETS.map(target => {
      const full = makeRoll({version:target.version,count:target.count});
      const tile = full.tiles[target.tileIndex];
      const shape = previewShape(tile);
      return {key:target.key,version:target.version,count:target.count,tileId:tile.id,
        width:tile.width,height:tile.height,originalBytes:tile.width * tile.height,
        previewWidth:shape.width,previewHeight:shape.height,previewBytes:shape.width * shape.height};
    }),
    samplesPerCell:samples,
    budgets:previewBudgets,
    cells,gates,passed,
  };
}

// ESM 中没有 require；上面的 targets 构造改为异步前在主函数里预算好。
export function summarizePreview(report) {
  const lines = ['布面预览 vs 原始细节 真实浏览器比对（固定 Chromium）',
    report.passed ? '结论：全部检查与预算通过' : '结论：存在未通过项'];
  lines.push('Chromium ' + report.chromium + '，构建 ' + report.build.id.slice(0,12) +
    '（initialGzip ' + report.build.initialGzip + ' B）');
  for (const condition of report.conditions) {
    lines.push('', '【' + condition.label + '】');
    for (const target of report.targets) {
      const browse = report.cells.find(cell => cell.condition === condition.name &&
        cell.target === target.key && cell.flow === 'browse');
      const detail = report.cells.find(cell => cell.condition === condition.name &&
        cell.target === target.key && cell.flow === 'detail');
      const fmt = stat => stat ? 'p90 ' + stat.p90 + 'ms / 最大 ' + stat.maximum + 'ms' : '—';
      lines.push('  ' + target.key + ' 原始 ' + target.originalBytes + 'B → 预览 ' +
        target.previewBytes + 'B（' + (target.previewBytes / target.originalBytes * 100).toFixed(1) + '%）');
      lines.push('    只浏览预览：首个可辨识 ' + fmt(browse.timings.firstRecognizableMs) +
        '；完整原图传输 ' + browse.bytes.targetOriginalBody + 'B；预览 ' + browse.bytes.targetPreviewBody + 'B');
      lines.push('    继续确认：首个可辨识 ' + fmt(detail.timings.firstRecognizableMs) +
        '；原始载入 ' + fmt(detail.timings.originalLoadMs) +
        '；完整可用(两段合计 p90) ' + fmt(detail.timings.fullAvailableMs) +
        '；选块到原图就绪墙钟 ' + fmt(detail.timings.wallToOriginalMs) +
        '；原始 ' + detail.bytes.targetOriginalBody + 'B；复核 ' +
        (detail.runs[0].evidence?.reviewState ?? '—'));
    }
  }
  lines.push('', '门禁：');
  for (const row of report.gates) {
    lines.push('  ' + (row.passed ? 'PASS ' : 'FAIL ') + row.metric + ' [' + row.scope + '] ' +
      row.value + ' / 限 ' + row.limit);
  }
  return lines.join('\n') + '\n';
}

async function saveReport(directory,report) {
  await fs.mkdir(directory,{recursive:true});
  const temp = await fs.mkdtemp(path.join(directory,'.preview-'));
  const final = path.join(directory,randomUUID());
  try {
    await fs.writeFile(path.join(temp,'report.json'),JSON.stringify(report,null,2) + '\n');
    await fs.writeFile(path.join(temp,'summary.txt'),summarizePreview(report));
    await fs.rename(temp,final);
    return final;
  } finally {
    await fs.rm(temp,{recursive:true,force:true});
  }
}

export async function runPreviewComparison({output='results/preview',samples=2,folder}={}) {
  const ownFolder = !folder;
  const buildFolder = folder ?? await fs.mkdtemp(path.join(os.tmpdir(),'loom-preview-'));
  let browser;
  try {
    const manifest = await compile(path.join(buildFolder,'modular'),'modular');
    const build = {id:manifest.id,...releaseSize(manifest)};
    browser = await launch();
    const runs = [];
    for (const condition of COMPARE_CONDITIONS) {
      for (const target of COMPARE_TARGETS) {
        for (const flow of COMPARE_FLOWS) {
          for (let sequence = 1; sequence <= samples; sequence++) {
            runs.push(await runPreviewCell(browser,path.join(buildFolder,'modular'),
              {condition,target,flow,sequence}));
          }
        }
      }
    }
    const report = buildComparisonReport({build,chromium:browser.version(),samples,runs});
    verifyPreviewReport(report);
    const directory = await saveReport(output,report);
    return {report,directory};
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      if (ownFolder) await fs.rm(buildFolder,{recursive:true,force:true});
    }
  }
}

export function verifyPreviewReport(report) {
  if (!report || report.schema !== 'loom-preview-comparison/1' ||
      !Array.isArray(report.cells) || report.cells.length !== COMPARE_CONDITIONS.length * COMPARE_TARGETS.length * COMPARE_FLOWS.length) {
    throw new Error('预览比对报告结构无效');
  }
  for (const cell of report.cells) {
    if (cell.runs.length !== report.samplesPerCell) {
      throw new Error('预览比对样本不完整 ' + cell.key);
    }
    for (const run of cell.runs) {
      if (!run.passed) throw new Error('预览比对运行未通过 ' + cell.key + ' #' + run.sequence);
    }
    if (cell.passed !== cell.runs.every(run => run.passed)) {
      throw new Error('预览比对单元结论不一致 ' + cell.key);
    }
  }
  if (!Array.isArray(report.gates) || !report.gates.every(row => row.passed)) {
    const bad = report.gates.filter(row => !row.passed).map(row => row.metric + '@' + row.scope);
    throw new Error('预览比对预算/正确性门禁未通过：' + bad.join(','));
  }
  const expectedPassed = report.gates.every(row => row.passed) && report.cells.every(cell => cell.passed);
  if (report.passed !== expectedPassed) throw new Error('预览比对整体结论不一致');
  return report;
}
