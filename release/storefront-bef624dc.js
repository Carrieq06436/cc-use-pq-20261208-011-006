function money(minor) {
  return '¥' + (minor / 100).toFixed(2);
}

function businessDay(day) {
  return new Intl.DateTimeFormat('zh-CN',{
    timeZone:'Asia/Shanghai', month:'long', day:'numeric',
  }).format(new Date(Date.UTC(2026, 10, 15 + day)));
}function element(tag,text='',attrs={}) {
  const item = document.createElement(tag);
  item.textContent = text;
  for (const [name,value] of Object.entries(attrs)) item.setAttribute(name,value);
  return item;
}

function action(text,handler,attrs={}) {
  const button = element('button',text,{type:'button',...attrs});
  button.addEventListener('click',handler);
  return button;
}

function labelled(label,input) {
  const wrap = element('label',label);
  wrap.append(input);
  return wrap;
}

async function request(path, {data,signal} = {}) {
  const response = await fetch(path,{
    signal,
    ...(data ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)} : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message),result,{status:response.status});
  return result;
}

function table(headings,rows) {
  const output = element('table');
  const head = element('thead');
  const fields = element('tr');
  for (const title of headings) fields.append(element('th',title,{scope:'col'}));
  head.append(fields);
  const body = element('tbody');
  for (const row of rows) {
    const record = element('tr');
    for (const value of row) record.append(value instanceof HTMLElement ? value : element('td',String(value)));
    body.append(record);
  }
  output.append(head,body);
  return output;
}

function totals(goods,freight,total) {
  const detail = element('dl','',{class:'totals'});
  for (const [title,value] of [['商品小计',goods],['发运费用',freight],['合计',total]]) {
    detail.append(element('dt',title),element('dd',money(value)));
  }
  return detail;
}const storageKey = 'harvest-cart-v1';

function restore(storage) {
  try {
    const list = JSON.parse(storage.getItem(storageKey));
    if (!Array.isArray(list)) return [];
    return list.filter(row => row && typeof row.name === 'string' && typeof row.unit === 'string' &&
      typeof row.sku === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(row.sku) &&
      Number.isInteger(row.quantity) && row.quantity >= 1 && row.quantity <= 300).slice(0,12);
  } catch {
    return [];
  }
}

function createCart(storage) {
  let rows = new Map(restore(storage).map(row => [row.sku,row]));
  const listeners = new Set();
  function write(next) {
    rows = next;
    const result = [...next.values()];
    try {
      storage.setItem(storageKey,JSON.stringify(result));
    } catch {
      // The open tab can still edit the cart when storage is unavailable.
    }
    for (const listener of listeners) listener(result.length);
  }
  return {
    selection() {
      return structuredClone([...rows.values()]);
    },
    count() {
      return rows.size;
    },
    quantity(sku) {
      return rows.get(sku)?.quantity ?? 0;
    },
    add(item) {
      if (rows.size === 12 && !rows.has(item.sku)) return false;
      const {sku,name,unit,min} = item;
      const quantity = Math.min(300,rows.has(sku) ? rows.get(sku).quantity+1 : min);
      write(new Map(rows).set(sku,{sku,name,unit,quantity}));
      return true;
    },
    set(sku,quantity) {
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 300 || !rows.has(sku)) return false;
      const next = new Map(rows);
      if (quantity === 0) next.delete(sku);
      else next.set(sku,{...next.get(sku),quantity});
      write(next);
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}// 筛选世代号：每次筛选条件变化都开启新一代。
// 慢网上旧一代的响应可能晚到，只有最新一代的结果允许写回当前目录。
function createQueryEpoch() {
  let current = 0;
  return {
    begin() {
      return ++current;
    },
    latest() {
      return current;
    },
    valid(token) {
      return token === current;
    },
  };
}const PAGE_SIZE = 12;

function sessionStore() {
  try {
    return sessionStorage;
  } catch {
    return {getItem:() => null,setItem:() => {}};
  }
}

const cart = createCart(sessionStore());
const list = document.querySelector('#products');
const status = document.querySelector('#status');
const panel = document.querySelector('#panel');
const pager = document.querySelector('#pager');
const pageInfo = document.querySelector('#page-info');
const loadMore = document.querySelector('#load-more');
const pagerEnd = document.querySelector('#pager-end');
const cartCount = document.querySelector('#count');
const cartOpen = document.querySelector('#cart-open');
const form = document.querySelector('#search-form');
const keyword = document.querySelector('#keyword');
const groupSelect = document.querySelector('#group');

// 每次筛选条件变化都开启新一代；旧响应即使晚到也不能写回当前目录。
const queryEpoch = createQueryEpoch();
let catalogController = null;
let firstReady = false;
let panelVersion = 0;
let release = () => {};

const segment = {
  q:'', group:'', limit:PAGE_SIZE, offset:0, nextOffset:0,
  total:0, matched:0, soldOut:0, shown:0,
  hasMore:false, loadingMore:false,
};

function handleAdd(product) {
  const accepted = cart.add(product);
  status.textContent = accepted ? product.name+'已加入采购单' : '采购单最多选择十二种展品';
}

function filterLabel() {
  const parts = [];
  const label = groupSelect.selectedOptions?.[0]?.textContent?.trim();
  if (segment.group && label && label !== '全部分类') parts.push('分类「'+label+'」');
  if (segment.q) parts.push('关键词「'+segment.q+'」');
  return parts.length ? '（'+parts.join('，')+'）' : '';
}

function cardFor(product) {
  const currency = money(product.price) + ' / ' + product.unit;
  const card = element('article','',{'data-sku':product.sku,'data-group':product.group});
  const grade = element('p',product.band==='chilled' ? '冷藏' : '常温',{class:'band'});
  const detail = action('查看批次',event => openPanel('detail',event.currentTarget,product),
    {'data-detail':product.sku});
  const add = action('加入采购单',() => handleAdd(product),{'data-add':product.sku});
  add.setAttribute('aria-label','加入采购单：'+product.name);
  const controls = element('div','',{class:'row'});
  controls.append(detail,add);
  card.append(grade,element('h2',product.name),element('p',currency,{class:'price'}));
  if (Number.isFinite(product.remaining)) {
    card.append(element('p','账面合计余量 '+product.remaining+' '+product.unit,
      {class:'stock','data-stock':product.sku}));
  }
  card.append(controls);
  return card;
}

function renderPager() {
  if (segment.total > 0) {
    const pageNumber = Math.floor(segment.offset / segment.limit) + 1;
    pageInfo.textContent = '第 '+pageNumber+' 段 · 已显示 '+segment.shown+' / 共 '+segment.total+' 件可订';
  } else {
    pageInfo.textContent = segment.soldOut > 0
      ? '符合筛选的 '+segment.matched+' 件展品均未达到起订量'
      : '当前筛选没有可订展品';
  }
  loadMore.hidden = !segment.hasMore;
  loadMore.disabled = segment.loadingMore;
  loadMore.textContent = segment.loadingMore ? '正在加载下一段…' : '加载下一段';
  pagerEnd.hidden = segment.hasMore || segment.total === 0;
  pager.hidden = false;
}

function summarizeFirst(found) {
  segment.total = found.total ?? found.records.length;
  segment.matched = found.matched ?? segment.total;
  segment.soldOut = found.soldOut ?? 0;
  segment.limit = found.limit ?? PAGE_SIZE;
  segment.offset = found.offset ?? 0;
  segment.nextOffset = found.nextOffset ?? (segment.offset + found.records.length);
  segment.hasMore = Boolean(found.hasMore);
  segment.shown = found.records.length;
  const cards = document.createDocumentFragment();
  for (const product of found.records) cards.append(cardFor(product));
  list.replaceChildren(cards);
  list.dataset.total = segment.total;
  if (segment.total > 0) {
    status.textContent = '找到 '+segment.total+' 件可订展品'+filterLabel()+
      '，首段显示 '+found.records.length+' 件' +
      (segment.soldOut > 0 ? '；另有 '+segment.soldOut+' 件已售罄（详情仍可查看）' : '');
  } else if (segment.soldOut > 0) {
    status.textContent = '符合条件的 '+segment.matched+' 件展品都已低于起订量，其中 '+
      segment.soldOut+' 件售罄；可用商品编号打开批次详情';
  } else {
    status.textContent = '未找到符合条件的展品';
  }
  renderPager();
}

function appendSegment(found) {
  segment.offset = found.offset ?? segment.offset;
  segment.nextOffset = found.nextOffset ?? (segment.offset + found.records.length);
  segment.shown += found.records.length;
  segment.total = found.total ?? segment.total;
  segment.matched = found.matched ?? segment.matched;
  segment.soldOut = found.soldOut ?? segment.soldOut;
  segment.hasMore = Boolean(found.hasMore);
  const cards = document.createDocumentFragment();
  for (const product of found.records) cards.append(cardFor(product));
  list.append(cards);
  status.textContent = '已载入下一段，当前显示 '+segment.shown+' / '+segment.total+' 件可订展品';
  renderPager();
}

async function search() {
  const q = keyword.value;
  const group = groupSelect.value;
  const token = queryEpoch.begin();
  catalogController?.abort();
  const controller = new AbortController();
  catalogController = controller;
  Object.assign(segment,{q,group,offset:0,nextOffset:0,limit:PAGE_SIZE,total:0,matched:0,
    soldOut:0,shown:0,hasMore:false,loadingMore:false});
  list.replaceChildren();
  pager.hidden = true;
  status.textContent = '正在查询展品';
  try {
    const args = new URLSearchParams({q,group,limit:String(PAGE_SIZE),offset:'0'});
    const found = await request('/api/catalog?'+args,{signal:controller.signal});
    if (!queryEpoch.valid(token)) return;
    summarizeFirst(found);
    if (!firstReady) {
      firstReady = true;
      document.body.dataset.ready = 'true';
      performance.mark('list-ready');
    }
  } catch (error) {
    if (error.name === 'AbortError' || !queryEpoch.valid(token)) return;
    status.textContent = error.message;
    if (!firstReady) document.body.dataset.ready = 'error';
  }
}

async function loadMoreSegments() {
  if (segment.loadingMore || !segment.hasMore) return;
  const token = queryEpoch.latest();
  segment.loadingMore = true;
  renderPager();
  const controller = new AbortController();
  catalogController = controller;
  try {
    const args = new URLSearchParams({
      q:segment.q,group:segment.group,
      limit:String(segment.limit),offset:String(segment.nextOffset),
    });
    const found = await request('/api/catalog?'+args,{signal:controller.signal});
    if (!queryEpoch.valid(token)) return;
    appendSegment(found);
  } catch (error) {
    if (error.name === 'AbortError' || !queryEpoch.valid(token)) return;
    status.textContent = error.message;
    loadMore.textContent = '重试加载下一段';
  } finally {
    if (queryEpoch.valid(token)) {
      segment.loadingMore = false;
      renderPager();
    }
  }
}

function closePanel(origin) {
  panelVersion++;
  release();
  release = () => {};
  panel.hidden = true;
  panel.replaceChildren();
  delete panel.dataset.view;
  delete document.body.dataset.panel;
  if (origin?.isConnected) origin.focus();
  else if (origin) cartOpen.focus();
}

async function openPanel(view,origin,product) {
  closePanel();
  const version = panelVersion;
  const close = action('关闭',() => closePanel(origin),{id:'close-panel'});
  const content = element('div');
  content.replaceChildren(element('p','正在加载',{role:'status'}));
  panel.replaceChildren(close,content);
  panel.hidden = false;
  panel.dataset.view = 'loading';
  document.body.dataset.panel = view;
  close.focus();
  performance.mark(view+'-start');
  try {
    const feature = view === 'detail' ? await import('./batches-e809bace.js') : await import('./purchase-98b82228.js');
    if (version !== panelVersion) return;
    const api = {
      openDetail(item,source) {
        void openPanel('detail',source ?? cartOpen,item);
      },
    };
    release = feature.mount(content,cart,product,() => handleAdd(product),api);
    panel.dataset.view = view;
    document.body.dataset.panel = view;
    performance.mark(view+'-ready');
  } catch (error) {
    if (version === panelVersion) {
      content.replaceChildren(element('p',error.message,{role:'alert'}));
      panel.dataset.view = 'error';
    }
  }
}

form.addEventListener('submit',event => {
  event.preventDefault();
  void search();
});
loadMore.addEventListener('click',() => void loadMoreSegments());
cartOpen.addEventListener('click',() => openPanel('purchase',cartOpen));
panel.addEventListener('keydown',event => {
  if (event.key === 'Escape') panel.querySelector('#close-panel')?.click();
});
cartCount.textContent = cart.count();
cart.subscribe(count => {cartCount.textContent = count;});
void search();export{action as a,businessDay as b,totals as c,element as e,labelled as l,money as m,request as r,table as t};