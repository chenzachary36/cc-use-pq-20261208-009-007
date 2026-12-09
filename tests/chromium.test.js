import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {audit,verifyReport,summarize,distribution,evaluate,compare} from '../lab/audit.js';
import {compile} from '../lab/publish.js';
import {startMill} from '../mill/server.js';
import {launch,runJourney} from '../lab/journey.js';
import {workload} from '../lab/workloads.js';
import {totals} from '../lab/trace.js';

let dir,report,reportDir;
const scenarios=[
  {name:'handheld',version:'twill',actions:['inspect','submit'],width:390,height:760,cpu:2},
  {name:'full-cycle',version:'plain',actions:['inspect','analyze','submit','review'],tile:2},
  {name:'clean',version:'dense',actions:['inspect','analyze'],tile:1},
  {name:'preview-only',version:'dense',actions:['preview'],tile:4,width:390,height:780,cpu:3,throughput:1000,latency:120},
];
before(async()=>{
  dir=await mkdtemp(path.join(os.tmpdir(),'loom-browser-'));
  const result=await audit({workloads:scenarios,output:dir});
  report=result.report;
  reportDir=result.directory;
});
after(()=>rm(dir,{recursive:true,force:true}));

test('Chromium paints preview then original tiles, records annotations and reviews only activated chunks',()=>{
  const [eager,split]=report.evidence;
  assert.equal(report.results.length,2);
  assert.ok(report.comparison.initialGzipDelta<0);
  assert.equal(eager.manifest.worker,split.manifest.worker);
  const workByName = Object.fromEntries(report.results[1].scenarios.map(scenario=>[scenario.work.name,scenario.work]));
  for(const [i,item] of split.samples.entries()) {
    assert.equal(item.browser,eager.samples[i].browser);
    assert.deepEqual(item.observed,eager.samples[i].observed);
    const actions = workByName[item.workload].actions;
    if (actions.includes('inspect')) {
      assert.ok(item.timeline.resources.some(row=>row.name.startsWith('tiles/')&&row.decoded>90000));
    } else {
      assert.ok(!item.http.some(row=>row.path.startsWith('/tiles/')), '纯预览工况不得请求完整原图');
      assert.ok(item.http.some(row=>row.path.startsWith('/previews/')&&row.bytes>5000));
    }
    assert.ok(item.timeline.resources.some(row=>row.name.startsWith('previews/')&&row.decoded>5000));
    assert.ok(item.timeline.resources.some(row=>row.name===split.manifest.shell&&row.step==='home'));
    assert.ok(item.http.every(row=>row.status===200||row.status===204));
    assert.ok(item.timeline.navigation>0);
  }
  const byName = Object.fromEntries(split.samples.map(item=>[item.workload,item]));
  const manual=byName.handheld,full=byName['full-cycle'],clean=byName.clean,previewOnly=byName['preview-only'];
  assert.equal(manual.observed.mark.tile,'swatch-02');
  assert.equal(manual.observed.inspect.tile,'swatch-02');
  assert.equal(manual.observed.inspect.witness.kind,'break');
  assert.equal(manual.observed.flagged,undefined);
  assert.equal(manual.workerBytes,0);
  assert.ok(!manual.timeline.resources.some(row=>[split.manifest.features.review,split.manifest.features.analysis].includes(row.name)));
  assert.equal(full.observed.review,'accepted');
  assert.ok(full.observed.flagged>300);
  assert.ok(full.workerBytes>0);
  assert.ok(full.timeline.resources.some(row=>row.name===split.manifest.features.analysis&&row.step==='analysis'));
  assert.ok(full.timeline.resources.some(row=>row.name===split.manifest.features.review&&row.step==='teacher'));
  assert.equal(full.http.filter(row=>row.method==='POST').length,2);
  assert.equal(clean.observed.flagged,0);
  assert.equal(clean.observed.mark,undefined);
  assert.ok(!clean.http.some(row=>row.path==='/api/submissions'));
  assert.equal(previewOnly.observed.browse.tile,'swatch-04');
  assert.equal(previewOnly.observed.browse.candidates,3);
  assert.ok(previewOnly.http.every(row=>!row.path.startsWith('/tiles/')));
  const previewRow = previewOnly.http.find(row=>row.path.startsWith('/previews/')&&row.path.endsWith('/swatch-04'));
  assert.ok(previewRow.bytes>5000 && previewRow.bytes<30000);
  assert.equal(previewOnly.timeline.segments.map(segment=>segment.step).join(','),'home,preview');
});

test('actual report preserves raw observations and catches inconsistencies',async()=>{
  const stored=JSON.parse(await readFile(path.join(reportDir,'report.json'),'utf8'));
  assert.deepEqual(stored,report);
  assert.deepEqual(verifyReport(stored),report.results);
  const view=await readFile(path.join(reportDir,'summary.txt'),'utf8');
  assert.match(view,/布面质检/);
  assert.equal(view,summarize(report));
  assert.ok((await readdir(dir)).every(name=>!name.startsWith('.report-')));
  const wrong=structuredClone(stored);
  wrong.passed=!wrong.passed;
  assert.throws(()=>verifyReport(wrong),/整体结论/);
  const badWorker=structuredClone(stored);
  const worker=badWorker.evidence[1].manifest.worker;
  badWorker.evidence[1].samples[1].http=badWorker.evidence[1].samples[1].http.filter(item=>item.path!=='/'+worker);
  assert.throws(()=>verifyReport(badWorker),/Worker 请求/);
  const missing=structuredClone(stored);
  missing.evidence[1].samples.pop();
  assert.throws(()=>verifyReport(missing),/样本不完整/);
  const size=structuredClone(stored);
  size.results[0].build.initialGzip++;
  assert.throws(()=>verifyReport(size),/预算结果/);
});

test('budget distribution uses complete populations and keeps failed byte targets visible',()=>{
  const release=report.evidence[1];
  const work=report.results[1].scenarios.map(item=>item.work);
  const failed=evaluate(release.manifest,work,release.samples,{homeBytes:1,initialGzip:1});
  assert.equal(failed.passed,false);
  assert.ok(failed.scenarios.every(item=>item.gates.find(row=>row.metric==='homeBytes').value>10000));
  assert.ok(failed.scenarios[0].gates.some(row=>row.metric==='homeBytes'&&!row.passed));
  assert.ok(failed.checks.some(row=>row.metric==='initialGzip'&&!row.passed));
  assert.equal(distribution([3,7,9,2,10]).median,7);
  assert.equal(distribution([3,7,9,2,10]).p90,10);
  assert.throws(()=>distribution([]),/有效样本/);
  assert.throws(()=>distribution([1,-2]),/有效样本/);
  assert.throws(()=>evaluate(release.manifest,work,[...release.samples,release.samples[0]],{}),/重复/);
  const different=structuredClone(report.results[1]);
  different.scenarios[0].browser='wrong';
  assert.throws(()=>compare(report.results[0],different,report.evidence[0].samples,release.samples),/浏览器/);
  const differentMark=structuredClone(release.samples);
  differentMark[0].observed.mark.x++;
  assert.throws(()=>compare(report.results[0],report.results[1],report.evidence[0].samples,differentMark),/操作结果/);
  assert.ok(totals(release.samples[1]).teacherBytes>0);
});

test('manual instrument supports preview browse, original annotation, undo, analysis then new tile',async()=>{
  const root=path.join(dir,'manual');
  await compile(root);
  const service=await startMill(root,{tileDelay:35});
  const browser=await launch();
  try {
    const page=await browser.newPage({viewport:{width:420,height:720}});
    await page.goto(service.url);
    await page.waitForFunction(()=>document.body.dataset.ready==='true');
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.precision==='preview');
    assert.equal(await page.locator('#review-open').count(),0);
    const swatch=page.locator('#swatch');
    // 预览阶段点击只登记候选待查点，不产生正式标记，也不能开启原始分析
    await swatch.click({position:{x:40,y:30}});
    assert.equal(await page.locator('#candidate-count').getAttribute('data-amount'),'1');
    assert.equal(await page.locator('#mark-count').getAttribute('data-amount'),'0');
    assert.equal(await swatch.getAttribute('data-precision'),'preview');
    assert.equal(await page.locator('#analysis-open').isDisabled(),true);
    // 显式继续确认原始细节后，同一区域按原始精度标注
    await page.locator('#detail-open').click();
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.precision==='original');
    await swatch.click({position:{x:40,y:30}});
    assert.equal(await page.locator('#mark-count').getAttribute('data-amount'),'1');
    await page.locator('#tiles [data-tile="swatch-02"]').click();
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.tile==='swatch-02');
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.precision==='preview');
    await page.locator('#detail-open').click();
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.precision==='original');
    await page.locator('#classify').selectOption('stain');
    await swatch.click({position:{x:40,y:35}});
    assert.equal(await page.locator('#mark-count').getAttribute('data-amount'),'2');
    await page.locator('#undo').click();
    assert.equal(await page.locator('#mark-count').getAttribute('data-amount'),'1');
    await page.locator('#analysis-open').click();
    await page.waitForFunction(()=>document.querySelector('#analysis-result')?.dataset.ready==='true');
    const before=Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    await page.locator('#threshold').fill('100');
    await page.locator('#run-analysis').click();
    await page.waitForFunction(()=>document.querySelector('#analysis-result')?.dataset.ready==='true');
    const after=Number(await page.locator('#analysis-result').getAttribute('data-flagged'));
    assert.ok(before>after);
    await page.locator('#tiles [data-tile="swatch-03"]').click();
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.tile==='swatch-03');
    await page.waitForFunction(()=>document.querySelector('#swatch').dataset.precision==='preview');
    assert.equal(await page.locator('#analysis-result').count(),0);
    await page.locator('#submit').click();
    await page.waitForFunction(()=>document.querySelector('#status').dataset.receipt);
    const id=await page.locator('#status').getAttribute('data-receipt');
    assert.deepEqual(service.records.get(id).marks.map(item=>item.tile),['swatch-01']);
    const teacher=await browser.newPage();
    await teacher.goto(service.url+'/review');
    await teacher.waitForFunction(()=>document.body.dataset.ready==='true');
    await teacher.locator('#review-open').click();
    await teacher.locator('[data-review]').click();
    await teacher.locator('#teacher-note').fill('请复核标记位置');
    await teacher.locator('#decision-needs-work').click();
    await teacher.locator('[data-state="needs-work"]').waitFor();
    await teacher.locator('#review-filter').selectOption('submitted');
    await teacher.waitForFunction(()=>document.querySelector('#review-list').dataset.total==='0');
    assert.equal(service.records.get(id).state,'needs-work');
  } finally {
    await browser.close();
    await service.close();
  }
});

test('actual viewport and delay change stage timing while preserving selected tile identity',async()=>{
  const root=path.join(dir,'slow');
  await compile(root);
  const browser=await launch();
  try {
    const scenario=workload({name:'slower-tile',actions:['inspect','analyze'],tile:3,tileDelay:180,width:390,height:744});
    const value=await runJourney(browser,root,scenario,1);
    const image=value.http.find(row=>row.path.startsWith('/tiles/')&&row.path.endsWith('/swatch-03'));
    const preview=value.http.find(row=>row.path.startsWith('/previews/')&&row.path.endsWith('/swatch-03'));
    assert.equal(value.observed.inspect.tile,'swatch-03');
    assert.ok(image.bytes>100000);
    assert.ok(preview.bytes<30000);
    assert.ok(image.elapsed>=170);
    assert.ok(totals(value).inspectMs>=170);
    assert.equal(value.timeline.segments.map(row=>row.step).join(','),'home,inspect,analysis');
    assert.ok(value.timeline.marks.some(mark=>mark.name==='analysis-compute-end'));
  } finally {
    await browser.close();
  }
});
