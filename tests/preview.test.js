import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {compile} from '../lab/publish.js';
import {startMill} from '../mill/server.js';
import {launch} from '../lab/journey.js';
import {runPreviewCell,runPreviewComparison,verifyPreviewReport,COMPARE_CONDITIONS,COMPARE_TARGETS} from '../lab/preview-compare.js';
import {makeRoll,renderPreview,previewShape,renderTile,PREVIEW_LONG_EDGE} from '../mill/pattern.js';

let releaseDir;
let browser;

before(async()=>{
  const root = await mkdtemp(path.join(os.tmpdir(),'loom-preview-test-'));
  releaseDir = path.join(root,'modular');
  await compile(releaseDir,'modular');
  browser = await launch();
  globalThis.__previewTestRoot = root;
});

after(async()=>{
  try { if (browser) await browser.close(); } finally {
    await rm(globalThis.__previewTestRoot,{recursive:true,force:true});
  }
});

test('preview is a bounded box-downsample of the same raw tile and always saves bytes',()=>{
  for (const version of ['plain','twill','dense']) {
    for (const count of [4,8,16,36]) {
      const roll = makeRoll({version,count});
      for (const tile of roll.tiles) {
        const shape = previewShape(tile);
        assert.equal(Math.max(shape.width,shape.height),PREVIEW_LONG_EDGE);
        const preview = renderPreview(roll,tile.id);
        assert.equal(preview.length,shape.width * shape.height);
        const full = renderTile(roll,tile.id);
        // 每个预览像素必须等于对应原始区块的面积均值。
        for (let py = 0; py < shape.height; py++) {
          const y0 = Math.floor(py * tile.height / shape.height);
          const y1 = Math.max(y0 + 1,Math.floor((py + 1) * tile.height / shape.height));
          for (let px = 0; px < shape.width; px++) {
            const x0 = Math.floor(px * tile.width / shape.width);
            const x1 = Math.max(x0 + 1,Math.floor((px + 1) * tile.width / shape.width));
            let sum = 0;
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += full[y * tile.width + x];
            const expected = Math.round(sum / ((y1 - y0) * (x1 - x0)));
            assert.equal(preview[py * shape.width + px],expected);
          }
        }
        const ratio = preview.length / (tile.width * tile.height);
        assert.ok(ratio <= 0.2,'预览节省不足 ' + version + ' ' + tile.id + ' ratio=' + ratio);
        assert.ok(preview.length < 20000,'预览字节应有上界');
      }
    }
  }
});

test('preview keeps coarse contrast of every defect class across fabrics',()=>{
  const cases = [
    {version:'twill',index:1,kind:'break',dark:true},
    {version:'plain',index:2,kind:'stain',dark:true},
    {version:'dense',index:3,kind:'knot',dark:false},
  ];
  for (const item of cases) {
    const roll = makeRoll({version:item.version,count:12});
    const tile = roll.tiles[item.index];
    assert.equal(tile.witnesses[0].kind,item.kind);
    const preview = renderPreview(roll,tile.id);
    const mean = preview.reduce((sum,value)=>sum+value,0)/preview.length;
    const min = Math.min(...preview);
    const max = Math.max(...preview);
    if (item.dark) assert.ok(min < mean - 8,item.kind + ' 暗特征在预览中可辨');
    else assert.ok(max > mean + 18,item.kind + ' 亮特征在预览中可辨');
  }
});

test('preview HTTP route serves derived bytes, declares identity and rejects bad versions',async()=>{
  const service = await startMill(releaseDir,{version:'twill',count:8});
  try {
    const rollInfo = await (await fetch(service.url + '/api/roll')).json();
    const tile = rollInfo.tiles[1];
    assert.deepEqual(tile.preview,previewShape(service.roll.tiles[1]));
    const response = await fetch(service.url + '/previews/' + rollInfo.id + '/' + tile.id);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('x-loom-image'),'preview');
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length,tile.preview.width * tile.preview.height);
    assert.deepEqual(new Uint8Array(body),renderPreview(service.roll,tile.id));
    assert.equal((await fetch(service.url + '/previews/twill-99/' + tile.id)).status,404);
    assert.equal((await fetch(service.url + '/previews/' + rollInfo.id + '/nope')).status,404);
    const original = await fetch(service.url + '/tiles/' + rollInfo.id + '/' + tile.id);
    assert.equal(original.status,200);
    assert.equal((await original.arrayBuffer()).byteLength,tile.width * tile.height);
  } finally {
    await service.close();
  }
});

test('real Chromium browse-only cell shows preview identity and never transfers the original',async()=>{
  const run = await runPreviewCell(browser,releaseDir,{
    condition:COMPARE_CONDITIONS[0],target:COMPARE_TARGETS[0],flow:'browse',sequence:1,
  });
  assert.equal(run.passed,true);
  assert.equal(run.flow,'browse');
  assert.equal(run.bytes.targetOriginalBody,0);
  assert.equal(run.requestCounts.tiles,0);
  assert.ok(run.bytes.targetPreviewBody > 5000 && run.bytes.targetPreviewBody < 20000);
  assert.ok(run.timings.firstRecognizableMs > 0);
  assert.equal(run.evidence,null);
});

test('real Chromium detail cell saves witness-matched mark and teacher accepts with one original fetch',async()=>{
  const run = await runPreviewCell(browser,releaseDir,{
    condition:COMPARE_CONDITIONS[1],target:COMPARE_TARGETS[1],flow:'detail',sequence:1,
  });
  assert.equal(run.passed,true);
  assert.equal(run.requestCounts.targetTile,1,'原始像素在学生重浏览与教师打开后仍只下载一次');
  assert.ok(run.bytes.targetOriginalBody > 100000);
  assert.equal(run.evidence.mark.kind,'stain');
  assert.equal(run.evidence.accuracy.matched,1);
  assert.ok(run.evidence.distance <= run.evidence.witness.radius + 5);
  assert.equal(run.evidence.reviewState,'accepted');
  assert.equal(run.evidence.revision,2);
  assert.equal(run.evidence.marksUnchanged,true);
  assert.ok(run.timings.fullAvailableMs >= run.timings.firstRecognizableMs);
});

test('failed preview retry recovers the correct tile without stale pixels or mixed details',async()=>{
  const service = await startMill(releaseDir,{version:'plain',count:8});
  let context;
  try {
    context = await browser.newContext({viewport:{width:390,height:780},serviceWorkers:'block'});
    await context.route('**/*',route => new URL(route.request().url()).origin === service.url ?
      route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    let aborted = false;
    await page.route('**/previews/plain-8/swatch-03',route => {
      if (!aborted) { aborted = true; return route.abort('failed'); }
      return route.continue();
    });
    await page.goto(service.url);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    await page.locator('[data-tile="swatch-03"]').click();
    await page.waitForFunction(() => document.querySelector('#swatch').dataset.precision === 'preview-error');
    assert.equal(await page.locator('#preview-retry').isHidden(),false);
    const blank = await page.locator('#swatch').evaluate(canvas => {
      const pixel = canvas.getContext('2d').getImageData(canvas.width >> 1,canvas.height >> 1,1,1).data;
      return [pixel[3],canvas.width,canvas.height];
    });
    assert.equal(blank[0],0,'失败后画布已清空，不残留上一张图');
    await page.locator('#preview-retry').click();
    await page.waitForFunction(() => document.querySelector('#swatch').dataset.precision === 'preview');
    const tile = service.roll.tiles[2];
    const shape = previewShape(tile);
    const preview = renderPreview(service.roll,'swatch-03');
    const index = (shape.height >> 1) * shape.width + (shape.width >> 1);
    const shown = await page.locator('#swatch').evaluate(canvas => {
      const pixel = canvas.getContext('2d').getImageData(canvas.width >> 1,canvas.height >> 1,1,1).data;
      return [canvas.width,canvas.height,pixel[0]];
    });
    assert.deepEqual(shown,[shape.width,shape.height,preview[index]]);
    assert.deepEqual(errors,[]);
    const served = service.requests.filter(row => row.path === '/previews/plain-8/swatch-03');
    assert.equal(served.length,1,'被中止的请求不到达服务，重试只产生一次有效预览传输');
    assert.equal(served[0].status,200);
  } finally {
    try { if (context) await context.close(); } finally { await service.close(); }
  }
});

test('full comparison matrix runs both flows on both networks and saves a verifiable report',async()=>{
  const output = await mkdtemp(path.join(os.tmpdir(),'loom-preview-report-'));
  try {
    const {report,directory} = await runPreviewComparison({output,samples:1});
    assert.equal(report.schema,'loom-preview-comparison/1');
    assert.equal(report.cells.length,COMPARE_CONDITIONS.length * COMPARE_TARGETS.length * 2);
    assert.equal(report.passed,true);
    verifyPreviewReport(report);
    const stored = JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
    assert.deepEqual(stored,report);
    const summary = await readFile(path.join(directory,'summary.txt'),'utf8');
    assert.match(summary,/只浏览预览/);
    assert.match(summary,/继续确认/);
    for (const cell of report.cells) {
      assert.equal(cell.passed,true);
      if (cell.flow === 'browse') assert.equal(cell.bytes.targetOriginalBody,0);
      else {
        assert.equal(cell.runs[0].requestCounts.targetTile,1);
        assert.equal(cell.runs[0].evidence.reviewState,'accepted');
      }
    }
  } finally {
    await rm(output,{recursive:true,force:true});
  }
});
