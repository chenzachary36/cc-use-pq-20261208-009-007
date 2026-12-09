import {previewShape} from '../mill/pattern.js';

export function element(tag,text='',attrs={}) {
  const node = document.createElement(tag);
  node.textContent = text;
  for (const [name,value] of Object.entries(attrs)) {
    if (value !== undefined) node.setAttribute(name,String(value));
  }
  return node;
}

export function control(text,id) {
  return element('button',text,{type:'button',id});
}

export function optionList(id,options) {
  const select = element('select','',{id});
  for (const [value,name] of options) {
    select.append(element('option',name,{value}));
  }
  return select;
}

export async function api(path,options={}) {
  const response = await fetch(path,options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '服务暂不可用');
  return body;
}

export function post(path,value) {
  return api(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
}

// 同一页面内已获取的像素按 URL 缓存：重新浏览预览、切换图块或教师在同一
// 页面打开同一图块时，都不会为同一份原始像素再次发起网络请求。
const byteCache = new Map();

function cachedBytes(url) {
  return byteCache.get(url);
}

export function cachedTileBytes(roll,shape) {
  return cachedBytes('/tiles/' + encodeURIComponent(roll) + '/' + encodeURIComponent(shape.id));
}

export function previewSize(shape) {
  return shape.preview ?? previewShape(shape);
}

export function paint(canvas,shape,pixels,marks=[],options={}) {
  if (pixels.length !== shape.width * shape.height) throw new Error('图块不完整');
  canvas.width = shape.width;
  canvas.height = shape.height;
  const context = canvas.getContext('2d');
  const frame = context.createImageData(shape.width,shape.height);
  for (let i = 0; i < pixels.length; i++) {
    const offset = i * 4;
    frame.data[offset] = pixels[i];
    frame.data[offset + 1] = pixels[i];
    frame.data[offset + 2] = pixels[i];
    frame.data[offset + 3] = 255;
  }
  context.putImageData(frame,0,0);
  const markStyle = options.marks ?? {};
  context.lineWidth = markStyle.lineWidth ?? 2;
  context.strokeStyle = markStyle.color ?? '#ffce42';
  if (markStyle.dash) context.setLineDash(markStyle.dash);
  const radius = markStyle.radius ?? 12;
  for (const mark of marks) {
    context.beginPath();
    context.arc(mark.x,mark.y,radius,0,2 * Math.PI);
    context.stroke();
  }
  if (markStyle.dash) context.setLineDash([]);
  for (const overlay of options.overlays ?? []) {
    context.lineWidth = overlay.lineWidth ?? 2;
    context.strokeStyle = overlay.color ?? '#7dd3fc';
    context.setLineDash(overlay.dash ?? [6,4]);
    context.beginPath();
    context.arc(overlay.x,overlay.y,overlay.radius ?? 15,0,2 * Math.PI);
    context.stroke();
  }
  context.setLineDash([]);
}

async function fetchBytes(url,expectedLength,label) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(label + '无法读取（' + response.status + '）');
  const pixels = new Uint8Array(await response.arrayBuffer());
  if (pixels.length !== expectedLength) throw new Error(label + '尺寸不一致');
  return pixels;
}

export async function previewBytes(roll,shape) {
  const url = '/previews/' + encodeURIComponent(roll) + '/' + encodeURIComponent(shape.id);
  const hit = cachedBytes(url);
  if (hit) return hit;
  const size = previewSize(shape);
  const pixels = await fetchBytes(url,size.width * size.height,'预览');
  byteCache.set(url,pixels);
  return pixels;
}

export async function tileBytes(roll,shape) {
  const url = '/tiles/' + encodeURIComponent(roll) + '/' + encodeURIComponent(shape.id);
  const hit = cachedBytes(url);
  if (hit) return hit;
  const pixels = await fetchBytes(url,shape.width * shape.height,'图块');
  byteCache.set(url,pixels);
  return pixels;
}

export function position(canvas,clientX,clientY) {
  const box = canvas.getBoundingClientRect();
  const x = Math.floor((clientX - box.left) / box.width * canvas.width);
  const y = Math.floor((clientY - box.top) / box.height * canvas.height);
  return {
    x:Math.max(0,Math.min(canvas.width - 1,x)),
    y:Math.max(0,Math.min(canvas.height - 1,y)),
  };
}
