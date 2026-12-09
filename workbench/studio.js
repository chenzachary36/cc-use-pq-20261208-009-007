import {element,control,optionList,api,post,position,tileBytes,previewBytes,cachedTileBytes,previewSize,paint} from './view.js';
import {previewToOriginal} from '../mill/pattern.js';

const root = document.querySelector('main');
const output = document.querySelector('#status');
const state = {
  roll:null,current:null,
  preview:null,pixels:null,precision:'idle',
  candidates:[],marks:[],selection:0,analysis:0,submission:null,
};
const canvas = element('canvas','',{id:'swatch','aria-label':'练习布面'});
const tiles = element('nav','',{id:'tiles','aria-label':'练习图块'});
const classify = optionList('classify',[['break','断纱'],['stain','污点'],['knot','结节']]);
const controls = element('section','',{class:'controls'});
const analysis = control('亮度分析','analysis-open');
const remove = control('撤销最后标记','undo');
const submit = control('提交复核','submit');
const review = control('教师复核','review-open');
const feedback = element('section','',{id:'workspace-tools'});
const student = element('input','',{id:'student',value:'student-demo',maxlength:60,'aria-label':'学生编号'});
const summary = element('output','标记 0 处',{id:'mark-count'});
const candidateSummary = element('output','待查位置 0 个',{id:'candidate-count'});
const clearCandidates = control('清除待查点','candidate-clear');
const badge = element('span','正在准备预览',{id:'precision-badge',role:'status','data-precision':'idle'});
const detail = control('载入原始细节 · 精确标注','detail-open');
const retryPreview = control('重试预览','preview-retry');
retryPreview.hidden = true;
const legend = element('p','蓝色虚线点是预览中选中的待查位置，只用于规划查看顺序，不会进入提交；只有载入原始像素后点击布面产生的黄色标记才是标注证据。',{class:'preview-legend'});
const bar = element('div','',{class:'picture-bar'});
bar.append(badge,detail,retryPreview,candidateSummary,clearCandidates);
const picture = element('section','',{class:'picture'});
picture.append(bar,canvas,legend);
controls.append(classify,analysis,remove,student,submit,summary);
if (document.body.dataset.station === 'review') controls.append(review);
root.append(tiles,controls,picture,feedback);

const PRECISION_TEXT = {
  idle:'尚未载入',
  loading:'正在载入预览（低成本粗判）…',
  preview:'预览模式 · 仅可粗判与选点，未达到标注精度',
  'loading-original':'正在读取同一区域的原始像素…',
  original:'原始精度 · 可精确标注',
  'preview-error':'预览载入失败，可重试',
  'original-error':'原始细节载入失败，可重试',
};

function visibleMarks(tileId) {
  return state.marks.filter(mark => mark.tile === tileId);
}

function visibleCandidates(tileId) {
  return state.candidates.filter(candidate => candidate.tile === tileId);
}

function redraw() {
  if (state.current) {
    if (state.pixels) {
      paint(canvas,state.current,state.pixels,visibleMarks(state.current.id),{
        marks:{radius:12,color:'#ffce42',lineWidth:2},
        overlays:visibleCandidates(state.current.id).map(candidate => ({
          x:candidate.x,y:candidate.y,radius:16,color:'#7dd3fc',dash:[6,4],lineWidth:2,
        })),
      });
    } else if (state.preview) {
      const size = previewSize(state.current);
      // 候选点保存在原始坐标系，绘制到预览画布时按尺寸比例换回预览坐标。
      const previewMarks = visibleCandidates(state.current.id).map(candidate => ({
        x:candidate.x * size.width / state.current.width,
        y:candidate.y * size.height / state.current.height,
      }));
      paint(canvas,size,state.preview,previewMarks,{
        marks:{radius:3,color:'#9fe0ff',lineWidth:1,dash:[2,2]},
      });
    }
  }
  summary.textContent = '标记 ' + state.marks.length + ' 处';
  summary.dataset.amount = state.marks.length;
  candidateSummary.textContent = '待查位置 ' + state.candidates.length + ' 个';
  candidateSummary.dataset.amount = state.candidates.length;
  clearCandidates.disabled = state.candidates.length === 0 || Boolean(state.submission?.sending);
  remove.disabled = !state.marks.length || Boolean(state.submission?.sending);
  submit.disabled = Boolean(state.submission?.sending);
  analysis.disabled = !state.pixels || Boolean(state.submission?.sending);
  badge.dataset.precision = state.precision;
  badge.textContent = PRECISION_TEXT[state.precision] ?? state.precision;
  retryPreview.hidden = state.precision !== 'preview-error';
  detail.disabled = Boolean(state.submission?.sending) ||
    state.precision === 'loading' || state.precision === 'loading-original' ||
    state.precision === 'original';
  detail.textContent = state.precision === 'original' ? '已载入原始像素 · 可精确标注'
    : state.precision === 'loading-original' ? '正在载入原始像素…'
    : state.precision === 'original-error' ? '重试载入原始细节'
    : '载入原始细节 · 精确标注';
}

function syncTileButtons(tileId) {
  for (const button of tiles.querySelectorAll('button')) {
    button.setAttribute('aria-pressed',String(button.dataset.tile === tileId));
  }
}

function resetCanvasForPreview(tile) {
  const size = previewSize(tile);
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  context.clearRect(0,0,size.width,size.height);
}

async function showOriginal(tile,selected,pixels) {
  if (selected !== state.selection) return;
  state.pixels = pixels;
  state.precision = 'original';
  redraw();
  canvas.dataset.ready = 'true';
  canvas.dataset.precision = 'original';
  canvas.dataset.tile = tile.id;
  canvas.removeAttribute('aria-busy');
  analysis.disabled = false;
  output.textContent = '图块 ' + tile.id + ' 原始像素已就绪，点击布面添加标记';
  performance.mark('original-end');
}

async function selectTile(tile) {
  const selected = ++state.selection;
  ++state.analysis;
  state.current = tile;
  state.preview = null;
  state.pixels = null;
  state.precision = 'loading';
  canvas.dataset.ready = 'loading';
  canvas.dataset.precision = 'loading';
  canvas.dataset.tile = '';
  canvas.setAttribute('aria-busy','true');
  // 立即清空旧画布，保证切换期间上一张图的像素不会残留在当前预览里。
  resetCanvasForPreview(tile);
  feedback.replaceChildren();
  redraw();
  syncTileButtons(tile.id);
  output.textContent = '正在载入预览 ' + tile.id;
  performance.mark('tile-begin');
  performance.mark('preview-begin');
  try {
    const preview = await previewBytes(state.roll.id,tile);
    // 期间已切换到别的图块或触发了新的选择：本次结果一律丢弃。
    if (selected !== state.selection) return;
    state.preview = preview;
    state.precision = 'preview';
    redraw();
    canvas.dataset.ready = 'preview';
    canvas.dataset.precision = 'preview';
    canvas.dataset.tile = tile.id;
    canvas.removeAttribute('aria-busy');
    output.textContent = '预览 ' + tile.id + ' 已可浏览（低成本粗判）';
    performance.mark('preview-end');
    performance.mark('tile-end');
    // 若该图块的原始像素此前已经获取（例如来回切换），直接使用缓存，
    // 不重复请求 /tiles。
    const cached = cachedTileBytes(state.roll.id,tile);
    if (cached) await showOriginal(tile,selected,cached);
  } catch (error) {
    if (selected !== state.selection) return;
    state.precision = 'preview-error';
    canvas.dataset.ready = 'error';
    canvas.dataset.precision = 'preview-error';
    canvas.removeAttribute('aria-busy');
    output.textContent = '预览载入失败：' + error.message;
    redraw();
  }
}

canvas.addEventListener('click',event => {
  if (state.submission?.sending || !state.current) return;
  if (state.pixels) {
    // 原始精度：点击坐标就是最终佐证坐标，直接使用原始画布坐标系。
    const mark = {tile:state.current.id,kind:classify.value,
      ...position(canvas,event.clientX,event.clientY)};
    if (state.marks.length >= 120) {
      output.textContent = '每份练习最多 120 个标记';
      return;
    }
    if (!state.marks.some(item => item.tile === mark.tile && item.x === mark.x &&
        item.y === mark.y && item.kind === mark.kind)) {
      state.marks.push(mark);
      state.submission = null;
      redraw();
      output.textContent = '已在原始精度添加 ' + classify.options[classify.selectedIndex].textContent +
        ' 标记（' + mark.x + ',' + mark.y + '）';
    }
    return;
  }
  if (state.preview) {
    // 预览精度：只登记候选待查点，坐标换算到原始坐标系，但绝不进入提交。
    const previewPoint = position(canvas,event.clientX,event.clientY);
    const candidate = previewToOriginal(state.current,previewSize(state.current),previewPoint);
    if (!state.candidates.some(item => item.tile === candidate.tile &&
        item.x === candidate.x && item.y === candidate.y)) {
      state.candidates.push(candidate);
      redraw();
      output.textContent = '已选中待查位置（原始坐标约 ' + candidate.x + ',' + candidate.y +
        '）；点击“载入原始细节”后可精确标注';
    }
  }
});

detail.addEventListener('click',async () => {
  const tile = state.current;
  if (!tile || !state.preview) return;
  if (state.precision === 'original' || state.precision === 'loading-original') return;
  const selected = state.selection;
  state.precision = 'loading-original';
  canvas.dataset.precision = 'loading-original';
  redraw();
  output.textContent = '正在读取原始细节 ' + tile.id;
  performance.mark('original-begin');
  try {
    const pixels = await tileBytes(state.roll.id,tile);
    if (selected !== state.selection) return;
    performance.mark('original-end');
    await showOriginal(tile,selected,pixels);
  } catch (error) {
    if (selected !== state.selection) return;
    state.precision = 'original-error';
    canvas.dataset.precision = 'original-error';
    redraw();
    output.textContent = '原始细节载入失败：' + error.message;
  }
});

retryPreview.addEventListener('click',() => {
  if (state.current) void selectTile(state.current);
});

clearCandidates.addEventListener('click',() => {
  state.candidates = [];
  redraw();
  output.textContent = '已清除全部预览待查点';
});

remove.addEventListener('click',() => {
  if (state.submission?.sending) return;
  state.marks.pop();
  state.submission = null;
  redraw();
});

analysis.addEventListener('click',async () => {
  if (!state.pixels) return;
  const count = ++state.analysis;
  performance.mark('analysis-begin');
  try {
    const tool = await import('./tools/analysis.js');
    if (count !== state.analysis) return;
    tool.mountAnalysis(feedback,document.body.dataset.worker,state.current,state.pixels);
  } catch (error) {
    if (count === state.analysis) output.textContent = error.message;
  }
});

review.addEventListener('click',async () => {
  const count = ++state.analysis;
  performance.mark('review-begin');
  try {
    const tool = await import('./tools/reviewer.js');
    if (count !== state.analysis) return;
    tool.mountReview(feedback,state.roll);
  } catch (error) {
    if (count === state.analysis) output.textContent = error.message;
  }
});

student.addEventListener('change',() => {
  if (!state.submission?.sending) state.submission = null;
});

submit.addEventListener('click',async () => {
  if (!state.roll || state.submission?.sending) return;
  if (!state.submission) {
    state.submission = {request:crypto.randomUUID(),student:student.value,roll:state.roll.id,marks:[...state.marks]};
  }
  const current = state.submission;
  current.sending = true;
  student.disabled = true;
  redraw();
  delete output.dataset.receipt;
  performance.mark('submit-begin');
  try {
    const receipt = await post('/api/submissions',{
      request:current.request,student:current.student,roll:current.roll,marks:current.marks,
    });
    output.dataset.receipt = receipt.id;
    output.textContent = '已提交 ' + receipt.marked + ' 个标记';
    performance.mark('submit-end');
  } catch (error) {
    output.textContent = error.message;
  } finally {
    current.sending = false;
    student.disabled = false;
    redraw();
  }
});

async function boot() {
  try {
    state.roll = await api('/api/roll');
    document.querySelector('#roll-title').textContent = state.roll.title;
    for (const tile of state.roll.tiles) {
      const choice = control(tile.id);
      choice.dataset.tile = tile.id;
      choice.addEventListener('click',() => selectTile(tile));
      tiles.append(choice);
    }
    redraw();
    // 首屏只载入第一张图的低成本预览；原始像素由学生显式确认后才传输。
    await selectTile(state.roll.tiles[0]);
    document.body.dataset.ready = 'true';
    performance.mark('studio-ready');
  } catch (error) {
    output.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
