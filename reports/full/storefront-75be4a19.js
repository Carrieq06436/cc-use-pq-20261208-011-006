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
    const feature = view === 'detail' ? await Promise.resolve().then(function(){return batches}) : await Promise.resolve().then(function(){return purchase});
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
void search();function mount$1(host,cart,product,add) {
  const controller = new AbortController();
  const heading = element('h2',product.name);
  const status = element('p','正在读取批次',{role:'status'});
  const detail = element('div','',{id:'batch-detail'});
  const button = action('加入采购单',add,{class:'primary'});
  const current = element('p','',{id:'batch-selection'});
  const update = () => {current.textContent = '采购单已选 '+cart.quantity(product.sku)+' '+product.unit;};
  const unsubscribe = cart.subscribe(update);
  update();
  host.replaceChildren(heading,status,detail,button,current);
  request('/api/product/'+product.sku,{signal:controller.signal}).then(result => {
    status.textContent = '';
    detail.append(element('p',result.description),
      element('p','起订 '+result.min+' '+result.unit+'，到货后至少保留 '+result.life+' 天售卖期。'),
      table(['批次','可发货','到期','账面余量'],result.lots.map(lot => [
        lot.id,businessDay(lot.ready),businessDay(lot.expiry),lot.quantity+' '+result.unit,
      ])));
    detail.dataset.ready = 'true';
    performance.mark('batch-data-ready');
  }).catch(error => {
    if (error.name !== 'AbortError') status.textContent = error.message;
  });
  return () => {
    unsubscribe();
    controller.abort();
  };
}var batches=/*#__PURE__*/Object.freeze({__proto__:null,mount:mount$1});const recoveryKey = 'harvest-receipt-v1';

const issues = {
  MINIMUM:'未到起订数量',DAY_UNAVAILABLE:'所选日无法到货',
  BAND_UNAVAILABLE:'线路无法承运该温层',UNAVAILABLE:'符合发运日及保质期的库存不足',
};

function shipment(item) {
  return [
    item.band === 'chilled' ? '冷藏' : '常温',businessDay(item.dispatch),
    businessDay(item.arrival),item.units,money(item.charge),
  ];
}

function displayQuote(quote) {
  const container = element('div','',{id:'quote-result','data-feasible':quote.ready});
  const rows = quote.lines.map(row => {
    let detail;
    if (row.issue) {
      const amount = row.available !== undefined ? ' · 可用 '+row.available+' '+row.unit : '';
      detail = issues[row.issue]+amount;
    } else {
      detail = row.lots.map(lot => lot.id+' × '+lot.quantity+'（'+businessDay(lot.expiry)+'到期）').join('，');
    }
    return [row.name,row.quantity+' '+row.unit,detail,row.issue ? '不可报' : money(row.value)];
  });
  container.append(element('h3',quote.ready ? '报价明细' : '部分商品暂无法承诺'),
    table(['展品','采购量','批次或原因','商品金额'],rows),
    table(['温层','发货','到货','数量','运费'],quote.consignments.map(shipment)),
    totals(quote.subtotal,quote.freight,quote.total));
  return container;
}

function displayReceipt(receipt) {
  const section = element('section','',{id:'receipt','data-number':receipt.number});
  section.append(element('h3','已确认 · '+receipt.number),
    element('p',receipt.destination+' · '+businessDay(receipt.day)),
    element('p','确认编号 '+receipt.requestId,{id:'receipt-key'}),
    table(['展品','数量','确认批次'],receipt.lines.map(row => [
      row.name,row.quantity+' '+row.unit,row.lots.map(lot => lot.id+' × '+lot.quantity).join('，'),
    ])),
    totals(receipt.subtotal,receipt.freight,receipt.total),
    element('a','下载供货确认清单',{
      href:'/api/packing/'+encodeURIComponent(receipt.requestId),id:'packing-download',download:'',
    }));
  return section;
}

function mount(host, cart, _product, _add, api = {}) {
  const openLineDetail = (row,source) => {
    if (typeof api.openDetail === 'function') {
      api.openDetail({sku:row.sku,name:row.name,unit:row.unit},source);
    }
  };
  const destination = element('select','',{id:'destination',required:''});
  const day = element('select','',{id:'delivery-day'});
  for (let i=0;i<=6;i++) day.append(element('option',businessDay(i),{value:i}));
  const selection = element('div','',{id:'cart-lines'});
  const status = element('p','正在准备配送选项',{id:'quote-status',role:'status'});
  const result = element('div');
  const place = action('确认承诺',confirm,{id:'confirm',class:'primary'});
  const quote = action('核算报价',refresh,{id:'quote',class:'primary'});
  const restore = element('input','',{id:'order-key',placeholder:'确认编号',maxlength:48});
  try {
    restore.value = sessionStorage.getItem(recoveryKey) ?? '';
  } catch {
    restore.value = '';
  }
  const recover = action('找回单据',lookup,{id:'recover'});
  const controller = new AbortController();
  let dirty = 0;
  let loaded = false;
  let running = false;
  let active = null;
  let disposed = false;
  let recoveryId = 0;

  function controls() {
    if (disposed) return;
    place.disabled = running || !active;
    quote.disabled = running || !loaded || cart.count() === 0;
    destination.disabled = !loaded || running;
    day.disabled = running;
    for (const control of selection.querySelectorAll('input,button')) control.disabled = running;
  }

  function change() {
    dirty++;
    active = null;
    result.replaceChildren();
    if (loaded) status.textContent = '请按当前采购条件重新核算';
    controls();
  }

  function render() {
    const rows = cart.selection();
    const items = rows.map(row => {
      const quantity = element('input','',{type:'number',value:row.quantity,min:1,max:300,
        'aria-label':row.name+'采购量','data-quantity':row.sku});
      quantity.addEventListener('change',() => {
        if (!cart.set(row.sku,quantity.valueAsNumber)) quantity.value = row.quantity;
      });
      const count = element('td');
      count.append(quantity);
      const remove = element('td');
      remove.append(action('移除',() => cart.set(row.sku,0),{'aria-label':'移除'+row.name}));
      const nameCell = element('td');
      nameCell.append(element('span',row.name,{class:'cart-name'}));
      const detail = action('批次详情',event => openLineDetail(row,event.currentTarget),
        {'data-cart-detail':row.sku,class:'link-button'});
      detail.setAttribute('aria-label','按编号查看 '+row.name+' 的批次余量');
      nameCell.append(detail);
      return [nameCell,row.unit,count,remove];
    });
    selection.replaceChildren(items.length ? table(['展品','单位','采购量','操作'],items) :
      element('p','请先将展品加入采购单。'));
    controls();
  }

  function currentInput() {
    const lines = cart.selection().map(({sku,quantity}) => ({sku,quantity}));
    return {destination:destination.value,day:Number(day.value),lines};
  }

  async function refresh() {
    if (!loaded || running || !cart.count()) return;
    const token = ++dirty;
    active = null;
    running = true;
    controls();
    status.textContent = '正在核算';
    performance.mark('quote-submit');
    try {
      const version = await request('/api/quote',{data:currentInput(),signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayQuote(version));
      if (version.ready) {
        active = {requestId:'req-'+crypto.randomUUID(),pickup:version.pickup,proof:version.proof};
      }
      status.textContent = version.ready ? '可提交本次承诺' : '请调整采购量或配送条件';
      performance.mark('quote-result');
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      running = false;
      controls();
    }
  }

  async function confirm() {
    if (!active || running) return;
    const pending = active;
    const token = ++dirty;
    running = true;
    controls();
    status.textContent = '正在确认库存承诺';
    performance.mark('confirm-submit');
    restore.value = pending.requestId;
    try {
      sessionStorage.setItem(recoveryKey,pending.requestId);
    } catch {
      // The visible receipt key remains available if storage is restricted.
    }
    try {
      const completed = await request('/api/orders',{data:pending,signal:controller.signal});
      if (disposed || token !== dirty) return;
      result.replaceChildren(displayReceipt(completed));
      active = null;
      status.textContent = completed.repeated ? '已找回原确认单据' : '已取得库存承诺';
      performance.mark('purchase-result');
    } catch (error) {
      if (disposed || token !== dirty) return;
      status.textContent = error.message;
      if (error.code === 'QUOTE_CHANGED') {
        active = null;
        result.replaceChildren(displayQuote(error.detail));
        status.textContent = '报价已变化，请核算后再次确认';
      }
    } finally {
      running = false;
      controls();
    }
  }

  async function lookup() {
    if (!restore.value) {
      status.textContent = '请填写确认编号';
      return;
    }
    const token = ++recoveryId;
    const version = dirty;
    try {
      const receipt = await request('/api/order/'+encodeURIComponent(restore.value.trim()),
        {signal:controller.signal});
      if (disposed || token !== recoveryId || version !== dirty) return;
      result.replaceChildren(displayReceipt(receipt));
      active = null;
      status.textContent = '已找回原确认单据';
      controls();
    } catch (error) {
      if (!disposed && token === recoveryId && version === dirty) status.textContent = error.message;
    }
  }

  const unsubscribe = cart.subscribe(() => {change(); render();});
  destination.addEventListener('change',change);
  day.addEventListener('change',change);
  host.replaceChildren(element('h2','采购单'),selection,
    labelled('配送地',destination),labelled('到货日',day),quote,place,status,result,
    element('h3','查询已确认单据'),labelled('确认编号',restore),recover);
  render();
  request('/api/delivery',{signal:controller.signal}).then(({destinations}) => {
    for (const item of destinations) destination.append(element('option',item.label,{value:item.id}));
    loaded = true;
    if (status.textContent === '正在准备配送选项') {
      status.textContent = '请选择配送条件并核算';
    }
    controls();
  }).catch(error => {
    if (!disposed) status.textContent = error.message;
  });
  return () => {
    disposed = true;
    controller.abort();
    unsubscribe();
  };
}var purchase=/*#__PURE__*/Object.freeze({__proto__:null,mount:mount});