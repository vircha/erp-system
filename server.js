// ERP 后端：Node 原生 http + node:sqlite，零依赖
// 多套账 + 账户角色权限；所有业务接口按当前登录账户的 book_id 隔离。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { db, hashPassword, verifyPassword } = require('./db');
const xlsxUtil = require('./xlsx_util');
const orderTable = require('./order_table');
const modServer = require('./moderation_server');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
// 商品图片目录（在 public 下，直接由 serveStatic 提供，无需额外路由）
const PRODUCT_IMG_DIR = path.join(PUBLIC_DIR, 'uploads', 'products');

// ---------- 平台图库匹配的辅助函数（2026-11-07）----------

/** 名称归一化：去空白/标点/常见分隔符，统一小写，去掉「x/×」这类规格符号 */
// 中国大陆手机号：1 开头、第二位 3-9、共 11 位
const PHONE_RX = /^1[3-9]\d{9}$/;

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_/\\·.,，。、:：;；()[\]（）【】'"“”*~!！?？+]/g, '')
    .replace(/[x×✕]/g, '');
}

/**
 * 商品名相似度打分（0~1）。
 * 🔴 为什么用「二元组重合率」而不是编辑距离：
 *   中文商品名普遍是「品牌+品类+规格」，一个字之差就是两个东西
 *   （「原味酸奶」vs「原味酸乳」编辑距离很小但其实是同类，而「酸奶」vs「酸奶饮料」差得远却包含）。
 *   二元组能同时兼顾「包含」和「局部错字」，实测比 Levenshtein 稳。
 */
function nameScore(a, b) {
  const A = normName(a), B = normName(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const short = A.length <= B.length ? A : B;
  const long = A.length <= B.length ? B : A;
  // 包含关系给 0.6~1.0，按长度比例加权（越接近等长越可信）
  if (long.includes(short)) return 0.6 + 0.4 * (short.length / long.length);
  const bigrams = (s) => {
    const r = new Set();
    for (let i = 0; i < s.length - 1; i++) r.add(s.substr(i, 2));
    return r;
  };
  const bgA = bigrams(A), bgB = bigrams(B);
  if (!bgA.size || !bgB.size) return 0;
  let inter = 0;
  for (const g of bgA) if (bgB.has(g)) inter++;
  return inter / Math.max(bgA.size, bgB.size);
}

/**
 * 🔴🔴 2026-11-08 图片存储改为**内容寻址（去重）**：
 *   文件名 = sha256(内容) 前 32 位 + 扩展名。
 *   · 同一张图无论被多少个账套/多少个商品使用，磁盘上**只有一份**；
 *   · 上传时先算哈希：已存在就直接引用，不写盘；
 *   · 名字是内容哈希，与账套/账号无关 → 不泄漏来源，也不暴露"谁上传的"。
 *   ⚠️ 因为多个商品会共用同一个路径，**删图前必须先确认没有任何商品还在引用**
 *      （见 unlinkIfUnreferenced），否则会把别人的图删掉。
 * @return 相对地址；失败返回空串
 */
function saveImageDedup(buf, extHint) {
  try {
    if (!buf || !buf.length) return '';
    let ext = String(extHint || '.jpg').toLowerCase();
    if (ext === '.jpeg') ext = '.jpg';
    if (!['.jpg', '.png', '.webp'].includes(ext)) ext = '.jpg';
    const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
    const fname = hash + ext;
    const fp = path.join(PRODUCT_IMG_DIR, fname);
    fs.mkdirSync(PRODUCT_IMG_DIR, { recursive: true });
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, buf);   // 已有同内容 → 直接复用
    return '/uploads/products/' + fname;
  } catch (e) {
    return '';
  }
}

/** 把一张已存在的旧图「规范化」成内容哈希名（用于平台图库匹配） */
function dedupFromExisting(srcRel) {
  try {
    if (!srcRel) return '';
    const srcFp = path.normalize(path.join(PUBLIC_DIR, String(srcRel).replace(/^\//, '')));
    if (!srcFp.startsWith(PRODUCT_IMG_DIR)) return '';
    if (!fs.existsSync(srcFp)) return '';
    return saveImageDedup(fs.readFileSync(srcFp), path.extname(srcFp));
  } catch (e) {
    return '';
  }
}

/**
 * 删掉一个不再被任何商品引用的图片文件。
 * 🔴 去重后同路径可能被多个商品共用 → **必须查全库引用数**，
 *   不能「切到自己这张就删」，否则会误删别人的图。
 */
function unlinkIfUnreferenced(rel, keepRel) {
  try {
    if (!rel || rel === keepRel) return;
    const row = db.prepare('SELECT COUNT(*) AS c FROM products WHERE image=?').get(rel);
    if (row && Number(row.c) > 0) return;      // 还有人在用 → 保留
    const fp = path.normalize(path.join(PUBLIC_DIR, String(rel).replace(/^\//, '')));
    if (!fp.startsWith(PRODUCT_IMG_DIR)) return;
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch (e) { /* 删不掉不影响主流程 */ }
}

/** 校验客户端提交的 image 是否是我们自己图片目录下的合法地址（防注入外链/穿越） */
function safeProductImage(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (!s.startsWith('/uploads/products/')) return '';
  if (s.includes('..')) return '';
  const fp = path.normalize(path.join(PUBLIC_DIR, s.replace(/^\//, '')));
  if (!fp.startsWith(PRODUCT_IMG_DIR)) return '';
  return s;
}
// CORS 跨域来源白名单（逗号分隔，如 https://a.com,https://b.com）；
// 留空=仅允许同源 + 原生 App(capacitor/ionic://localhost)，防任意站点跨域读取 ERP 数据
const ALLOWED_ORIGINS = (process.env.ERP_CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
/**
 * 🔴🔴 2026-11-08 防外链（避免别人把我们的图片/APK 嵌到自己网站刷流量）。
 *
 * 判定规则（只针对 /uploads/ 与 /downloads/ 这两类**静态大文件**）：
 *   · 没有 Referer → **放行**。手机 App 用 OkHttp 直连，天然不带 Referer；
 *     浏览器直接输地址也不带。这两类都是正常用户，不能拦。
 *   · Referer 的 host 等于本站（或本站子域）→ 放行。
 *   · 其余（别的网站嵌我们的图/包）→ 403。
 *
 * 🔴 为什么不做「一次性签名 URL」：
 *   签名会让每个用户拿到不同地址 → CDN/浏览器缓存全部失效 → 流量反而更大。
 *   内容寻址 + 长缓存 + Referer 白名单，才是「既省流量又防外链」的组合。
 * 🔴 另外还会下发 `Cross-Origin-Resource-Policy: same-site`，现代浏览器会直接
 *   拒绝在跨站页面里渲染我们的资源 —— 这条比 Referer 更硬（Referer 可被伪造/剥离）。
 */
function isHotlinkBlocked(req, pathname) {
  if (pathname.indexOf('/uploads/') !== 0 && pathname.indexOf('/downloads/') !== 0) return false;
  const ref = String(req.headers.referer || '').trim();
  if (!ref) return false;                       // App / 直接访问 → 放行
  let host = '';
  try { host = new URL(ref).hostname.toLowerCase(); } catch (e) { return true; }
  const self = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (!self) return false;
  if (host === self) return false;
  if (host.endsWith('.' + self)) return false;   // 允许本站子域
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  // 🔴 2026-11-08：原来只映射了 .png，商品图上传的是 .jpg/.webp →
  //   全部落到 application/octet-stream，浏览器按二进制流处理后 <img> 可能不渲染。
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  // 🔴 2026-10-23：APK 必须给正确的 MIME，否则浏览器可能当文本渲染（一片乱码）
  '.apk': 'application/vnd.android.package-archive'
};

// 构建版本戳：以 public/js/app.js 的修改时间为准，部署后随 erp.service 重启刷新；
// 前端轮询 /api/version，ts 变大即代表有新版可刷新。
const APP_VERSION = (() => { try { return require('./package.json').version; } catch { return '1.0.0'; } })();
const APP_BUILD_TS = (() => { try { return fs.statSync(path.join(PUBLIC_DIR, 'js', 'app.js')).mtimeMs; } catch { return Date.now(); } })();

// ---------- 角色与权限模型 ----------
// boss 老板：全部（含设置、账户管理、套账管理、退货、删除）
// manager 经理：除「设置与账户管理」外全部（可改商品/库存/客户、退货、看分析）
// staff 员工：开单 + 订单查看/打印 + 商品库存只读
const ROLES = {
  boss: { label: '老板', perms: ['*'] },
  manager: {
    label: '经理',
    perms: [
      'sale.create', 'order.view', 'order.edit', 'order.return', 'order.print', 'order.delete',
      'product.view', 'product.edit', 'product.import', 'inventory.edit',
      'customer.view', 'customer.edit',
      'price.view', 'price.edit',
      'ar.view', 'ar.edit',
      // 🔴 2026-10-18 补齐：注释里写明经理「可看分析」，但 perms 漏了 analysis.view，
      //    且 /api/report/stock-alert 要 inventory.view —— 经理有 edit 却没有 view，
      //    结果经理既看不到「报表」菜单，库存预警接口还直接 403。
      'inventory.view', 'analysis.view',
      // 🔴 2026-11-04 资金管理与员工提成：经理可看/记资金流水、可设提成比例
      'fund.view', 'fund.edit', 'commission.view', 'commission.edit',
      // 🔴 2026-10-21 采购与库存：经理可看采购建议/采购单、可建采购单（建单即入库）。
      //    staff 不给（采购进价是成本信息）；customer 不给（perms 里没有 → need() 直接 403）。
      'purchase.view', 'purchase.edit'
    ]
  },
  staff: {
    label: '员工',
    perms: ['sale.create', 'order.view', 'order.return', 'order.print', 'product.view', 'inventory.view', 'customer.view', 'price.view', 'ar.view']
  },
  // customer 客户（下单角色，2026-10-18 新增）：给自己门店下单 + 看自己的订单/欠款。
  // 🔴 关键：它的数据隔离**不能只靠 perms** —— perms 只决定「能不能进这个接口」，
  //    进了接口以后还得用 isCustomer(ctx) 强制锁 customer_id 并剥掉成本价/库存等字段，
  //    否则客户改个 URL 参数就能看到全店经营数据。见各接口里的 isCustomer 分支。
  customer: {
    label: '客户',
    // customer.view 是开单页取本店名必须的（GET /api/customers 对客户只返回自己负责的那些）
    // 🔴 price.view 只为 GET /api/customer-prices（取**自己门店**的历史送货价）。
    //    别被它吓到：价目体系(price-systems) 和 各价体系底价(prices) 两个接口
    //    在 need() 之后还有一层显式的 isCustomer 403，客户照样看不到全店价格表。
    perms: ['sale.create', 'order.view', 'order.print', 'product.view', 'customer.view', 'price.view', 'ar.view', 'profile.edit']
  }
};
function roleLabel(r) { return (ROLES[r] || {}).label || r; }
function can(role, perm) {
  const r = ROLES[role];
  if (!r) return false;
  if (r.perms.includes('*')) return true;
  return r.perms.includes(perm);
}

// ---------- 账户级权限（2026-11-04）----------
// 🔴 权限清单是**唯一真源**：前端勾选面板、服务端白名单校验都从这里取。
//    分组只为展示；key 必须与服务端 need('xxx') 用的字符串逐字一致。
const PERM_CATALOG = [
  { group: '开单与订单', items: [
    { key: 'sale.create', label: '开单' },
    { key: 'order.view', label: '查看订单' },
    { key: 'order.edit', label: '编辑订单' },
    { key: 'order.return', label: '退货' },
    { key: 'order.print', label: '打印小票' },
    { key: 'order.delete', label: '删除订单' }
  ]},
  { group: '商品与库存', items: [
    { key: 'product.view', label: '查看商品' },
    { key: 'product.edit', label: '修改商品' },
    { key: 'product.import', label: '导入商品' },
    { key: 'inventory.view', label: '查看库存' },
    { key: 'inventory.edit', label: '调整库存' }
  ]},
  { group: '采购', items: [
    { key: 'purchase.view', label: '查看采购' },
    { key: 'purchase.edit', label: '建采购单' }
  ]},
  { group: '客户与价格', items: [
    { key: 'customer.view', label: '查看客户' },
    { key: 'customer.edit', label: '修改客户' },
    { key: 'price.view', label: '查看价格' },
    { key: 'price.edit', label: '修改价格' }
  ]},
  { group: '资金与报表', items: [
    { key: 'ar.view', label: '应收/欠款' },
    { key: 'ar.edit', label: '收款登记' },
    { key: 'fund.view', label: '资金流水' },
    { key: 'fund.edit', label: '记一笔收支' },
    { key: 'analysis.view', label: '经营报表' },
    { key: 'commission.view', label: '员工提成' },
    { key: 'commission.edit', label: '设置提成比例' }
  ]},
  { group: '设置与管理', items: [
    { key: 'settings.edit', label: '店铺设置' },
    { key: 'profile.edit', label: '修改个人资料' }
  ]}
];
const ALL_PERMS = new Set(PERM_CATALOG.flatMap(g => g.items.map(i => i.key)));
// 快捷预设：经理要的「员工只能开单」（含查看/打印自己开的单）
const PERM_PRESETS = {
  sale_only: ['sale.create', 'order.view', 'order.print', 'product.view', 'price.view'],
  sale_returns: ['sale.create', 'order.view', 'order.return', 'order.print', 'product.view', 'inventory.view', 'price.view']
};

/** 账户自定义权限；返回 null = 未自定义（沿用角色默认） */
function accountPerms(acc) {
  if (!acc || acc.perms == null || String(acc.perms).trim() === '') return null;
  try {
    const p = JSON.parse(String(acc.perms));
    return Array.isArray(p) ? p.filter(x => ALL_PERMS.has(x)) : null;
  } catch (e) { return null; }
}
/** 该账户**实际生效**的权限（登录/me 返回这个，前端菜单据此显隐） */
function effectivePerms(acc) {
  const custom = accountPerms(acc);
  if (custom) return custom.slice();
  return permsOf(acc ? acc.role : 'staff');
}
/** 接口鉴权统一入口：账户自定义优先，否则回落角色默认 */
function canCtx(ctx, perm) {
  if (!ctx) return false;
  const custom = accountPerms(ctx.account);
  const list = custom || (ROLES[ctx.role] ? ROLES[ctx.role].perms : []);
  return list.includes('*') || list.includes(perm);
}

// ---------- 客户角色的数据隔离（2026-10-18；2026-10-19 支持多门店）----------
function isCustomer(ctx) { return !!(ctx && ctx.role === 'customer'); }

// 账号被授权的门店集合（account_stores 表）。非客户角色返回空数组。
//   表里没记录（迁移失败/手工插的账号）时回落到 accounts.customer_id，至少还能用。
function custStoreIdsOf(acc, bookId) {
  if (!acc || acc.role !== 'customer') return [];
  let ids = [];
  try {
    ids = db.prepare('SELECT customer_id FROM account_stores WHERE account_id=? AND book_id=? ORDER BY customer_id')
      .all(acc.id, bookId).map(r => Number(r.customer_id)).filter(n => isFinite(n) && n > 0);
  } catch (e) { }
  // 🔴 默认门店永远并进授权集合。
  //    只在 ids 为空时才回落是不够的：那会导致「默认门店 A 被移出多门店绑定后，
  //    账号连自己原本那家店都下不了单」，而 accounts.customer_id 还指着它。
  const def = Number(acc.customer_id);
  if (isFinite(def) && def > 0 && ids.indexOf(def) < 0) { ids.push(def); ids.sort((a, b) => a - b); }
  return ids;
}
// 🔴🔴 一个客户下单员可以负责多家门店 → 判断「这个门店归不归他管」必须查集合，不能比等号。
//    门店 id 不在集合内一律当越权，返 404（403 等于确认「这个单号真实存在」）。
function custAllowed(ctx, cid) {
  if (!isCustomer(ctx)) return true;      // 内部角色不受门店限制
  const n = Number(cid);
  return isFinite(n) && n > 0 && (ctx.customerIds || []).indexOf(n) >= 0;
}
// 客户请求指定的门店：优先 body/query 里的customer_id（必须属于他的授权范围），
// 否则回落到默认门店 accounts.customer_id。都不行返回 0。
function custTarget(ctx, want) {
  if (!isCustomer(ctx)) return Number(want) || 0;
  const ids = ctx.customerIds || [];
  const n = Number(want);
  if (isFinite(n) && n > 0 && ids.indexOf(n) >= 0) return n;
  return Number(ctx.customerId) || ids[0] || 0;
}
// 客户可见的商品字段：只给 name/spec/unit/barcode/装量 + 本店价。
// 🔴 绝不给 cost（成本价）、qty（库存）、low_threshold（预警阈值）——
//    这些是经营数据，客户拿到了等于把家底亮给别人看。
function customerPriceMap(bookId, cid) {
  const m = {};
  if (!cid) return m;
  try {
    db.prepare('SELECT product_id, price FROM customer_prices WHERE book_id=? AND customer_id=?')
      .all(bookId, cid).forEach(r => { const v = Number(r.price); if (isFinite(v) && v > 0) m[r.product_id] = v; });
  } catch (e) { }
  return m;
}
function pubProductFor(r, pmap) {
  const own = pmap[r.id];
  return {
    id: r.id, name: r.name, spec: r.spec, unit: r.unit,
    barcode: r.barcode || '', pack_size: Number(r.pack_size) || 0,
    // 本店历史价优先，没有历史价则回落到商品库统一价（经理 2026-10-18 定的口径）
    price: (own != null && own > 0) ? own : (Number(r.price) || 0),
    qty: 0, low_threshold: 0, cost: 0,
    // 商品图片（相对 URL，空=没图，App 端显示默认占位图）
    image: r.image || '',
  };
}
// 客户可见的客户字段：只给本店基本信息，剥掉备注/联系人等内部信息
function pubCustomerFor(c) {
  return { id: c.id, name: c.name, type: c.type, phone: c.phone || '', address: c.address || '' };
}

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function getBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { chunks.push(c); size += c.length; if (size > 1e7) req.destroy(); });
    req.on('end', () => { try { const raw = Buffer.concat(chunks).toString('utf8'); resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function getRawBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; max = max || 10 * 1024 * 1024;
    req.on('data', c => { chunks.push(c); size += c.length; if (size > max) { req.destroy(); reject(new Error('文件过大（>10MB）')); } });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- 会话（内存 token -> account/book） ----------
const SESSIONS = new Map();

// ---------- 内容合规与平台治理 ----------
// MOD：违规检测（写入时登记）→ 30 分钟整改窗口 → 超期自动封禁 → 管理员接口。
// 巡检定时器在文件末尾启动（服务起来后才跑，避免初始化期误扫）。
let MOD = null;

// ---------- 验证码（自绘 SVG，无需第三方库） ----------
const CAPTCHAS = new Map();      // cid -> { code, exp }
const LOGIN_FAILS = new Map();   // username -> { count, ts }
const CAPTCHA_TTL = 5 * 60 * 1000;
const FAIL_WINDOW = 10 * 60 * 1000;

function newCaptcha() {
  // 字符集：剔除点阵下易混淆的 0/O、1/I/L、G/6（G 去掉了），保留其余
  const chars = '23456789ABCDEFHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  const cid = 'cap-' + crypto.randomBytes(12).toString('hex');
  CAPTCHAS.set(cid, { code, exp: Date.now() + CAPTCHA_TTL });
  return { cid, code };
}
// 5x7 点阵字模：字符只以 rect 点阵呈现，SVG 中不含任何明文字符，防止直接读取。
const FONT5x7 = {
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
  'A': ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  'B': ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  'C': ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  'D': ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  'E': ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  'F': ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  'G': ['.###.', '#...#', '#....', '#.###', '#..##', '#...#', '.###.'],
  'H': ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  'J': ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  'K': ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  'L': ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  'M': ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  'N': ['#...#', '##..#', '##..#', '#.#.#', '#..##', '#..##', '#...#'],
  'P': ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  'Q': ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  'R': ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  'S': ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  'T': ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  'U': ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  'V': ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  'W': ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  'X': ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  'Y': ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  'Z': ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####']
};

function captchaSvg(code) {
  const W = 132, H = 44;
  const colors = ['#2b7de9', '#e5484d', '#1aad19', '#8e4ec6', '#d9822b'];
  let out = `<rect width="${W}" height="${H}" fill="#f4f6f9"/>`;
  const dot = 4.2, gap = 1.1;
  // 干扰线：限制在上下留白区，避免盖住字符主干
  for (let i = 0; i < 4; i++) {
    const y1 = i % 2 ? 2 : H - 2;
    const y2 = i % 2 ? H - 2 : 2;
    out += `<line x1="${Math.random() * W | 0}" y1="${y1}" x2="${Math.random() * W | 0}" y2="${y2}" stroke="${colors[i % colors.length]}" stroke-width="1" opacity="0.25"/>`;
  }
  // 点阵字符：仅用 rect，不出现任何明文
  const cell = dot + gap;
  for (let i = 0; i < code.length; i++) {
    const glyph = FONT5x7[code[i]];
    if (!glyph) continue;
    const ox = 8 + i * 30 + (Math.random() * 3 - 1.5);
    const oy = 4 + (Math.random() * 4 - 2);
    const color = colors[(Math.random() * colors.length) | 0];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (glyph[r][c] !== '#') continue;
        const x = (ox + c * cell).toFixed(1);
        const y = (oy + r * cell).toFixed(1);
        out += `<rect x="${x}" y="${y}" width="${dot}" height="${dot}" fill="${color}"/>`;
      }
    }
  }
  // 干扰点：只撒在四周边缘，不落在字符主体
  for (let i = 0; i < 18; i++) {
    const x = (Math.random() * W).toFixed(1);
    const y = (Math.random() < 0.5 ? Math.random() * 6 : H - 6 + Math.random() * 6).toFixed(1);
    out += `<rect x="${x}" y="${y}" width="1.8" height="1.8" fill="${colors[(Math.random() * colors.length) | 0]}" opacity="0.45"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${out}</svg>`;
}
function verifyCaptcha(cid, input) {
  if (!cid || !input) return false;
  const rec = CAPTCHAS.get(cid);
  if (!rec) return false;
  CAPTCHAS.delete(cid); // 一次性
  if (rec.exp < Date.now()) return false;
  return String(input).trim().toUpperCase() === rec.code;
}
function loginFails(username) {
  const r = LOGIN_FAILS.get(username);
  if (!r || Date.now() - r.ts > FAIL_WINDOW) return 0;
  return r.count;
}
function markLoginFail(username) {
  const n = loginFails(username) + 1;
  LOGIN_FAILS.set(username, { count: n, ts: Date.now() });
  return n;
}
function clearLoginFail(username) { LOGIN_FAILS.delete(username); }

// ---------- 信任设备（30 天免密登录） ----------
const TRUST_DAYS = 30;
// 🔴 1.5.1：每账户最多信任 4 台设备（经理要求）。
//   超限时**不签发新令牌**，而不是自动淘汰最久未用的一台。
//   理由：淘汰会静默踢掉经理还在用的设备（那台下次打开就要求输密码，
//   属于"没交代的故障"）。改成不签发 → 登录照常成功，只是这台不被记住，
//   并明确告诉经理"已达上限，请先在设置里解除一台"。
const TRUST_MAX = 4;
//只存哈希：即使数据库泄露，也无法反推出可用的设备令牌
function hashDeviceToken(tok) { return crypto.createHash('sha256').update(String(tok)).digest('hex'); }
// 🔴 1.5.1：还有多少名额可签发。
//   过期的不算名额（本来 findTrusted 见到就会删，这里提前批量清，省得占位置）。
function trustSlots(accountId) {
  try {
    const now = db.prepare("SELECT datetime('now','localtime') AS n").get().n;
    db.prepare('DELETE FROM trusted_devices WHERE account_id=? AND expires_at<=?').run(accountId, now);
    const used = db.prepare('SELECT COUNT(*) AS c FROM trusted_devices WHERE account_id=?')
      .get(accountId).c;
    return Math.max(0, TRUST_MAX - used);
  } catch (e) { return TRUST_MAX; }   // 查询失败时放行，绝不因计数失败挡住登录
}
// 设备标识归一化：只做大小写/空白/分隔符差异的收敛（Android·Chrome 与 Android·微信 是两台入口，保留区分）。
// 注意不要把「·」后面的平台名也砍掉当同设备 —— 同一台电脑上的 Chrome 与微信
// 是两个各自独立的免密入口，合并会让后登录的顶掉先登录的。
function deviceKeyOf(device) {
  return String(device || '').trim().toLowerCase().replace(/\s+/g, ' ');
}
// 🔴 1.5.1：返回 { token, full }
//   token = 设备令牌明文（只在这里出现一次，回给客户端）；null = 没能签发
//   full  = true 表示已达 4 台上限，本台不会被记住（**登录本身不受影响**）
// ⚠️ 满额时不要抛错、不要拦登录 —— 只是不给免密令牌。
//   抛错会让经理以为登录失败，反复重试反而更困惑。
function newDeviceToken(account, device) {
  const raw = 'td-' + crypto.randomBytes(32).toString('hex');   // 明文只回给客户端一次
  const name = String(device || '').slice(0, 120);
  const key = deviceKeyOf(name);
  try {
    // 同一账号 + 同一设备（归一化后）只保留一条：复用最早那条并换成新令牌，
    // 顺带删掉历史遗留的重复行。旧做法是无条件 INSERT，
    // 导致同设备每次勾选信任就多出一行（线上曾累积到 4 条同设备记录）。
    const dupes = db.prepare('SELECT id FROM trusted_devices WHERE account_id=? AND device=?')
      .all(account.id, name);
    let keepId = 0;
    if (dupes.length) {
      keepId = dupes[0].id;
      db.prepare("UPDATE trusted_devices SET token_hash=?, last_used_at=datetime('now','localtime'),"
        + " expires_at=datetime('now','localtime','+" + TRUST_DAYS + " days') WHERE id=?")
        .run(hashDeviceToken(raw), keepId);
      for (const d of dupes.slice(1)) db.prepare('DELETE FROM trusted_devices WHERE id=?').run(d.id);
    } else {
      // 设备名可能被改过（如原「SGT-AL10」现「Android · Chrome」），
      // 再按归一化键兜底匹配一次，避免换入口就多一条
      const all = db.prepare('SELECT id, device FROM trusted_devices WHERE account_id=?').all(account.id);
      const sameKey = all.filter(r => deviceKeyOf(r.device) === key);
      if (sameKey.length) {
        keepId = sameKey[0].id;
        db.prepare('UPDATE trusted_devices SET device=?, token_hash=?, last_used_at=datetime(\'now\',\'localtime\'),'
          + " expires_at=datetime('now','localtime','+" + TRUST_DAYS + " days') WHERE id=?")
          .run(name, hashDeviceToken(raw), keepId);
        for (const d of sameKey.slice(1)) db.prepare('DELETE FROM trusted_devices WHERE id=?').run(d.id);
      } else {
        // 🔴 1.5.1：**全新设备**且名额已满 → 不签发，直接返回。
        //   已信任的设备重新登录会走上面的 UPDATE 分支，永远不受上限影响，
        //   所以「经理换新手机」时该被记住的是新设备这条路径，
        //   而不是让已信任那台被踢掉。
        if (trustSlots(account.id) <= 0) return { token: null, full: true };
        db.prepare("INSERT INTO trusted_devices(book_id,token_hash,account_id,device,expires_at) VALUES(?,?,?,?,datetime('now','localtime','+" + TRUST_DAYS + " days'))")
          .run(account.book_id || 1, hashDeviceToken(raw), account.id, name);
      }
    }
  } catch (e) {
    // 兜底：唯一约束/字段异常时退回 INSERT，绝不因去重失败阻断登录
    console.error('newDeviceToken dedupe:', e.message);
    try {
      if (trustSlots(account.id) <= 0) return { token: null, full: true };
      db.prepare("INSERT INTO trusted_devices(book_id,token_hash,account_id,device,expires_at) VALUES(?,?,?,?,datetime('now','localtime','+" + TRUST_DAYS + " days'))")
        .run(account.book_id || 1, hashDeviceToken(raw), account.id, name);
    } catch (e2) { console.error('newDeviceToken insert:', e2.message); }
  }
  return { token: raw, full: false };
}
function findTrusted(tok) {
  if (!tok) return null;
  const row = db.prepare('SELECT * FROM trusted_devices WHERE token_hash=?').get(hashDeviceToken(tok));
  if (!row) return null;
  // 过期判断（含「已过期但未清理」的历史记录）
  const expired = db.prepare("SELECT datetime('now','localtime') > ? AS e").get(row.expires_at);
  if (expired && expired.e) { db.prepare('DELETE FROM trusted_devices WHERE id=?').run(row.id); return null; }
  return row;
}
// 滑动续期：每次凭设备令牌登录成功，把有效期顺延到 30 天后
function touchTrusted(id) {
  try { db.prepare("UPDATE trusted_devices SET last_used_at=datetime('now','localtime'), expires_at=datetime('now','localtime','+" + TRUST_DAYS + " days') WHERE id=?").run(id); } catch (e) {}
}

function newSession(account) {
  const tok = 'erp-' + crypto.randomBytes(16).toString('hex');
  SESSIONS.set(tok, { account_id: account.id, book_id: account.book_id, ts: Date.now() });
  return tok;
}
function ctxOf(req) {
  const h = req.headers['authorization'] || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const s = SESSIONS.get(tok);
  if (!s) return null;
  const acc = db.prepare('SELECT * FROM accounts WHERE id=? AND active=1').get(s.account_id);
  if (!acc) return null;
  const bookId = s.book_id || acc.book_id;
  const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
  if (!book) return null;
  // customer_id：客户账号的**默认门店**（accounts.customer_id，首次开通的那家）。
  // customerIds：他负责的**全部门店**（account_stores，2026-10-19 起支持多门店）。
  //   数据隔离一律以 customerIds 为准，customerId 只当「没指定门店时的回落值」，
  //   且必须落在 customerIds 里 —— 否则等于给账号开了一把后门。
  const customerIds = custStoreIdsOf(acc, bookId);
  const defaultCid = acc.customer_id ? Number(acc.customer_id) : null;
  const customerId = (customerIds.indexOf(defaultCid) >= 0 ? defaultCid : (customerIds[0] || null));
  return { token: tok, account: acc, book, role: acc.role, bookId: book.id, customerId, customerIds };
}

// 记录门店历史价：开单/改单成功后，把本单每个商品的成交价 + 单品折扣 + 整单折扣记到该门店名下
// 兼容三种入参：前台 {product_id} / lines {prod:{id}} / 明细行 {id}
function recordCustomerPrices(bookId, customerId, items, discount, orderId) {
  if (!customerId || !Array.isArray(items)) return;
  try {
    const upP = db.prepare("INSERT INTO customer_prices(book_id,customer_id,product_id,price,discount) VALUES(?,?,?,?,?) ON CONFLICT(book_id,customer_id,product_id) DO UPDATE SET price=excluded.price, discount=excluded.discount, updated_at=datetime('now','localtime')");
    const upD = db.prepare("INSERT INTO customer_discounts(book_id,customer_id,discount,last_order_id) VALUES(?,?,?,?) ON CONFLICT(book_id,customer_id) DO UPDATE SET discount=excluded.discount, last_order_id=excluded.last_order_id, updated_at=datetime('now','localtime')");
    for (const it of items) {
      const pid = it.product_id != null ? it.product_id : (it.prod && it.prod.id != null ? it.prod.id : it.id);
      // 🔴 必须存「折前单价」= orig_price，绝不能存 price。
      // 调用方传进来的是 lines[]，其中 price 已被 lineCalc 乘过单品折扣（成交价）。
      // 存成交价的话，下次开单取这个价再乘一次折扣 -> 双重打折（0.97×0.97=0.9409），
      // 每复开一单金额就少 3%，而且越拖越离谱。orig_price 缺失时才退回 price。
      const orig = (it.orig_price != null && it.orig_price > 0) ? it.orig_price : it.price;
      const pr = Number(orig);
      if (!pid || !isFinite(pr)) continue;
      // 单品折扣：没带就按 1 记，避免把上一单的折扣串到下一单
      const dc = Math.min(1, Math.max(0.1, Number(it.discount) || 1));
      upP.run(bookId, customerId, pid, pr, dc);
    }
    upD.run(bookId, customerId, Number(discount) || 1, orderId || null);
  } catch (e) { console.error('recordCustomerPrices:', e.message); }
}

/**
 * 取一组 product_id 在给定区间内**最新一条明细**的快照（name/spec/unit/barcode/cost）。
 *
 * 🔴🔴 2026-10-20 经理需求「商品信息变动不影响历史已开出的订单」。
 *   报表按 product_id 聚合时，显示名/规格/单位**必须统一取一个值**：
 *   原来 SQL 里 `GROUP BY oi.product_id, oi.product_name`，商品改名后同一个
 *   product_id 被**拆成两组**，销量/金额被割裂（同一商品在报表里出现两行，各算一半）。
 *   ✅ 正解：SQL 只按 product_id 分组（数字永远合并），
 *      显示用的名称/规格/单位单独取区间内**最新**明细的快照。
 *
 * @param {number} bookId
 * @param {number[]} pids       要取快照的 product_id 列表
 * @param {string} whereSql     附加条件，形如 ' AND date(...)>=?'（可空）
 * @param {Array}  args         whereSql 对应的参数
 * @returns {Map<number, {product_name,spec,unit,barcode,cost}>}
 */
function latestItemSnapshots(bookId, pids, whereSql, args) {
  const map = new Map();
  if (!Array.isArray(pids) || !pids.length) return map;
  const uniq = [...new Set(pids.filter(v => v != null))];
  if (!uniq.length) return map;
  const ph = uniq.map(() => '?').join(',');
  let sql = `SELECT oi.product_id, oi.product_name, oi.spec, oi.unit, oi.barcode, oi.cost
             FROM order_items oi JOIN orders o ON o.id=oi.order_id
             WHERE oi.book_id=? AND oi.product_id IN (${ph}) ${whereSql || ''}
             ORDER BY oi.id ASC`;
  const rows = db.prepare(sql).all(bookId, ...uniq, ...(args || []));
  // 升序遍历 → 后写入的覆盖前面的 → 最终留下**最新**那条
  for (const r of rows) map.set(r.product_id, r);
  return map;
}

// ---------- 单品折扣工具 ----------
// 明细的折前单价 × 单品折扣率 = 成交单价（四舍五入到分）
function itemDisc(it) {
  const v = Number(it && it.discount);
  if (!isFinite(v) || v <= 0) return 1;
  return Math.min(1, Math.max(0.1, v));
}
function lineCalc(origPrice, qty, disc) {
  const d = itemDisc({ discount: disc });
  const price = +((Number(origPrice) || 0) * d).toFixed(2);
  return { price, orig_price: +(Number(origPrice) || 0).toFixed(2), discount: d, subtotal: +(price * (Number(qty) || 0)).toFixed(2) };
}

// ---------- 退货取价：统一按「历史金额 + 历史折扣」（2026-10-30 经理需求） ----------
// 需求原文：「客户退货金额+折扣也要按照历史金额+折扣 现在好像是没有」
//
// 🔴 之前四条退货路径各自算价，口径不一致：
//   ① 手工退货单（POST /api/orders type='return'）→ 完全采信报文 price/discount，
//      老客户端不带 discount 时折扣直接丢失；
//   ② 整张退货（POST /api/orders/:id/return）→ INSERT 少 discount/orig_price 两列
//      → 历史折扣彻底丢库（这就是经理看到「没按历史」的最直接实锤）；
//   ③ 部分退货（POST /api/orders/:id/return-items）→ it.price 报文优先，可改价；
//   ④ 编辑退货单（PUT /api/orders/:id）→ it.price 报文优先，可改价。
//
// ✅ 统一口径：退货的**折前单价与单品折扣一律取历史**，报文里的 price/discount 只作参考不生效。
//   历史来源优先级：
//     1) 快照行（原销售单明细 / 退货单自身明细）：有 orig_price → 成交价 = 折前 × 折扣
//     2) 门店历史价 customer_prices（price=折前单价，discount=单品折扣）
//     3) 商品基础价 products.price，折扣 1
//   🔴 老单只有 price 没有 orig_price → 视作「折前价 + 折扣 1」，不二次打折。
function resolveReturnPrice(bookId, customerId, productId, prodPrice, snaps) {
  const cands = Array.isArray(snaps) ? snaps.filter(Boolean) : (snaps ? [snaps] : []);
  for (const s of cands) {
    const p = Number(s.price);
    const op = Number(s.orig_price);
    const dRaw = Number(s.discount);
    const d = (isFinite(dRaw) && dRaw > 0) ? Math.min(1, Math.max(0.1, dRaw)) : 1;
    // 🔴 快照行是**权威**：哪怕它 price=0（赠品），也必须按 0 退，
    //    绝不能穿透到 customer_prices 取一个非零历史价 → 那会让退货金额与原单对不上。
    const base = (isFinite(op) && op > 0) ? op : (isFinite(p) ? p : 0);
    // 折扣只在「折前 × 折扣 ≈ 成交价」时保留（自洽校验）。
    // 不自洽说明这行 orig_price/price 本来就错位（老数据没有 orig_price 列），
    // 宁可把折扣按 1 处理，也不能把金额算错或二次打折。
    const selfConsistent = (isFinite(op) && op > 0 && isFinite(p)) && Math.abs(op * d - p) < 0.02;
    return {
      orig_price: base,
      discount: selfConsistent ? d : 1,
      // 🔴 cap_price = **历史成交价** = 退货金额的天花板（退的钱不能比当初卖出去的多）。
      //   快照来源时 price 就是当时的成交价；门店历史价来源时 price = 折前 × 历史折扣。
      cap_price: isFinite(p) ? p : 0,
      price: isFinite(p) ? p : 0,
      source: 'snapshot',
    };
  }
  // 无快照 → 门店历史价（customer_prices：price=折前单价，discount=单品折扣）
  if (customerId && productId) {
    const cp = db.prepare('SELECT price, discount FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id=?')
      .get(bookId, customerId, productId);
    if (cp) {
      const op = Number(cp.price);
      const dRaw = Number(cp.discount);
      const d = (isFinite(dRaw) && dRaw > 0) ? Math.min(1, Math.max(0.1, dRaw)) : 1;
      if (isFinite(op) && op > 0) {
        const hp = lineCalc(op, 1, d).price;
        return { orig_price: op, discount: d,
                 price: hp, cap_price: hp, source: 'store' };
      }
    }
  }
  // ③ 最后兜底：该门店该商品的**最近一条出货明细**（2026-11-16 加）
  //    实测存在「有出货、但 customer_prices 无记录」的老数据（8 组 / 3.7%）：
  //    例如 光明噜渴950ml 出货 折前15.5×0.97=15.04，价目表没这行 →
  //    退货会按原价 15.5 退，**多退 0.46**。补这一层才算真正「按出货数据计算」。
  if (customerId && productId) {
    const last = db.prepare(`SELECT oi.price, oi.orig_price, oi.discount
        FROM order_items oi JOIN orders o ON o.id=oi.order_id
        WHERE o.book_id=? AND o.customer_id=? AND oi.product_id=? AND o.status<>'returned'
        ORDER BY oi.id DESC LIMIT 1`).get(bookId, customerId, productId);
    if (last) {
      const lp = Number(last.price);
      const lop = Number(last.orig_price);
      const ldRaw = Number(last.discount);
      const ld = (isFinite(ldRaw) && ldRaw > 0) ? Math.min(1, Math.max(0.1, ldRaw)) : 1;
      const base2 = (isFinite(lop) && lop > 0) ? lop : (isFinite(lp) ? lp : 0);
      const selfOk = (isFinite(lop) && lop > 0 && isFinite(lp)) && Math.abs(lop * ld - lp) < 0.02;
      return { orig_price: base2, discount: selfOk ? ld : 1,
               price: isFinite(lp) ? lp : 0, cap_price: isFinite(lp) ? lp : 0, source: 'order' };
    }
  }
  const pp = Number(prodPrice) || 0;
  return { orig_price: pp, discount: 1, price: pp, cap_price: pp, source: 'base' };
}

// 用 resolveReturnPrice 的结果组装一行明细（成交单价直接用历史值，不重算）
function returnLineCalc(rp, qty) {
  const q = Number(qty) || 0;
  const price = Number(rp.price) || 0;
  return {
    price,
    orig_price: Number(rp.orig_price) || 0,
    discount: Number(rp.discount) || 1,
    subtotal: +(price * q).toFixed(2),
  };
}

// ---------- 退货行「可改折扣」的最终取价（2026-11-03 经理报修「移动版退货单没法修改折扣」）----------
// 🔴 背景：v5.7.8 按经理要求「客户退货金额+折扣也要按照历史金额+折扣」，当时把退货的
//   折前价与单品折扣**全部锁死只读**（报文 price/discount 一律忽略）→ 经理改不了折扣。
//   本轮要求：退货单**要能改折扣**（协商让利/扣损）。
//
// 🔴🔴🔴 本轮定下的三条铁律（与 v5.7.8 的关系见下）：
//   ① **折前价恒取服务端历史值**（hist.orig_price），**报文里的 price 一律忽略**。
//      这是防篡改底线：否则一条报文 `price=0.01, discount=0.5` 就能把 80 元的退货
//      变成 0.4 元，v5.7.8 立的「退货金额按历史」这道防线整个破掉。
//      → 放开的**只有折扣这一个维度**。
//
//   ② **折扣可改，且「没改」= 逐分沿用历史成交价**。
//      判定**不能靠「报文的折扣数值等于历史折扣」**——两端容差不同
//      （网页 0.01 / 移动 0.05 / 服务端 0.02），必然出现「客户端还原的折扣 == 快照原值，
//      但服务端自洽校验不通过 → 服务端把折扣当 1」→ 误判成「改过」→ 金额被重算。
//      → 改用**显式标记**：客户端在折扣框被**实际改动过**时才带 `disc_changed: true`。
//        服务端只看这个标记，不看数值。
//        · 标记缺失/false → **成交价 = 历史成交价，一分不差**（v5.7.8 语义不变）
//        · 标记 true     → 按「历史折前价 × 新折扣」重算
//      这样「折扣没动」和「折扣改了」由客户端如实上报，不靠猜。
//      🔴 老客户端（不传该字段）→ 一律按「没改」处理 → 与 v5.7.8 完全一致，绝无回归。
//
//   ③ **金额上限 = 历史成交价**（hist.cap_price）：退货退的钱不能超过当初卖出去的钱。
//      折扣往上调（让客户多拿钱）→ 压回历史成交价，并把 discount 回写成自洽值
//      （保证 order_items 里 orig_price × discount == price，下一单取价不错位）。
//      折扣往下调（协商让利 / 扣损）→ 正常生效，这正是本次要的能力。
//
// 🔴 为什么可以采信报文的**折扣**（定价权只在员工手里）：
//   客户角色**根本进不来**任何退货接口 ——
//     · POST /api/orders type='return' → 显式 403「客户账号不能提交退货单」；
//     · PUT /api/orders/:id           → need('order.edit')，客户 perms 里没有；
//     · POST /api/orders/:id/return   → need('order.return')，客户没有；
//     · POST /api/orders/:id/return-items → need('order.return')，客户没有。
//   所以「退货金额按历史」这条**不会被客户绕过**，员工改价/改折扣是正常业务动作
//   （销售单本来就由员工定价）。
function returnLineEditable(hist, qty, reqDiscount, discChanged) {
  const q = Number(qty) || 0;
  const histDisc = Number(hist.discount) || 1;
  const histPrice = Number(hist.price) || 0;
  const histBase = Number(hist.orig_price) || 0;
  // 沿用历史成交价（折扣没改 / 老客户端 / 折扣非法 / 老数据没有折前价）
  const keepHistory = () => ({
    price: histPrice,
    orig_price: histBase,
    discount: histDisc,
    subtotal: +(histPrice * q).toFixed(2),
  });
  // ① 折扣没被改过 → **原样沿用历史成交价**，绝不重算
  //    （保证与 v5.7.8 逐分一致，也避免二次打折）
  if (!discChanged) return keepHistory();
  // ② 折扣被改过 → 用报文折扣；缺/非法 → 回落到历史折扣（等于不生效）
  const rd = Number(reqDiscount);
  if (!isFinite(rd) || rd <= 0) return keepHistory();
  const reqDisc = Math.min(1, Math.max(0.1, rd));
  // 折前价恒取**服务端历史值**（不信报文 price，防篡改）；
  // 拿不到折前价（老数据没有 orig_price 列）→ 无法重算 → 沿用历史，安全兜底。
  if (!(histBase > 0)) return keepHistory();
  // 🔴 折扣**上限 = 历史折扣**：不能调得比历史更高。
  //   历史折前价 80、历史折扣 0.9（成交 72）→ 折扣只能往下调（0.8 → 退 64 = 协商扣损/让利）。
  //   往上调到 1.0 → 会被压回 0.9，退的还是 72（= 当初实收），
  //   不会出现「退的比卖出去的多」。客户端也按同一条上限夹紧 → 两端口径一致。
  const ceiling = Math.max(0.1, Math.min(1, histDisc));
  const effDisc = Math.min(reqDisc, ceiling);
  let price = +(histBase * effDisc).toFixed(2);
  // ③ 兜底上限 = 历史成交价（退的钱不能比当初卖出去的多）
  const capPrice = Number(hist.cap_price) || 0;
  if (capPrice > 0 && price > capPrice) {
    price = capPrice;
    const fixed = +(capPrice / histBase).toFixed(4);
    return {
      price,
      orig_price: +histBase.toFixed(2),
      discount: (fixed > 0) ? fixed : effDisc,
      subtotal: +(price * q).toFixed(2),
    };
  }
  return {
    price,
    orig_price: +histBase.toFixed(2),
    discount: effDisc,
    subtotal: +(price * q).toFixed(2),
  };
}

// ---------- 工具 ----------
// 下单日期口径：与前端 <input type="date"> 的 value 格式一致（YYYY-MM-DD）。
// 🔴 不能用 ymdToday()：那是 YYYYMMDD（8 位），塞进 orders.order_date 会跟前端筛选对不上。
function ymdTodayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function ymdToday() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
/**
 * 单号流水 = 「当天同前缀已用的最大号 + 1」。
 * 绝不能用 COUNT(*)：订单一被删除条数就变小，重算出的号码会撞上仍然存在的旧号，
 * 而 order_no 上有 UNIQUE 约束 → 整单 INSERT 直接 500（2026-09-30 线上踩过）。
 * 这里故意不按 book_id 过滤：order_no 的唯一索引是全局的，跨套账也不能重号。
 */
function nextSeqNo(prefix, table, col) {
  const head = `${prefix}${ymdToday()}-`;
  let n = 0;
  try {
    const row = db.prepare(
      `SELECT MAX(CAST(substr(${col}, ?) AS INTEGER)) AS mx FROM ${table} WHERE ${col} LIKE ?`
    ).get(head.length + 1, head + '%');
    if (row && row.mx != null) n = Number(row.mx) || 0;
  } catch (e) { n = 0; }
  // 从「最大号+1」起找第一个没被占用的号（防御历史脏数据里非数字后缀等情况）
  let candidate = head + String(n + 1).padStart(4, '0');
  try {
    let guard = 0;
    while (guard++ < 10000 && db.prepare(`SELECT 1 FROM ${table} WHERE ${col}=?`).get(candidate)) {
      n++; candidate = head + String(n + 1).padStart(4, '0');
    }
  } catch (e) { /* 查询失败就用候选号，交给 UNIQUE 约束兜底 */ }
  return candidate;
}
function genOrderNo(bookId) { return nextSeqNo('XS', 'orders', 'order_no'); }
function genDeliveryNo(bookId) { return nextSeqNo('DH', 'deliveries', 'delivery_no'); }
function genReturnNo(bookId) { return nextSeqNo('TH', 'orders', 'order_no'); }
// 采购单号：CG + 日期 + 4 位流水（与销售 XS / 退货 TH 同一套 nextSeqNo 逻辑）
function genPurchaseNo(bookId) { return nextSeqNo('CG', 'purchases', 'purchase_no'); }
function getSetting(bookId, key, fallback) {
  try {
    const r = db.prepare('SELECT value FROM settings WHERE book_id=? AND key=?').get(bookId, key);
    return (r && r.value != null && r.value !== '') ? r.value : fallback;
  } catch (e) { return fallback; }
}
function setSetting(bookId, key, value) {
  db.prepare('INSERT INTO settings(book_id,key,value) VALUES(?,?,?) ON CONFLICT(book_id,key) DO UPDATE SET value=excluded.value').run(bookId, key, String(value));
}
// 🔴 防御：删套账等路径上 book 可能是 undefined（套账刚被删、查出null），
//    直接 book.id 会抛 "Cannot read properties of undefined" 让整个请求 500。
//    这里统一兜成空串，宁可店名空也不能让接口炸。
function effShopName(book) { return book && book.id ? getSetting(book.id, 'shop_name', book.name || '') : ''; }

// ---------- 仓库 / 经手人 主数据辅助（2026-11-16 新增）----------
// 管家婆式：主数据可维护，单据存**名字快照**；被引用过的主数据只停用不删除。
function listWarehouses(bookId) {
  return db.prepare('SELECT * FROM warehouses WHERE book_id=? ORDER BY active DESC, is_default DESC, sort ASC, id ASC').all(bookId);
}
function listHandlers(bookId) {
  return db.prepare('SELECT * FROM handlers WHERE book_id=? ORDER BY active DESC, is_default DESC, sort ASC, id ASC').all(bookId);
}
function ensureWarehouseSeed(bookId) {
  try {
    const n = db.prepare('SELECT COUNT(*) c FROM warehouses WHERE book_id=?').get(bookId).c;
    if (n) return;
    const nm = getSetting(bookId, 'receipt_warehouse', '') || '天河仓';
    db.prepare('INSERT INTO warehouses(book_id,name,is_default,sort) VALUES(?,?,1,1)').run(bookId, nm);
  } catch (e) { console.error('seed warehouse:', e.message); }
}
function ensureHandlerSeed(bookId) {
  try {
    const n = db.prepare('SELECT COUNT(*) c FROM handlers WHERE book_id=?').get(bookId).c;
    if (n) return;
    const nm = getSetting(bookId, 'receipt_handler', '') || '';
    if (!nm) return;   // 没配过就留空，让用户自己建，不瞎造数据
    db.prepare('INSERT INTO handlers(book_id,name,is_default,sort) VALUES(?,?,1,1)').run(bookId, nm);
  } catch (e) { console.error('seed handler:', e.message); }
}
function promoteDefaultWarehouse(bookId) {
  try {
    const has = db.prepare('SELECT COUNT(*) c FROM warehouses WHERE book_id=? AND is_default=1 AND active=1').get(bookId).c;
    if (has) return;
    const first = db.prepare('SELECT id FROM warehouses WHERE book_id=? AND active=1 ORDER BY sort ASC, id ASC').get(bookId);
    if (first) db.prepare('UPDATE warehouses SET is_default=1 WHERE id=?').run(first.id);
  } catch (e) {}
}
function promoteDefaultHandler(bookId) {
  try {
    const has = db.prepare('SELECT COUNT(*) c FROM handlers WHERE book_id=? AND is_default=1 AND active=1').get(bookId).c;
    if (has) return;
    const first = db.prepare('SELECT id FROM handlers WHERE book_id=? AND active=1 ORDER BY sort ASC, id ASC').get(bookId);
    if (first) db.prepare('UPDATE handlers SET is_default=1 WHERE id=?').run(first.id);
  } catch (e) {}
}
/** 解析建单请求里的仓库：给了 id 且属于本套账就用它，否则回落默认仓库 */
function resolveWarehouse(bookId, id) {
  try {
    const n = Number(id);
    if (n > 0) {
      const r = db.prepare('SELECT * FROM warehouses WHERE id=? AND book_id=?').get(n, bookId);
      if (r) return r;
    }
    ensureWarehouseSeed(bookId);
    return db.prepare('SELECT * FROM warehouses WHERE book_id=? AND active=1 ORDER BY is_default DESC, sort ASC, id ASC').get(bookId) || null;
  } catch (e) { return null; }
}
/** 解析建单请求里的经手人：同上 */
function resolveHandler(bookId, id) {
  try {
    const n = Number(id);
    if (n > 0) {
      const r = db.prepare('SELECT * FROM handlers WHERE id=? AND book_id=?').get(n, bookId);
      if (r) return r;
    }
    ensureHandlerSeed(bookId);
    return db.prepare('SELECT * FROM handlers WHERE book_id=? AND active=1 ORDER BY is_default DESC, sort ASC, id ASC').get(bookId) || null;
  } catch (e) { return null; }
}


// 邀请码（分享用；不是口令，可随时重置，明文存 settings.invite_code）
function genInviteCode() {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
  for (let i = 0; i < 8; i++) s += cs[Math.floor(Math.random() * cs.length)];
  return s;
}

// ---------- 模糊搜索（SQL 层粗筛 + 前端精排） ----------
// 把查询串按空白拆成多个关键词，每个关键词都必须命中 fields 之一（AND）。
// 关键词会去掉常见分隔符、全角转半角，便于「万家 4店」「XS-2000」这类输入命中。
// 返回 { sql, args }（sql 形如 "(a LIKE ? OR b LIKE ?) AND (...)"）；无有效关键词返回 null。
function fuzzyWhere(q, fields) {
  const toks = String(q == null ? '' : q)
    .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .split(/\s+/)
    .map(t => t.replace(/[\-_/\\.,，、。·:：;；#()（）\[\]【】"'’“”`]+/g, ''))
    .filter(Boolean)
    // 转义 LIKE 通配符，避免「50%」「100_」被当成通配符匹配到无关数据
    .map(t => t.replace(/[\\%_]/g, c => '\\' + c));
  if (!toks.length) return null;
  const parts = []; const args = [];
  for (const t of toks) {
    parts.push('(' + fields.map(f => f + " LIKE ? ESCAPE '\\'").join(' OR ') + ')');
    fields.forEach(() => args.push('%' + t + '%'));
  }
  return { sql: parts.join(' AND '), args };
}

// 批量导入商品（按套账）
function importProducts(rows, bookId) {
  if (!rows || !rows.length) return { imported: 0, skipped: 0, error: '文件为空' };
  const headers = rows[0].map(h => String(h == null ? '' : h).trim());
  const fieldMap = {
    name: ['名称', '商品名称', '品名', '名字', 'name'],
    barcode: ['条码', '条形码', 'bar', 'barcode'],
    spec: ['规格', '规格型号', 'spec'],
    unit: ['单位', 'unit'],
    price: ['单价', '价格', '售价', 'price'],
    cost: ['进价', '成本', 'cost'],
    qty: ['库存数量', '库存', '数量', 'qty', 'stock'],
    low_threshold: ['低库存阈值', '低库存', '预警阈值', 'low'],
    pack_size: ['每箱装量', '装箱量', '箱规', '每箱个数', 'pack_size', 'pack']
  };
  const colIndex = {};
  for (const key in fieldMap) {
    const idx = headers.findIndex(h => fieldMap[key].some(n => h.toLowerCase() === n.toLowerCase()));
    if (idx >= 0) colIndex[key] = idx;
  }
  if (colIndex.name == null) return { imported: 0, skipped: 0, error: '未找到「名称」列，请使用模板填写' };
  const existing = new Set(db.prepare("SELECT barcode FROM products WHERE book_id=? AND barcode IS NOT NULL AND barcode<>''").all(bookId).map(r => r.barcode));
  // 同名去重：避免无条码商品被重复导入生成脏数据（R4 风险）
  const existingNames = new Set(db.prepare("SELECT lower(name) AS n FROM products WHERE book_id=? AND name IS NOT NULL AND name<>''").all(bookId).map(r => r.n));
  const seen = new Set(); const seenNames = new Set(); let imported = 0, skipped = 0; const skippedList = [];
  const get = (row, k) => { const i = colIndex[k]; return i == null ? undefined : row[i]; };
  db.exec('BEGIN');
  try {
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const name = String(get(row, 'name') == null ? '' : get(row, 'name')).trim();
      if (!name) { skipped++; continue; }
      const lowerName = name.toLowerCase();
      if (existingNames.has(lowerName) || seenNames.has(lowerName)) { skipped++; skippedList.push(name + '（名称重复，已跳过）'); continue; }
      const barcode = String(get(row, 'barcode') == null ? '' : get(row, 'barcode')).trim();
      if (barcode && (existing.has(barcode) || seen.has(barcode))) { skipped++; skippedList.push(name + '（条码重复，已跳过）'); continue; }
      const spec = String(get(row, 'spec') == null ? '' : get(row, 'spec')).trim();
      const unit = String(get(row, 'unit') == null ? '' : get(row, 'unit')).trim() || '个';
      const price = Number(get(row, 'price')) || 0;
      const cost = Number(get(row, 'cost')) || 0;
      const qty = Number(get(row, 'qty')) || 0;
      const low = Number(get(row, 'low_threshold')) || 0;
      // pack_size = 每箱装量（件数 = EA ÷ 装箱量），取不到按 0 存
      const packSize = Math.max(0, Math.round(Number(get(row, 'pack_size'))) || 0);
      const info = db.prepare('INSERT INTO products(book_id,name,barcode,spec,unit,price,cost,pack_size) VALUES(?,?,?,?,?,?,?,?)').run(bookId, name, barcode, spec, unit, price, cost, packSize);
      const pid = info.lastInsertRowid;
      db.prepare('INSERT OR IGNORE INTO inventory(book_id,product_id,qty,low_threshold) VALUES(?,?,?,?)').run(bookId, pid, qty, low);
      db.prepare('UPDATE inventory SET qty=?, low_threshold=? WHERE product_id=?').run(qty, low, pid);
      imported++;
      if (barcode) { existing.add(barcode); seen.add(barcode); }
      seenNames.add(lowerName);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); return { imported: 0, skipped: 0, error: String(e.message || e) }; }
  return { imported, skipped, skippedList };
}

// ---- 登录 IP 级速率限制（防分布式绕过单账号验证码门槛） ----
function clientIp(req) {
  // 🔴 2026-11-23 修复限流绕过：原实现无条件取 X-Forwarded-For 第一段，
  //    而该头客户端可伪造（nginx 用 $proxy_add_x_forwarded_for 追加在末尾），
  //    攻击者每次换一个假 XFF 就能让 IP 限流形同虚设。
  //    正解：只有连接来自本机反代时才信任 X-Real-IP / XFF，且 XFF 取最后一段；
  //    非本机直连（如 3443）一律用 socket 地址，头里的值不予采信。
  const sock = req.socket.remoteAddress || '';
  const isLocal = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  if (isLocal) {
    const real = req.headers['x-real-ip'];
    if (real) return String(real).trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const parts = String(xff).split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return sock || 'unknown';
}
const _ipFails = new Map();
const IP_FAIL_LIMIT = Number(process.env.ERP_IP_FAIL_LIMIT || 30);
const IP_FAIL_WINDOW = Number(process.env.ERP_IP_FAIL_WINDOW || 10 * 60 * 1000);
function markIpFail(ip) {
  const e = _ipFails.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - e.t > IP_FAIL_WINDOW) { e.n = 0; e.t = Date.now(); }
  e.n++; _ipFails.set(ip, e);
}
function clearIpFail(ip) { _ipFails.delete(ip); }
function ipBlocked(ip) {
  const e = _ipFails.get(ip);
  if (!e) return false;
  if (Date.now() - e.t > IP_FAIL_WINDOW) { _ipFails.delete(ip); return false; }
  return e.n >= IP_FAIL_LIMIT;
}

// ---------- 意见反馈：附件落盘 + 管理员提醒（2026-10-15）----------
// 附件目录放在项目内 uploads/feedback/（与 data/ 分开，便于备份与清理）。
// 🔴 只放行白名单扩展名，且磁盘文件名重新随机生成：
//   ① 原始文件名可能带 ../ 或路径分隔符，直接用会造成任意文件写；
//   ② 「a.png.exe」这类双扩展名在某些服务端会被当可执行文件解析。
const UPLOAD_DIR = path.join(__dirname, 'uploads', 'feedback');
const FB_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.txt': 'text/plain', '.log': 'text/plain',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.json': 'application/json',
  '.csv': 'text/csv', '.mp4': 'video/mp4', '.mov': 'video/quicktime'
};
const FB_MAX = 8 * 1024 * 1024;   // 单个附件 8MB

function saveFeedbackFile(a, accountId) {
  const origRaw = String((a && a.name) || 'file');
  // 只取最后一段，剥掉 ../ 与 Windows 路径，限长 80
  const orig = origRaw.replace(/\\/g, '/').split('/').pop().replace(/[\x00-\x1f]/g, '').slice(0, 80) || 'file';
  const ext = path.extname(orig).toLowerCase();
  if (!FB_EXT[ext]) return { error: `不支持的附件类型：${ext || '（无扩展名）'}。仅支持图片、txt/log、pdf、zip、json、csv、mp4` };
  const b64 = String((a && a.data) || '');
  if (!b64) return { error: '附件内容为空' };
  let buf;
  try { buf = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64'); }
  catch (e) { return { error: '附件解析失败' }; }
  if (!buf.length) return { error: '附件内容为空' };
  if (buf.length > FB_MAX) return { error: `附件过大：${orig}（单文件限 8MB）` };
  const safe = Date.now().toString(36) + '_' + crypto.randomBytes(8).toString('hex') + ext;
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_DIR, safe), buf);
  } catch (e) { return { error: '附件保存失败：' + e.message }; }
  db.prepare('INSERT INTO feedback_files(feedback_id,account_id,orig_name,safe_name,size,mime) VALUES(NULL,?,?,?,?,?)')
    .run(accountId, orig, safe, buf.length, FB_EXT[ext]);
  const fid = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  // 🔴 attachments JSON 里存 feedback_files.id：前端下载走 /api/feedback-files/:id，
  // 不必再按「反馈 id + 序号」反查附件顺序（顺序一旦错位就会下载到别人的图）。
  // safe_name 也要一并带出去：调用方要用它把 feedback_files.feedback_id 从 NULL 回填成真 id。
  return { keep: { id: fid, safe_name: safe, name: orig, size: buf.length, mime: FB_EXT[ext] } };
}

// 提醒管理员：站内未读角标（前端 /api/me 读 feedbackUnread）为主；
// 若套账设置了 Webhook（settings.feedback_webhook，如企业微信/钉钉机器人），额外推一条。
function notifyAdminsOfFeedback(fid, type, content) {
  const label = { bug: 'Bug 反馈', feature: '功能需求', account: '账户问题', other: '其他' }[type] || type;
  const brief = String(content || '').replace(/\s+/g, ' ').slice(0, 80);
  console.log(`[feedback] #${fid} 新反馈（${label}）：${brief}`);
  // Webhook：单套账级配置，失败只记日志不打扰用户
  try {
    const rows = db.prepare("SELECT DISTINCT book_id FROM accounts WHERE is_admin=1 AND active=1").all();
    for (const r of rows) {
      const url = getSetting(r.book_id, 'feedback_webhook', '');
      if (!url || !/^https?:\/\//.test(url)) continue;
      const payload = JSON.stringify({ msgtype: 'text', text: { content: `【ERP 新反馈 #${fid}】${label}\n${brief}\nhttps://erp.example.com/` } });
      const u2 = new URL(url);
      // 懒加载 https 模块（文件末尾的 TLS 监听里也用 require('https')，不冲突）
      const https2 = require('https');
      const rq = https2.request({
        hostname: u2.hostname, port: u2.port || (u2.protocol === 'https:' ? 443 : 80),
        path: u2.pathname + u2.search, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      }, rs => rs.resume());
      rq.on('error', e => console.error('[feedback] webhook 失败:', e.message));
      rq.setTimeout(8000, () => rq.destroy());
      rq.write(payload); rq.end();
    }
  } catch (e) { console.error('[feedback] notify:', e.message); }
}


// ================= 短信验证码（2026-11-08）=================
// 🔴 配置放 /www/erp/sms.json（chmod 600），**不进仓库、不进数据库**：
//    密钥一旦进 git 就是永久泄漏，且改密钥要重发版。
// 🔴 为什么要图形验证码：发短信是要花钱的，任何匿名接口都会被人拿脚本刷
//    （一条 0.04 元，一万条就是 400 元）。所以「发短信」这一步必须带图形验证码，
//    再加手机号/IP 双维度日限 + 60 秒重发间隔。
const SMS_CONF_PATH = path.join(__dirname, 'sms.json');
const SMS_DEFAULTS = { codeTtlSec: 300, resendSec: 60, dailyPerPhone: 10, dailyPerIp: 20 };

function smsConf() {
  try {
    if (!fs.existsSync(SMS_CONF_PATH)) return null;
    const j = JSON.parse(fs.readFileSync(SMS_CONF_PATH, 'utf8'));
    if (!j || j.enabled === false) return null;
    return j;
  } catch (e) { console.error('[sms] 配置读取失败:', e.message); return null; }
}

/** 短信通道是否可用（决定注册是否强制要短信码） */
function smsReady() {
  const c = smsConf();
  if (!c) return false;
  if (c.provider === 'mock') return true;      // 自测用：码只写服务器日志，不发真短信
  if (c.provider === 'aliyun') {
    const a = c.aliyun || {};
    return !!(a.accessKeyId && a.accessKeySecret && a.signName && a.templateCode);
  }
  if (c.provider === 'tencent') {
    const t = c.tencent || {};
    return !!(t.secretId && t.secretKey && t.sdkAppId && t.signName && t.templateId);
  }
  // 🔴 阿里云「号码认证 → 短信认证」：个人实名也能用（免资质/免签名/免模板）
  if (c.provider === 'aliyun_pnvs') {
    const a = c.aliyun || {};
    return !!(a.accessKeyId && a.accessKeySecret && a.signName && a.templateCode);
  }
  return false;
}

db.exec('CREATE TABLE IF NOT EXISTS sms_codes(' +
  'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  "phone TEXT NOT NULL, code_hash TEXT NOT NULL, purpose TEXT DEFAULT 'register'," +
  'expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,' +
  'ip TEXT, created_at INTEGER NOT NULL)');

/** 手机号归一化：只留数字，兼容 +86 / 86 前缀 */
function normPhone(v) {
  let s = String(v || '').replace(/[^0-9]/g, '');
  if (s.length === 13 && s.startsWith('86')) s = s.slice(2);
  return s;
}

/** 短信码只存哈希（与密码同思路：库被拖走也拿不到可用的码） */
function smsHash(code) {
  return crypto.createHash('sha256').update('erp-sms:' + String(code)).digest('hex');
}

function clientIpOf(req) {
  // 与 clientIp 同口径：只信本机反代写入的值，且 XFF 取最后一段，防伪造绕过
  const sock = (req.socket && req.socket.remoteAddress) || '';
  const isLocal = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  if (isLocal) {
    const real = req.headers['x-real-ip'];
    if (real) return String(real).trim();
    const xf = String(req.headers['x-forwarded-for'] || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    if (xf.length) return xf[xf.length - 1];
  }
  return sock;
}

/**
 * 阿里云短信 SendSms（RPC 风格，HMAC-SHA1 签名）。
 * 不引 SDK：官方 SDK 体积大、且本项目只需要一个接口。
 */
function aliyunSendSms(a, phone, code) {
  return new Promise((resolve) => {
    try {
      const params = {
        AccessKeyId: a.accessKeyId,
        Action: 'SendSms',
        Format: 'JSON',
        PhoneNumbers: phone,
        RegionId: a.regionId || 'cn-hangzhou',
        SignName: a.signName,
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: crypto.randomUUID(),
        SignatureVersion: '1.0',
        TemplateCode: a.templateCode,
        TemplateParam: JSON.stringify({ code: String(code) }),
        Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        Version: '2017-05-25'
      };
      // 阿里云要求的特殊编码：空格→%20、*→%2A、%7E→~
      const enc = (s) => encodeURIComponent(String(s))
        .replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
      const q = Object.keys(params).sort()
        .map(k => enc(k) + '=' + enc(params[k])).join('&');
      const strToSign = 'GET&%2F&' + enc(q);
      const sig = crypto.createHmac('sha1', a.accessKeySecret + '&')
        .update(strToSign).digest('base64');
      const url = 'https://dysmsapi.aliyuncs.com/?Signature=' + enc(sig) + '&' + q;
      const https = require('https');
      const rq = https.get(url, (r) => {
        let buf = '';
        r.on('data', d => buf += d);
        r.on('end', () => {
          let j = {};
          try { j = JSON.parse(buf); } catch (e) {}
          if (j.Code === 'OK') resolve({ ok: true });
          else resolve({ ok: false, error: (j.Message || '') + ' [' + (j.Code || r.statusCode) + ']' });
        });
      });
      rq.on('error', e => resolve({ ok: false, error: e.message }));
      rq.setTimeout(8000, () => { rq.destroy(); resolve({ ok: false, error: '短信服务超时' }); });
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

/**
 * 腾讯云短信 SendSms（API 版本 2021-01-11，TC3-HMAC-SHA256 签名）。
 * 🔴 与阿里云的三个差异，接的时候必须注意：
 *   ① 手机号要 **E.164 格式**（+8613800138000），只传 11 位会报 InvalidParameterValue；
 *   ② 模板变量是**数组** TemplateParamSet:["123456"]，不是 {"code":"..."} 对象；
 *   ③ 签名走 TC3：先用日期/服务/请求多级 HMAC 派生密钥，再签 StringToSign。
 *      少任何一级派生都会得到 AuthFailure.SignatureFailure。
 */
function tencentSendSms(t, phone, code) {
  return new Promise((resolve) => {
    try {
      const https = require('https');
      const host = 'sms.tencentcloudapi.com';
      const service = 'sms';
      const action = 'SendSms';
      const version = '2021-01-11';
      const payload = JSON.stringify({
        PhoneNumberSet: ['+86' + phone],          // 必须 E.164
        SmsSdkAppId: String(t.sdkAppId),
        SignName: String(t.signName),
        TemplateId: String(t.templateId),
        TemplateParamSet: [String(code)]           // 数组，不是对象
      });
      const ts = Math.floor(Date.now() / 1000);
      const date = new Date(ts * 1000).toISOString().slice(0, 10);
      const sha256hex = (x) => crypto.createHash('sha256').update(x).digest('hex');
      const hmac = (key, x) => crypto.createHmac('sha256', key).update(x).digest();

      const ct = 'application/json; charset=utf-8';
      const canonicalHeaders = 'content-type:' + ct + '\n' +
        'host:' + host + '\n' +
        'x-tc-action:' + action.toLowerCase() + '\n';
      const signedHeaders = 'content-type;host;x-tc-action';
      const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(payload)].join('\n');
      const scope = date + '/' + service + '/tc3_request';
      const stringToSign = ['TC3-HMAC-SHA256', String(ts), scope, sha256hex(canonicalRequest)].join('\n');
      const kDate = hmac('TC3' + t.secretKey, date);
      const kService = hmac(kDate, service);
      const kSigning = hmac(kService, 'tc3_request');
      const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
      const auth = 'TC3-HMAC-SHA256 Credential=' + t.secretId + '/' + scope +
        ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

      const rq = https.request({
        host, method: 'POST', path: '/',
        headers: {
          'Authorization': auth,
          'Content-Type': ct,
          'Content-Length': Buffer.byteLength(payload),
          'Host': host,
          'X-TC-Action': action,
          'X-TC-Version': version,
          'X-TC-Timestamp': String(ts),
          'X-TC-Region': t.region || 'ap-guangzhou'
        }
      }, (r) => {
        let buf = '';
        r.on('data', d => buf += d);
        r.on('end', () => {
          let j = {};
          try { j = JSON.parse(buf); } catch (e) {}
          const resp = j.Response || {};
          if (resp.Error) return resolve({ ok: false, error: resp.Error.Message + ' [' + resp.Error.Code + ']' });
          const st = (resp.SendStatusSet || [])[0] || {};
          if (st.Code === 'Ok') return resolve({ ok: true });
          resolve({ ok: false, error: (st.Message || '发送失败') + ' [' + (st.Code || '') + ']' });
        });
      });
      rq.on('error', e => resolve({ ok: false, error: e.message }));
      rq.setTimeout(8000, () => { rq.destroy(); resolve({ ok: false, error: '短信服务超时' }); });
      rq.write(payload);
      rq.end();
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

/**
 * 阿里云 RPC 风格接口的通用 GET 调用（HMAC-SHA1 签名）。
 * 阿里云的短信/号码认证都是这一套签名，抽出来复用，避免两处各写一遍签错。
 */
function aliyunRpcCall(host, action, extra, a) {
  return new Promise((resolve) => {
    try {
      const https = require('https');
      const params = Object.assign({}, extra, {
        AccessKeyId: a.accessKeyId,
        Action: action,
        Format: 'JSON',
        RegionId: a.regionId || 'cn-hangzhou',
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: crypto.randomUUID(),
        SignatureVersion: '1.0',
        Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        Version: '2017-05-25'
      });
      const enc = (x) => encodeURIComponent(String(x))
        .replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
      const q = Object.keys(params).sort().map(k => enc(k) + '=' + enc(params[k])).join('&');
      const strToSign = 'GET&%2F&' + enc(q);
      const sig = crypto.createHmac('sha1', a.accessKeySecret + '&').update(strToSign).digest('base64');
      const url = 'https://' + host + '/?Signature=' + enc(sig) + '&' + q;
      const rq = https.get(url, (r) => {
        let b = '';
        r.on('data', d => b += d);
        r.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} resolve(j); });
      });
      rq.on('error', e => resolve({ __err: e.message }));
      rq.setTimeout(9000, () => { rq.destroy(); resolve({ __err: '短信服务超时' }); });
    } catch (e) { resolve({ __err: e.message }); }
  });
}

/**
 * 阿里云号码认证 · 发送短信验证码（SendSmsVerifyCode）
 * 🔴 与普通短信服务的区别：
 *   · 签名/模板**必须用控制台「赠送签名/赠送模板」里系统给的那套**，不支持自定义；
 *   · 验证码由阿里云生成（TemplateParam 里写 ##code## 占位），我们拿不到明文；
 *   · 有效期/重发间隔/码长都是参数，服务端自己管生命周期。
 */
async function pnvsSend(a, phone) {
  const j = await aliyunRpcCall('dypnsapi.aliyuncs.com', 'SendSmsVerifyCode', {
    PhoneNumber: phone,
    CountryCode: '86',
    SignName: String(a.signName),
    TemplateCode: String(a.templateCode),
    TemplateParam: JSON.stringify({ code: '##code##', min: '5' }),
    CodeLength: 6,
    ValidTime: 300,
    Interval: 60,
    SchemeName: a.schemeName || '默认方案'
  }, a);
  if (j.__err) return { ok: false, error: j.__err };
  if (j.Code === 'OK') return { ok: true };
  return { ok: false, error: (j.Message || '发送失败') + ' [' + (j.Code || '') + ']' };
}

/** 阿里云号码认证 · 核验短信验证码（CheckSmsVerifyCode），返回 PASS/FAIL */
async function pnvsCheck(a, phone, code) {
  const j = await aliyunRpcCall('dypnsapi.aliyuncs.com', 'CheckSmsVerifyCode', {
    PhoneNumber: phone,
    CountryCode: '86',
    VerifyCode: String(code),
    SchemeName: a.schemeName || '默认方案'
  }, a);
  if (j.__err) return { ok: false, error: '短信服务异常，请稍后重试' };
  const pass = j.Model && (j.Model.VerifyResult === 'PASS' || j.Model.VerifyResult === 'pass');
  if (j.Code === 'OK' && pass) return { ok: true };
  return { ok: false, error: '短信验证码错误或已过期' };
}

/** 校验短信码：一次有效、5 分钟过期、最多试 5 次 */
function verifySmsCode(phone, code) {
  const now = Date.now();
  const row = db.prepare("SELECT * FROM sms_codes WHERE phone=? AND used=0 AND purpose='register' ORDER BY id DESC LIMIT 1").get(phone);
  if (!row) return { ok: false, error: '请先获取短信验证码' };
  if (Number(row.expires_at) < now) return { ok: false, error: '短信验证码已过期，请重新获取' };
  if (Number(row.attempts) >= 5) return { ok: false, error: '验证码错误次数过多，请重新获取' };
  if (smsHash(String(code || '').trim()) !== row.code_hash) {
    db.prepare('UPDATE sms_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
    return { ok: false, error: '短信验证码错误' };
  }
  db.prepare('UPDATE sms_codes SET used=1 WHERE id=?').run(row.id);
  return { ok: true };
}


// ================= 邮箱验证码（2026-11-09）=================
// 🔴 服务器**没有 npm**（项目只用 node 内置模块），所以不能用 nodemailer，
//    这里用 node:tls 手写一个最小 SMTP 客户端。163 邮箱走 465 隐式 TLS，最简单可靠。
// 🔴 配置放 /www/erp/sms.json 的 email 段（与短信同一个文件，600 权限，不入库不入 git）：
//    { "emailEnabled": true, "email": { "host":"smtp.163.com","port":465,
//      "user":"xxx@163.com","pass":"授权码","fromName":"简单ERP" } }
//    ⚠️ pass 填的是邮箱的**客户端授权码**，不是网页登录密码。
const EMAIL_RX = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;

function mailConf() {
  // 🔴 不能走 smsConf()：那个函数在 `enabled:false`（短信通道未开）时直接返回 null，
  //    导致「短信关着 → 邮箱也一起失效」。邮箱和短信是**两个独立开关**，必须各读各的。
  try {
    if (!fs.existsSync(SMS_CONF_PATH)) return null;
    const c = JSON.parse(fs.readFileSync(SMS_CONF_PATH, 'utf8'));
    if (!c || !c.emailEnabled) return null;
    const e = c.email || {};
    if (!e.host || !e.port || !e.user || !e.pass) return null;
    return e;
  } catch (e) { console.error('[email] 配置读取失败:', e.message); return null; }
}
function smtpReady() { return !!mailConf(); }

db.exec('CREATE TABLE IF NOT EXISTS email_codes(' +
  'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  'email TEXT NOT NULL, code_hash TEXT NOT NULL,' +
  'expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,' +
  'ip TEXT, created_at INTEGER NOT NULL)');

function emailHash(code) {
  return crypto.createHash('sha256').update('erp-mail:' + String(code)).digest('hex');
}

/**
 * 最小 SMTP 发信（隐式 TLS，AUTH LOGIN）。
 * 🔴 正文用 base64 编码：这样内容里绝不会出现以 "." 开头的行，
 *    彻底避开 SMTP 的「行首点需要转义」坑（否则正文会把点号吃掉）。
 */
function smtpSendMail(cfg, to, subject, text) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; try { sock.destroy(); } catch (e) {} resolve(r); } };
    const tls = require('tls');
    const from = cfg.user;
    const b64body = Buffer.from(String(text), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    const msg = [
      'From: ' + (cfg.fromName ? '=?UTF-8?B?' + Buffer.from(String(cfg.fromName)).toString('base64') + '?= ' : '') + '<' + from + '>',
      'To: <' + to + '>',
      'Subject: =?UTF-8?B?' + Buffer.from(String(subject), 'utf8').toString('base64') + '?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      'Date: ' + new Date().toUTCString(),
      '',
      b64body
    ].join('\r\n');

    const steps = [
      { cmd: null, expect: 220 },
      { cmd: 'EHLO erp.local', expect: 250 },
      { cmd: 'AUTH LOGIN', expect: 334 },
      { cmd: Buffer.from(from, 'utf8').toString('base64'), expect: 334 },
      { cmd: Buffer.from(String(cfg.pass), 'utf8').toString('base64'), expect: 235 },
      { cmd: 'MAIL FROM:<' + from + '>', expect: 250 },
      { cmd: 'RCPT TO:<' + to + '>', expect: 250 },
      { cmd: 'DATA', expect: 354 },
      { cmd: msg + '\r\n.', expect: 250 },
      { cmd: 'QUIT', expect: 221, last: true }
    ];
    let idx = 0, buf = '';

    const sock = tls.connect({ host: cfg.host, port: Number(cfg.port), servername: cfg.host, rejectUnauthorized: false }, () => {});
    sock.setTimeout(15000, () => finish({ ok: false, error: 'SMTP 超时' }));
    sock.on('error', (e) => finish({ ok: false, error: e.message }));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      // 一行响应可能是 "250-xxx" 多行，最后一行以 "250 " 结尾
      const m = buf.match(/^(\d{3}) [^\r\n]*\r?\n/m);
      if (!m) return;
      const code = Number(m[1]);
      buf = '';
      const st = steps[idx];
      if (!st) return finish({ ok: false, error: 'SMTP 状态异常' });
      if (code !== st.expect && !(code >= 200 && code < 300 && st.expect === 250)) {
        return finish({ ok: false, error: 'SMTP ' + code + '（第 ' + (idx + 1) + ' 步）' });
      }
      idx += 1;
      if (st.last) return finish({ ok: true });
      const next = steps[idx];
      if (next && next.cmd !== null) sock.write(next.cmd + '\r\n');
    });
  });
}

/** 校验邮箱验证码：一次性、5 分钟、最多试 5 次 */
function verifyEmailCode(email, code) {
  const now = Date.now();
  const row = db.prepare('SELECT * FROM email_codes WHERE email=? AND used=0 ORDER BY id DESC LIMIT 1').get(email);
  if (!row) return { ok: false, error: '请先获取邮箱验证码' };
  if (Number(row.expires_at) < now) return { ok: false, error: '邮箱验证码已过期，请重新获取' };
  if (Number(row.attempts) >= 5) return { ok: false, error: '验证码错误次数过多，请重新获取' };
  if (emailHash(String(code || '').trim()) !== row.code_hash) {
    db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
    return { ok: false, error: '邮箱验证码错误' };
  }
  db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id);
  return { ok: true };
}

async function handleApi(req, res, u) {
  const p = u.pathname, method = req.method;
  // ⚠️ 防外链检查**不在这里**：本函数只处理 /api/ 前缀，
  //    而图片/APK 是走 requestHandler → serveStatic 的静态路径。
  //    检查已放在 requestHandler 入口（见下方）。

  // ---------- 无需鉴权 ----------
  // 图形验证码（注册必填；登录失败 3 次后必填）
  if (p === '/api/captcha' && method === 'GET') {
    const { cid, code } = newCaptcha();
    return sendJSON(res, 200, { cid, svg: captchaSvg(code) });
  }
  // 登录前置：查询该账号是否已需验证码
  if (p === '/api/login/precheck' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    const u = String(b.username || '').trim();
    const fails = loginFails(u);
    return sendJSON(res, 200, { need_captcha: fails >= 3, fails });
  }
  // ---------- 邮箱验证码：发送 ----------
  if (p === '/api/email/send' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    // 同样先过图形验证码：邮箱接口也会被人拿来当免费发信机
    if (!verifyCaptcha(b.captcha_id, b.captcha)) return sendJSON(res, 400, { error: '图形验证码错误或已过期' });
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_RX.test(email)) return sendJSON(res, 400, { error: '邮箱格式不正确' });
    if (!smtpReady()) return sendJSON(res, 503, { error: '邮箱验证未开启，请联系管理员' });
    const c = smsConf();
    const cfg = Object.assign({}, SMS_DEFAULTS, c);
    const now = Date.now();

    const last = db.prepare('SELECT created_at FROM email_codes WHERE email=? ORDER BY id DESC LIMIT 1').get(email);
    if (last && now - Number(last.created_at) < cfg.resendSec * 1000) {
      const wait = Math.ceil((cfg.resendSec * 1000 - (now - Number(last.created_at))) / 1000);
      return sendJSON(res, 429, { error: '请 ' + wait + ' 秒后再获取' });
    }
    const dayAgo = now - 86400000;
    const ip = clientIpOf(req);
    if (Number(db.prepare('SELECT COUNT(*) c FROM email_codes WHERE email=? AND created_at>?').get(email, dayAgo).c) >= cfg.dailyPerPhone) {
      return sendJSON(res, 429, { error: '该邮箱今日获取次数已达上限' });
    }
    if (ip && Number(db.prepare('SELECT COUNT(*) c FROM email_codes WHERE ip=? AND created_at>?').get(ip, dayAgo).c) >= cfg.dailyPerIp) {
      return sendJSON(res, 429, { error: '当前网络今日获取次数已达上限' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.prepare('INSERT INTO email_codes(email,code_hash,expires_at,ip,created_at) VALUES(?,?,?,?,?)')
      .run(email, emailHash(code), now + cfg.codeTtlSec * 1000, ip, now);

    const mc = mailConf();
    if (c.provider === 'mock' || c.emailMock) {
      console.log('[email][mock] ' + email + ' 验证码=' + code);
      return sendJSON(res, 200, { ok: true, ttl: cfg.codeTtlSec, mock: true });
    }
    const r = await smtpSendMail(mc, email, '【简单ERP】注册验证码',
      '您的验证码是 ' + code + '，5 分钟内有效。\n\n如果不是你本人操作，请忽略这封邮件。');
    if (!r.ok) {
      db.prepare('DELETE FROM email_codes WHERE email=? AND used=0').run(email);
      return sendJSON(res, 502, { error: '邮件发送失败：' + r.error });
    }
    return sendJSON(res, 200, { ok: true, ttl: cfg.codeTtlSec });
  }

  // ---------- 邮箱验证开关状态 ----------
  if (p === '/api/email/status' && method === 'GET') {
    const c = smsConf() || {};
    const cfg = Object.assign({}, SMS_DEFAULTS, c);
    return sendJSON(res, 200, { required: smtpReady(), ttl: cfg.codeTtlSec, resend: cfg.resendSec });
  }

  // ---------- 短信验证码：发送 ----------
  if (p === '/api/sms/send' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    // 🔴 必须先过图形验证码：短信是要花钱的，裸接口会被脚本刷爆
    if (!verifyCaptcha(b.captcha_id, b.captcha)) return sendJSON(res, 400, { error: '图形验证码错误或已过期' });
    const phone = normPhone(b.phone);
    if (!PHONE_RX.test(phone)) return sendJSON(res, 400, { error: '手机号格式不正确' });
    if (!smsReady()) return sendJSON(res, 503, { error: '短信服务未配置，请联系管理员' });
    const c = smsConf();
    const cfg = Object.assign({}, SMS_DEFAULTS, c);
    const now = Date.now();

    const last = db.prepare('SELECT created_at FROM sms_codes WHERE phone=? ORDER BY id DESC LIMIT 1').get(phone);
    if (last && now - Number(last.created_at) < cfg.resendSec * 1000) {
      const wait = Math.ceil((cfg.resendSec * 1000 - (now - Number(last.created_at))) / 1000);
      return sendJSON(res, 429, { error: '请 ' + wait + ' 秒后再获取' });
    }
    const dayAgo = now - 86400000;
    const ip = clientIpOf(req);
    if (Number(db.prepare('SELECT COUNT(*) c FROM sms_codes WHERE phone=? AND created_at>?').get(phone, dayAgo).c) >= cfg.dailyPerPhone) {
      return sendJSON(res, 429, { error: '该手机号今日获取次数已达上限' });
    }
    if (ip && Number(db.prepare('SELECT COUNT(*) c FROM sms_codes WHERE ip=? AND created_at>?').get(ip, dayAgo).c) >= cfg.dailyPerIp) {
      return sendJSON(res, 429, { error: '当前网络今日获取次数已达上限' });
    }

    // 🔴 号码认证通道：码由阿里云生成和保管，我们不存明文，
    //   但**仍写一条记录**用于我们自己的「同号 60 秒 / 日限」限流。
    if (c.provider === 'aliyun_pnvs') {
      db.prepare('INSERT INTO sms_codes(phone,code_hash,purpose,expires_at,ip,created_at) VALUES(?,?,?,?,?,?)')
        .run(phone, 'PNVS', 'register', now + cfg.codeTtlSec * 1000, ip, now);
      const rp = await pnvsSend(c.aliyun || {}, phone);
      if (!rp.ok) {
        db.prepare('DELETE FROM sms_codes WHERE phone=? AND code_hash=?').run(phone, 'PNVS');
        return sendJSON(res, 502, { error: '短信发送失败：' + rp.error });
      }
      return sendJSON(res, 200, { ok: true, ttl: cfg.codeTtlSec });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.prepare('INSERT INTO sms_codes(phone,code_hash,purpose,expires_at,ip,created_at) VALUES(?,?,?,?,?,?)')
      .run(phone, smsHash(code), 'register', now + cfg.codeTtlSec * 1000, ip, now);

    if (c.provider === 'mock') {
      console.log('[sms][mock] ' + phone + ' 验证码=' + code + '（仅日志，未真实发送）');
      return sendJSON(res, 200, { ok: true, ttl: cfg.codeTtlSec, mock: true });
    }
    const r = c.provider === 'aliyun'
      ? await aliyunSendSms(c.aliyun || {}, phone, code)
      : (c.provider === 'tencent'
        ? await tencentSendSms(c.tencent || {}, phone, code)
        : { ok: false, error: '不支持的短信服务商' });
    if (!r.ok) {
      // 发送失败要把已写入的码作废，否则下次要等 60 秒
      db.prepare('DELETE FROM sms_codes WHERE phone=? AND used=0').run(phone);
      return sendJSON(res, 502, { error: '短信发送失败：' + r.error });
    }
    return sendJSON(res, 200, { ok: true, ttl: cfg.codeTtlSec });
  }

  // ---------- 短信开关状态（前端据此决定要不要显示验证码输入框） ----------
  if (p === '/api/sms/status' && method === 'GET') {
    const c = smsConf();
    const cfg = Object.assign({}, SMS_DEFAULTS, c || {});
    return sendJSON(res, 200, { required: smsReady(), ttl: cfg.codeTtlSec, resend: cfg.resendSec });
  }

  if (p === '/api/register' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    // 🔴🔴 2026-11-08 注册账号**只能是手机号**（经理：非要能随便填都注册成功）。
    //   原来只校验「>=4 位」，随手打 4 个字母就能建号。
    //   ⚠️ 只约束**注册**：老账号（admin、kf01 之类非手机号）照常能登录，
    //      否则一改就把历史账户全锁死。
    const password = String(b.password || '');
    const rawUser = String(b.username || '').trim();
    if (!verifyCaptcha(b.captcha_id, b.captcha)) return sendJSON(res, 400, { error: '验证码错误或已过期' });

    // 🔴🔴 2026-11-09 验证方式改为**以邮箱为主**：
    //   · 邮箱注册 → 邮箱验证码通过即生效（approved=1），无需人工审核；
    //   · 手机号注册 → 没有可用的短信通道（个人资质）→ 一律 approved=0，等管理员确认。
    let username = '';
    let approved = 0;
    if (rawUser.indexOf('@') >= 0) {
      if (!EMAIL_RX.test(rawUser)) return sendJSON(res, 400, { error: '邮箱格式不正确' });
      username = rawUser.toLowerCase();
      if (!smtpReady()) return sendJSON(res, 400, { error: '邮箱验证未开启，请联系管理员' });
      const ev = verifyEmailCode(username, b.email_code);
      if (!ev.ok) return sendJSON(res, 400, { error: ev.error });
      approved = 1;                       // 邮箱已验证 = 真人，直接可用
    } else {
      let pn = rawUser.replace(/[^0-9]/g, '');
      if (pn.length === 13 && pn.startsWith('86')) pn = pn.slice(2);
      if (!PHONE_RX.test(pn)) return sendJSON(res, 400, { error: '账号必须是邮箱，或 11 位手机号' });
      username = pn;
      // 若将来配了短信通道，仍然要求验证手机
      if (smsReady()) {
        const _c = smsConf();
        if (_c.provider === 'aliyun_pnvs') {
          const rv = await pnvsCheck(_c.aliyun || {}, username, b.sms_code);
          if (!rv.ok) return sendJSON(res, 400, { error: rv.error });
        } else {
          const sv = verifySmsCode(username, b.sms_code);
          if (!sv.ok) return sendJSON(res, 400, { error: sv.error });
        }
      }
      approved = 0;                       // 手机号注册 → 管理员确认
    }
    if (password.length < 4) return sendJSON(res, 400, { error: '密码至少 4 位' });
    if (db.prepare('SELECT id FROM accounts WHERE username=?').get(username)) return sendJSON(res, 400, { error: '该账号已存在' });
    // 注册默认为老板；未指定套账则自动创建新套账，指定则加入该套账（角色可被该套账老板调整）
    let bookId = b.book_id ? Number(b.book_id) : 0;
    let role = 'boss';
    let viaInvite = false;
    // 支持邀请码注册：未选套账时凭邀请码反查套账（口令框填邀请码即可）
    const invInput = String(b.invite_code || b.join_password || '').trim().toUpperCase();
    if (!bookId && invInput) {
      const inv = db.prepare("SELECT book_id FROM settings WHERE key='invite_code' AND value=?").get(invInput);
      if (inv) { bookId = inv.book_id; viaInvite = true; }
    }
    db.exec('BEGIN');
    try {
      if (!bookId) {
        const binfo = db.prepare('INSERT INTO books(name,owner_account_id) VALUES(?,NULL)').run(String(b.book_name || (username + '的套账')));
        bookId = binfo.lastInsertRowid;
        db.prepare('INSERT INTO price_systems(book_id,name) VALUES(?,?)').run(bookId, '默认价');
      } else {
        const bk = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
        if (!bk) { db.exec('ROLLBACK'); return sendJSON(res, 400, { error: '套账不存在' }); }
        // 加入口令：库中只存 scrypt 哈希（salt:hash）；兼容历史明文，命中后顺手升级为哈希
        // 口令框同时接受老板分享的邀请码（settings.invite_code）
        const storedJoin = getSetting(bookId, 'join_password', '');
        const bookInv = getSetting(bookId, 'invite_code', '');
        const input = String(b.join_password || '');
        let ok = viaInvite;
        if (!ok && storedJoin) {
          if (storedJoin.indexOf(':') >= 0) {
            ok = verifyPassword(input, storedJoin);
          } else {
            ok = (input === storedJoin);
            if (ok) setSetting(bookId, 'join_password', hashPassword(input)); // 老明文 → 哈希自动升级
          }
        }
        if (!ok && bookInv && input.trim().toUpperCase() === bookInv) ok = true;
        // 🔴🔴 2026-11-07 安全收紧：以前这里写的是
        //     `if (!ok && (storedJoin || bookInv))` —— 两个口令**都为空**时该条件为假，
        //     于是一个「既没设加入口令、也没生成邀请码」的套账，任何人凭 book_id 就能直接加入。
        //     现在改为：**必须持有有效凭证**才能加入，无凭证一律拒绝。
        if (!ok) { db.exec('ROLLBACK'); return sendJSON(res, 400, { error: '加入口令或邀请码错误' }); }
        role = 'staff'; // 加入已有套账，默认员工，由老板调整
      }
      // 🔴 新注册一律 approved=0（待审核）：审核通过前不给会话
      const info = db.prepare('INSERT INTO accounts(username,password,display_name,role,book_id,active,approved) VALUES(?,?,?,?,?,1,?)')
        .run(username, hashPassword(password), String(b.display_name || '').trim() || username, role, bookId, approved);
      const aid = info.lastInsertRowid;
      db.prepare('INSERT OR IGNORE INTO account_books(account_id,book_id) VALUES(?,?)').run(aid, bookId);
      if (role === 'boss') db.prepare('UPDATE books SET owner_account_id=? WHERE id=? AND owner_account_id IS NULL').run(aid, bookId);
      db.exec('COMMIT');
      const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(aid);
      // 🔴 待审核：**不发 token、不建会话**。
      //   否则「注册即登录」等于审核形同虚设。
      //   注意此时账号和套账已经建好了 —— 管理员审核通过后直接能进，
      //   若审核不通过，管理员用「删除账户」清掉即可（会自动回收空套账）。
      if (Number(acc.approved) === 0) {
        return sendJSON(res, 200, {
          pending: true,
          username: acc.username,
          message: '注册成功，等待管理员审核。审核通过后即可用手机号登录。'
        });
      }
      const tok = newSession(acc);
      const book = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
      const _rIds = custStoreIdsOf(acc, bookId);
      const outR = { token: tok, account: pubAcc(acc), book: pubBook(book), role: acc.role, roleLabel: roleLabel(acc.role), perms: effectivePerms(acc), shopName: effShopName(book),
                    customerId: _rIds.indexOf(Number(acc.customer_id)) >= 0 ? Number(acc.customer_id) : (_rIds[0] || null), customerIds: _rIds };
      if (b.trust_device) {
        // 🔴 1.5.1：满 4 台时 token 为 null → 不下发免密令牌，但**登录照常成功**
        const t = newDeviceToken(acc, b.device);
        if (t.token) outR.device_token = t.token;
        else if (t.full) outR.trust_full = true;
      }
      return sendJSON(res, 200, outR);
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  if (p === '/api/login' && method === 'POST') {
    const rip = clientIp(req);
    if (ipBlocked(rip)) return sendJSON(res, 429, { error: '尝试过于频繁，请稍后再试' });
    const b = await getBody(req).catch(() => ({}));
    const username = String(b.username || '').trim();
    const fails = loginFails(username);
    if (fails >= 3 && !verifyCaptcha(b.captcha_id, b.captcha)) {
      return sendJSON(res, 400, { error: '验证码错误或已过期', need_captcha: true, fails });
    }
    const acc = db.prepare('SELECT * FROM accounts WHERE username=?').get(username);
    if (!acc || !verifyPassword(String(b.password || ''), acc.password)) {
      markIpFail(rip);
      const n = markLoginFail(username);
      return sendJSON(res, 401, { error: '账号或密码错误', need_captcha: n >= 3, fails: n });
    }
    // 封禁单独提示：让用户知道是违规被封，而不是密码错（否则会一直试密码、进不去申诉）
    if (!acc.active) {
      return sendJSON(res, 403, {
        error: '账号已被封禁：' + (acc.banned_reason || '违反使用规范'),
        banned_at: acc.banned_at || null,
        appeal: '如有异议请联系平台管理员'
      });
    }
    // 🔴 待审核账号：密码对也不能进，且要明确告知「在等审核」而不是「密码错」
    if (Number(acc.approved) === 0) {
      return sendJSON(res, 403, { error: '账号待管理员审核，通过后即可登录', pending: true });
    }
    clearIpFail(rip);
    clearLoginFail(username);
    const tok = newSession(acc);
    const book = db.prepare('SELECT * FROM books WHERE id=?').get(acc.book_id);
    // 🔴 这个分支没有 bookId 变量（那是注册分支的局部变量），必须用 acc.book_id
    const _cIds = custStoreIdsOf(acc, acc.book_id || 1);
    const out = { token: tok, account: pubAcc(acc), book: pubBook(book), role: acc.role, roleLabel: roleLabel(acc.role), perms: effectivePerms(acc), shopName: effShopName(book), isAdmin: !!acc.is_admin, violations: MOD ? MOD.myPending(acc.id) : [],
                  customerId: _cIds.indexOf(Number(acc.customer_id)) >= 0 ? Number(acc.customer_id) : (_cIds[0] || null), customerIds: _cIds };
    // 勾选「信任此设备」→ 签发 30 天设备令牌
    if (b.trust_device) {
      // 🔴 1.5.1：最多 4 台。满额时不下发令牌，但登录照常成功 ——
      //   前端据此提示"已达上限，请先解除一台"，别让经理以为登录失败。
      const t = newDeviceToken(acc, b.device);
      if (t.token) out.device_token = t.token;
      else if (t.full) out.trust_full = true;
    }
    return sendJSON(res, 200, out);
  }
  // 凭设备令牌免密登录
  if (p === '/api/trusted-login' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    const row = findTrusted(b.device_token);
    if (!row) return sendJSON(res, 401, { error: '设备信任已过期，请重新登录' });
    const acc = db.prepare('SELECT * FROM accounts WHERE id=? AND active=1').get(row.account_id);
    if (!acc) { db.prepare('DELETE FROM trusted_devices WHERE id=?').run(row.id); return sendJSON(res, 401, { error: '账户已停用' }); }
    // 🔴 待审核账号不能靠「信任设备」绕过审核
    if (Number(acc.approved) === 0) {
      return sendJSON(res, 403, { error: '账号待管理员审核，通过后即可登录', pending: true });
    }
    touchTrusted(row.id);
    const tok = newSession(acc);
    const book = db.prepare('SELECT * FROM books WHERE id=?').get(acc.book_id);
    return sendJSON(res, 200, { token: tok, account: pubAcc(acc), book: pubBook(book), role: acc.role, roleLabel: roleLabel(acc.role), perms: effectivePerms(acc), shopName: effShopName(book), device_token: b.device_token });
  }
  // 🔴🔴 2026-11-07 已**删除** `GET /api/books/public`。
  //   原实现无需登录就 `SELECT id,name FROM books`，把**所有客户的套账名称**公开列出 ——
  //   任何人打开注册页就能看到全部客户名录（经理明确要求抹除）。
  //   现在加入套账只认「邀请码」：邀请码由该套账老板在设置里生成，
  //   服务端用它反查 book_id，客户端**永远拿不到套账列表**。

  // ---------- 公开：版本检查（无需登录） ----------
  if (p === '/api/version' && method === 'GET') {
    return sendJSON(res, 200, { ts: APP_BUILD_TS, version: APP_VERSION, serverTime: Date.now() });
  }

  // ---------- 鉴权 ----------
  const ctx = ctxOf(req);
  if (p.startsWith('/api/') && !ctx) return sendJSON(res, 401, { error: '未登录或会话已失效' });
  const bookId = ctx.bookId;
  const role = ctx.role;
  // 🔴 账户级权限：不再按共享角色判定，按**当前账户**生效权限判定
  const need = (perm) => { if (!canCtx(ctx, perm)) { sendJSON(res, 403, { error: '当前账户（' + roleLabel(role) + '）无此权限：' + perm }); return false; } return true; };
  let m;   // 路由正则匹配变量（全段共用，勿再重复 let）

  // ---------- 身份 / 套账 ----------
  if (p === '/api/me' && method === 'GET') {
    return sendJSON(res, 200, {
      account: pubAcc(ctx.account), book: pubBook(ctx.book), role, roleLabel: roleLabel(role),
      perms: effectivePerms(ctx.account),
      permsCustom: !!accountPerms(ctx.account),
      shopName: effShopName(ctx.book),
      books: myBooks(ctx.account),
      customerId: ctx.customerId || null,
      // 2026-10-19 多门店：前端门店切换器的数据源（配合 customer_id= 传参取那家店的价格）
      customerIds: (ctx.customerIds || []).slice(),
      isAdmin: !!ctx.account.is_admin,
      // 未处理反馈数：管理员看全部，普通用户看自己被回复后仍标记 open 的条数
      feedbackUnread: ctx.account.is_admin
        ? (db.prepare("SELECT COUNT(*) c FROM feedbacks WHERE status='open'").get().c)
        : (db.prepare("SELECT COUNT(*) c FROM feedbacks WHERE account_id=? AND status='open'").get(ctx.account.id).c),
      // 违规提醒：登录即拉一次，前端弹横幅 + 倒计时
      violations: MOD ? MOD.myPending(ctx.account.id) : []
    });
  }
  if (p === '/api/books/my' && method === 'GET') return sendJSON(res, 200, myBooks(ctx.account));

  // ---------- 信任设备管理 ----------
  if (p === '/api/trusted-devices' && method === 'GET') {
    const rows = db.prepare("SELECT id, device, created_at, last_used_at, expires_at, book_id FROM trusted_devices WHERE account_id=? ORDER BY id DESC").all(ctx.account.id);
    const now = db.prepare("SELECT datetime('now','localtime') AS n").get().n;
    // 🔴 1.5.1：顺带返回 max 与剩余名额，前端才能显示「3/4 台」并置灰勾选框
    const live = rows.filter(r => r.expires_at > now).length;
    return sendJSON(res, 200, {
      devices: rows.map(r => Object.assign({}, r, { expired: r.expires_at <= now })),
      max: TRUST_MAX,
      used: live,
      left: Math.max(0, TRUST_MAX - live)
    });
  }
  m = p.match(/^\/api\/trusted-devices\/(\d+)$/);
  if (m && method === 'DELETE') {
    const d = db.prepare('DELETE FROM trusted_devices WHERE id=? AND account_id=?').run(m[1], ctx.account.id);
    if (!d.changes) return sendJSON(res, 404, { error: '记录不存在' });
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/trusted-devices' && method === 'DELETE') {
    // 解除全部信任设备；带 keep_token 时保留当前这台（当前设备不自踢）
    const keep = String(u.searchParams.get('keep_token') || '');
    let n;
    if (keep) n = db.prepare('DELETE FROM trusted_devices WHERE account_id=? AND token_hash<>?').run(ctx.account.id, hashDeviceToken(keep)).changes;
    else n = db.prepare('DELETE FROM trusted_devices WHERE account_id=?').run(ctx.account.id).changes;
    return sendJSON(res, 200, { ok: true, removed: n });
  }
  if (p === '/api/books/switch' && method === 'POST') {
    const b = await getBody(req);
    const target = db.prepare('SELECT * FROM books WHERE id=?').get(Number(b.book_id));
    if (!target) return sendJSON(res, 404, { error: '套账不存在' });
    const allowed = myBooks(ctx.account).some(x => x.id === target.id);
    if (!allowed) return sendJSON(res, 403, { error: '无权访问该套账' });
    SESSIONS.get(ctx.token).book_id = target.id;
    return sendJSON(res, 200, { ok: true, book: pubBook(target), shopName: effShopName(target) });
  }
  if (p === '/api/books' && method === 'POST') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以新建套账' });
    const b = await getBody(req);
    const name = String(b.name || '').trim();
    if (!name) return sendJSON(res, 400, { error: '套账名称必填' });
    db.exec('BEGIN');
    try {
      const info = db.prepare('INSERT INTO books(name,owner_account_id) VALUES(?,?)').run(name, ctx.account.id);
      const bid = info.lastInsertRowid;
      db.prepare('INSERT INTO price_systems(book_id,name) VALUES(?,?)').run(bid, '默认价');
      db.prepare('INSERT OR IGNORE INTO account_books(account_id,book_id) VALUES(?,?)').run(ctx.account.id, bid);
      if (b.join_password) setSetting(bid, 'join_password', hashPassword(String(b.join_password).trim()));
      db.exec('COMMIT');
      return sendJSON(res, 200, { id: bid, name });
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  if (p === '/api/books/join-password' && method === 'PUT') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以设置加入口令' });
    const b = await getBody(req);
    const jp = String(b.join_password || '').trim();
    setSetting(bookId, 'join_password', jp ? hashPassword(jp) : ''); // 留空=清除口令；否则存 scrypt 哈希
    return sendJSON(res, 200, { ok: true, join_password_set: !!jp });
  }

  // 当前套账：邀请码（分享给员工注册用）
  if (p === '/api/books/invite' && method === 'GET') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以查看邀请码' });
    let code = getSetting(bookId, 'invite_code', '');
    if (!code) { code = genInviteCode(); setSetting(bookId, 'invite_code', code); }
    return sendJSON(res, 200, { book_id: bookId, book_name: ctx.book.name, invite_code: code, has_password: !!getSetting(bookId, 'join_password', '') });
  }
  if (p === '/api/books/invite/reset' && method === 'POST') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以重置邀请码' });
    const code = genInviteCode();
    setSetting(bookId, 'invite_code', code);
    return sendJSON(res, 200, { ok: true, invite_code: code });
  }

  // 当前套账：删除（仅套账创建者；需输入套账名确认；级联清空该套账全部数据）
  if (p === '/api/books/delete' && method === 'POST') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以删除套账' });
    const b = await getBody(req).catch(() => ({}));
    const bk = db.prepare('SELECT * FROM books WHERE id=?').get(bookId);
    if (!bk) return sendJSON(res, 404, { error: '套账不存在' });
    if (bk.owner_account_id !== ctx.account.id) return sendJSON(res, 403, { error: '只有套账创建者（老板）可以删除' });
    if (String(b.confirm_name || '').trim() !== bk.name) return sendJSON(res, 400, { error: '确认名称与套账名不一致' });
    db.exec('BEGIN');
    try {
      // 1) 清空所有含 book_id 列的表中该套账数据（含 orders/customers/products/... 及 settings）
      const tabs = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      for (const t of tabs) {
        const cols = db.prepare('PRAGMA table_info(' + t.name + ')').all();
        if (cols.some(c => c.name === 'book_id')) db.prepare('DELETE FROM ' + t.name + ' WHERE book_id=?').run(bookId);
      }
      // 2) 账号处理：只属于该套账的账号删除（并踢下线）；跨套账账号仅摘除本套账关联
      const accs = db.prepare('SELECT id FROM accounts WHERE book_id=?').all(bookId);
      for (const a of accs) {
        const others = db.prepare('SELECT COUNT(*) AS n FROM account_books WHERE account_id=? AND book_id<>?').get(a.id, bookId);
        if (others.n > 0) {
          db.prepare('DELETE FROM account_books WHERE account_id=? AND book_id=?').run(a.id, bookId);
        } else {
          db.prepare('DELETE FROM account_books WHERE account_id=?').run(a.id);
          db.prepare('DELETE FROM trusted_devices WHERE account_id=?').run(a.id);
          db.prepare('DELETE FROM accounts WHERE id=?').run(a.id);
          for (const [tk, s] of SESSIONS) { if (s.account_id === a.id) SESSIONS.delete(tk); }
        }
      }
      // 3) 删除套账本身
      db.prepare('DELETE FROM books WHERE id=?').run(bookId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
    // 4) 老板若还有其他套账 → 会话自动切换过去；否则登出
    // 🔴🔴 必须**逐个校验套账还在不在**，不能只看myBooks 返回的条数。
    //    myBooks() 的回落分支会返回 { id: acc.book_id } —— 而acc.book_id 指向的套账
    //    可能正是刚被删掉的那一个。于是 rest.length===1 但 nb===undefined，
    //    effShopName(undefined) 直接抛 'Cannot read properties of undefined' → 整个删除返 500，
    //    **数据其实已经 COMMIT 删掉了**，前端却收到失败 → 白屏 + 用户以为没删成功。
    //    （只删最后一个套账的老板 100% 触发。）
    const rest = myBooks(ctx.account).filter(r => db.prepare('SELECT id FROM books WHERE id=?').get(r.id));
    if (rest.length) {
      SESSIONS.get(ctx.token).book_id = rest[0].id;
      const nb = db.prepare('SELECT * FROM books WHERE id=?').get(rest[0].id);
      return sendJSON(res, 200, { ok: true, switched: true, book: pubBook(nb), shopName: nb ? effShopName(nb) : '' });
    }
    SESSIONS.delete(ctx.token);
    return sendJSON(res, 200, { ok: true, logged_out: true });
  }

  // ---------- 账户与角色管理（仅老板） ----------
  // 🔴 权限清单：编辑面板的唯一数据源，避免前端硬编码 key 与服务端 need() 漂移
  if (p === '/api/perm-catalog' && method === 'GET') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以配置权限' });
    const defaults = {};
    for (const r of Object.keys(ROLES)) defaults[r] = permsOf(r);
    return sendJSON(res, 200, { catalog: PERM_CATALOG, presets: PERM_PRESETS, roleDefaults: defaults });
  }
  if (p === '/api/accounts' && method === 'GET') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以管理账户' });
    const rows = db.prepare('SELECT * FROM accounts WHERE book_id=? ORDER BY id').all(bookId);
    // 附带 effectivePerms / permsCustom，供编辑面板显示「跟随角色 / 自定义」
    return sendJSON(res, 200, rows.map(a => Object.assign(pubAcc(a), {
      perms: effectivePerms(a), permsCustom: !!accountPerms(a), roleDefaults: permsOf(a.role)
    })));
  }
  if (p === '/api/accounts' && method === 'POST') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以新增账户' });
    const b = await getBody(req);
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    const r = ['boss', 'manager', 'staff'].includes(b.role) ? b.role : 'staff';
    if (!username || username.length < 4) return sendJSON(res, 400, { error: '账号至少 4 位' });
    if (password.length < 4) return sendJSON(res, 400, { error: '密码至少 4 位' });
    if (db.prepare('SELECT id FROM accounts WHERE username=?').get(username)) return sendJSON(res, 400, { error: '该账号已存在' });
    const info = db.prepare('INSERT INTO accounts(username,password,display_name,role,book_id,active) VALUES(?,?,?,?,?,1)')
      .run(username, hashPassword(password), String(b.display_name || '').trim() || username, r, bookId);
    db.prepare('INSERT OR IGNORE INTO account_books(account_id,book_id) VALUES(?,?)').run(info.lastInsertRowid, bookId);
    return sendJSON(res, 200, { id: info.lastInsertRowid });
  }
  m = p.match(/^\/api\/accounts\/(\d+)$/);
  if (m && method === 'PUT') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以修改账户' });
    const b = await getBody(req);
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    const r = ['boss', 'manager', 'staff'].includes(b.role) ? b.role : acc.role;
    if (b.password) db.prepare('UPDATE accounts SET password=? WHERE id=?').run(hashPassword(String(b.password)), m[1]);
    db.prepare('UPDATE accounts SET display_name=?, role=?, active=? WHERE id=?')
      .run(b.display_name != null ? String(b.display_name) : acc.display_name, r, b.active != null ? (b.active ? 1 : 0) : acc.active, m[1]);
    // 🔴 账户级权限：perms=null → 清掉自定义、回落角色默认；数组 → 白名单过滤后存 JSON
    //    禁止改自己：把当前登录老板的 perms 清空/改成空数组 = 把自己锁在系统外面。
    if (b.perms !== undefined) {
      if (Number(m[1]) === Number(ctx.account.id))
        return sendJSON(res, 400, { error: '不能修改自己账户的权限（会把自己锁在外面）' });
      if (b.perms === null || b.perms === 'role')
        db.prepare('UPDATE accounts SET perms=NULL WHERE id=?').run(m[1]);
      else {
        const arr = Array.isArray(b.perms) ? b.perms.filter(x => ALL_PERMS.has(x)) : [];
        db.prepare('UPDATE accounts SET perms=? WHERE id=?').run(JSON.stringify(arr), m[1]);
      }
    }
    db.prepare('UPDATE books SET owner_account_id=? WHERE id=? AND owner_account_id IS NULL').run(m[1], acc.book_id);
    return sendJSON(res, 200, { ok: true, perms: effectivePerms(db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1])) });
  }
  if (m && method === 'DELETE') {
    if (role !== 'boss') return sendJSON(res, 403, { error: '只有老板可以删除账户' });
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    if (acc.id === ctx.account.id) return sendJSON(res, 400, { error: '不能删除自己' });
    db.prepare('DELETE FROM account_books WHERE account_id=?').run(m[1]);
    db.prepare('DELETE FROM accounts WHERE id=?').run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 客户下单账号 ----------
  // 老板/经理给门店开通登录账号：手机号作登录名 + 初始密码，绑定 customers.id。
  // 2026-10-19 起支持「一个下单员负责多家门店」，绑定关系存 account_stores；
  //   accounts.customer_id 只保留**默认门店**（首个），供旧字段/旧客户端回落。
  //   「一个门店只允许一个账号」的限制已放开：同店可以有多个下单员（店长 + 下单员）。
  function accStoreIds(accId) {
    try {
      return db.prepare('SELECT customer_id FROM account_stores WHERE account_id=? AND book_id=? ORDER BY customer_id')
        .all(accId, bookId).map(r => Number(r.customer_id)).filter(n => isFinite(n) && n > 0);
    } catch (e) { return []; }
  }
  function custAccRow(r) {
    // 🔴🔴 以 account_stores 为准，但**默认门店必须并进授权集合**，与 custStoreIdsOf() 同口径。
    //    不并的后果：账号默认门店 A、account_stores 里只有 B → 后台管理页只显示 [B]，
    //    但这人实际能下 A 和 B 的单（ctx.customerIds 是并过的）。
    //    「后台看到的」和「实际能干的」不一致，客服据此改权限一定会改错。
    let ids = accStoreIds(r.id);
    const def = Number(r.customer_id);
    if (isFinite(def) && def > 0 && ids.indexOf(def) < 0) { ids.push(def); ids.sort((a, b) => a - b); }
    const names = ids.length
      ? db.prepare('SELECT id,name FROM customers WHERE book_id=? AND id IN (' + ids.map(() => '?').join(',') + ')').all(bookId, ...ids)
      : [];
    const nm = {}; names.forEach(n => { nm[n.id] = n.name; });
    const defId = ids.indexOf(Number(r.customer_id)) >= 0 ? Number(r.customer_id) : (ids[0] || null);
    return { id: r.id, username: r.username, display_name: r.display_name, role: r.role,
             roleLabel: roleLabel(r.role), active: !!r.active,
             customer_id: defId,                            // 默认门店（兼容旧字段）
             customer_ids: ids,                             // 🔴 授权的全部门店
             customer_names: ids.map(i => nm[i] || ('门店#' + i)),
             customer_name: defId ? (nm[defId] || '') : '',  // 兼容旧字段：默认门店名
             created_at: r.created_at };
  }
  // 校验一批门店 id 全部属于本套账，返回去重后的合法列表（任一非法即整体拒绝）
  function parseStoreIds(want, minOne) {
    const arr = Array.isArray(want) ? want : (want === undefined || want === null || want === '' ? [] : [want]);
    const ids = [];
    for (const x of arr) {
      const n = Number(x);
      if (!isFinite(n) || n <= 0) continue;
      if (ids.indexOf(n) < 0) ids.push(n);
    }
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const ok = db.prepare('SELECT id FROM customers WHERE book_id=? AND id IN (' + ph + ')').all(bookId, ...ids);
      if (ok.length !== ids.length) return null;// 有不存在的门店 → 整体拒绝，别静默丢一家
    } else if (minOne) {
      return null;
    }
    return ids;
  }
  function writeAccStores(accId, ids, defId) {
    db.prepare('DELETE FROM account_stores WHERE account_id=?').run(accId);
    const ins = db.prepare('INSERT OR IGNORE INTO account_stores(account_id, book_id, customer_id) VALUES(?,?,?)');
    for (const i of ids) ins.run(accId, bookId, i);
    db.prepare('UPDATE accounts SET customer_id=? WHERE id=?').run(defId || null, accId);
  }
  if (p === '/api/customer-accounts' && method === 'GET') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以管理客户账号' });
    const rows = db.prepare("SELECT * FROM accounts WHERE book_id=? AND role='customer' ORDER BY id DESC").all(bookId);
    return sendJSON(res, 200, rows.map(custAccRow));
  }
  if (p === '/api/customer-accounts' && method === 'POST') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以开通客户账号' });
    const b = await getBody(req);
    const phone = String(b.phone || '').trim();
    const pwd = String(b.password || '');
    if (!/^1[3-9]\d{9}$/.test(phone)) return sendJSON(res, 400, { error: '请填写正确的 11 位手机号' });
    if (pwd.length < 4) return sendJSON(res, 400, { error: '密码至少 4 位' });
    // 多门店：优先读customer_ids[]，兼容只传 customer_id 的旧客户端
    const ids = parseStoreIds(b.customer_ids !== undefined ? b.customer_ids : b.customer_id, true);
    if (!ids || !ids.length) return sendJSON(res, 400, { error: '请选择要开通的门店' });
    if (db.prepare('SELECT id FROM accounts WHERE username=?').get(phone)) return sendJSON(res, 400, { error: '该手机号已被注册' });
    const firstCust = db.prepare('SELECT * FROM customers WHERE id=? AND book_id=?').get(ids[0], bookId);
    const info = db.prepare("INSERT INTO accounts(username,password,display_name,role,book_id,customer_id,active) VALUES(?,?,?,?,?,?,1)")
      .run(phone, hashPassword(pwd), String(b.display_name || '').trim() || firstCust.name, 'customer', bookId, ids[0]);
    const aid = info.lastInsertRowid;
    db.prepare('INSERT OR IGNORE INTO account_books(account_id,book_id) VALUES(?,?)').run(aid, bookId);
    writeAccStores(aid, ids, ids[0]);
    return sendJSON(res, 200, { id: aid, phone, customer_ids: ids });
  }
  // 🔴 2026-10-19 新增：改门店绑定（增/减门店）。前端「编辑客户账号」用这个。
  m = p.match(/^\/api\/customer-accounts\/(\d+)\/stores$/);
  if (m && method === 'PUT') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以修改客户账号门店' });
    const acc = db.prepare("SELECT * FROM accounts WHERE id=? AND book_id=? AND role='customer'").get(m[1], bookId);
    if (!acc) return sendJSON(res, 404, { error: '客户账号不存在' });
    const b = await getBody(req);
    const ids = parseStoreIds(b.customer_ids, true);
    if (!ids || !ids.length) return sendJSON(res, 400, { error: '至少要保留一家门店' });
    const defId = Number(b.customer_id) && ids.indexOf(Number(b.customer_id)) >= 0 ? Number(b.customer_id) : ids[0];
    writeAccStores(Number(m[1]), ids, defId);
    return sendJSON(res, 200, { ok: true, customer_ids: ids, customer_id: defId });
  }
  m = p.match(/^\/api\/customer-accounts\/(\d+)\/password$/);
  if (m && method === 'PUT') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以重置客户密码' });
    const acc = db.prepare("SELECT * FROM accounts WHERE id=? AND book_id=? AND role='customer'").get(m[1], bookId);
    if (!acc) return sendJSON(res, 404, { error: '客户账号不存在' });
    const b = await getBody(req);
    const pwd = String(b.password || '');
    if (pwd.length < 4) return sendJSON(res, 400, { error: '密码至少 4 位' });
    db.prepare('UPDATE accounts SET password=? WHERE id=?').run(hashPassword(pwd), m[1]);
    return sendJSON(res, 200, { ok: true });
  }
  m = p.match(/^\/api\/customer-accounts\/(\d+)\/active$/);
  if (m && method === 'PUT') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以停用客户账号' });
    const acc = db.prepare("SELECT * FROM accounts WHERE id=? AND book_id=? AND role='customer'").get(m[1], bookId);
    if (!acc) return sendJSON(res, 404, { error: '客户账号不存在' });
    const b = await getBody(req);
    db.prepare('UPDATE accounts SET active=? WHERE id=?').run(b.active ? 1 : 0, m[1]);
    return sendJSON(res, 200, { ok: true });
  }
  m = p.match(/^\/api\/customer-accounts\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (role !== 'boss' && role !== 'manager') return sendJSON(res, 403, { error: '只有老板/经理可以删除客户账号' });
    const acc = db.prepare("SELECT * FROM accounts WHERE id=? AND book_id=? AND role='customer'").get(m[1], bookId);
    if (!acc) return sendJSON(res, 404, { error: '客户账号不存在' });
    // 🔴 连带清门店绑定，否则 account_stores 会留孤儿行，
    //    同一手机号重新开通时会被旧绑定悄悄授权到不该看的门店。
    db.prepare('DELETE FROM account_stores WHERE account_id=?').run(m[1]);
    db.prepare('DELETE FROM account_books WHERE account_id=?').run(m[1]);
    db.prepare('DELETE FROM accounts WHERE id=?').run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 平台管理（仅 is_admin，与套账角色完全解耦）----------
  // 管理员可跨套账查看全平台账户、违规记录，并封禁/解封。
  // 与「套账老板」的区别：老板只能管自己套账，管理员是平台级。
  const needAdmin = () => {
    if (!ctx.account.is_admin) { sendJSON(res, 403, { error: '仅平台管理员可操作' }); return false; }
    return true;
  };
  if (p === '/api/admin/overview' && method === 'GET') {
    if (!needAdmin()) return;
    return sendJSON(res, 200, MOD.adminOverview());
  }
  if (p === '/api/admin/violations' && method === 'GET') {
    if (!needAdmin()) return;
    const st = u.searchParams.get('status') || '';
    const rows = st
      ? db.prepare('SELECT v.*, a.username, a.display_name FROM violations v LEFT JOIN accounts a ON a.id=v.account_id WHERE v.status=? ORDER BY v.id DESC LIMIT 300').all(st)
      : db.prepare('SELECT v.*, a.username, a.display_name FROM violations v LEFT JOIN accounts a ON a.id=v.account_id ORDER BY (v.status=\'pending\') DESC, v.id DESC LIMIT 300').all();
    return sendJSON(res, 200, rows);
  }
  // 人工封禁
  m = p.match(/^\/api\/admin\/accounts\/(\d+)\/ban$/);
  if (m && method === 'POST') {
    if (!needAdmin()) return;
    const b = await getBody(req).catch(() => ({}));
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    if (acc.id === ctx.account.id) return sendJSON(res, 400, { error: '不能封禁自己' });
    if (acc.is_admin) return sendJSON(res, 403, { error: '管理员账号不可被封禁' });
    const ok = MOD.banAccount(Number(m[1]), String(b.reason || '管理员手动封禁'), b.detail || '', ctx.account.id);
    return sendJSON(res, ok ? 200 : 400, ok ? { ok: true } : { error: '封禁失败' });
  }
  // 解封
  m = p.match(/^\/api\/admin\/accounts\/(\d+)\/unban$/);
  if (m && method === 'POST') {
    if (!needAdmin()) return;
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    const ok = MOD.unbanAccount(Number(m[1]), ctx.account.id);
    return sendJSON(res, 200, { ok });
  }
  // 🔴 审核通过 / 驳回
  m = p.match(/^\/api\/admin\/accounts\/(\d+)\/approve$/);
  if (m && method === 'POST') {
    if (!needAdmin()) return;
    const b = await getBody(req).catch(() => ({}));
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    const pass = b.pass !== false;   // 默认通过
    // 驳回不删号：留着等管理员彻底删除，避免误判后无法恢复
    db.prepare('UPDATE accounts SET approved=? WHERE id=?').run(pass ? 1 : 0, m[1]);
    try { MOD.logMod(Number(m[1]), pass ? 'approve' : 'reject', pass ? '管理员审核通过' : '管理员驳回注册', acc.username, ctx.account.id); } catch (e) {}
    return sendJSON(res, 200, { ok: true, approved: pass });
  }

  // 🔴🔴 2026-11-08 管理员删除账户
  //   比封禁更彻底：账号行本身消失，且该账号所有在线会话立即失效。
  //   三个必须处理的连带问题：
  //     ① 它可能是某个套账的老板 → 要把老板「交接」给同套账的下一个老板/员工，
  //        否则套账变成无主（老板权限靠 books.owner_account_id 判定）；
  //     ② 套账若已空无一人且没有任何业务数据 → 一并删掉，避免留下永远进不去的僵尸套账；
  //     ③ 信任设备表要清，否则那台设备还能凭 device_token 复活会话。
  m = p.match(/^\/api\/admin\/accounts\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (!needAdmin()) return;
    const id = Number(m[1]);
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    if (acc.id === ctx.account.id) return sendJSON(res, 400, { error: '不能删除自己的账号' });
    if (acc.is_admin) return sendJSON(res, 403, { error: '管理员账号不可被删除' });

    // 先记治理日志（外键是 OFF，删完再记会变成悬空引用，看不出删的是谁）
    try { MOD.logMod(id, 'delete', '管理员删除账户', acc.username, ctx.account.id); } catch (e) {}

    db.exec('BEGIN');
    try {
      // ① 老板交接
      const bk = db.prepare('SELECT * FROM books WHERE owner_account_id=?').get(id);
      let orphanBook = null;
      if (bk) {
        const others = db.prepare('SELECT id, role FROM accounts WHERE book_id=? AND id<>? AND active=1 ORDER BY id').all(bk.id, id);
        const heir = others.find(o => o.role === 'boss') || others[0] || null;
        db.prepare('UPDATE books SET owner_account_id=? WHERE id=?').run(heir ? heir.id : null, bk.id);
        if (!heir) orphanBook = bk;
      }
      // ② 关联清理
      db.prepare('DELETE FROM trusted_devices WHERE account_id=?').run(id);
      db.prepare('DELETE FROM account_books WHERE account_id=?').run(id);
      db.prepare('DELETE FROM accounts WHERE id=?').run(id);

      // ③ 空套账且无业务数据 → 一并删除
      let bookDeleted = false, bookKept = '';
      if (orphanBook) {
        const remain = Number(db.prepare('SELECT COUNT(*) c FROM accounts WHERE book_id=?').get(orphanBook.id).c);
        if (remain === 0) {
          const pr = Number(db.prepare('SELECT COUNT(*) c FROM products WHERE book_id=?').get(orphanBook.id).c);
          const od = Number(db.prepare('SELECT COUNT(*) c FROM orders WHERE book_id=?').get(orphanBook.id).c);
          const cu = Number(db.prepare('SELECT COUNT(*) c FROM customers WHERE book_id=?').get(orphanBook.id).c);
          if (pr === 0 && od === 0 && cu === 0) {
            db.prepare('DELETE FROM settings WHERE book_id=?').run(orphanBook.id);
            db.prepare('DELETE FROM price_systems WHERE book_id=?').run(orphanBook.id);
            db.prepare('DELETE FROM books WHERE id=?').run(orphanBook.id);
            bookDeleted = true;
          } else {
            bookKept = orphanBook.name;   // 有数据但没人了 → 保留，仅供管理员查阅
          }
        }
      }
      db.exec('COMMIT');

      // ④ 立刻踢掉该账号所有在线会话
      for (const [tk, sv] of SESSIONS) { if (sv.account_id === id) SESSIONS.delete(tk); }

      return sendJSON(res, 200, {
        ok: true,
        username: acc.username,
        book_deleted: bookDeleted,
        book_kept: bookKept
      });
    } catch (e) {
      db.exec('ROLLBACK');
      return sendJSON(res, 500, { error: '删除失败：' + e.message });
    }
  }

  // 白名单切换：豁免内容检测 + 豁免自动封禁
  m = p.match(/^\/api\/admin\/accounts\/(\d+)\/whitelist$/);
  if (m && method === 'POST') {
    if (!needAdmin()) return;
    const b = await getBody(req).catch(() => ({}));
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(m[1]);
    if (!acc) return sendJSON(res, 404, { error: '账户不存在' });
    if (acc.is_admin) return sendJSON(res, 400, { error: '管理员账号天然豁免，无需加白' });
    const ok = MOD.setWhitelist(Number(m[1]), !!b.on, ctx.account.id);
    return sendJSON(res, ok ? 200 : 400, ok ? { ok: true } : { error: '操作失败' });
  }
  // 违规记录标记为已整改（管理员代为处理）
  m = p.match(/^\/api\/admin\/violations\/(\d+)\/resolve$/);
  if (m && method === 'POST') {
    if (!needAdmin()) return;
    const b = await getBody(req).catch(() => ({}));
    const r = db.prepare("UPDATE violations SET status='resolved', resolved_at=datetime('now','localtime'), admin_note=? WHERE id=? AND status='pending'")
      .run(String(b.note || '管理员标记已整改'), m[1]);
    if (!r.changes) return sendJSON(res, 400, { error: '记录不存在或已处理' });
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 客户 ----------
  if (p === '/api/customers' && method === 'GET') {
    // 🔴 原来这个接口**完全没有鉴权**，任何登录账号都能拉到全部门店的
    //    名称/联系人/电话/地址/备注 —— 加上客户角色后等于直接泄底。补上。
    if (!need('customer.view')) return;
    if (isCustomer(ctx)) {
      // 2026-10-19：返回他负责的**全部**门店（原来只返回默认那一家，多门店时开单页选不了店）
      const ids = ctx.customerIds || [];
      if (!ids.length) return sendJSON(res, 200, []);
      const ph = ids.map(() => '?').join(',');
      const mine = db.prepare('SELECT * FROM customers WHERE book_id=? AND id IN (' + ph + ') ORDER BY id').all(bookId, ...ids);
      return sendJSON(res, 200, mine.map(pubCustomerFor));
    }
    const q = u.searchParams.get('q') || '';
    const fw = fuzzyWhere(q, ['name', 'phone', 'contact', 'address', 'remark']);
    let rows;
    if (fw) rows = db.prepare('SELECT * FROM customers WHERE book_id=? AND ' + fw.sql + ' ORDER BY id DESC').all(bookId, ...fw.args);
    else rows = db.prepare('SELECT * FROM customers WHERE book_id=? ORDER BY id DESC').all(bookId);
    return sendJSON(res, 200, rows);
  }
  if (p === '/api/customers' && method === 'POST') {
    if (!need('customer.edit')) return;
    const b = await getBody(req);
    if (!b.name) return sendJSON(res, 400, { error: '名称必填' });
    const info = db.prepare('INSERT INTO customers(book_id,name,type,contact,phone,address,remark) VALUES(?,?,?,?,?,?,?)').run(bookId, b.name, b.type || 'store', b.contact || '', b.phone || '', b.address || '', b.remark || '');
    const cid = info.lastInsertRowid;
    const v = MOD ? MOD.scanAndRecord(bookId, ctx.account.id, 'customer', cid, String(b.name), 'name', b.name) : null;
    return sendJSON(res, 200, v ? { id: cid, violation: v } : { id: cid });
  }
  m = p.match(/^\/api\/customers\/(\d+)$/);
  if (m && method === 'PUT') {
    if (!need('customer.edit')) return;
    const b = await getBody(req);
    const cur = db.prepare('SELECT * FROM customers WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!cur) return sendJSON(res, 404, { error: '客户不存在' });
    db.prepare('UPDATE customers SET name=?,type=?,contact=?,phone=?,address=?,remark=? WHERE id=?').run(
      String(b.name == null ? cur.name : b.name), String(b.type == null ? cur.type : b.type),
      String(b.contact == null ? '' : b.contact), String(b.phone == null ? '' : b.phone),
      String(b.address == null ? '' : b.address), String(b.remark == null ? '' : b.remark), m[1]);
    const v = MOD ? MOD.scanAndRecord(bookId, ctx.account.id, 'customer', Number(m[1]), String(b.name || ''), 'name', b.name) : null;
    return sendJSON(res, 200, v ? { ok: true, violation: v } : { ok: true });
  }
  if (m && method === 'DELETE') {
    if (!need('customer.edit')) return;
    if (!db.prepare('SELECT id FROM customers WHERE id=? AND book_id=?').get(m[1], bookId)) return sendJSON(res, 404, { error: '客户不存在' });
    db.prepare('DELETE FROM customers WHERE id=?').run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 商品 ----------
  if (p === '/api/products' && method === 'GET') {
    // 🔴 原来没有鉴权，且 SELECT p.* 会把 cost（成本价）一起返回。
    if (!need('product.view')) return;
    const q = u.searchParams.get('q') || '';
    const sql = "SELECT p.*, COALESCE(i.qty,0) as qty, COALESCE(i.low_threshold,0) as low_threshold FROM products p LEFT JOIN inventory i ON i.product_id=p.id WHERE p.book_id=? ";
    const fw = fuzzyWhere(q, ['p.name', 'p.barcode', 'p.spec', 'p.unit']);
    let rows;
    if (fw) rows = db.prepare(sql + "AND " + fw.sql + " ORDER BY p.id DESC").all(bookId, ...fw.args);
    else rows = db.prepare(sql + "ORDER BY p.id DESC").all(bookId);
    // 客户：换成「当前选中门店的历史送货价」并剥掉成本价/库存/预警阈值
    if (isCustomer(ctx)) {
      const pmap = customerPriceMap(bookId, custTarget(ctx, u.searchParams.get('customer_id')));
      rows = rows.map(r => pubProductFor(r, pmap));
    }
    return sendJSON(res, 200, rows);
  }
  if (p === '/api/products' && method === 'POST') {
    if (!need('product.edit')) return;
    const b = await getBody(req);
    if (!b.name) return sendJSON(res, 400, { error: '商品名必填' });
    // 🔴 2026-11-07 支持直接带图片（新增商品时先「获取同类照片」再保存的场景）
    const imgNew = safeProductImage(b.image);
    const info = db.prepare('INSERT INTO products(book_id,name,barcode,spec,unit,price,cost,pack_size,image) VALUES(?,?,?,?,?,?,?,?,?)').run(bookId, b.name, b.barcode || '', b.spec || '', b.unit || '个', Number(b.price) || 0, Number(b.cost) || 0, Math.max(0, Math.round(Number(b.pack_size))) || 0, imgNew);
    const pid = info.lastInsertRowid;
    db.prepare('INSERT OR IGNORE INTO inventory(book_id,product_id,qty,low_threshold) VALUES(?,?,?,?)').run(bookId, pid, Number(b.qty) || 0, Number(b.low_threshold) || 0);
    // MOD：登记违规（不拦截写入，30 分钟内改名即自动解除）
    const v = MOD ? MOD.scanAndRecord(bookId, ctx.account.id, 'product', pid, String(b.name), 'name', b.name) : null;
    return sendJSON(res, 200, v ? { id: pid, violation: v } : { id: pid });
  }
  m = p.match(/^\/api\/products\/(\d+)$/);
  if (m && method === 'PUT') {
    if (!need('product.edit')) return;
    const b = await getBody(req);
    if (!db.prepare('SELECT id FROM products WHERE id=? AND book_id=?').get(m[1], bookId)) return sendJSON(res, 404, { error: '商品不存在' });
    // 兜底 undefined：node:sqlite 对 undefined 参数直接报
    // "Provided value cannot be bound to SQLite parameter N"（PATCH 式局部提交会命中）
    // pack_size = 每箱装量；件数 = EA ÷ 装箱量。0 = 未维护（件数列留空，不算成 0）
    db.prepare('UPDATE products SET name=?,barcode=?,spec=?,unit=?,price=?,cost=?,pack_size=? WHERE id=?').run(
      String(b.name == null ? '' : b.name), String(b.barcode == null ? '' : b.barcode),
      String(b.spec == null ? '' : b.spec), String(b.unit == null ? '个' : b.unit),
      Number(b.price) || 0, Number(b.cost) || 0,
      Math.max(0, Math.round(Number(b.pack_size))) || 0, m[1]);
    // 🔴 图片同样是「带才写」：网页/手机端不传 image 时不能把已有图清空
    if (b.image !== undefined && b.image !== null) {
      db.prepare('UPDATE products SET image=? WHERE id=?').run(safeProductImage(b.image), m[1]);
    }
    // 🔴 2026-10-21 修 Bug A：原来这里无条件把库存写成 Number(b.qty)||0，
    //   而网页端编辑商品的表单**根本没有 qty 字段** → Number(undefined)||0 = 0
    //   → 经理每改一次商品名，这个商品的库存就被清零（生产库 108 个商品里 81 个账面是 0）。
    //   现在改成：报文里带 qty 才写库存数量，带 low_threshold 才写预警阈值；都不带就完全不动库存。
    //   ⚠️ 只阻止「今后被清零」，**不回改历史数据**（历史差异由 /api/inventory/summary 的 diff 字段呈现）。
    const _hasQty = (b.qty !== undefined && b.qty !== null && b.qty !== '');
    const _hasThr = (b.low_threshold !== undefined && b.low_threshold !== null && b.low_threshold !== '');
    if (_hasQty || _hasThr) {
      const _inv = db.prepare('SELECT qty, low_threshold FROM inventory WHERE product_id=?').get(m[1]);
      const _nq = _hasQty ? (Number(b.qty) || 0) : (_inv ? (Number(_inv.qty) || 0) : 0);
      const _nt = _hasThr ? (Number(b.low_threshold) || 0) : (_inv ? (Number(_inv.low_threshold) || 0) : 0);
      db.prepare('INSERT OR IGNORE INTO inventory(book_id,product_id,qty,low_threshold) VALUES(?,?,?,?)').run(bookId, m[1], _nq, _nt);
      db.prepare('UPDATE inventory SET qty=?, low_threshold=? WHERE product_id=?').run(_nq, _nt, m[1]);
    }
    // MOD：改名后重新检测；若已不含违规词则把 pending 记录置为 resolved
    const v = MOD ? MOD.scanAndRecord(bookId, ctx.account.id, 'product', Number(m[1]), String(b.name || ''), 'name', b.name) : null;
    return sendJSON(res, 200, v ? { ok: true, violation: v } : { ok: true });
  }
  if (m && method === 'DELETE') {
    if (!need('product.edit')) return;
    const _del = db.prepare('SELECT id, image FROM products WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!_del) return sendJSON(res, 404, { error: '商品不存在' });
    db.prepare('DELETE FROM inventory WHERE product_id=?').run(m[1]);
    // 🔴 2026-10-17 修：删商品必须连带清关联表，否则留孤儿行。
    //   只清 inventory 留下了 prices / customer_prices 中指向已删商品的行，
    //   以致 PRAGMA foreign_key_check 持续报错、数据库慢慢变脏。
    //   注意 order_items 不清：历史订单明细要保留商品名快照，报表靠它算钱。
    db.prepare('DELETE FROM prices WHERE product_id=?').run(m[1]);
    db.prepare('DELETE FROM customer_prices WHERE product_id=?').run(m[1]);
    db.prepare('DELETE FROM products WHERE id=?').run(m[1]);
    // 🔴 2026-11-08 图片改成内容去重后**可能被多个商品共用**：
    //   删商品只在「这张图已经没有任何商品引用」时才真正删文件，否则会把别人的图删掉。
    unlinkIfUnreferenced(_del.image, '');
    return sendJSON(res, 200, { ok: true });
  }
  // ---------- 商品图片（2026-11-07）----------
  // 图片放 public/uploads/products/，直接由 serveStatic 提供，不需要额外路由。
  // 🔴 为什么走 base64 而不做 multipart：
  //   项目里没有 multer，手写 multipart 解析容易出边界 bug；
  //   图片在客户端已压到 ~200KB，base64 后仍在 getBody 的 10MB 限制内。
  // 🔴 文件名一律重新生成（p<id>_<ts>.<ext>），绝不使用客户端给的文件名 ——
  //   否则 ../ 或双扩展名会变成任意文件写 / 可执行文件。
  m = p.match(/^\/api\/products\/(\d+)\/image$/);
  if (m && method === 'POST') {
    if (!need('product.edit')) return;
    const pid = Number(m[1]);
    const row = db.prepare('SELECT id, image FROM products WHERE id=? AND book_id=?').get(pid, bookId);
    if (!row) return sendJSON(res, 404, { error: '商品不存在' });
    const b = await getBody(req);
    const raw = String(b.data || '');
    const mm = raw.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!mm) return sendJSON(res, 400, { error: '图片格式不支持（仅 PNG/JPG/WEBP）' });
    const ext = (mm[1].toLowerCase() === 'jpeg' ? 'jpg' : mm[1].toLowerCase());
    const buf = Buffer.from(mm[2].replace(/\s/g, ''), 'base64');
    if (!buf.length) return sendJSON(res, 400, { error: '图片为空' });
    if (buf.length > 3 * 1024 * 1024) return sendJSON(res, 400, { error: '图片过大（>3MB）' });
    // 🔴 内容去重：同一张图全平台只存一份，直接复用已有文件
    const rel = saveImageDedup(buf, '.' + ext);
    if (!rel) return sendJSON(res, 400, { error: '图片保存失败' });
    db.prepare('UPDATE products SET image=? WHERE id=?').run(rel, pid);
    // 旧图可能被别的商品/账套共用 → 只在没人引用时才删
    unlinkIfUnreferenced(row.image, rel);
    return sendJSON(res, 200, { image: rel });
  }
  // 删除商品图片 → 前端显示默认占位图
  if (m && method === 'DELETE') {
    if (!need('product.edit')) return;
    const pid = Number(m[1]);
    const row = db.prepare('SELECT id, image FROM products WHERE id=? AND book_id=?').get(pid, bookId);
    if (!row) return sendJSON(res, 404, { error: '商品不存在' });
    db.prepare("UPDATE products SET image='' WHERE id=?").run(pid);
    // 🔴 先更新库、再判引用：去重后同文件可能仍被别的商品使用
    unlinkIfUnreferenced(row.image, '');
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 平台图库匹配（2026-11-07）----------
  // 经理需求：新建商品时点「获取同类照片」，自动从**全平台**已上传的图片里找同类商品的图。
  // 优先按条码精确匹配，没有则按商品名模糊匹配。
  //
  // 🔴🔴 隐私红线（必须守住）：
  //   ① 响应里**绝不能**出现来源账套/账号/商品 id/名称 —— 只回一个本地图片地址；
  //   ② 做法是**服务端把图复制一份**到 /uploads/products/ 下用随机名，客户端拿到的
  //      是新地址，从 URL 上无法反推它来自哪个账套；
  //   ③ 匹配过程完全在服务端完成，客户端只提交「条码/名称」两个查询条件；
  //   ④ 不返回「匹配到几条」「来自哪个账套」这类旁路信息，连数量都不给。
  if (p === '/api/product-image/match' && method === 'POST') {
    if (!need('product.edit')) return;
    const b = await getBody(req);
    const bc = String(b.barcode || '').trim();
    const nm = String(b.name || '').trim();
    const pid = Number(b.exclude_id) || 0;   // 编辑时排除自己，避免「匹配到自己」

    let srcRel = '';
    let matched = 'none';

    // ① 条码精确优先（跨全部账套）
    if (bc) {
      const row = db.prepare(
        "SELECT image FROM products WHERE barcode=? AND barcode<>'' " +
        "AND image IS NOT NULL AND image<>'' AND id<>? ORDER BY id DESC LIMIT 1"
      ).get(bc, pid);
      if (row && row.image) { srcRel = row.image; matched = 'barcode'; }
    }

    // ② 名称模糊：取出有图的商品在内存里打分（中文按二元组重合率）
    if (!srcRel && nm) {
      const rows = db.prepare(
        "SELECT name, image FROM products WHERE image IS NOT NULL AND image<>'' AND id<>? " +
        "ORDER BY id DESC LIMIT 1500"
      ).all(pid);
      let best = 0;
      for (const r of rows) {
        const sc = nameScore(nm, r.name);
        if (sc > best) { best = sc; srcRel = r.image; }
      }
      // 0.55 是实测阈值：再低会把「酸牛奶」匹配到「酸辣粉」
      if (best >= 0.55) matched = 'name'; else srcRel = '';
    }

    if (!srcRel) return sendJSON(res, 200, { matched: 'none' });

    const rel = dedupFromExisting(srcRel);
    if (!rel) return sendJSON(res, 200, { matched: 'none' });
    // 只回地址与命中方式，不透露任何来源信息
    return sendJSON(res, 200, { matched, image: rel });
  }

  if (p === '/api/products/template' && method === 'GET') {
    if (!need('product.edit')) return;
    const buf = xlsxUtil.buildTemplate();
    res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': 'attachment; filename="products_template.xlsx"' });
    return res.end(buf);
  }
  if (p === '/api/products/import' && method === 'POST') {
    if (!need('product.import')) return;
    try {
      const buf = await getRawBody(req);
      // R5：入口先校验 ZIP 魔数，旧 .xls / CSV 改名上传给明确报错
      if (buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4B) {
        return sendJSON(res, 400, { error: '文件不是有效的 .xlsx（ZIP 格式），请用 Excel 另存为 .xlsx 后重试' });
      }
      const rows = await xlsxUtil.parseXlsx(buf);
      const result = importProducts(rows, bookId);
      if (result.error) return sendJSON(res, 400, { error: result.error });
      return sendJSON(res, 200, result);
    } catch (e) { return sendJSON(res, 400, { error: '导入失败：' + (e.message || e) }); }
  }

  // ---------- 库存 ----------
  if (p === '/api/inventory' && method === 'GET') {
    // 🔴 库存是经营数据，客户一概不给（原来完全没鉴权）
    if (!need('inventory.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看库存' });
    const rows = db.prepare("SELECT p.id,p.name,p.spec,p.unit,p.price,COALESCE(i.qty,0) as qty,COALESCE(i.low_threshold,0) as low_threshold FROM products p LEFT JOIN inventory i ON i.product_id=p.id WHERE p.book_id=? ORDER BY p.id DESC").all(bookId);
    return sendJSON(res, 200, rows);
  }
  // ================= 采购与库存（2026-10-21；管家婆「以销定购」口径）=================
  // 🔴 业务口径（经理 2026-10-21 明确）：
  //    「采购量按已有订单数量为准，实现采购入库 - 销售单 = 库存 0（不积压）」
  //    公式：建议采购量 = max(0, 净销售数量 - 已采购入库数量)
  //      净销售数量 = Σ order_items.qty（销售单为正、退货单为负，自动抵消）
  //      已采购入库 = Σ purchase_items.qty（status='received' 的采购单）
  //    ✅ 这个式子**故意不依赖 inventory.qty**：账面库存有历史误差，但采购建议必须准。
  //    ✅ 采购入库后：库存 = (已入库 - 已销) + (已销 - 已入库) = 0，天然满足经理要的口径。
  // 🔴 三张新表（suppliers / purchases / purchase_items）与 orders 完全独立，
  //    采购数据不可能污染销售数据；stock_moves 记录采购引起的库存变动。
  // 🔴 权限：manager/boss 有 purchase.view + purchase.edit；staff 不给（采购进价是成本信息）；
  //    customer 更不给（perms 里没有，need() 直接 403）。
  // ============================================================

  // ---- 供应商 ----
  if (p === '/api/suppliers' && method === 'GET') {
    if (!need('purchase.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看采购数据' });
    const rows = db.prepare('SELECT * FROM suppliers WHERE book_id=? ORDER BY name ASC').all(bookId);
    return sendJSON(res, 200, rows);
  }
  if (p === '/api/suppliers' && method === 'POST') {
    if (!need('purchase.edit')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能新增供应商' });
    const b = await getBody(req).catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return sendJSON(res, 400, { error: '供应商名称不能为空' });
    const r = db.prepare('INSERT INTO suppliers(book_id,name,contact,phone,remark) VALUES(?,?,?,?,?)')
      .run(bookId, name, String(b.contact || ''), String(b.phone || ''), String(b.remark || ''));
    return sendJSON(res, 200, { id: Number(r.lastInsertRowid), name });
  }

  // ---- 采购建议（以销定购）：按已有销售单数量算该采购多少 ----
  if (p === '/api/purchase-suggestions' && method === 'GET') {
    if (!need('purchase.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看采购数据' });
    const rows = db.prepare(`
      SELECT p.id, p.name, p.spec, p.unit, p.barcode,
             COALESCE(p.cost,0) cost, COALESCE(p.price,0) price,
             COALESCE(s.sold,0) sold_qty,
             COALESCE(pc.in_qty,0) in_qty,
             COALESCE(i.qty,0) stock_qty,
             COALESCE(s.sold,0) - COALESCE(pc.in_qty,0) suggest_qty
      FROM products p
      LEFT JOIN inventory i ON i.product_id = p.id
      LEFT JOIN (SELECT oi.product_id pid, SUM(oi.qty) sold
                   FROM order_items oi
                  WHERE oi.book_id = ? GROUP BY oi.product_id) s ON s.pid = p.id
      LEFT JOIN (SELECT pi.product_id pid, SUM(pi.qty) in_qty
                   FROM purchases pu JOIN purchase_items pi ON pi.purchase_id = pu.id
                  WHERE pu.book_id = ? AND pu.status = 'received'
                  GROUP BY pi.product_id) pc ON pc.pid = p.id
      WHERE p.book_id = ?
      ORDER BY suggest_qty DESC, p.name ASC
      LIMIT 500`).all(bookId, bookId, bookId);
    return sendJSON(res, 200, rows.map(r => {
      const sold = +(r.sold_qty || 0).toFixed(2);
      const inQ = +(r.in_qty || 0).toFixed(2);
      const raw = +(sold - inQ).toFixed(2);
      const sug = raw > 0.005 ? raw : 0;
      // 🔴 2026-10-21 经理确认：推导库存为负按 0（没进货就是 0，不是亏空）。
      //    必须与「库存重算」写入的账面口径完全一致，否则账实差异列会自相矛盾
      //    （重算后账面是 0，这里还返回 -48 → 差异反而变大）。
      const derive = +(inQ - sold) > 0 ? +(inQ - sold).toFixed(2) : 0;
      return {
        ...r, sold_qty: sold, in_qty: inQ, stock_qty: +(r.stock_qty || 0).toFixed(2),
        suggest_qty: sug,
        // 采购入库后的预计账面库存（账面有历史误差时不一定为 0，差异见 diff）
        stock_after: +((Number(r.stock_qty) || 0) + sug).toFixed(2),
        derive_qty: derive,
        // 账面 vs 推导的差 = 历史误差（老账被清零 / 期初库存），只呈现不自动改
        // 🔴 2026-10-21：derive 已是 clamp 后的值，这里直接减，不要再自己算一遍
        diff: +((Number(r.stock_qty) || 0) - derive).toFixed(2)
      };
    }));
  }

  // ---- 库存明细汇总（账面 / 推导 / 差异 三口径对照）----
  if (p === '/api/inventory/summary' && method === 'GET') {
    if (!need('inventory.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看库存' });
    const kw = String(u.searchParams.get('kw') || '').trim();
    const only = String(u.searchParams.get('only') || '');
    const w = ['p.book_id = ?'], a = [bookId];
    if (kw) { w.push('(p.name LIKE ? OR p.barcode LIKE ?)'); a.push('%' + kw + '%', '%' + kw + '%'); }
    if (only === 'alert') w.push('COALESCE(i.low_threshold,0) > 0 AND COALESCE(i.qty,0) <= COALESCE(i.low_threshold,0)');
    if (only === 'neg') w.push('COALESCE(i.qty,0) < 0');
    // 🔴 2026-10-21：推导库存负数按 0，与 /derive_qty 返回值和「库存重算」口径完全一致。
    //    SQL 侧也必须clamp，否则筛选出来的行数和页面上显示的 diff 对不上。
    if (only === 'diff') w.push('ABS(COALESCE(i.qty,0) - MAX(0, COALESCE(pc.in_qty,0) - COALESCE(s.sold,0))) > 0.005');
    const rows = db.prepare(`
      SELECT p.id, p.name, p.spec, p.barcode, p.unit,
             COALESCE(i.qty,0) stock_qty,
             COALESCE(i.low_threshold,0) low_threshold,
             COALESCE(s.sold,0) sold_qty,
             COALESCE(pc.in_qty,0) in_qty,
             (SELECT MAX(sm.created_at) FROM stock_moves sm WHERE sm.product_id = p.id AND sm.book_id = p.book_id) last_move
      FROM products p
      LEFT JOIN inventory i ON i.product_id = p.id
      LEFT JOIN (SELECT oi.product_id pid, SUM(oi.qty) sold FROM order_items oi
                  WHERE oi.book_id = ? GROUP BY oi.product_id) s ON s.pid = p.id
      LEFT JOIN (SELECT pi.product_id pid, SUM(pi.qty) in_qty
                   FROM purchases pu JOIN purchase_items pi ON pi.purchase_id = pu.id
                  WHERE pu.book_id = ? AND pu.status = 'received'
                  GROUP BY pi.product_id) pc ON pc.pid = p.id
      WHERE ${w.join(' AND ')}
      ORDER BY p.name ASC LIMIT 500`).all(bookId, bookId, ...a);
    return sendJSON(res, 200, rows.map(r => {
      const sold = +(r.sold_qty || 0).toFixed(2), inQ = +(r.in_qty || 0).toFixed(2);
      const st = +(r.stock_qty || 0).toFixed(2);
      // 🔴 2026-10-21：与采购建议同一口径 —— 推导库存负数按 0
      const dv = (inQ - sold) > 0 ? +(inQ - sold).toFixed(2) : 0;
      return { ...r, stock_qty: st, sold_qty: sold, in_qty: inQ,
        derive_qty: dv, diff: +(st - dv).toFixed(2) };
    }));
  }

  // ---- 库存流水：采购侧读 stock_moves；销售侧从 order_items 反推（不改既有销售逻辑）----
  if (p === '/api/stock-moves' && method === 'GET') {
    if (!need('inventory.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看库存流水' });
    const pid = u.searchParams.get('product_id');
    const w = ['book_id = ?'], a = [bookId];
    if (pid) { w.push('product_id = ?'); a.push(Number(pid)); }
    const pur = db.prepare(`
      SELECT id, created_at ts, product_id, product_name, move_type, qty,
             ref_type, ref_id, ref_no, remark, operator, 'purchase' source
        FROM stock_moves WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 300`).all(...a);
    const sw = ['o.book_id = ?'], sa = [bookId];
    if (pid) { sw.push('oi.product_id = ?'); sa.push(Number(pid)); }
    const sal = db.prepare(`
      SELECT oi.id, o.created_at ts, oi.product_id, oi.product_name,
             CASE WHEN oi.qty < 0 THEN 'sale_return' ELSE 'sale_out' END move_type,
             -oi.qty qty, 'order' ref_type, o.id ref_id, o.order_no ref_no,
             CASE WHEN o.status = 'returned' THEN '销售退货入库' ELSE '销售出库' END remark,
             '' operator, 'sale' source
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE ${sw.join(' AND ')} ORDER BY oi.id DESC LIMIT 300`).all(...sa);
    const all = pur.concat(sal).sort((x, y) => (x.ts < y.ts ? 1 : x.ts > y.ts ? -1 : 0));
    return sendJSON(res, 200, all);
  }

  // ---- 采购单列表 ----
  if (p === '/api/purchases' && method === 'GET') {
    if (!need('purchase.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看采购数据' });
    const rows = db.prepare(`
      SELECT pu.*, (SELECT COUNT(*) FROM purchase_items pi WHERE pi.purchase_id = pu.id) item_count
        FROM purchases pu WHERE pu.book_id = ? ORDER BY pu.id DESC LIMIT 200`).all(bookId);
    return sendJSON(res, 200, rows.map(r => ({
      ...r, total: +(r.total || 0).toFixed(2), payable: +(r.payable || 0).toFixed(2)
    })));
  }

  // ---- 新建采购单（建单即入库）----
  if (p === '/api/purchases' && method === 'POST') {
    if (!need('purchase.edit')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能提交采购单' });
    const b = await getBody(req).catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return sendJSON(res, 400, { error: '采购明细不能为空' });
    // 🔴 事务外先校验完所有明细再 BEGIN（BEGIN 内 sendJSON(400) 会跳过 ROLLBACK → 悬挂事务）
    const lines = [];
    for (const it of items) {
      const pid = Number(it.product_id);
      const prod = db.prepare('SELECT * FROM products WHERE id=? AND book_id=?').get(pid, bookId);
      if (!prod) return sendJSON(res, 400, { error: '商品不存在：' + pid });
      const qty = Number(it.qty);
      if (!isFinite(qty) || qty <= 0) return sendJSON(res, 400, { error: '数量必须大于 0：' + prod.name });
      const price = it.price != null ? Number(it.price) : (Number(prod.cost) || 0);
      if (!isFinite(price) || price < 0) return sendJSON(res, 400, { error: '进价不合法：' + prod.name });
      const subtotal = +(qty * price).toFixed(2);
      lines.push({ prod, qty, price, subtotal });
    }
    const total = +lines.reduce((s, l) => s + l.subtotal, 0).toFixed(2);
    const discount = b.discount != null ? Number(b.discount) : 1;
    if (!isFinite(discount) || discount <= 0 || discount > 1) return sendJSON(res, 400, { error: '折扣必须在 0~1 之间' });
    const payable = +(total * discount).toFixed(2);
    const purchase_no = genPurchaseNo(bookId);
    const _acc = ctx && ctx.account ? ctx.account : null;
    const opName = _acc ? (_acc.display_name || _acc.username || '') : '';

    db.exec('BEGIN');
    try {
      const r = db.prepare(`INSERT INTO purchases(book_id,purchase_no,supplier_id,supplier_name,total,payable,discount,purchase_date,status,remark,placed_by,placed_by_role,placed_by_name)
                             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(bookId, purchase_no, b.supplier_id ? Number(b.supplier_id) : null, String(b.supplier_name || ''),
             total, payable, discount, b.purchase_date || ymdTodayISO(), 'received', String(b.remark || ''),
             _acc ? _acc.id : null, _acc ? (_acc.role || '') : '', opName);
      const pid = Number(r.lastInsertRowid);
      for (const l of lines) {
        db.prepare(`INSERT INTO purchase_items(book_id,purchase_id,product_id,product_name,spec,barcode,unit,qty,price,subtotal)
                    VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(bookId, pid, l.prod.id, l.prod.name, l.prod.spec || '', l.prod.barcode || '', l.prod.unit || '个', l.qty, l.price, l.subtotal);
        // 入库：库存加。口径与既有 7 处一致（WHERE product_id=?，不带 book_id）
        const invRow = db.prepare('SELECT qty FROM inventory WHERE product_id=?').get(l.prod.id);
        const before = invRow ? (Number(invRow.qty) || 0) : 0;
        if (!invRow) db.prepare('INSERT OR IGNORE INTO inventory(book_id,product_id,qty,low_threshold) VALUES(?,?,0,0)').run(bookId, l.prod.id);
        db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(l.qty, l.prod.id);
        const after = +(before + l.qty).toFixed(2);
        db.prepare(`INSERT INTO stock_moves(book_id,product_id,product_name,move_type,qty,before_qty,after_qty,ref_type,ref_id,ref_no,remark,operator)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(bookId, l.prod.id, l.prod.name, 'purchase_in', l.qty, before, after, 'purchase', pid, purchase_no, '采购入库', opName);
      }
      db.exec('COMMIT');
      return sendJSON(res, 200, { id: pid, purchase_no, total, payable, item_count: lines.length });
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { }
      console.error('createPurchase:', (e && e.message) || e);
      return sendJSON(res, 500, { error: String((e && e.message) || e) });
    }
  }

  // ---- 采购单详情 / 作废 ----
  m = p.match(/^\/api\/purchases\/(\d+)$/);
  if (m && method === 'GET') {
    if (!need('purchase.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看采购数据' });
    const one = db.prepare('SELECT * FROM purchases WHERE id=? AND book_id=?').get(Number(m[1]), bookId);
    if (!one) return sendJSON(res, 404, { error: '采购单不存在' });
    const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id=? ORDER BY id').all(Number(m[1]));
    return sendJSON(res, 200, {
      ...one, total: +(one.total || 0).toFixed(2), payable: +(one.payable || 0).toFixed(2),
      items: items.map(i => ({ ...i, qty: +(i.qty || 0).toFixed(2), price: +(i.price || 0).toFixed(2), subtotal: +(i.subtotal || 0).toFixed(2) }))
    });
  }
  if (m && method === 'DELETE') {
    if (!need('purchase.edit')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能作废采购单' });
    const id = Number(m[1]);
    const one = db.prepare('SELECT * FROM purchases WHERE id=? AND book_id=?').get(id, bookId);
    if (!one) return sendJSON(res, 404, { error: '采购单不存在' });
    if (one.status === 'void') return sendJSON(res, 400, { error: '该采购单已作废' });
    const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id=?').all(id);
    const _acc = ctx && ctx.account ? ctx.account : null;
    const opName = _acc ? (_acc.display_name || _acc.username || '') : '';
    db.exec('BEGIN');
    try {
      for (const it of items) {
        const q = Number(it.qty || 0);
        const invRow = db.prepare('SELECT qty FROM inventory WHERE product_id=?').get(it.product_id);
        const before = invRow ? (Number(invRow.qty) || 0) : 0;
        db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(-q, it.product_id);
        const after = +(before - q).toFixed(2);
        db.prepare(`INSERT INTO stock_moves(book_id,product_id,product_name,move_type,qty,before_qty,after_qty,ref_type,ref_id,ref_no,remark,operator)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(bookId, it.product_id, it.product_name, 'purchase_void', -q, before, after, 'purchase', id, one.purchase_no, '采购作废回退', opName);
      }
      db.prepare('UPDATE purchases SET status=? WHERE id=?').run('void', id);
      db.exec('COMMIT');
      return sendJSON(res, 200, { ok: true, voided: id });
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { }
      console.error('voidPurchase:', (e && e.message) || e);
      return sendJSON(res, 500, { error: String((e && e.message) || e) });
    }
  }
  m = p.match(/^\/api\/inventory\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (!need('inventory.edit')) return;
    db.prepare('DELETE FROM inventory WHERE product_id=? AND book_id=?').run(m[1], bookId);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 开单 ----------
  if (p === '/api/orders' && method === 'POST') {
    if (!need('sale.create')) return;
    const b = await getBody(req);
    // 🔴🔴 2026-10-28 移动端离线开单（v5.7.4）：**幂等去重**。
    //   离线时手机把单子存在本地队列，联网后重试提交 —— 网络抖动时同一张单可能被提交多次。
    //   没有幂等 = 重复建单 + 重复扣库存 + 报表销量翻倍。所以客户端必须带 client_order_id，
    //   服务端据此判断「这张单我已经收过了」→ 直接返回原单，不再插入、不再动库存。
    //   ⚠️ 归属校验：命中的单必须是自己下的（placed_by = 当前账号），
    //      否则改一下 client_order_id 就能把别人的单据信息套出来。
    const _cid = String(b.client_order_id || '').trim();
    if (_cid) {
      const _ex = db.prepare('SELECT id,order_no,total,payable,discount,status,placed_by FROM orders WHERE book_id=? AND client_order_id=?').get(bookId, _cid);
      if (_ex) {
        const _me = (ctx && ctx.account) ? Number(ctx.account.id) : 0;
        if (_ex.placed_by != null && Number(_ex.placed_by) !== _me) {
          return sendJSON(res, 403, { error: '该单据编号已被其他账号占用' });
        }
        const _isRet = _ex.status === 'returned';
        return sendJSON(res, 200, {
          order_id: _ex.id, order_no: _ex.order_no, total: _ex.total,
          discount: _ex.discount == null ? 1 : _ex.discount, payable: _ex.payable,
          is_return: _isRet, payable_signed: _ex.payable, duplicate: true
        });
      }
    }
    // 🔴 客户角色：body.customer_id 只在他**被授权的门店集合**里才认，
    //    否则强制回落默认门店 —— 改报文想冒充别家门店下单是不行的。
    //    同时禁止客户提交退货单，并强制整单折扣为 1（折扣只能由商家给）。
    if (isCustomer(ctx)) {
      if (!ctx.customerIds || !ctx.customerIds.length) return sendJSON(res, 403, { error: '账号未绑定门店，请联系商家开通' });
      if (b.type === 'return') return sendJSON(res, 403, { error: '客户账号不能提交退货单' });
      // 🔴🔴 **显式传了门店就必须是他授权的**，不合法要**报错**而不是悄悄回落默认门店。
      //    回落会造成「明明给 C 店下单、单却落进 A 店」—— 金额和历史价全错，且用户毫无察觉。
      const want = Number(b.customer_id);
      if (want) {
        if (!custAllowed(ctx, want)) return sendJSON(res, 403, { error: '只能给自己负责的门店下单' });
        b.customer_id = want;
      } else {
        b.customer_id = Number(ctx.customerId) || (ctx.customerIds[0] || 0);
      }
      b.discount = 1;
    }
    // 🔴🔴🔴 2026-10-19 客户「不能改折扣及金额」的**唯一可靠防线**在这里。
    //   前端把单价/折扣 input 设成 readonly 只算交互层 —— 改报文照样能提交任意价格，
    //   而 price 直接决定 payable（应收金额），等于把定价权交给了客户。
    //   做法：逐行忽略报文里的 it.price / it.discount，强制取该门店的权威记忆
    //   customer_prices.price（折前单价）+ customer_prices.discount（单品折扣）。
    //   没有历史价的行退回 prod.price、discount=1 —— 与前端 priceFor() 的兜底口径一致，
    //   否则会出现「前端显示一个价、服务端按另一个价算钱」。
    const _forceStorePrice = isCustomer(ctx) && b.type !== 'return';
    if (_forceStorePrice) {
      // 下单日期锁当天：客户改报文把单子落到别的日期会污染当日销售统计与对账
      b.order_date = ymdTodayISO();
    }
    if (!b.customer_id) return sendJSON(res, 400, { error: '请选择客户' });
    if (!Array.isArray(b.items) || b.items.length === 0) return sendJSON(res, 400, { error: '请添加商品' });
    const cust = db.prepare('SELECT * FROM customers WHERE id=? AND book_id=?').get(b.customer_id, bookId);
    if (!cust) return sendJSON(res, 400, { error: '客户不存在' });
    // 🔴 退货单：type='return'。前端（原生开单页/网页端）一律按正数量提交，
    // 由服务端统一取负并回补库存，同时强制 status='returned' + TH 单号。
    // 不这么做的后果：建出一张 XS 正数销售单 → 两端小票标题都判成「销售订单」。
    const isReturn = b.type === 'return';
    const lines = []; let total = 0;
    for (const it of b.items) {
      const prod = db.prepare('SELECT * FROM products WHERE id=? AND book_id=?').get(it.product_id, bookId);
      if (!prod) return sendJSON(res, 400, { error: '商品不存在 id=' + it.product_id });
      const qty = Math.abs(Number(it.qty));
      if (!(qty > 0)) return sendJSON(res, 400, { error: '数量无效' });
      // 单品折扣：it.price 视为「折前单价」，乘 it.discount 得成交单价。
      // 不传 discount 的行按 1 处理（不打折），所以「有的单品有折扣，有的没有」天然支持。
      let c;
      if (isReturn) {
        // 🔴🔴 2026-10-30 经理需求：退货的**金额与折扣按历史**，报文里的 price/discount 一律忽略。
        //   业务员代客开退货单时，前端送来的就是该门店的历史成交价（折前）+ 历史单品折扣，
        //   这里服务端再强制一次：① 防篡改 ② 老客户端不带 discount 时不丢折扣。
        //   口径与前端 priceFor()/itemDiscFor() 完全一致（都是 customer_prices：price=折前）。
        //
        // 🔴 2026-11-03 经理报修「移动版退货单没法修改折扣」：
        //   改为 **折扣可协商调整**，但默认仍按历史（报文折扣 == 历史折扣 → 一分不差）。
        //   折前单价仍锁历史（客户端弹窗不开放改单价），只有折扣能改。
        const rp = resolveReturnPrice(bookId, b.customer_id, prod.id, Number(prod.price) || 0, []);
        c = returnLineEditable(rp, qty, it.discount, it.disc_changed === true);
      } else if (_forceStorePrice) {
        // 客户角色：报文里的 it.price / it.discount **一律忽略**
        const cp = db.prepare('SELECT price, discount FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id=?')
                    .get(bookId, b.customer_id, prod.id);
        const dp = cp ? Number(cp.price) : NaN;
        // 无历史价（或历史价为 0/脏数据）→ 退回商品基础价，与前端 priceFor() 同口径
        const op = (isFinite(dp) && dp > 0) ? dp : (Number(prod.price) || 0);
        let dd = cp ? Number(cp.discount) : NaN;
        dd = (isFinite(dd) && dd > 0) ? Math.min(1, Math.max(0.1, dd)) : 1;
        c = lineCalc(op, qty, dd);
      } else if (it.discount != null) {
        c = lineCalc(it.price !== undefined ? it.price : prod.price, qty, it.discount);
      } else {
        // 没带 discount 时保持旧行为：price 就是成交价（兼容老调用方/表格批量开单）
        const p0 = Number(it.price !== undefined ? it.price : prod.price) || 0;
        c = { price: p0, orig_price: p0, discount: 1, subtotal: +(p0 * qty).toFixed(2) };
      }
      const subtotal = c.subtotal; total += subtotal;
      lines.push({ prod, qty, price: c.price, cost: Number(prod.cost) || 0, subtotal,
                   discount: c.discount, orig_price: c.orig_price });
    }
    total = +total.toFixed(2);
    const discount = Math.min(1, Math.max(0.1, Number(b.discount) || 1));
    const payable = +(total * discount).toFixed(2);
    // 🔴 退货（type='return'）：金额取负 + TH 单号 + status 强制 returned。
    // 不这么做的话建出来是张 XS 正数销售单 → 两端小票标题都判成「销售订单」。
    const sign = isReturn ? -1 : 1;
    const totalSigned = +(total * sign).toFixed(2);
    const payableSigned = +(payable * sign).toFixed(2);
    const order_no = isReturn ? genReturnNo(bookId) : genOrderNo(bookId);
    let orderId = 0;
    db.exec('BEGIN');
    try {
      // 🔴 记录「这张单是谁下的」：客户账号下的单在管理界面要有显眼标识，
      //    否则一堆单子里分不清是客户自己下的还是业务员代开的。
      const _acc = ctx && ctx.account ? ctx.account : null;
      // 🔴 client_order_id 一并落库（离线同步的幂等凭据）；普通单传空串 → 存 NULL，不进唯一索引。
      const oi = db.prepare("INSERT INTO orders(book_id,order_no,customer_id,customer_name,total,payable,discount,order_date,status,remark,placed_by,placed_by_role,placed_by_name,client_order_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(bookId, order_no, cust.id, cust.name, totalSigned, payableSigned, discount, b.order_date || null, isReturn ? 'returned' : (b.status || 'paid'), b.remark || (isReturn ? '销售退货' : ''), _acc ? _acc.id : null, _acc ? (_acc.role || '') : '', _acc ? (_acc.display_name || _acc.username || '') : '', _cid ? _cid : null);
      orderId = oi.lastInsertRowid;
      // ---- 仓库 / 经手人 快照（2026-11-16）----
      // 故意不塞进上面那条 INSERT：万一这块出问题也只是没记上仓库，
      // 绝不影响建单本身（开单是核心链路，不能因为主数据挂掉）。
      try {
        const _wh = resolveWarehouse(bookId, b.warehouse_id);
        const _hd = resolveHandler(bookId, b.handler_id);
        db.prepare('UPDATE orders SET warehouse_id=?, warehouse_name=?, handler_id=?, handler_name=? WHERE id=?')
          .run(_wh ? _wh.id : null, _wh ? _wh.name : null, _hd ? _hd.id : null, _hd ? _hd.name : null, orderId);
      } catch (e) { console.error('order wh/hd:', e.message); }
      for (const L of lines) {
        const sq = L.qty * sign;                                  // 落库数量：退货为负
        const ssub = +(L.subtotal * sign).toFixed(2);             // 落库小计：退货为负
        db.prepare("INSERT INTO order_items(book_id,order_id,product_id,product_name,spec,barcode,unit,qty,price,cost,subtotal,discount,orig_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(bookId, orderId, L.prod.id, L.prod.name, L.prod.spec, L.prod.barcode || '', L.prod.unit, sq, L.price, L.cost, ssub, L.discount, L.orig_price);
        // 退货是入库 → 库存回补(+qty)；销售是出库 → 扣减(-qty)
        db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(-sq, L.prod.id);
      }
      db.exec('COMMIT');
    } catch (e) {
      // 🔴🔴 同一 client_order_id 并发提交 → 撞唯一索引（少见，但真的会出现）。
      //   直接报 500 会让客户端以为单子没成功 → 重试再提 → 再报错。
      //   正确做法：回查已存的那张单，返回它。
      if (_cid && /UNIQUE|constraint/i.test(String((e && e.message) || e))) {
        const _ex2 = db.prepare('SELECT id,order_no,total,payable,discount,status FROM orders WHERE book_id=? AND client_order_id=?').get(bookId, _cid);
        if (_ex2) {
          return sendJSON(res, 200, {
            order_id: _ex2.id, order_no: _ex2.order_no, total: _ex2.total,
            discount: _ex2.discount == null ? 1 : _ex2.discount, payable: _ex2.payable,
            is_return: _ex2.status === 'returned', payable_signed: _ex2.payable, duplicate: true
          });
        }
      }
      // 只有真在事务里才回滚（否则 ROLLBACK 自己抛错会盖掉真实错误）
      try { db.exec('ROLLBACK'); } catch (_) { }
      console.error('createOrder:', (e && e.message) || e);
      return sendJSON(res, 500, { error: String((e && e.message) || e) });
    }
    // 记录门店历史价放事务外：它内部自带 try/catch，失败也不该影响已成交的订单
    // 🔴 退货不写历史价，否则会把退货价当成"上次成交价"污染下次开单取价
    if (!isReturn) recordCustomerPrices(bookId, cust.id, lines, discount, orderId);
    return sendJSON(res, 200, {
      order_id: orderId, order_no, total: totalSigned, discount,
      payable: payableSigned, is_return: isReturn, payable_signed: payableSigned
    });
  }
  if (p === '/api/orders' && method === 'GET') {
    // 🔴 原来没有任何鉴权：登录即可拉全店订单（含别家门店的金额）。补上。
    if (!need('order.view')) return;
    const date = u.searchParams.get('date');
    const from = u.searchParams.get('from'), to = u.searchParams.get('to');
    const min = u.searchParams.get('min'), max = u.searchParams.get('max');
    const status = u.searchParams.get('status');
    const q = u.searchParams.get('q') || '';
    const dExpr = "date(COALESCE(order_date,created_at))";
    const conds = ['book_id=?']; const args = [bookId];
    // 客户：只返回自己负责门店的订单（锁死，不接受前端传参绕过）
    if (isCustomer(ctx)) {
      const ids = ctx.customerIds || [];
      if (!ids.length) return sendJSON(res, 200, []);
      conds.push('customer_id IN (' + ids.map(() => '?').join(',') + ')');
      args.push(...ids);
    }
    if (status) { conds.push('status=?'); args.push(status); }
    const fw = fuzzyWhere(q, ['order_no', 'customer_name', 'remark']);
    if (fw) { conds.push(fw.sql); args.push(...fw.args); }
    let rows;
    if (from || to || (min != null && min !== '') || (max != null && max !== '')) {
      if (from) { conds.push(dExpr + ">=?"); args.push(from); }
      if (to) { conds.push(dExpr + "<=?"); args.push(to); }
      const amt = "COALESCE(payable,total)";
      if (min != null && min !== '') { conds.push(amt + ">=?"); args.push(Number(min)); }
      if (max != null && max !== '') { conds.push(amt + "<=?"); args.push(Number(max)); }
      rows = db.prepare("SELECT * FROM orders WHERE " + conds.join(' AND ') + " ORDER BY id DESC LIMIT 500").all(...args);
    } else if (date) {
      conds.push(dExpr + "=?"); args.push(date);
      rows = db.prepare("SELECT * FROM orders WHERE " + conds.join(' AND ') + " ORDER BY id DESC").all(...args);
    } else {
      rows = db.prepare("SELECT * FROM orders WHERE " + conds.join(' AND ') + " ORDER BY id DESC LIMIT " + (fw ? 500 : 200)).all(...args);
    }
    return sendJSON(res, 200, rows);
  }
  // 开单模板：行=门店名称、列=产品名称、单位 EA、自动带汇总公式（不含价格，只填数量）
  // 「合计（件数）」列 = EA ÷ 每箱装量（products.pack_size）。pack_size 为 0（未维护）时留空。
  if (p === '/api/orders/template' && method === 'GET') {
    // 🔴 这个模板会把**全套账所有门店名 + 所有商品名**导成 xlsx，客户拿到等于泄底
    if (!need('order.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能下载开单模板' });
    try {
      const stores = db.prepare("SELECT name FROM customers WHERE book_id=? AND name IS NOT NULL AND name<>'' ORDER BY name").all(bookId).map(r => r.name);
      // 带出 pack_size（每箱装量）：0 表示未维护，件数列会留空
      const prods = db.prepare("SELECT name, COALESCE(pack_size,0) AS pack_size FROM products WHERE book_id=? AND name IS NOT NULL AND name<>'' ORDER BY name").all(bookId)
        .map(r => ({ name: r.name, packSize: Number(r.pack_size) || 0 }));
      const buf = xlsxUtil.buildOrderTemplate(stores, prods);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="order_template.xlsx"',
        'Content-Length': buf.length
      });
      return res.end(buf);
    } catch (e) { return sendJSON(res, 500, { error: '生成模板失败：' + (e.message || e) }); }
  }
  // 模板自动同步（2026-10-17）：管理员手上那份已填好数量的旧表 → 上传后按数据库现状重建，
  //   旧数量照字段搬迁，新商品行/新门店列自动补齐。不动任何业务数据。
  if (p === '/api/orders/template-sync' && method === 'POST') {
    if (!need('sale.create')) return;
    try {
      const buf = await getRawBody(req);
      if (!buf || !buf.length) return sendJSON(res, 400, { error: '文件是空的' });
      if (buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4B) {
        return sendJSON(res, 400, { error: '文件不是有效的 .xlsx（ZIP 格式），请用 Excel 另存为 .xlsx 后重试' });
      }
      const stores = db.prepare("SELECT name FROM customers WHERE book_id=? AND name IS NOT NULL AND name<>'' ORDER BY name").all(bookId).map(r => r.name);
      const prods = db.prepare("SELECT name, COALESCE(pack_size,0) AS pack_size FROM products WHERE book_id=? AND name IS NOT NULL AND name<>'' ORDER BY name").all(bookId)
        .map(r => ({ name: r.name, packSize: Number(r.pack_size) || 0 }));

      const grid = await xlsxUtil.parseXlsx(buf);
      const head = (grid[0] || []).map(x => String(x == null ? '' : x).trim());
      // 🔴 表头 B 列往后不全是门店：末两列是「合计」「合计（件数）」汇总列，
      //    不排除会被当成「已删门店」报出来，还会污染门店列对齐。
      const TOTAL_COLS = new Set(['合计', '合计（件数）', '合计(件数)', '小计', '总计']);
      const oldStoreCols = [];
      for (let c = 1; c < head.length; c++) {
        const hn = head[c];
        if (hn === '') continue;
        if (TOTAL_COLS.has(hn)) continue;
        if (/合计|小计|总计/.test(hn)) continue;
        oldStoreCols.push({ col: c, name: hn });
      }
      // 商品行：第 2 行起 A 列非空，排除末行「合计」
      const curStoreNames = stores.filter(x => x != null && String(x).trim() !== '');
      const curProdNames = prods.map(x => x.name).filter(x => x && String(x).trim() !== '');
      // 门店列对齐：精确名先行，再用互包作弱匹配
      const colMap = []; const usedStores = new Set(); const deadStores = [];
      for (const oc of oldStoreCols) {
        let hit = curStoreNames.find(n => !usedStores.has(n) && n === oc.name);
        if (!hit) hit = curStoreNames.find(n => !usedStores.has(n) && (n.includes(oc.name) || oc.name.includes(n)));
        if (hit) { colMap.push({ col: oc.col, name: hit }); usedStores.add(hit); }
        else deadStores.push(oc.name);
      }
      const newStores = curStoreNames.filter(n => !usedStores.has(n));
      // 商品行对齐：旧表行名对到数据库商品名
      const prefill = {};
      const keptProducts = new Set(); const seenProducts = new Set(); const deadProducts = [];
      for (let r = 1; r < grid.length; r++) {
        const nm = String((grid[r] || [])[0] == null ? '' : grid[r][0]).trim();
        if (!nm || nm === '合计' || nm === '总计') continue;
        let hit = curProdNames.find(n => n === nm);
        if (!hit) hit = curProdNames.find(n => n.includes(nm) || nm.includes(n));
        if (!hit) { deadProducts.push(nm); continue; }
        seenProducts.add(hit);
        const src = grid[r] || [];
        const arr = []; let any = false;
        for (let i = 0; i < curStoreNames.length; i++) {
          const cm = colMap.find(x => x.name === curStoreNames[i]);
          let q = 0;
          if (cm) { const v = Number(src[cm.col]); q = (Number.isFinite(v) && v > 0) ? v : 0; }
          arr.push(q); if (q > 0) any = true;
        }
        if (any) { prefill[hit] = arr; keptProducts.add(hit); }
      }
      // 🔴 「新增商品」= 旧模板里根本没有的行。空行也算已存在，
      //    否则第二次同步又会把 100+ 个空行报成「新增」，经理看着以为没生效。
      const newProducts = curProdNames.filter(n => !seenProducts.has(n));
      const outBuf = xlsxUtil.buildOrderTemplate(curStoreNames, prods, prefill);
      // 同步结果写到响应头，前端下载后展示弹窗
      res.setHeader('X-TplSync', encodeURIComponent(JSON.stringify({
        newProducts, newStores, deadProducts, deadStores, kept: keptProducts.size, seen: seenProducts.size
      })));
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="order_template_synced.xlsx"',
        'Content-Length': outBuf.length
      });
      return res.end(outBuf);
    } catch (e) { return sendJSON(res, 400, { error: '同步失败：' + (e.message || e) }); }
  }
  // 开单模板导入：解析上传的 xlsx 并与本套账的客户/商品做模糊匹配（只解析，不落库）
  if (p === '/api/orders/parse' && method === 'POST') {
    if (!need('sale.create')) return;
    try {
      const buf = await getRawBody(req);
      if (!buf || !buf.length) return sendJSON(res, 400, { error: '文件是空的' });
      // R5：入口先校验 ZIP 魔数，旧 .xls / CSV 改名上传给明确报错
      if (buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4B) {
        return sendJSON(res, 400, { error: '文件不是有效的 .xlsx（ZIP 格式），请用 Excel 另存为 .xlsx 后重试' });
      }
      const customers = db.prepare("SELECT id,name FROM customers WHERE book_id=? AND name IS NOT NULL AND name<>''").all(bookId);
      const products = db.prepare("SELECT id,name,price,unit FROM products WHERE book_id=?").all(bookId);
      const r = await orderTable.parseOrderTable(buf, customers, products);
      if (!r.stores.length || !r.lines.length) {
        return sendJSON(res, 400, { error: '文件里没解析出有效的开单数据。请确保第一行是门店名（或产品名）、第一列是产品名（或门店名），数量填在对应单元格里；建议直接用「开单模板」下载标准模板填写。' });
      }
      return sendJSON(res, 200, r);
    } catch (e) { return sendJSON(res, 400, { error: '解析失败：' + (e.message || e) }); }
  }
  m = p.match(/^\/api\/orders\/(\d+)$/);
  if (m && method === 'GET') {
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    // 🔴 客户改 URL 里的订单号就能看别家的单 → 必须校验归属（多门店：查集合）
    if (isCustomer(ctx) && !custAllowed(ctx, o.customer_id)) {
      return sendJSON(res, 404, { error: '订单不存在' });
    }
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(m[1]);
    // 2026-10-15：老单是 barcode 加列之前开的，明细里没条码快照。
    // 用当前商品表回填，保证老订单也能打出条码。
    // 🔴🔴 2026-10-20：原来**只改返回值不写库** → 商品表后来改了条码，这张老单的条码也跟着变，
    //   违反「商品信息变动不影响历史已开出的订单」。
    //   ✅ 回填时**写回 order_items 冻结**：取到什么就是什么，之后商品表再改也不动这张老单。
    const missing = items.filter(it => it.product_id && !String(it.barcode || '').trim());
    if (missing.length) {
      try {
        const stmt = db.prepare('SELECT barcode FROM products WHERE id=? AND book_id=?');
        const upd = db.prepare('UPDATE order_items SET barcode=? WHERE id=?');
        for (const it of missing) {
          const p = stmt.get(it.product_id, bookId);
          if (p && String(p.barcode || '').trim()) { it.barcode = p.barcode; upd.run(p.barcode, it.id); }
        }
      } catch (e) { console.error('barcode freeze:', e.message); }
    }
    return sendJSON(res, 200, { order: o, items });
  }
  if (m && method === 'PUT') {
    if (!need('order.edit')) return;
    const b = await getBody(req);
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    if (b.discount != null && !Array.isArray(b.items)) {
      const discount = Math.min(1, Math.max(0.1, Number(b.discount) || 1));
      const payable = +(o.total * discount).toFixed(2);
      db.prepare('UPDATE orders SET discount=?, payable=? WHERE id=?').run(discount, payable, m[1]);
      return sendJSON(res, 200, { ok: true, discount, payable, total: o.total });
    }
    if (!Array.isArray(b.items) || !b.items.length) return sendJSON(res, 400, { error: '请至少包含一个商品' });
    if (!b.customer_id) return sendJSON(res, 400, { error: '请选择客户' });
    const cust = db.prepare('SELECT * FROM customers WHERE id=? AND book_id=?').get(b.customer_id, bookId);
    if (!cust) return sendJSON(res, 400, { error: '客户不存在' });
    const lines = []; let total = 0;
    // 🔴 编辑退货单时同样要保持负数口径：单据本身 status='returned' 就代表退货，
    // 客户端一律传正数量，服务端按 sign 翻负并沿用正确的库存方向。
    const isReturnEdit = o.status === 'returned';
    const sign = isReturnEdit ? -1 : 1;
    // 🔴🔴 2026-10-20 经理需求「商品信息变动不影响历史已开出的订单，该显示原来的信息就原来的信息」。
    //   场景：3 个月前开的单，商品名当时是「光明180ml轻巧包原味」，之后商品表改名成
    //   「光明180轻巧包原味」；今天编辑这张单（只想改数量）→ 旧实现 DELETE 明细后用
    //   **当前 products 表**重建 INSERT → 历史单的名字/规格/条码/成本全被改掉了。
    //   ✅ 正解：product_id 在**原单**里出现过 → 沿用原单快照；
    //      只有**新增**的行才取当前商品表。商品已从商品表删除也要保住这一行
    //      （否则编辑一次就静默吞掉门店买过的商品）。
    const prevRows = db.prepare('SELECT product_id, product_name, spec, barcode, unit, cost, price, orig_price, discount FROM order_items WHERE order_id=?').all(m[1]);
    const prevByPid = new Map();
    for (const pi of prevRows) if (pi.product_id != null && !prevByPid.has(pi.product_id)) prevByPid.set(pi.product_id, pi);
    // 🔴🔴 2026-10-30 经理需求：编辑退货单时金额+折扣也要按历史。
    //   历史来源优先级：① **原销售单明细**（return_of 指向的那张单，最权威）
    //                    ② 退货单自身明细快照（prev）③ 门店历史价 ④ 商品基础价。
    //   报文里的 it.price / it.discount 一律忽略（改价改折扣都改不动金额）。
    const retOrigByPid = new Map();
    if (isReturnEdit && o.return_of) {
      const _ro = db.prepare('SELECT product_id, price, orig_price, discount FROM order_items WHERE order_id=?').all(o.return_of);
      for (const r of _ro) if (r.product_id != null && !retOrigByPid.has(r.product_id)) retOrigByPid.set(r.product_id, r);
    }
    for (const it of b.items) {
      const pid = Number(it.product_id);
      const prev = prevByPid.get(pid) || null;
      const prod = db.prepare('SELECT * FROM products WHERE id=? AND book_id=?').get(pid, bookId);
      // 商品表里已经没有它了，但原单有 → 允许改（按原单快照走）
      if (!prod && !prev) return sendJSON(res, 400, { error: '商品不存在 id=' + it.product_id });
      const qty = Math.abs(Number(it.qty)); if (!(qty > 0)) return sendJSON(res, 400, { error: '数量无效' });
      // 单价兜底：优先报文 → 其次原单快照（折前价优先）→ 最后当前商品表
      const prevBase = prev ? (Number(prev.orig_price) > 0 ? Number(prev.orig_price) : Number(prev.price)) : 0;
      const fallbackPrice = prevBase > 0 ? prevBase : (prod ? Number(prod.price) || 0 : 0);
      let c;
      if (isReturnEdit) {
        // 🔴 退货单编辑：金额/折扣默认按历史快照（报文 price/discount 忽略）
        // 🔴 2026-11-03：折扣改为**可协商调整**（报文折扣 == 历史折扣 → 原样沿用历史成交价）
        const rp = resolveReturnPrice(bookId, b.customer_id, pid,
          prod ? (Number(prod.price) || 0) : 0,
          [retOrigByPid.get(pid) || null, prev]);
        c = returnLineEditable(rp, qty, it.discount, it.disc_changed === true);
      } else if (it.discount != null) {
        c = lineCalc(it.price !== undefined ? it.price : fallbackPrice, qty, it.discount);
      } else {
        const p0 = Number(it.price !== undefined ? it.price : fallbackPrice) || 0;
        c = { price: p0, orig_price: p0, discount: 1, subtotal: +(p0 * qty).toFixed(2) };
      }
      const subtotal = c.subtotal; total += subtotal;
      lines.push({ prod, prev, pid, product_id: pid, qty, price: c.price,
                   cost: prev ? (Number(prev.cost) || 0) : (Number(prod && prod.cost) || 0),
                   subtotal, discount: c.discount, orig_price: c.orig_price });
    }
    total = +total.toFixed(2);
    const discount = Math.min(1, Math.max(0.1, Number(b.discount) || 1));
    const payable = +(total * discount).toFixed(2);
    const totalSigned = +(total * sign).toFixed(2);
    const payableSigned = +(payable * sign).toFixed(2);
    const orig = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id=?').all(m[1]);
    db.exec('BEGIN');
    try {
      // 🔴 2026-10-15 修复库存方向 bug：这里原来写的是 `qty = qty - ?` 传旧 qty，
      // 等于把建单时的库存影响**再施加一次**（销售单双倍扣库存，退货单双倍回补）。
      // 建单时影响是 `inventory.qty += -sq`，所以撤销旧影响必须是 `+= +sq`。
      // 销售单：旧 qty=+2 → +2 回补；退货单：旧 qty=-2 → -2 扣回。方向自动正确。
      for (const r of orig) db.prepare('UPDATE inventory SET qty=qty+? WHERE product_id=?').run(r.qty, r.product_id);
      db.prepare('DELETE FROM order_items WHERE order_id=?').run(m[1]);
      for (const L of lines) {
        const sq = L.qty * sign;
        const ssub = +(L.subtotal * sign).toFixed(2);
        // 🔴 快照取值：原单有 → 一律沿用原单（name/spec/unit/cost）；
        //   只有**新增**的行才取当前商品表。barcode 例外：原单为空时取当前商品条码
        //   （老单开单时还没条码列，回填一次才能打条码；取到就落库冻结，见 GET 那段）。
        const pv = L.prev;
        const sName  = pv ? (pv.product_name || '') : (L.prod.name || '');
        const sSpec  = pv ? (pv.spec || '') : (L.prod.spec || '');
        const sUnit  = pv ? (pv.unit || '') : (L.prod.unit || '');
        const sBc    = pv ? (String(pv.barcode || '').trim() ? (pv.barcode || '') : (L.prod.barcode || ''))
                          : (L.prod.barcode || '');
        const pidUse = L.pid != null ? L.pid : L.prod.id;
        db.prepare('INSERT INTO order_items(book_id,order_id,product_id,product_name,spec,barcode,unit,qty,price,cost,subtotal,discount,orig_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(bookId, m[1], pidUse, sName, sSpec, sBc, sUnit, sq, L.price, L.cost, ssub, L.discount, L.orig_price);
        db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(-sq, pidUse);
      }
      // status 锁死为 returned，编辑退货单不能把它改成 paid
      db.prepare('UPDATE orders SET customer_id=?, customer_name=?, total=?, payable=?, discount=?, order_date=?, status=? WHERE id=?').run(cust.id, cust.name, totalSigned, payableSigned, discount, b.order_date || o.order_date || null, isReturnEdit ? 'returned' : (b.status || o.status || 'paid'), m[1]);
      db.exec('COMMIT');
      // 退货单不写历史价，避免污染下次开单取价
      if (!isReturnEdit) recordCustomerPrices(bookId, cust.id, lines, discount, +m[1]);
      return sendJSON(res, 200, { order_id: +m[1], total: totalSigned, discount, payable: payableSigned, is_return: isReturnEdit });
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  if (m && method === 'DELETE') {
    if (!need('order.delete')) return;
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    // 已生成退货单的销售单不能直接删，避免退货单悬空
    if (db.prepare('SELECT id FROM orders WHERE return_of=?').get(o.id)) {
      return sendJSON(res, 400, { error: '该订单已生成退货单，请先删除对应的退货单' });
    }
    const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id=?').all(o.id);
    // 撤销建单时的库存影响：建单是 `qty += -明细qty`，所以删除必须是 `qty += +明细qty`。
    // 明细 qty 本身带符号（销售单正、退货单负），所以两种单据方向自动正确，
    // 不需要再按 return_of 额外翻符号（那反而会错）。
    db.exec('BEGIN');
    try {
      for (const r of items) {
        db.prepare('UPDATE inventory SET qty=qty+?, updated_at=datetime(\'now\',\'localtime\') WHERE product_id=?')
          .run(r.qty, r.product_id);
      }
      db.prepare('DELETE FROM order_items WHERE order_id=?').run(o.id);
      db.prepare('DELETE FROM orders WHERE id=?').run(o.id);
      // 🔴🔴 删单必须清 customer_prices，但只清**本单涉及的商品**：
      //   写成 `WHERE customer_id=?` 是按门店整片删 → 删一张单就把该门店**全部商品**历史价清空。
      //   实测事故：回归测试删了 4 家门店的测试单 → 全库 6 门店历史价全清。
      const delPids = Array.from(new Set(items.map(r => r.product_id).filter(Boolean)));
      if (delPids.length) {
        const ph = delPids.map(() => '?').join(',');
        db.prepare('DELETE FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id IN (' + ph + ')').run(bookId, o.customer_id, ...delPids);
      }
      db.exec('COMMIT');
      return sendJSON(res, 200, { ok: true });
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  // 批量删除订单
  if (p === '/api/orders/delete-batch' && method === 'POST') {
    if (!need('order.delete')) return;
    const b = await getBody(req).catch(() => ({}));
    const ids = Array.isArray(b.ids) ? b.ids.map(n => parseInt(n, 10)).filter(n => isFinite(n) && n > 0) : [];
    if (!ids.length) return sendJSON(res, 400, { error: 'ids 无效' });
    let deleted = 0; const skipped = [];
    for (const id of ids) {
      const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(id, bookId);
      if (!o) { skipped.push({ id, reason: '订单不存在' }); continue; }
      if (db.prepare('SELECT id FROM orders WHERE return_of=?').get(o.id)) { skipped.push({ id, reason: '已生成退货单' }); continue; }
      const items = db.prepare('SELECT product_id, qty FROM order_items WHERE order_id=?').all(o.id);
      // 同上：直接用带符号的明细 qty 撤销库存，不再按 return_of 翻符号
      db.exec('BEGIN');
      try {
        for (const r of items) db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(r.qty, r.product_id);
        db.prepare('DELETE FROM order_items WHERE order_id=?').run(o.id);
        db.prepare('DELETE FROM orders WHERE id=?').run(o.id);
        // 🔴 同上：只清本单涉及的商品，不能按门店整片删
        const delPids = Array.from(new Set(items.map(r => r.product_id).filter(Boolean)));
        if (delPids.length) {
          const ph = delPids.map(() => '?').join(',');
          db.prepare('DELETE FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id IN (' + ph + ')').run(bookId, o.customer_id, ...delPids);
        }
        db.exec('COMMIT');
        deleted++;
      } catch (e) { db.exec('ROLLBACK'); skipped.push({ id, reason: String(e.message || e) }); }
    }
    return sendJSON(res, 200, { ok: true, deleted, skipped });
  }
  m = p.match(/^\/api\/orders\/(\d+)\/return$/);
  if (m && method === 'POST') {
    if (!need('order.return')) return;
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    if (o.status === 'returned') return sendJSON(res, 400, { error: '退货单不能再退' });
    if (db.prepare('SELECT id FROM orders WHERE return_of=?').get(o.id)) return sendJSON(res, 400, { error: '该订单已退货' });
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    const pay = o.payable != null ? o.payable : o.total;
    const t = new Date();
    const ymd = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    const rno = genReturnNo(bookId);
    db.exec('BEGIN');
    try {
      // 🔴 2026-11-04 提成归集：退货单必须带 placed_by（沿用**原单**经手人），
      //    否则退货毛利没有归属 → 「减退货」算不到人头上。
      const ri = db.prepare("INSERT INTO orders(book_id,order_no,customer_id,customer_name,total,payable,discount,order_date,status,remark,return_of,placed_by,placed_by_role,placed_by_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(bookId, rno, o.customer_id, o.customer_name, -o.total, -pay, o.discount != null ? o.discount : 1, ymd, 'returned', '销售退货 ' + o.order_no, o.id, o.placed_by != null ? o.placed_by : ctx.account.id, o.placed_by_role || '', o.placed_by_name || '');
      const rid = ri.lastInsertRowid;
      // 退货单沿用**原单**的仓库/经手人（管家婆同款：退货回哪个仓、算谁的）
      try {
        db.prepare('UPDATE orders SET warehouse_id=?, warehouse_name=?, handler_id=?, handler_name=? WHERE id=?')
          .run(o.warehouse_id || null, o.warehouse_name || null, o.handler_id || null, o.handler_name || null, rid);
      } catch (e) {}
      for (const it of items) {
        // 🔴🔴 2026-10-30 修：这里原来只插 11 列，**漏掉 discount / orig_price** →
        //   整张退货单的历史单品折扣彻底丢库（经理报「退货折扣没按历史」的直接实锤）。
        //   现在补齐：折前价 + 单品折扣取原单快照（老单无 orig_price 时退回 price、折扣按 1），
        //   成交价沿用原单已存的 price（历史金额原样，绝不重算）。
        const rp = resolveReturnPrice(bookId, o.customer_id, it.product_id, 0, [it]);
        db.prepare('INSERT INTO order_items(book_id,order_id,product_id,product_name,spec,barcode,unit,qty,price,cost,subtotal,discount,orig_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(bookId, rid, it.product_id, it.product_name, it.spec, it.barcode || '', it.unit, -it.qty, rp.price, it.cost || 0, -it.subtotal, rp.discount, rp.orig_price);
        if (it.product_id) db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(it.qty, it.product_id);
      }
      db.exec('COMMIT');
      return sendJSON(res, 200, { order_id: rid, order_no: rno });
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  // 可退数量查询：每个商品的 原单数量 / 已退数量 / 还剩可退
  // 🔴 前端退货弹窗必须显示真实可退量，否则业务员会把数量填到超退才被服务端 400 拦下。
  //   已退 = 该商品在 return_of=原单id 的所有退货单里的 qty 绝对值之和。
  m = p.match(/^\/api\/orders\/(\d+)\/returnable$/);
  if (m && method === 'GET') {
    if (!need('order.return')) return;
    const o = db.prepare('SELECT id FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    const rows = db.prepare(`
      SELECT oi.product_id, oi.product_name, oi.spec, oi.unit, oi.qty AS orig_qty, oi.price,
             COALESCE((SELECT SUM(ABS(r.qty)) FROM order_items r JOIN orders ro ON ro.id=r.order_id
                        WHERE ro.return_of=? AND r.product_id=oi.product_id), 0) AS already
      FROM order_items oi WHERE oi.order_id=? ORDER BY oi.id`).all(o.id, o.id);
    return sendJSON(res, 200, {
      items: rows.map(r => ({
        product_id: r.product_id, product_name: r.product_name, spec: r.spec, unit: r.unit,
        orig_qty: Number(r.orig_qty) || 0, price: Number(r.price) || 0,
        already_returned: Number(r.already) || 0,
        remaining: +((Number(r.orig_qty) || 0) - (Number(r.already) || 0)).toFixed(3),
      })),
    });
  }
  // 部分退货：像开单一样逐项选商品/数量/单价，生成退货单（可多次，累计不超原单数量）
  m = p.match(/^\/api\/orders\/(\d+)\/return-items$/);
  if (m && method === 'POST') {
    if (!need('order.return')) return;
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!o) return sendJSON(res, 404, { error: '订单不存在' });
    if (o.status === 'returned') return sendJSON(res, 400, { error: '退货单不能再退' });
    const b = await getBody(req).catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return sendJSON(res, 400, { error: '请至少选择一个退货商品' });
    const origItems = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    const byPid = new Map(origItems.map(it => [it.product_id, it]));
    const lines = []; let total = 0;
    for (const it of items) {
      const pid = Number(it.product_id);
      const orig = byPid.get(pid);
      if (!orig) return sendJSON(res, 400, { error: '商品不在原订单中 id=' + pid });
      const qty = Number(it.qty);
      if (!(qty > 0)) return sendJSON(res, 400, { error: '退货数量无效' });
      // 累计该商品已退数量（退货单 order_items.qty 存负值，取绝对值求和）
      const row = db.prepare("SELECT COALESCE(SUM(ABS(oi.qty)),0) AS s FROM order_items oi JOIN orders o2 ON o2.id=oi.order_id WHERE o2.return_of=? AND oi.product_id=?").get(o.id, pid);
      const already = row ? (Number(row.s) || 0) : 0;
      const remaining = +(orig.qty - already).toFixed(3);
      if (qty > remaining + 1e-9) return sendJSON(res, 400, { error: '退货数量超过可退数量: ' + orig.product_name + ' (已退 ' + already + ', 剩 ' + remaining + ')' });
      // 🔴🔴 2026-10-30 修：原来 `it.price !== undefined ? it.price : orig.price` → 报文可改价。
      //   现在强制按**原销售单明细的历史快照**算：成交单价 = 原单已存的成交价（历史金额原样），
      //   折前价 = orig.orig_price（老单退回 orig.price），单品折扣 = orig.discount（自洽才保留）。
      const rp = resolveReturnPrice(bookId, o.customer_id, pid, 0, [orig]);
      const c = returnLineCalc(rp, qty);
      const price = c.price;
      const subtotal = c.subtotal; total += subtotal;
      lines.push({ orig, qty, price, subtotal, rp });
    }
    total = +total.toFixed(2);
    const discount = o.discount != null ? o.discount : 1;
    const payable = +(total * discount).toFixed(2);
    const t = new Date();
    const ymd = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    const rno = genReturnNo(bookId);
    db.exec('BEGIN');
    try {
      // 🔴 同上：部分退货也要把毛利红冲归到原单经手人
      const ri = db.prepare("INSERT INTO orders(book_id,order_no,customer_id,customer_name,total,payable,discount,order_date,status,remark,return_of,placed_by,placed_by_role,placed_by_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(bookId, rno, o.customer_id, o.customer_name, -total, -payable, discount, ymd, 'returned', '销售退货 ' + o.order_no, o.id, o.placed_by != null ? o.placed_by : ctx.account.id, o.placed_by_role || '', o.placed_by_name || '');
      const rid = ri.lastInsertRowid;
      // 退货单沿用**原单**的仓库/经手人（管家婆同款：退货回哪个仓、算谁的）
      try {
        db.prepare('UPDATE orders SET warehouse_id=?, warehouse_name=?, handler_id=?, handler_name=? WHERE id=?')
          .run(o.warehouse_id || null, o.warehouse_name || null, o.handler_id || null, o.handler_name || null, rid);
      } catch (e) {}
      for (const L of lines) {
        // 🔴 折扣/折前价统一取 resolveReturnPrice 的结果（快照优先 → 门店历史价 → 商品价）
        db.prepare("INSERT INTO order_items(book_id,order_id,product_id,product_name,spec,barcode,unit,qty,price,cost,subtotal,discount,orig_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(bookId, rid, L.orig.product_id, L.orig.product_name, L.orig.spec, L.orig.barcode || '', L.orig.unit, -L.qty, L.price, L.orig.cost || 0, -L.subtotal, L.rp.discount, L.rp.orig_price);
        if (L.orig.product_id) db.prepare("UPDATE inventory SET qty=qty+?, updated_at=datetime('now','localtime') WHERE product_id=?").run(L.qty, L.orig.product_id);
      }
      db.exec('COMMIT');
      return sendJSON(res, 200, { order_id: rid, order_no: rno });
    } catch (e) { db.exec('ROLLBACK'); return sendJSON(res, 500, { error: String(e.message || e) }); }
  }
  // ================= 应收应付 / 货款往来（2026-10-17，参照管家婆「挂账+收款核销」） =================
  // 🔴 三条铁律，改这块前务必先读：
  //  1) 订单金额（orders.payable/total）**永远不改**。抹零走 payments.discount 单独记账。
  //  2) 已收金额只存在 orders.settled（这张单被核销掉多少）和 payments（每次收款单）。
  //  3) 欠款 = Σ正向 payable − Σ已收 settled − |退货额|。
  //     🔴 退货单（status='returned'）**必须计入欠款**（经理 2026-10-18 报修：
  //     「退货金额没有计算进客户的货款计算中」）。它 payable 为负，代表冲减债权。
  //     正确拆法：待收清单只列 due>0 的正向单，退货额由 returnCredit() 单独汇总后抵减。

  // 该门店未结清单里的「退货抵减额」：退货单 payable 是负数，代表这笔钱本来就不用收了，
  // 它必须从该门店的欠款里减掉。
  // 🔴 2026-10-18 经理报「退货金额没有计算进客户的货款计算中」。真根因：下面
  //    unsettledOrders 和 /api/ar/summary 都写了 status<>'returned' 把退货单整单排除，
  //    于是退货的负金额从头到尾没参与任何计算 —— 代码注释 L1523 写的
  //    「退货单 payable 是负数，会自动抵减欠款，不要额外特殊处理」**与实际 SQL 矛盾**。
  //    实测：万家便利店-4店 退货 -120.24，欠款却显示 770.70（应为 650.46）。
  // ✅ 正确拆法（别把退货单塞进待收清单）：
  //    · 待收清单只列**正向**欠款单（due>0），退货单 due 为负，本来也不该让人去收款；
  //    · 退货的负金额单独汇总成 return_credit，在欠款总额里减掉。
  function returnCredit(book, cid) {
    const r = db.prepare("SELECT COALESCE(SUM(COALESCE(payable, total)), 0) AS c"
      + " FROM orders WHERE book_id=? AND customer_id=? AND status='returned'").get(book, cid);
    return +(Number(r && r.c) || 0).toFixed(2);   // 负数
  }

  // 该门店的未结清单（开单日期升序 —— 管家婆「自动分配」就是最早优先）
  // 🔴 下面显式要求 due > 0.005：退货单 payable 为负，绝不能出现在「待收清单」里
  //    让业务员去收款。原代码靠「settled(0) < due(负)-0.005 天然不成立」而侥幸排除，
  //    那是隐式行为 —— 一旦将来给退货单补 settled 就会漏进来，这里写死更稳。
  function unsettledOrders(book, cid) {
    return db.prepare(`
      SELECT id, order_no, order_date, created_at, total, payable, discount, settled, customer_name,
             COALESCE(payable, total) AS due
      FROM orders
      WHERE book_id=? AND customer_id=? AND status<>'returned'
        AND COALESCE(payable,total) > 0.005
        AND COALESCE(settled,0) < COALESCE(payable,total) - 0.005
      ORDER BY COALESCE(date(order_date), date(created_at)) ASC, id ASC
    `).all(book, cid);
  }
  function settleState(o) {
    const due = +(Number(o.due != null ? o.due : (o.payable != null ? o.payable : o.total)) || 0).toFixed(2);
    const paid = +(Number(o.settled) || 0).toFixed(2);
    const left = +(due - paid).toFixed(2);
    return { due, paid, left, st: left <= 0.005 ? 'settled' : (paid > 0.005 ? 'partial' : 'unpaid') };
  }
  function termOf(book, cid) {
    const r = db.prepare('SELECT term_days FROM customer_terms WHERE book_id=? AND customer_id=?').get(book, cid);
    return r && Number(r.term_days) > 0 ? Number(r.term_days) : 30;   // 默认账期 30 天
  }
  // 距开单天数：order_date 优先，退回 created_at
  function daysSince(o) {
    const s = (o.order_date || (o.created_at || '')).slice(0, 10);
    if (!s) return 0;
    const t0 = new Date(s + 'T00:00:00');
    if (isNaN(t0)) return 0;
    const t1 = new Date(); t1.setHours(0, 0, 0, 0);
    return Math.max(0, Math.round((t1 - t0) / 86400000));
  }

  // GET /api/ar/unsettled?customer_id=N  → 该门店未结清单（收款弹窗用）
  if (p === '/api/ar/unsettled' && method === 'GET') {
    if (!need('ar.view')) return;
    // 🔴 客户：传入的 customer_id 只在他授权范围内才认，否则回落默认门店（传别家 id 也看不到）
    const cid = isCustomer(ctx) ? custTarget(ctx, u.searchParams.get('customer_id')) : Number(u.searchParams.get('customer_id'));
    if (!cid) return sendJSON(res, 400, { error: '缺少 customer_id' });
    const rows = unsettledOrders(bookId, cid).map(o => {
      const st = settleState(o); const days = daysSince(o); const term = termOf(bookId, cid);
      return {
        order_id: o.id, order_no: o.order_no,
        order_date: o.order_date || (o.created_at || '').slice(0, 10),
        due: st.due, paid: st.paid, left: st.left, state: st.st,
        days, term, overdue: st.left > 0.005 && days > term,
      };
    });
    // 🔴 2026-10-18：total_left 是「待收单据未结合计」。欠款总额必须再减掉退货抵减额，
    //    否则收款弹窗顶部显示的数字会和客户页/报表页对不上（同一个门店三个地方三个数）。
    const rc = returnCredit(bookId, cid);
    const leftSum = +rows.reduce((a, r) => a + r.left, 0).toFixed(2);
    return sendJSON(res, 200, {
      customer_id: cid, term_days: termOf(bookId, cid),
      total_left: leftSum,
      return_credit: rc,
      debt: +(leftSum + rc).toFixed(2),
      orders: rows,
    });
  }

  // POST /api/ar/pay  → 收款单（选门店 + 实收 + 优惠 + 核销明细）
  // body: { customer_id, amount, discount?, method?, pay_date?, remark?, items:[{order_id, amount, discount?}] }
  if (p === '/api/ar/pay' && method === 'POST') {
    if (!need('ar.edit')) return;
    const b = await getBody(req).catch(() => ({}));
    const cid = Number(b.customer_id);
    const cust = db.prepare('SELECT * FROM customers WHERE id=? AND book_id=?').get(cid, bookId);
    if (!cust) return sendJSON(res, 400, { error: '客户不存在' });

    const amount = Math.abs(Number(b.amount) || 0);
    const discount = Math.abs(Number(b.discount) || 0);
    if (!(amount > 0) && !(discount > 0)) {
      return sendJSON(res, 400, { error: '请填写收款金额或优惠金额' });
    }
    const items = Array.isArray(b.items) ? b.items : [];
    if (!items.length) return sendJSON(res, 400, { error: '请至少核销一张单' });

    const t = new Date();
    const ymd = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');

    // 🔴🔴 事务外先把所有明细校验完，再开事务。
    //    原因：node:sqlite 是单连接，事务里任何 `return sendJSON(...)` 都会跳过 ROLLBACK，
    //    留下一个悬挂事务 → 整个数据库被锁 → 后所有请求 "database is locked"。
    //    这个坑踩过一次（校验放在 BEGIN 里面），别再放回去。
    const lines = [];
    let vSumAmt = 0, vSumDis = 0;
    for (const it of items) {
      const oid = Number(it.order_id);
      const o = db.prepare('SELECT * FROM orders WHERE id=? AND book_id=? AND customer_id=?').get(oid, bookId, cid);
      if (!o || o.status === 'returned') {
        return sendJSON(res, 400, { error: '订单不存在或已退货：' + oid });
      }
      const st = settleState({ due: o.payable != null ? o.payable : o.total, settled: o.settled });
      const a = Math.abs(Number(it.amount) || 0);
      const d = Math.abs(Number(it.discount) || 0);
      if (a + d > st.left + 0.005) {
        return sendJSON(res, 400, {
          error: '核销金额超过该单未结清金额：' + o.order_no +
                 '（未结 ' + st.left.toFixed(2) + '，本次填 ' + (a + d).toFixed(2) + '）'
        });
      }
      lines.push({ o, oid, a, d });
      vSumAmt += a; vSumDis += d;
    }

    const pay_no = nextSeqNo('SK', 'payments', 'pay_no');
    db.exec('BEGIN');
    try {
      const pi = db.prepare(`INSERT INTO payments(book_id,pay_no,customer_id,customer_name,amount,discount,method,pay_date,remark,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(bookId, pay_no, cid, cust.name, amount, discount,
             String(b.method || '现金'), b.pay_date || ymd, String(b.remark || ''), ctx.account.id);
      const pid = Number(pi.lastInsertRowid);

      for (const L of lines) {
        const o = L.o;
        db.prepare(`INSERT INTO payment_items(book_id,payment_id,order_id,order_no,amount,discount) VALUES(?,?,?,?,?,?)`)
          .run(bookId, pid, L.oid, o.order_no, L.a, L.d);
        // 🔴 settled 累加「实收+优惠」：优惠也算这笔单结清了（业务员让步换结清），
        //    但金额永远不写回订单，只体现在 payments.discount。
        const ns = +(Number(o.settled) || 0) + L.a + L.d;
        // 🔴🔴 只回写 settled，绝不碰 orders.status：
        //    status 是「这张单开出来时收没收款」的原始语义（paid / returned），
        //    结清状态一律由 settled 推导（settleState），否则：
        //    ① 撤销收款会把原 paid 错改成 unpaid/partial，污染开单语义；
        //    ② 订单列表「已付款」标签会随收款动作乱跳。
        db.prepare("UPDATE orders SET settled=? WHERE id=?").run(+ns.toFixed(2), L.oid);
      }

      // 明细合计与表头对不上时按明细为准（前端四舍五入常差 1 分）
      const finalAmt = Math.abs(vSumAmt) > 0 ? +vSumAmt.toFixed(2) : amount;
      const finalDis = Math.abs(vSumDis) > 0 ? +vSumDis.toFixed(2) : discount;
      db.prepare('UPDATE payments SET amount=?, discount=? WHERE id=?').run(finalAmt, finalDis, pid);
      db.exec('COMMIT');

      const after = db.prepare("SELECT COUNT(*) n FROM orders WHERE book_id=? AND customer_id=? AND status<>?"
        + " AND COALESCE(payable,total) > 0.005 AND COALESCE(settled,0) < COALESCE(payable,total)-0.005")
        .get(bookId, cid, 'returned');
      return sendJSON(res, 200, { payment_id: pid, pay_no, amount: finalAmt, discount: finalDis, unsettled_left: after.n });
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { }
      return sendJSON(res, 500, { error: String(e.message || e) });
    }
  }

  // DELETE /api/ar/pay/:id  → 撤销一张收款单（把核销金额退回 orders.settled）
  m = p.match(/^\/api\/ar\/pay\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (!need('ar.edit')) return;
    const pid = Number(m[1]);
    const pay = db.prepare('SELECT * FROM payments WHERE id=? AND book_id=?').get(pid, bookId);
    if (!pay) return sendJSON(res, 404, { error: '收款单不存在' });
    db.exec('BEGIN');
    try {
      const its = db.prepare('SELECT * FROM payment_items WHERE payment_id=?').all(pid);
      for (const it of its) {
        const o = db.prepare('SELECT * FROM orders WHERE id=?').get(it.order_id);
        if (!o) continue;
        const ns = Math.max(0, +((Number(o.settled) || 0) - (Number(it.amount) || 0) - (Number(it.discount) || 0)).toFixed(2));
        // 🔴 同上：撤销只退 settled，不动 orders.status
        db.prepare("UPDATE orders SET settled=? WHERE id=?").run(ns, it.order_id);
      }
      db.prepare('DELETE FROM payment_items WHERE payment_id=?').run(pid);
      db.prepare('DELETE FROM payments WHERE id=?').run(pid);
      db.exec('COMMIT');
      return sendJSON(res, 200, { ok: true, pay_no: pay.pay_no });
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { }
      return sendJSON(res, 500, { error: String(e.message || e) });
    }
  }

  // GET /api/ar/summary → 全部门店欠款汇总（报表中心用）
  if (p === '/api/ar/summary' && method === 'GET') {
    if (!need('ar.view')) return;
    // 🔴 2026-10-18：这里原来也是 `status<>'returned'`，退货的负金额被整单排除 →
    //    客户欠款虚高（万家便利店-4店 退货 -120.24 却不扣）。
    // ✅ 正解：SUM 里不再按 status 过滤，退货单的负 payable 自然抵减总应收。
    //    COUNT 只数正向单（退货不该计入「N 张单」），单列一个 return_orders。
    const rows = db.prepare(""
      + "SELECT o.customer_id, o.customer_name,"
      + " SUM(CASE WHEN o.status<>'returned' THEN 1 ELSE 0 END) AS n,"
      + " SUM(CASE WHEN o.status='returned' THEN 1 ELSE 0 END) AS return_orders,"
      + " COALESCE(SUM(CASE WHEN o.status<>'returned' THEN COALESCE(o.payable,o.total) ELSE 0 END),0) AS total_due,"
      + " COALESCE(SUM(CASE WHEN o.status='returned' THEN COALESCE(o.payable,o.total) ELSE 0 END),0) AS return_total,"
      + " COALESCE(SUM(COALESCE(o.settled,0)),0) AS total_paid"
      + " FROM orders o WHERE o.book_id=?"
      + " GROUP BY o.customer_id, o.customer_name"
    ).all(bookId);
    const list = rows.map(r => {
      const term = termOf(bookId, r.customer_id);
      const us = unsettledOrders(bookId, r.customer_id);
      let overdueN = 0, maxDays = 0;
      us.forEach(o => { const d = daysSince(o); if (d > term) overdueN++; if (d > maxDays) maxDays = d; });
      const due = +r.total_due.toFixed(2);
      const ret = +r.return_total.toFixed(2);      // 负数
      const debt = +(due + ret - r.total_paid).toFixed(2);
      return {
        customer_id: r.customer_id, customer_name: r.customer_name,
        orders: r.n, unsettled: us.length,
        // return_orders / return_total 单列出来，前端可显示「含退货冲减 ¥X」
        return_orders: r.return_orders, return_total: ret,
        total_due: due, total_paid: +r.total_paid.toFixed(2),
        debt,
        term_days: term, overdue_orders: overdueN, max_days: maxDays,
      };
      // 🔴 debt 可以是**负数**（退货冲减后客户反而欠我们钱 / 我们欠他），
      //    所以过滤条件不能只写 `debt > 0.005`，否则预收门店会被整行丢掉。
    }).filter(r => r.debt > 0.005 || r.unsettled > 0 || r.debt < -0.005)
      // 🔴 客户：只留他负责门店的那几行，绝不暴露其它门店的欠款
      .filter(r => !isCustomer(ctx) || ((ctx.customerIds || []).indexOf(Number(r.customer_id)) >= 0))
      .sort((a, b) => b.debt - a.debt);
    return sendJSON(res, 200, {
      rows: list,
      total_debt: +list.reduce((a, r) => a + r.debt, 0).toFixed(2),
      total_overdue: list.reduce((a, r) => a + r.overdue_orders, 0),
    });
  }

  // GET /api/ar/aging → 账龄分析（30天以内 / 31-60 / 61-90 / 90天以上）
  if (p === '/api/ar/aging' && method === 'GET') {
    if (!need('ar.view')) return;
    const cid = isCustomer(ctx) ? 0 : Number(u.searchParams.get('customer_id'));
    const buckets = { d30: 0, d60: 0, d90: 0, d90p: 0 };
    const c30 = { n: 0, amt: 0 }, c60 = { n: 0, amt: 0 }, c90 = { n: 0, amt: 0 }, c90p = { n: 0, amt: 0 };
    // 🔴 客户（多门店）：传 customer_id 也只在他授权范围内认；不传则汇总他负责的**全部**门店
    const cIds = isCustomer(ctx)
      ? (custAllowed(ctx, u.searchParams.get('customer_id'))
          ? [Number(u.searchParams.get('customer_id'))]
          : (ctx.customerIds || []))
      : [];
    const targets = isCustomer(ctx)
      ? cIds.map(i => ({ customer_id: i }))
      : (cid ? [{ customer_id: cid }] : [
        // 🔴 不按 status 过滤目标客户：只有退货单、没有正向单据的门店，
        //    其退货抵减额也必须体现（否则账龄 total 与 summary 对不上）。
        ...db.prepare('SELECT DISTINCT customer_id FROM orders WHERE book_id=?').all(bookId)
      ]);
    const detail = [];
    for (const t of targets) {
      unsettledOrders(bookId, t.customer_id).forEach(o => {
        const st = settleState(o); const d = daysSince(o);
        const b = d <= 30 ? c30 : d <= 60 ? c60 : d <= 90 ? c90 : c90p;
        b.n++; b.amt += st.left;
        detail.push({
          order_id: o.id, order_no: o.order_no, customer_id: t.customer_id,
          customer_name: o.customer_name, left: st.left, days: d,
          order_date: o.order_date || (o.created_at || '').slice(0, 10),
          overdue: d > termOf(bookId, t.customer_id),
        });
      });
    }
    detail.sort((a, b) => b.days - a.days);
    // 🔴 账龄桶只装正向未结单（退货 due 为负不该占一个桶），但**总额必须减掉退货抵减**，
    //    否则这里显示的「欠款总额」会比 /api/ar/summary 大，两页对不上。
    // 🔴 客户（多门店）：退货抵减只能汇总他负责的门店，绝不能给全店合计（那等于泄露别家经营数据）。
    const rcNum = isCustomer(ctx)
      ? (cIds.length ? +cIds.reduce((s, i) => s + returnCredit(bookId, i), 0).toFixed(2) : 0)
      : (cid ? returnCredit(bookId, cid)
             : Number((db.prepare("SELECT COALESCE(SUM(COALESCE(payable,total)),0) AS c FROM orders WHERE book_id=? AND status='returned'").get(bookId) || {}).c) || 0);
    const returnCreditTotal = +rcNum.toFixed(2);
    return sendJSON(res, 200, {
      return_credit: returnCreditTotal,
      buckets: [
        { label: '30 天以内', n: c30.n, amt: +c30.amt.toFixed(2) },
        { label: '31-60 天', n: c60.n, amt: +c60.amt.toFixed(2) },
        { label: '61-90 天', n: c90.n, amt: +c90.amt.toFixed(2) },
        { label: '90 天以上', n: c90p.n, amt: +c90p.amt.toFixed(2) },
      ],
      total: +(detail.reduce((a, r) => a + r.left, 0) + returnCreditTotal).toFixed(2),
      detail: cid ? detail : detail.slice(0, 200),
    });
  }

  // GET /api/ar/payments?customer_id=N → 收款流水
  if (p === '/api/ar/payments' && method === 'GET') {
    if (!need('ar.view')) return;
    // 🔴 客户（多门店）：cid 为空时**绝不能落到「全部流水」分支** —— 那等于把全店收款流水抖出来。
    //    一律用授权门店集合做 IN 查询。
    if (isCustomer(ctx)) {
      const ids = ctx.customerIds || [];
      if (!ids.length) return sendJSON(res, 200, { rows: [], total_in: 0, total_discount: 0 });
      const ph = ids.map(() => '?').join(',');
      const rws = db.prepare('SELECT * FROM payments WHERE book_id=? AND customer_id IN (' + ph + ') ORDER BY id DESC LIMIT 200').all(bookId, ...ids);
      return sendJSON(res, 200, {
        rows: rws.map(r => ({ ...r, total: +(Number(r.amount) + Number(r.discount)).toFixed(2) })),
        total_in: +rws.reduce((a, r) => a + (Number(r.amount) || 0), 0).toFixed(2),
        total_discount: +rws.reduce((a, r) => a + (Number(r.discount) || 0), 0).toFixed(2),
      });
    }
    const cid = Number(u.searchParams.get('customer_id')) || 0;
    const rows = cid
      ? db.prepare('SELECT * FROM payments WHERE book_id=? AND customer_id=? ORDER BY id DESC LIMIT 200').all(bookId, cid)
      : db.prepare('SELECT * FROM payments WHERE book_id=? ORDER BY id DESC LIMIT 200').all(bookId);
    return sendJSON(res, 200, {
      rows: rows.map(r => ({ ...r, total: +(Number(r.amount) + Number(r.discount)).toFixed(2) })),
      total_in: +rows.reduce((a, r) => a + (Number(r.amount) || 0), 0).toFixed(2),
      total_discount: +rows.reduce((a, r) => a + (Number(r.discount) || 0), 0).toFixed(2),
    });
  }

  // POST /api/ar/term  → 设置门店账期天数（默认 30）
  if (p === '/api/ar/term' && method === 'POST') {
    if (!need('ar.edit')) return;
    const b = await getBody(req).catch(() => ({}));
    const cid = Number(b.customer_id);
    if (!db.prepare('SELECT id FROM customers WHERE id=? AND book_id=?').get(cid, bookId)) {
      return sendJSON(res, 400, { error: '客户不存在' });
    }
    const d = Number(b.term_days);
    if (!isFinite(d) || d < 0 || d > 365) return sendJSON(res, 400, { error: '账期需在 0-365 天之间' });
    db.prepare(`INSERT INTO customer_terms(book_id,customer_id,term_days,remark) VALUES(?,?,?,?)
      ON CONFLICT(customer_id) DO UPDATE SET term_days=excluded.term_days,
      remark=excluded.remark, updated_at=datetime('now','localtime')`)
      .run(bookId, cid, Math.round(d), String(b.remark || ''));
    return sendJSON(res, 200, { customer_id: cid, term_days: Math.round(d) });
  }

  // ---------- 报表中心：商品排行 / 门店排行 / 库存预警 ----------
  // GET /api/report/products?from&to
  if (p === '/api/report/products' && method === 'GET') {
    if (!need('analysis.view')) return;
    const from = u.searchParams.get('from') || '', to = u.searchParams.get('to') || '';
    const w = []; const a = [bookId];
    if (from) { w.push('date(COALESCE(o.order_date,o.created_at))>=?'); a.push(from); }
    if (to) { w.push('date(COALESCE(o.order_date,o.created_at))<=?'); a.push(to); }
    const wh = w.length ? ' AND ' + w.join(' AND ') : '';
    // 🔴🔴 GROUP BY 只按 product_id：商品名/规格/单位会变（改名、改规格），
    //   放进 GROUP BY 会把同一个 product_id **拆成多组**，销量被割裂。
    //   显示用的名称/规格/单位统一取区间内**最新**明细的快照。
    const rows = db.prepare(`
      SELECT oi.product_id,
             SUM(oi.qty) qty, SUM(oi.subtotal) sales,
             SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty) profit
      FROM order_items oi JOIN orders o ON o.id=oi.order_id
      WHERE o.book_id=? ${wh}
      GROUP BY oi.product_id ORDER BY sales DESC LIMIT 200`).all(...a);
    const snap = latestItemSnapshots(bookId, rows.map(r => r.product_id), wh, a.slice(1));
    return sendJSON(res, 200, rows.map(r => {
      const sn = snap.get(r.product_id) || {};
      return { ...r, product_name: sn.product_name || '', spec: sn.spec || '',
               unit: sn.unit || '', barcode: sn.barcode || '',
               qty: r.qty || 0, sales: +(r.sales || 0).toFixed(2), profit: +(r.profit || 0).toFixed(2) };
    }));
  }

  // GET /api/report/stores?from&to
  // ================= 资金管理（2026-11-04，参考管家婆） =================
  //  🔴 只查自己套账；金额恒正数，方向靠 direction 区分。
  if (p === '/api/funds' && method === 'GET') {
    if (!need('fund.view')) return;
    const from = String(u.searchParams.get('from') || '').trim();
    const to = String(u.searchParams.get('to') || '').trim();
    const dir = String(u.searchParams.get('direction') || '').trim();
    const where = ['book_id=?'], args = [bookId];
    if (from) { where.push('date(fund_date)>=date(?)'); args.push(from); }
    if (to) { where.push('date(fund_date)<=date(?)'); args.push(to); }
    if (dir === 'in' || dir === 'out') { where.push('direction=?'); args.push(dir); }
    const rows = db.prepare('SELECT * FROM fund_records WHERE ' + where.join(' AND ') + ' ORDER BY date(fund_date) DESC, id DESC LIMIT 500').all(...args);
    const sum = db.prepare("SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE 0 END),0) income, COALESCE(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),0) expense FROM fund_records WHERE " + where.join(' AND ')).get(...args);
    return sendJSON(res, 200, {
      rows, income: +(sum.income || 0).toFixed(2), expense: +(sum.expense || 0).toFixed(2),
      net: +((sum.income || 0) - (sum.expense || 0)).toFixed(2)
    });
  }
  if (p === '/api/funds' && method === 'POST') {
    if (!need('fund.edit')) return;
    const b = await getBody(req);
    const d = String(b.fund_date || '').trim();
    const dir = b.direction === 'in' ? 'in' : (b.direction === 'out' ? 'out' : '');
    const amt = Number(b.amount);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !dir || !(amt > 0))
      return sendJSON(res, 400, { error: '日期(YYYY-MM-DD)、收支方向、正数金额必填' });
    // 🔴 离线重传幂等：带 client_fund_id 且库里已有 → 直接返回旧 id，绝不记第二笔
    const cid = String(b.client_fund_id || '').trim();
    if (cid) {
      const ex = db.prepare('SELECT id FROM fund_records WHERE book_id=? AND client_fund_id=?').get(bookId, cid);
      if (ex) return sendJSON(res, 200, { id: Number(ex.id), dedup: true });
    }
    const info = db.prepare("INSERT INTO fund_records(book_id,fund_date,direction,category,amount,account,counterparty,remark,placed_by,placed_by_name,client_fund_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(bookId, d, dir, String(b.category || '').trim(), +amt.toFixed(2),
           String(b.account || '').trim(), String(b.counterparty || '').trim(), String(b.remark || '').trim(),
           ctx.account.id, ctx.account.display_name || ctx.account.username || '', cid || null);
    return sendJSON(res, 200, { id: Number(info.lastInsertRowid) });
  }
  m = p.match(/^\/api\/funds\/(\d+)$/);
  if (m && (method === 'PUT' || method === 'DELETE')) {
    if (!need('fund.edit')) return;
    const row = db.prepare('SELECT * FROM fund_records WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!row) return sendJSON(res, 404, { error: '记录不存在' });
    if (method === 'DELETE') {
      db.prepare('DELETE FROM fund_records WHERE id=? AND book_id=?').run(m[1], bookId);
      return sendJSON(res, 200, { ok: true });
    }
    const b = await getBody(req);
    const d = String(b.fund_date || row.fund_date).trim();
    const dir = b.direction === 'in' ? 'in' : (b.direction === 'out' ? 'out' : row.direction);
    const amt = b.amount != null ? Number(b.amount) : row.amount;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !(amt > 0)) return sendJSON(res, 400, { error: '日期或金额不合法' });
    db.prepare('UPDATE fund_records SET fund_date=?,direction=?,category=?,amount=?,account=?,counterparty=?,remark=? WHERE id=? AND book_id=?')
      .run(d, dir, String(b.category != null ? b.category : row.category).trim(), +amt.toFixed(2),
           String(b.account != null ? b.account : row.account).trim(),
           String(b.counterparty != null ? b.counterparty : row.counterparty).trim(),
           String(b.remark != null ? b.remark : row.remark).trim(), m[1], bookId);
    return sendJSON(res, 200, { ok: true });
  }

  // ================= 员工提成（2026-11-04） =================
  //  口径：毛利 = Σ((price-cost)*qty)，退货单 qty 为负天然红冲；
  //        提成 = 毛利 × 比例（默认 50%），比例由老板在设置里调。
  //  🔴 订单级字段单独聚合，绝不 JOIN 明细后 SUM（JOIN 扇出铁律）。
  const COMMISSION_RATE = () => {
    const v = Number(getSetting(bookId, 'commission_rate', '0.5'));
    return (isFinite(v) && v >= 0 && v <= 1) ? v : 0.5;
  };
  /** 全局模式：'profit' 利润分成（默认）| 'sales' 销售额提成 */
  const COMMISSION_MODE = () => (getSetting(bookId, 'commission_mode', 'profit') === 'sales' ? 'sales' : 'profit');
  /**
   * 🔴 取「某员工」的提成规则：优先该员工专属规则，否则回落全局。
   *    mode: profit → commission = 毛利 × rate
   *          sales  → commission = 实收销售额 × rate
   *    两种口径下退货单金额/毛利都是负数 → 天然红冲。
   */
  function commissionRuleOf(accId) {
    const r = db.prepare('SELECT mode, rate FROM commission_rules WHERE book_id=? AND account_id=?').get(bookId, accId);
    if (r) return { mode: (r.mode === 'sales' ? 'sales' : 'profit'), rate: (isFinite(r.rate) && r.rate >= 0 && r.rate <= 1) ? r.rate : 0.5, custom: true };
    return { mode: COMMISSION_MODE(), rate: COMMISSION_RATE(), custom: false };
  }
  /** 按规则算提成：base 由调用方按 mode 传（利润模式传 grossProfit，销售额模式传 payable） */
  function calcCommission(rule, baseProfit, baseSales) {
    const base = rule.mode === 'sales' ? baseSales : baseProfit;
    return +(base * rule.rate).toFixed(2);
  }
  function commissionRows(from, to, onlyMine) {
    const w = ['o.book_id=?'], a = [bookId];
    if (from) { w.push("date(COALESCE(o.order_date, substr(o.created_at,1,10)))>=date(?)"); a.push(from); }
    if (to) { w.push("date(COALESCE(o.order_date, substr(o.created_at,1,10)))<=date(?)"); a.push(to); }
    if (onlyMine) { w.push('o.placed_by=?'); a.push(ctx.account.id); }
    const dayExpr = "date(COALESCE(o.order_date, substr(o.created_at,1,10)))";
    // 明细级：毛利/数量按行算（JOIN 后每行恰好一次，无扇出）
    const items = db.prepare(`SELECT o.id oid, ${dayExpr} d, o.placed_by, o.placed_by_name,
        o.status, o.total, o.payable,
        COALESCE(SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty),0) gross_profit,
        COALESCE(SUM(oi.qty),0) qty
      FROM orders o LEFT JOIN order_items oi ON oi.order_id=o.id AND oi.book_id=o.book_id
      WHERE ${w.join(' AND ')} GROUP BY o.id`).all(...a);
    return items;
  }
  if (p === '/api/commission/config' && method === 'GET') {
    if (!need('commission.view')) return;
    // 老板/经理额外拿到「按员工」的规则列表（含全局兜底值）
    const rules = canCtx(ctx, 'commission.edit')
      ? db.prepare(`SELECT cr.account_id, cr.mode, cr.rate, a.display_name, a.username, a.role
                    FROM commission_rules cr LEFT JOIN accounts a ON a.id=cr.account_id
                    WHERE cr.book_id=? ORDER BY a.id`).all(bookId)
      : [];
    return sendJSON(res, 200, {
      rate: COMMISSION_RATE(), mode: COMMISSION_MODE(),
      canEdit: canCtx(ctx, 'commission.edit'),
      rules: rules.map(r => ({ accountId: r.account_id, name: r.display_name || r.username || ('#' + r.account_id),
        role: r.role, mode: r.mode, rate: r.rate }))
    });
  }
  if (p === '/api/commission/config' && method === 'PUT') {
    if (!canCtx(ctx, 'commission.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以设置提成比例' });
    const b = await getBody(req);
    // 二选一：① 设全局（不带 account_id）② 设某员工（带 account_id）
    const mode = (b.mode === 'sales') ? 'sales' : (b.mode === 'profit' ? 'profit' : null);
    const v = b.rate != null ? Number(b.rate) : null;
    if (v != null && (!isFinite(v) || v < 0 || v > 1)) return sendJSON(res, 400, { error: '比例需在 0~1 之间（0.5=50%）' });
    if (b.account_id) {
      // 🔴 按员工设：只能设本套账的账户；rate=null 表示删除该员工专属规则（回落全局）
      const acc = db.prepare('SELECT id FROM accounts WHERE id=? AND book_id=?').get(b.account_id, bookId);
      if (!acc) return sendJSON(res, 404, { error: '账户不存在或不属于本套账' });
      if (v == null && mode == null) {
        db.prepare('DELETE FROM commission_rules WHERE book_id=? AND account_id=?').run(bookId, b.account_id);
        return sendJSON(res, 200, { ok: true, deleted: Number(b.account_id) });
      }
      const cur = db.prepare('SELECT mode, rate FROM commission_rules WHERE book_id=? AND account_id=?').get(bookId, b.account_id);
      const nm = mode != null ? mode : (cur ? cur.mode : COMMISSION_MODE());
      const nr = v != null ? v : (cur ? cur.rate : COMMISSION_RATE());
      db.prepare(`INSERT INTO commission_rules(book_id,account_id,mode,rate,updated_at)
                  VALUES(?,?,?,?,datetime('now','localtime'))
                  ON CONFLICT(book_id,account_id) DO UPDATE SET mode=excluded.mode, rate=excluded.rate, updated_at=excluded.updated_at`)
        .run(bookId, b.account_id, nm, nr);
      return sendJSON(res, 200, { ok: true, accountId: Number(b.account_id), mode: nm, rate: nr });
    }
    if (v != null) setSetting(bookId, 'commission_rate', String(v));
    if (mode != null) setSetting(bookId, 'commission_mode', mode);
    return sendJSON(res, 200, { ok: true, rate: COMMISSION_RATE(), mode: COMMISSION_MODE() });
  }
  if (p === '/api/commission/mine' && method === 'GET') {
    // 🔴 经理要求「员工能看到自己每天大概能提成多少」→ 本接口对**所有非客户角色**开放，
    //    不查 commission.view（那是「看全员/配置」的权限）。
    //    数据层 commissionRows(..., true) 强制 placed_by=当前账号，天然隔离，
    //    员工再怎么改 URL 也看不到别人的提成 → 无需额外权限门槛。
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号无提成视图' });
    const from = String(u.searchParams.get('from') || '').trim();
    const to = String(u.searchParams.get('to') || '').trim();
    const rule = commissionRuleOf(ctx.account.id);
    const rate = rule.rate;
    const rows = commissionRows(from, to, true);
    // 🔴 每单明细：员工能逐单看到「这单我能提多少」（只读，任何写接口都不对员工开放）
    const orders = rows.map(r => {
      const isRet = r.status === 'returned' || Number(r.total || 0) < 0;
      const sales = (r.payable != null ? r.payable : r.total) || 0;
      return {
        id: r.oid, date: r.d || '', order_no: r.order_no || '', customer: r.customer_name || '',
        sales: +sales.toFixed(2), returns: isRet ? +sales.toFixed(2) : 0,
        grossProfit: +r.gross_profit.toFixed(2),
        commission: calcCommission(rule, r.gross_profit, sales),
        isReturn: isRet, status: r.status || ''
      };
    }).sort((a, b) => (b.date + String(b.id)).localeCompare(a.date + String(a.id)));
    const byDay = new Map();
    for (const r of rows) {
      const k = r.d || '未知日期';
      if (!byDay.has(k)) byDay.set(k, { date: k, sales: 0, returns: 0, grossProfit: 0, commission: 0, orders: 0, returnOrders: 0, salesBase: 0 });
      const g = byDay.get(k);
      g.grossProfit += r.gross_profit;
      // 🔴 退货红冲：status='returned' 或 total<0 都算退货（与前端判据一致）
      const isRet = r.status === 'returned' || Number(r.total || 0) < 0;
      const sales0 = (r.payable != null ? r.payable : r.total) || 0;
      if (isRet) { g.returns += sales0; g.returnOrders++; }
      else { g.sales += sales0; g.orders++; }
      g.salesBase += sales0;   // 销售额模式用（含退货负值）
    }
    const days = Array.from(byDay.values()).sort((x, y) => y.date.localeCompare(x.date)).map(g => ({
      date: g.date,
      sales: +g.sales.toFixed(2), returns: +g.returns.toFixed(2),
      grossProfit: +g.grossProfit.toFixed(2),
      commission: calcCommission(rule, g.grossProfit, g.salesBase),
      orders: g.orders, returnOrders: g.returnOrders
    }));
    const tot = days.reduce((s, d) => ({ sales: s.sales + d.sales, returns: s.returns + d.returns,
      grossProfit: s.grossProfit + d.grossProfit, commission: s.commission + d.commission }),
      { sales: 0, returns: 0, grossProfit: 0, commission: 0 });
    return sendJSON(res, 200, { rate, mode: rule.mode, custom: rule.custom, days, orders, total: {
      sales: +tot.sales.toFixed(2), returns: +tot.returns.toFixed(2),
      grossProfit: +tot.grossProfit.toFixed(2), commission: +tot.commission.toFixed(2)
    } });
  }
  if (p === '/api/commission/all' && method === 'GET') {
    if (!canCtx(ctx, 'commission.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以查看全员提成' });
    const from = String(u.searchParams.get('from') || '').trim();
    const to = String(u.searchParams.get('to') || '').trim();
    const rows = commissionRows(from, to, false);
    const byWho = new Map();
    for (const r of rows) {
      const k = r.placed_by != null ? String(r.placed_by) : 'unassigned';
      if (!byWho.has(k)) byWho.set(k, { id: r.placed_by, name: r.placed_by_name || '未指定经手人',
        sales: 0, returns: 0, grossProfit: 0, commission: 0, orders: 0, returnOrders: 0, salesBase: 0 });
      const g = byWho.get(k);
      g.grossProfit += r.gross_profit;
      const isRet = r.status === 'returned' || Number(r.total || 0) < 0;
      const sales0 = (r.payable != null ? r.payable : r.total) || 0;
      if (isRet) { g.returns += sales0; g.returnOrders++; }
      else { g.sales += sales0; g.orders++; }
      g.salesBase += sales0;
    }
    const people = Array.from(byWho.values()).map(g => {
      // 🔴 每个人按**自己**的规则算（没单独设 → 回落全局）
      const rule = g.id != null ? commissionRuleOf(g.id) : { mode: COMMISSION_MODE(), rate: COMMISSION_RATE(), custom: false };
      return {
        id: g.id, name: g.name, sales: +g.sales.toFixed(2), returns: +g.returns.toFixed(2),
        grossProfit: +g.grossProfit.toFixed(2),
        commission: calcCommission(rule, g.grossProfit, g.salesBase),
        mode: rule.mode, rate: rule.rate, custom: rule.custom,
        orders: g.orders, returnOrders: g.returnOrders
      };
    }).sort((a, b) => b.commission - a.commission);
    return sendJSON(res, 200, { rate: COMMISSION_RATE(), mode: COMMISSION_MODE(), people });
  }

  if (p === '/api/report/stores' && method === 'GET') {
    if (!need('analysis.view')) return;
    const from = u.searchParams.get('from') || '', to = u.searchParams.get('to') || '';
    const w = []; const a = [bookId];
    if (from) { w.push('date(COALESCE(o.order_date,o.created_at))>=?'); a.push(from); }
    if (to) { w.push('date(COALESCE(o.order_date,o.created_at))<=?'); a.push(to); }
    const wh = w.length ? ' AND ' + w.join(' AND ') : '';
    // 🔴🔴🔴 2026-11-03 修 JOIN 扇出：原来 `JOIN order_items` 后 `SUM(o.payable)`
    //   → 一张 N 行单的订单总额被累加 N 次，门店销售额虚高一个数量级（实测 7.85~16.5×）。
    //   ✅ 正解：**拆成两条查询** ——
    //     ① 订单级：每单只算一次 → 销售额 / 单数（无扇出）
    //     ② 明细级：按行算 → 利润（每条明细在 JOIN 后恰好出现一次，天然无扇出）
    //     再按 customer_id 合并。
    const ordLvl = db.prepare(`
      SELECT customer_id,
             COUNT(*) as orders,
             COALESCE(SUM(COALESCE(payable,total)),0) as sales
      FROM orders o WHERE o.book_id=? ${wh}
      GROUP BY customer_id`).all(...a);
    const itemLvl = db.prepare(`
      SELECT o.customer_id,
             COALESCE(SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty),0) as profit
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? ${wh}
      GROUP BY o.customer_id`).all(...a);
    const nameOf = new Map(db.prepare('SELECT id, name FROM customers WHERE book_id=?').all(bookId).map(c => [c.id, c.name]));
    const profitOf = new Map(itemLvl.map(x => [x.customer_id, x.profit]));
    const rows = ordLvl.map(r => ({
      customer_id: r.customer_id,
      customer_name: nameOf.get(r.customer_id) || ('客户' + r.customer_id),
      orders: r.orders,
      sales: r.sales,
      profit: profitOf.get(r.customer_id) || 0,
    })).sort((a, b) => b.sales - a.sales).slice(0, 200);
    return sendJSON(res, 200, rows.map(r => ({ ...r, sales: +(r.sales || 0).toFixed(2), profit: +(r.profit || 0).toFixed(2) })));
  }

  // GET /api/report/stock-alert
  if (p === '/api/report/stock-alert' && method === 'GET') {
    if (!need('inventory.view')) return;
    const rows = db.prepare(`
      SELECT p.id, p.name, p.spec, p.unit,
             COALESCE(i.low_threshold,0) min_stock,
             COALESCE(i.qty,0) qty,
             COALESCE(i.qty,0) - COALESCE(i.low_threshold,0) gap
      FROM products p LEFT JOIN inventory i ON i.product_id=p.id AND i.book_id=p.book_id
      WHERE p.book_id=? AND COALESCE(i.low_threshold,0) > 0
        AND COALESCE(i.qty,0) <= COALESCE(i.low_threshold,0)
      ORDER BY gap ASC LIMIT 100`).all(bookId);
    return sendJSON(res, 200, rows.map(r => ({
      ...r,
      qty: +(r.qty || 0).toFixed(2),
      min_stock: +(r.min_stock || 0).toFixed(2),
      gap: +(r.gap || 0).toFixed(2)
    })));
  }

  if (p === '/api/analysis/monthly' && method === 'GET') {
    if (!need('analysis.view')) return;
    // 🔴🔴🔴 2026-11-03 修 JOIN 扇出：原来 `JOIN order_items` 后 `SUM(o.payable)`
    //   → 每单被展开成 N 行、订单总额累加 N 次，月度销售额虚高一个数量级。
    //   ✅ 正解：拆两条 —— ① 订单级（销售额/单数，每单一次）② 明细级（利润/数量，按行算）。
    const ordLvl = db.prepare(`
      SELECT strftime('%Y-%m', COALESCE(order_date, created_at)) as month,
             COUNT(*) as orders,
             COALESCE(SUM(COALESCE(payable,total)),0) as sales
      FROM orders WHERE book_id = ?
      GROUP BY month`).all(bookId);
    const itemLvl = db.prepare(`
      SELECT strftime('%Y-%m', COALESCE(o.order_date, o.created_at)) as month,
             COALESCE(SUM(oi.qty),0) as qty,
             COALESCE(SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty),0) as profit
      FROM orders o JOIN order_items oi ON oi.order_id = o.id
      WHERE o.book_id = ?
      GROUP BY month`).all(bookId);
    const itOf = new Map(itemLvl.map(x => [x.month, x]));
    const rows = ordLvl.map(r => ({
      month: r.month, orders: r.orders, sales: r.sales,
      qty: (itOf.get(r.month) || {}).qty || 0,
      profit: (itOf.get(r.month) || {}).profit || 0,
    })).sort((a, b) => (a.month < b.month ? 1 : -1)).slice(0, 24);
    return sendJSON(res, 200, rows);
  }

  // ---------- 数据分析（日期区间：today/month/year/custom） ----------
  if (p === '/api/analytics' && method === 'GET') {
    if (!need('analysis.view')) return;
    const range = (u.searchParams.get('range') || 'today');
    const t = new Date();
    const y = t.getFullYear(), mo = t.getMonth(), d = t.getDate();
    const fmt = (dt) => dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
    let from, to;
    if (range === 'month') { from = fmt(new Date(y, mo, 1)); to = fmt(new Date(y, mo + 1, 0)); }
    else if (range === 'year') { from = fmt(new Date(y, 0, 1)); to = fmt(new Date(y, 11, 31)); }
    else if (range === 'custom') { from = u.searchParams.get('from'); to = u.searchParams.get('to'); }
    else { from = to = fmt(t); }
    if (!from || !to) return sendJSON(res, 400, { error: '自定义区间需提供 from/to' });
    const dExpr = "date(COALESCE(o.order_date, o.created_at))";
    // 🔴🔴🔴 2026-11-03 经理报修「销售总额不对，我没出这么多货」——**真根因是 JOIN 扇出**。
    //   原写法：`FROM orders o JOIN order_items oi ...` 然后 `SUM(o.payable)`。
    //   JOIN 后一张 N 行的单会被展开成 N 行 → 订单级字段 payable 被累加 **N 次**。
    //   实测（生产库 book_id=1）：
    //     2026-11-02  真实净额 1570.37  →  报表显示 12329.60（放大 7.85×）
    //     2026-10-31  真实净额 2655.33  →  报表显示 43819.44（放大 16.5×）
    //   原因：单均 7~9 行商品 → 金额被放大一个数量级。
    //   ✅ 正解：**订单级字段一律走 orders 表单独聚合，绝不与 order_items JOIN 后再 SUM**。
    //      销售总额 = Σ订单 payable（退货单 payable 为负，自动红冲）；
    //      退货额/退货单数/销售额（不含退货）都从同一份订单级聚合里取，口径自洽。
    const ordAgg = db.prepare(`
      SELECT COUNT(*) as orders,
             COALESCE(SUM(COALESCE(payable,total)),0) as net_sales,
             COALESCE(SUM(CASE WHEN status<>'returned' THEN COALESCE(payable,total) ELSE 0 END),0) as gross_sales,
             COALESCE(SUM(CASE WHEN status='returned'  THEN COALESCE(payable,total) ELSE 0 END),0) as return_amt,
             SUM(CASE WHEN status='returned' THEN 1 ELSE 0 END) as return_cnt
      FROM orders o
      WHERE o.book_id=? AND ${dExpr} BETWEEN ? AND ?`).get(bookId, from, to);
    // 明细级聚合（利润/数量）：**这里 JOIN 是对的** ——
    //   profit 与 qty 都是「按行算」的量，每条明细在 JOIN 后恰好出现一次，天然无扇出。
    const tot = db.prepare(`
      SELECT COALESCE(SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty),0) as profit,
             COALESCE(SUM(oi.qty),0) as qty
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? AND ${dExpr} BETWEEN ? AND ?`).get(bookId, from, to);
    // 🔴🔴 2026-11-03 经理报修「销售总额不对，我没出这么多货」——**真根因是 JOIN 扇出**。
    const products = db.prepare(`
      SELECT oi.product_id as pid,
             COALESCE(SUM(oi.qty),0) as qty,
             COALESCE(SUM(oi.qty*oi.price),0) as sales,
             COALESCE(SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty),0) as profit
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? AND ${dExpr} BETWEEN ? AND ?
      GROUP BY oi.product_id
      HAVING SUM(oi.qty) <> 0 OR SUM(oi.qty*oi.price) <> 0
      ORDER BY profit DESC`).all(bookId, from, to);
    {
      const wh2 = ' AND ' + dExpr + ' BETWEEN ? AND ?';
      const sn = latestItemSnapshots(bookId, products.map(p => p.pid), wh2, [from, to]);
      for (const pr of products) {
        const s = sn.get(pr.pid) || {};
        pr.name = s.product_name || '';
        pr.unit = s.unit || '';
        pr.spec = s.spec || '';
        pr.cost = Number(s.cost) || 0;
      }
    }
    const sales = +(ordAgg.net_sales || 0).toFixed(2);
    const grossSales = +(ordAgg.gross_sales || 0).toFixed(2);
    const returnsAmt = +(ordAgg.return_amt || 0).toFixed(2);
    const returnCount = ordAgg.return_cnt || 0;
    const profit = +(tot.profit || 0).toFixed(2);
    products.forEach(pr => { pr.qty = pr.qty || 0; pr.sales = pr.sales || 0; pr.profit = pr.profit || 0; pr.margin = (pr.sales !== 0 ? pr.profit / pr.sales : 0); });
    // 🔴 移动端 AnalyticsResp 期望的字段（grossSales / returns / returnRate / returnCount / insights）
    //   服务端原来**一个都没返回** → Gson 全部取默认值 → 移动端「销售总额」恒为 0、
    //   「退货金额」「退货率」恒为 0、「经营建议」永远空白。这里补齐。
    const insights = [];
    const returnRate = (grossSales > 0.005 ? Math.abs(returnsAmt) / grossSales : 0);
    if (returnRate > 0.05) insights.push({ type: 'warn', text: `退货率 ${(returnRate * 100).toFixed(1)}% 偏高（${returnCount} 单 / ¥${Math.abs(returnsAmt).toFixed(2)}），建议核查退货原因` });
    else if (returnCount > 0) insights.push({ type: 'info', text: `退货 ${returnCount} 单，退货率 ${(returnRate * 100).toFixed(1)}%（¥${Math.abs(returnsAmt).toFixed(2)} 已从销售额抵减）` });
    if (sales > 0.005) {
      const m = profit / sales;
      if (m < 0.05) insights.push({ type: 'warn', text: `利润率仅 ${(m * 100).toFixed(1)}%，偏低，建议复核进价与折扣` });
      else if (m >= 0.2) insights.push({ type: 'good', text: `利润率 ${(m * 100).toFixed(1)}%，盈利情况良好` });
    }
    if (products.length) {
      const top = products[0];
      insights.push({ type: 'info', text: `销量最高：${top.name || '—'}（${top.qty} 件 / ¥${(top.sales || 0).toFixed(2)}）` });
    }
    if (!insights.length) insights.push({ type: 'info', text: '该区间暂无销售数据' });
    return sendJSON(res, 200, {
      range, from, to,
      sales,                       // 净额（含退货红冲）= 网页端「销售总额」
      grossSales,                  // 不含退货的销售额
      returns: returnsAmt,         // 退货金额（负数=红冲）
      returnRate,                  // 退货率 = |退货额| / 不含退货销售额
      returnCount,
      profit,
      margin: (sales !== 0 ? profit / sales : 0),
      orders: ordAgg.orders || 0,
      qty: tot.qty || 0,
      products,
      insights,
    });
  }

  // ---------- 当天出货汇总（门店×产品 透视；仅含出货/退货的门店与产品，含成本价） ----------
  if (p === '/api/shipments/daily' && method === 'GET') {
    if (!need('analysis.view')) return;
    const dExpr = "date(COALESCE(o.order_date, o.created_at))";
    const date = u.searchParams.get('date') || (new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0'));
    // 🔴🔴 GROUP BY 只按 customer_id + product_id：客户名/商品名/单位/成本都会变，
    //   放进 GROUP BY 会把同一个 product_id 拆成多组，出货汇总里同一商品出现两行。
    const lines = db.prepare(`
      SELECT o.customer_id as cid, o.customer_name as cname, oi.product_id as pid,
             SUM(oi.qty) as qty, SUM(oi.qty*oi.price) as amount
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? AND ${dExpr}=?
      GROUP BY o.customer_id, oi.product_id`).all(bookId, date);
    {
      const wh2 = ' AND ' + dExpr + '=?';
      const sn = latestItemSnapshots(bookId, lines.map(l => l.pid), wh2, [date]);
      for (const l of lines) {
        const s = sn.get(l.pid) || {};
        l.pname = s.product_name || '';
        l.unit = s.unit || '';
        l.cost = Number(s.cost) || 0;
      }
    }
    const custMap = new Map(), prodMap = new Map();
    for (const l of lines) {
      if (l.cid != null && !custMap.has(l.cid)) custMap.set(l.cid, { id: l.cid, name: l.cname });
      if (l.pid != null && !prodMap.has(l.pid)) prodMap.set(l.pid, { id: l.pid, name: l.pname, unit: l.unit, cost: l.cost || 0 });
    }
    const stores = [...custMap.values()];
    const products = [...prodMap.values()];
    const rows = stores.map(s => ({
      customer_id: s.id, customer_name: s.name,
      cells: products.map(p => {
        const ln = lines.find(l => l.cid === s.id && l.pid === p.id);
        return { product_id: p.id, qty: ln ? (ln.qty || 0) : 0, amount: ln ? (ln.amount || 0) : 0 };
      })
    }));
    return sendJSON(res, 200, { date, stores, products, rows });
  }

  // ---------- 当天出货汇总 导出 Excel（含成本价；仅含有出货/退货的门店与产品） ----------
  if (p === '/api/shipments/daily/export' && method === 'GET') {
    if (!need('analysis.view')) return;
    const dExpr = "date(COALESCE(o.order_date, o.created_at))";
    const date = u.searchParams.get('date') || (new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0') + '-' + String(new Date().getDate()).padStart(2, '0'));

    // ① 明细：门店 × 品项 的数量（只算数量，价格另走品项维度）
    const lines = db.prepare(`
      SELECT o.customer_id as cid, o.customer_name as cname, oi.product_id as pid,
             SUM(oi.qty) as qty
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? AND ${dExpr}=?
      GROUP BY o.customer_id, oi.product_id`).all(bookId, date);

    // ② 品项维度：数量 / 出货成本 / 出货价(销售额) / 利润小计
    //    🔴 成本与单价一律取 order_items 的历史快照 oi.cost / oi.price，
    //       不能 JOIN products 取现价——商品改价会让历史报表变样。
    //       退货单明细 qty 为负，SUM 自然红冲，无需额外判断。
    const prodAgg = db.prepare(`
      SELECT oi.product_id as pid,
             SUM(oi.qty) as qty,
             SUM(oi.qty * COALESCE(oi.cost,0)) as cost_amt,
             SUM(oi.subtotal) as sales,
             SUM((oi.price - COALESCE(oi.cost,0)) * oi.qty) as profit
      FROM orders o JOIN order_items oi ON oi.order_id=o.id
      WHERE o.book_id=? AND ${dExpr}=?
      GROUP BY oi.product_id`).all(bookId, date);

    const snapP = latestItemSnapshots(bookId, prodAgg.map(r => r.pid), ' AND ' + dExpr + '=?', [date]);
    const prodRows = prodAgg.map(r => {
      const s = snapP.get(r.pid) || {};
      const qty = +(Number(r.qty) || 0);
      const sales = +(Number(r.sales) || 0);
      const profit = +(Number(r.profit) || 0);
      const costAmt = +(Number(r.cost_amt) || 0);
      return {
        pid: r.pid,
        name: s.product_name || ('#' + r.pid),
        unit: s.unit || '',
        qty: Math.round(qty * 100) / 100,
        costAmt: Math.round(costAmt * 100) / 100,
        sales: Math.round(sales * 100) / 100,
        profit: Math.round(profit * 100) / 100,
        margin: sales ? Math.round((profit / sales) * 10000) / 10000 : 0
      };
    }).sort((a, b) => b.profit - a.profit);

    // ③ 门店 × 品项 矩阵用的品项顺序：按数量降序，最多 40 列（再多表就不可读了）
    const custMap = new Map(), prodMap = new Map();
    for (const l of lines) {
      if (l.cid != null && !custMap.has(l.cid)) custMap.set(l.cid, { id: l.cid, name: l.cname });
      if (l.pid != null && !prodMap.has(l.pid)) {
        const pr = prodRows.find(x => x.pid === l.pid) || {};
        prodMap.set(l.pid, { id: l.pid, name: pr.name || ('#' + l.pid), unit: pr.unit || '' });
      }
    }
    const stores = [...custMap.values()];
    const products = [...prodMap.values()]
      .filter(x => prodRows.some(r => r.pid === x.id))
      .sort((a, b) => {
        const qa = (prodRows.find(r => r.pid === a.id) || {}).qty || 0;
        const qb = (prodRows.find(r => r.pid === b.id) || {}).qty || 0;
        return qb - qa;
      })
      // 🔴 2026-11-27 转置后品项做行，纵向滚动可看全，不再限 40 个
      ;

    // ---------- 表1：出货汇总（2026-11-27 转置：品项为行、门店为列） ----------
    //   经理要求：产品太多横向拉不完 → 转置后产品做行、门店做列，往下滚动即可看全
    const qtyRows = [];
    qtyRows.push(['产品'].concat(stores.map(s => s.name), ['合计']));
    for (const p2 of products) {
      const r = [p2.name + (p2.unit ? '（' + p2.unit + '）' : '')];
      let tot = 0;
      for (const s of stores) {
        const ln = lines.find(l => l.cid === s.id && l.pid === p2.id);
        const q = ln ? (ln.qty || 0) : 0;
        r.push(q); tot += q;
      }
      r.push(Math.round(tot * 100) / 100);
      qtyRows.push(r);
    }
    // 末行：各门店列纵向合计
    const storeTotalIdx = products.length + 1;          // 0-based 行号
    {
      const tail = ['合计'];
      let grand = 0;
      for (const s of stores) {
        let s2 = 0;
        for (const l of lines) if (l.cid === s.id) s2 += (l.qty || 0);
        s2 = Math.round(s2 * 100) / 100;
        tail.push(s2); grand += s2;
      }
      tail.push(Math.round(grand * 100) / 100);
      qtyRows.push(tail);
    }

    // ---------- 利润分析区块（2026-11-27：内嵌在出货汇总同一张表下方，不再单独开子表） ----------
    //   含成本：出货成本取 order_items 历史快照 oi.cost（退货 qty 为负自然红冲）
    const paBlankIdx = qtyRows.length;                  // 空行分隔
    qtyRows.push([]);
    const paTitleIdx = qtyRows.length;                  // 区块标题
    qtyRows.push(['利润分析（含成本）']);
    const paHeaderIdx = qtyRows.length;                 // 区块表头
    qtyRows.push(['品项', '单位', '出货数量', '出货成本', '出货价(销售额)', '利润小计', '毛利率']);
    const paDataStart = qtyRows.length;                 // 第一条数据（0-based）
    for (const r of prodRows) {
      qtyRows.push([r.name, r.unit, r.qty, r.costAmt, r.sales, r.profit, r.margin]);
    }
    const paDataEnd = qtyRows.length - 1;               // 最后一条数据（0-based）
    const paTotalIdx = qtyRows.length;                  // 总计行（0-based）
    if (prodRows.length === 0) {
      // 🔴 空数据时不能写 SUM 区间反了的公式 —— Excel 打开会报错/算错
      qtyRows.push(['总计', '', 0, 0, 0, 0, 0]);
    } else {
      const fF = paDataStart + 1, fL = paDataEnd + 1;   // 转成 1-based 行号
      qtyRows.push([
        '总计', '',
        { f: 'SUM(C' + fF + ':C' + fL + ')', v: prodRows.reduce((s, r) => s + r.qty, 0) },
        { f: 'SUM(D' + fF + ':D' + fL + ')', v: prodRows.reduce((s, r) => s + r.costAmt, 0) },
        { f: 'SUM(E' + fF + ':E' + fL + ')', v: prodRows.reduce((s, r) => s + r.sales, 0) },
        { f: 'SUM(F' + fF + ':F' + fL + ')', v: prodRows.reduce((s, r) => s + r.profit, 0) },
        { f: 'IF(E' + (fL + 1) + '=0,0,F' + (fL + 1) + '/E' + (fL + 1) + ')' }
      ]);
    }

    // ---------- 表3：利润图表（数据块 + 原生柱状图） ----------
    //   图表只放前 20 个品项，太多柱子看不清
    const chartTop = prodRows.slice(0, 20);
    const cRows = [];
    cRows.push(['品项', '利润小计']);
    for (const r of chartTop) cRows.push([r.name, r.profit]);
    const n = chartTop.length + 1;                      // 含表头的最后一行
    const chartCfg = chartTop.length > 0 ? {
      title: '各品项利润小计（' + date + '）',
      nameRef: "'利润图表'!$B$1",
      catRef: "'利润图表'!$A$2:$A$" + n,
      valRef: "'利润图表'!$B$2:$B$" + n,
      fromCol: 3, fromRow: 1, toCol: 15, toRow: 26
    } : null;

    const qtyWidths = [26].concat(stores.map(() => 14), [10]);
    const buf = xlsxUtil.buildWorkbook([
      {
        // 单张表：上半部分转置矩阵（品项×门店），下半部分内嵌利润分析（含成本）
        name: '出货汇总', rows: qtyRows, widths: qtyWidths,
        styleAt: (r, c) => {
          if (r === 0) return 2;                                        // 矩阵表头
          if (r === storeTotalIdx) return 5;                            // 门店合计行
          if (r === paBlankIdx) return 0;                               // 空行
          if (r === paTitleIdx) return c === 0 ? 5 : 0;                 // 区块标题
          if (r === paHeaderIdx) return 2;                              // 利润分析表头
          if (r === paTotalIdx) return 5;                               // 总计行
          if (r > paHeaderIdx && r < paTotalIdx) return c === 0 ? 1 : 4; // 品项数据行
          return 4;
        }
      },
      {
        name: '利润图表', rows: cRows, widths: [24, 14],
        styleAt: (r) => r === 0 ? 2 : 4,
        chart: chartCfg || undefined
      }
    ]);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="shipments_' + date + '.xlsx"'
    });
    return res.end(buf);
  }

  // ================= 仓库 / 经手人 主数据（2026-11-16 新增，管家婆式）=================
  // 设计要点：
  //  · 主数据 + 单据快照：订单上存 warehouse_name / handler_name 的**名字快照**，
  //    以后仓库改名或停用，历史单据仍显示当时的名字（与管家婆一致）。
  //  · 删除保护：若已被单据引用 → 只「停用」(active=0)，不物理删除，避免历史单指向空。
  //  · 每套账至少保留一个默认仓库/经手人；停用/删除默认项时自动把剩下的第一个提为默认。
  if (p === '/api/warehouses' && method === 'GET') {
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看仓库' });
    ensureWarehouseSeed(bookId);
    return sendJSON(res, 200, listWarehouses(bookId));
  }
  if (p === '/api/warehouses' && method === 'POST') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护仓库' });
    const b = await getBody(req).catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return sendJSON(res, 400, { error: '仓库名称必填' });
    const dup = db.prepare('SELECT id FROM warehouses WHERE book_id=? AND name=?').get(bookId, name);
    if (dup) return sendJSON(res, 400, { error: '仓库已存在：' + name });
    const n = db.prepare('SELECT COUNT(*) c FROM warehouses WHERE book_id=?').get(bookId).c;
    const info = db.prepare('INSERT INTO warehouses(book_id,name,is_default,sort,remark) VALUES(?,?,?,?,?)')
      .run(bookId, name, n ? 0 : 1, n + 1, String(b.remark || ''));
    return sendJSON(res, 200, { id: Number(info.lastInsertRowid) });
  }
  m = p.match(/^\/api\/warehouses\/(\d+)$/);
  if (m && method === 'PUT') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护仓库' });
    const id = Number(m[1]);
    const row = db.prepare('SELECT * FROM warehouses WHERE id=? AND book_id=?').get(id, bookId);
    if (!row) return sendJSON(res, 404, { error: '仓库不存在' });
    const b = await getBody(req).catch(() => ({}));
    if (b.name != null) {
      const name = String(b.name).trim();
      if (!name) return sendJSON(res, 400, { error: '仓库名称不能为空' });
      const dup = db.prepare('SELECT id FROM warehouses WHERE book_id=? AND name=? AND id<>?').get(bookId, name, id);
      if (dup) return sendJSON(res, 400, { error: '仓库已存在：' + name });
      db.prepare('UPDATE warehouses SET name=? WHERE id=?').run(name, id);
    }
    if (b.is_default) {
      db.prepare('UPDATE warehouses SET is_default=0 WHERE book_id=?').run(bookId);
      db.prepare('UPDATE warehouses SET is_default=1, active=1 WHERE id=?').run(id);
    }
    if (b.active != null) {
      const act = b.active ? 1 : 0;
      if (!act) {
        const cnt = db.prepare('SELECT COUNT(*) c FROM warehouses WHERE book_id=? AND active=1').get(bookId).c;
        if (cnt <= 1) return sendJSON(res, 400, { error: '至少要保留一个启用中的仓库' });
      }
      db.prepare('UPDATE warehouses SET active=? WHERE id=?').run(act, id);
      if (!act) promoteDefaultWarehouse(bookId);
    }
    if (b.remark != null) db.prepare('UPDATE warehouses SET remark=? WHERE id=?').run(String(b.remark), id);
    return sendJSON(res, 200, { ok: true });
  }
  if (m && method === 'DELETE') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护仓库' });
    const id = Number(m[1]);
    const row = db.prepare('SELECT * FROM warehouses WHERE id=? AND book_id=?').get(id, bookId);
    if (!row) return sendJSON(res, 404, { error: '仓库不存在' });
    const used = db.prepare('SELECT COUNT(*) c FROM orders WHERE book_id=? AND warehouse_id=?').get(bookId, id).c;
    if (used > 0) {
      // 管家婆同款：被单据引用就只停用，不删
      db.prepare('UPDATE warehouses SET active=0, is_default=0 WHERE id=?').run(id);
      promoteDefaultWarehouse(bookId);
      return sendJSON(res, 200, { ok: true, deactivated: true, used });
    }
    db.prepare('DELETE FROM warehouses WHERE id=? AND book_id=?').run(id, bookId);
    promoteDefaultWarehouse(bookId);
    return sendJSON(res, 200, { ok: true });
  }

  if (p === '/api/handlers' && method === 'GET') {
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看经手人' });
    ensureHandlerSeed(bookId);
    return sendJSON(res, 200, listHandlers(bookId));
  }
  if (p === '/api/handlers' && method === 'POST') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护经手人' });
    const b = await getBody(req).catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return sendJSON(res, 400, { error: '经手人姓名必填' });
    const dup = db.prepare('SELECT id FROM handlers WHERE book_id=? AND name=?').get(bookId, name);
    if (dup) return sendJSON(res, 400, { error: '经手人已存在：' + name });
    const n = db.prepare('SELECT COUNT(*) c FROM handlers WHERE book_id=?').get(bookId).c;
    const info = db.prepare('INSERT INTO handlers(book_id,name,is_default,sort,remark) VALUES(?,?,?,?,?)')
      .run(bookId, name, n ? 0 : 1, n + 1, String(b.remark || ''));
    return sendJSON(res, 200, { id: Number(info.lastInsertRowid) });
  }
  m = p.match(/^\/api\/handlers\/(\d+)$/);
  if (m && method === 'PUT') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护经手人' });
    const id = Number(m[1]);
    const row = db.prepare('SELECT * FROM handlers WHERE id=? AND book_id=?').get(id, bookId);
    if (!row) return sendJSON(res, 404, { error: '经手人不存在' });
    const b = await getBody(req).catch(() => ({}));
    if (b.name != null) {
      const name = String(b.name).trim();
      if (!name) return sendJSON(res, 400, { error: '姓名不能为空' });
      const dup = db.prepare('SELECT id FROM handlers WHERE book_id=? AND name=? AND id<>?').get(bookId, name, id);
      if (dup) return sendJSON(res, 400, { error: '经手人已存在：' + name });
      db.prepare('UPDATE handlers SET name=? WHERE id=?').run(name, id);
    }
    if (b.is_default) {
      db.prepare('UPDATE handlers SET is_default=0 WHERE book_id=?').run(bookId);
      db.prepare('UPDATE handlers SET is_default=1, active=1 WHERE id=?').run(id);
    }
    if (b.active != null) {
      const act = b.active ? 1 : 0;
      if (!act) {
        const cnt = db.prepare('SELECT COUNT(*) c FROM handlers WHERE book_id=? AND active=1').get(bookId).c;
        if (cnt <= 1) return sendJSON(res, 400, { error: '至少要保留一个启用中的经手人' });
      }
      db.prepare('UPDATE handlers SET active=? WHERE id=?').run(act, id);
      if (!act) promoteDefaultHandler(bookId);
    }
    if (b.remark != null) db.prepare('UPDATE handlers SET remark=? WHERE id=?').run(String(b.remark), id);
    return sendJSON(res, 200, { ok: true });
  }
  if (m && method === 'DELETE') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板/经理可以维护经手人' });
    const id = Number(m[1]);
    const row = db.prepare('SELECT * FROM handlers WHERE id=? AND book_id=?').get(id, bookId);
    if (!row) return sendJSON(res, 404, { error: '经手人不存在' });
    const used = db.prepare('SELECT COUNT(*) c FROM orders WHERE book_id=? AND handler_id=?').get(bookId, id).c;
    if (used > 0) {
      db.prepare('UPDATE handlers SET active=0, is_default=0 WHERE id=?').run(id);
      promoteDefaultHandler(bookId);
      return sendJSON(res, 200, { ok: true, deactivated: true, used });
    }
    db.prepare('DELETE FROM handlers WHERE id=? AND book_id=?').run(id, bookId);
    promoteDefaultHandler(bookId);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 价格体系 ----------
  if (p === '/api/price-systems' && method === 'GET') {
    if (!need('price.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看价格体系' });
    return sendJSON(res, 200, db.prepare('SELECT * FROM price_systems WHERE book_id=? ORDER BY id').all(bookId));
  }
  if (p === '/api/price-systems' && method === 'POST') {
    if (!need('price.edit')) return;
    const b = await getBody(req);
    if (!b.name) return sendJSON(res, 400, { error: '名称必填' });
    const info = db.prepare('INSERT INTO price_systems(book_id,name) VALUES(?,?)').run(bookId, b.name);
    return sendJSON(res, 200, { id: info.lastInsertRowid });
  }
  m = p.match(/^\/api\/price-systems\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (!need('price.edit')) return;
    const ps = db.prepare('SELECT * FROM price_systems WHERE id=? AND book_id=?').get(m[1], bookId);
    if (!ps) return sendJSON(res, 404, { error: '不存在' });
    const first = db.prepare('SELECT id FROM price_systems WHERE book_id=? ORDER BY id LIMIT 1').get(bookId);
    if (first && String(first.id) === String(m[1])) return sendJSON(res, 400, { error: '默认价体系不可删除' });
    db.prepare('DELETE FROM prices WHERE system_id=?').run(m[1]);
    db.prepare('DELETE FROM price_systems WHERE id=?').run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/prices' && method === 'GET') {
    // 各价体系的底价属于经营数据，客户只能拿「本店价」（走 /api/products）
    if (!need('price.view')) return;
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看价目表' });
    const sid = u.searchParams.get('system_id') || '';
    const rows = db.prepare("SELECT p.id, p.name, p.spec, p.unit, COALESCE(pr.price, p.price) as price FROM products p LEFT JOIN prices pr ON pr.product_id=p.id AND pr.system_id=? WHERE p.book_id=? ORDER BY p.id DESC").all(sid, bookId);
    return sendJSON(res, 200, rows);
  }
  if (p === '/api/prices' && method === 'POST') {
    if (!need('price.edit')) return;
    const b = await getBody(req);
    if (!b.product_id || !b.system_id) return sendJSON(res, 400, { error: '缺少参数' });
    db.prepare('INSERT INTO prices(product_id,system_id,price) VALUES(?,?,?) ON CONFLICT(product_id,system_id) DO UPDATE SET price=excluded.price').run(b.product_id, b.system_id, Number(b.price) || 0);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 门店历史价（按门店 × 商品 记录最近一次成交价） ----------
  // 开单 / 改单成功后自动记录：价格 + 整单折扣
  if (p === '/api/customer-prices' && method === 'GET') {
    if (!need('price.view')) return;
    // 🔴 客户传别家的 customer_id 就能拿到别店的成交价 → 锁死（多门店：查授权集合）
    const _qCid = u.searchParams.get('customer_id');
    if (isCustomer(ctx) && _qCid && !custAllowed(ctx, _qCid)) {
      return sendJSON(res, 403, { error: '只能查看自己门店的价格' });
    }
    const cid = isCustomer(ctx) ? String(custTarget(ctx, _qCid) || '') : _qCid;
    if (!cid) return sendJSON(res, 200, { prices: {}, discount: 1, has_history: false });
    const rows = db.prepare('SELECT product_id, price, discount FROM customer_prices WHERE book_id=? AND customer_id=?').all(bookId, cid);
    const prices = {}; const itemDiscounts = {};
    for (const r of rows) {
      prices[r.product_id] = r.price;
      const dc = Number(r.discount);
      // 历史迁移出来的旧数据 discount 可能是 NULL，按 1 处理（不打折）
      itemDiscounts[r.product_id] = (isFinite(dc) && dc > 0) ? Math.min(1, Math.max(0.1, dc)) : 1;
    }
    // 补齐「有出货、无价目表」的组合（2026-11-16）：
    // 口径与价目表一致 —— prices 存**折前价**，item_discounts 存单品折扣。
    // 否则前端 priceFor/itemDiscFor 会回落到商品基础价 + 不打折，退货金额就偏大。
    try {
      const miss = db.prepare(`SELECT oi.product_id pid, oi.price, oi.orig_price, oi.discount
          FROM order_items oi JOIN orders o ON o.id=oi.order_id
          WHERE o.book_id=? AND o.customer_id=? AND o.status<>'returned'
            AND oi.id IN (SELECT MAX(oi2.id) FROM order_items oi2 JOIN orders o2 ON o2.id=oi2.order_id
                          WHERE o2.book_id=? AND o2.customer_id=? AND o2.status<>'returned'
                          GROUP BY oi2.product_id)`).all(bookId, cid, bookId, cid);
      for (const m of miss) {
        if (prices[m.pid] != null) continue;
        const lp = Number(m.price), lop = Number(m.orig_price), dm = Number(m.discount);
        prices[m.pid] = (isFinite(lop) && lop > 0) ? lop : (isFinite(lp) ? lp : 0);
        itemDiscounts[m.pid] = (isFinite(dm) && dm > 0) ? Math.min(1, Math.max(0.1, dm)) : 1;
      }
    } catch (e) { console.error('fill prices from orders:', e.message); }
    const d = db.prepare('SELECT discount, last_order_id, updated_at FROM customer_discounts WHERE book_id=? AND customer_id=?').get(bookId, cid);
    // has_item_discount：该门店是否已有「单品级」折扣历史。
    // 前端据此决定还要不要自动带出整单折扣 —— 两层都带会叠乘（0.97 × 0.97 = 0.9409），
    // 所以有单品折扣历史时整单折扣一律留 1，由业务员自己按需手填。
    const hasItemDisc = Object.keys(itemDiscounts).some(k => itemDiscounts[k] < 1 - 1e-9);
    return sendJSON(res, 200, { prices, item_discounts: itemDiscounts, discount: d ? d.discount : 1,
      has_history: rows.length > 0 || !!d, has_item_discount: hasItemDisc,
      last_order_id: d ? d.last_order_id : null, updated_at: d ? d.updated_at : null });
  }
  // 单商品在该门店的历史价（含最近若干单走势）
  m = p.match(/^\/api\/customer-prices\/(\d+)\/(\d+)$/);
  if (m && method === 'GET') {
    const cur = db.prepare('SELECT price, discount, updated_at FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id=?').get(bookId, m[1], m[2]);
    // 📌 走势必须同时给出「单品折扣」和「整单折扣」：老数据全走整单折扣（oi.discount 恒为 1），
    // 少任一列都会把「上次这行实际打了几折」算错。
    const hist = db.prepare("SELECT o.id, o.order_no, COALESCE(o.order_date,o.created_at) as dt, oi.price, oi.qty, oi.orig_price, oi.discount AS item_discount, o.discount AS order_discount FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.book_id=? AND o.customer_id=? AND oi.product_id=? AND o.status<>'returned' ORDER BY o.id DESC LIMIT 10").all(bookId, m[1], m[2]);
    return sendJSON(res, 200, { current: cur || null, history: hist });
  }
  // 门店价目表（配合价格体系查看/维护）
  // 📌 discount 可选：带了就一并写（价 + 折扣一起记忆），不带则保留原有折扣不变。
  // 之前这里只写 price，手工维护的门店价会把单品折扣悄悄留在旧值上。
  if (p === '/api/customer-prices' && method === 'POST') {
    if (!need('price.edit')) return;
    const b = await getBody(req);
    if (!b.customer_id || !b.product_id) return sendJSON(res, 400, { error: '缺少参数' });
    const price = Number(b.price) || 0;
    if (b.discount != null) {
      const dc = Math.min(1, Math.max(0.1, Number(b.discount) || 1));
      db.prepare("INSERT INTO customer_prices(book_id,customer_id,product_id,price,discount) VALUES(?,?,?,?,?) ON CONFLICT(book_id,customer_id,product_id) DO UPDATE SET price=excluded.price, discount=excluded.discount, updated_at=datetime('now','localtime')").run(bookId, b.customer_id, b.product_id, price, dc);
    } else {
      db.prepare("INSERT INTO customer_prices(book_id,customer_id,product_id,price) VALUES(?,?,?,?) ON CONFLICT(book_id,customer_id,product_id) DO UPDATE SET price=excluded.price, updated_at=datetime('now','localtime')").run(bookId, b.customer_id, b.product_id, price);
    }
    return sendJSON(res, 200, { ok: true });
  }
  // 清除某门店的历史价（恢复用默认价）；带 product_ids 时只删所选商品
  if (p === '/api/customer-prices' && method === 'DELETE') {
    if (!need('price.edit')) return;
    const cid = u.searchParams.get('customer_id');
    if (!cid) return sendJSON(res, 400, { error: '缺少 customer_id' });
    const idsRaw = (u.searchParams.get('product_ids') || '').trim();
    if (idsRaw) {
      const ids = idsRaw.split(',').map(s => parseInt(s, 10)).filter(n => isFinite(n) && n > 0);
      if (!ids.length) return sendJSON(res, 400, { error: 'product_ids 无效' });
      const n = db.prepare('DELETE FROM customer_prices WHERE book_id=? AND customer_id=? AND product_id IN (' + ids.map(() => '?').join(',') + ')').run(bookId, cid, ...ids).changes;
      return sendJSON(res, 200, { ok: true, removed: n });
    }
    const n = db.prepare('DELETE FROM customer_prices WHERE book_id=? AND customer_id=?').run(bookId, cid).changes;
    db.prepare('DELETE FROM customer_discounts WHERE book_id=? AND customer_id=?').run(bookId, cid);
    return sendJSON(res, 200, { ok: true, removed: n });
  }

  // ---------- 送货单（可选功能，按套账） ----------
  if (p === '/api/deliveries' && method === 'GET') {
    if (!need('order.view')) return;
    const drows = db.prepare('SELECT * FROM deliveries WHERE book_id=? ORDER BY id DESC LIMIT 200').all(bookId);
    return sendJSON(res, 200, isCustomer(ctx)
      ? drows.filter(r => (ctx.customerIds || []).indexOf(Number(r.customer_id)) >= 0) : drows);
  }

  // ---------- 设置 ----------
  if (p === '/api/settings' && method === 'GET') {
    // 设置里有小票抬头/仓库/处理人/webhook 等内部信息，客户不需要也不该看
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看店铺设置' });
    return sendJSON(res, 200, {
      shop_name: effShopName(ctx.book),
      receipt_title: getSetting(bookId, 'receipt_title', '销售小票'),
      receipt_footer: getSetting(bookId, 'receipt_footer', '谢谢惠顾，欢迎再次光临'),
      list_title: getSetting(bookId, 'list_title', '商品清单'),
      receipt_warehouse: getSetting(bookId, 'receipt_warehouse', '天河仓'),
      receipt_handler: getSetting(bookId, 'receipt_handler', ''),
      feedback_webhook: getSetting(bookId, 'feedback_webhook', ''),
      join_password_set: !!getSetting(bookId, 'join_password', '')
    });
  }
  if (p === '/api/settings' && method === 'PUT') {
    if (!canCtx(ctx, 'settings.edit')) return sendJSON(res, 403, { error: '只有老板可以修改设置' });
    const b = await getBody(req);
    if (b.shop_name != null) {
      const n = String(b.shop_name).trim();
      if (!n) return sendJSON(res, 400, { error: '店名不能为空' });
      setSetting(bookId, 'shop_name', n);
    }
    for (const k of ['receipt_title', 'receipt_footer', 'list_title', 'receipt_warehouse', 'receipt_handler', 'feedback_webhook']) {
      if (b[k] != null) setSetting(bookId, k, String(b[k]).trim());
    }
    // 加入口令不走明文通道：存在则哈希，空则清除
    if (b.join_password != null) {
      const jp = String(b.join_password).trim();
      setSetting(bookId, 'join_password', jp ? hashPassword(jp) : '');
    }
    return sendJSON(res, 200, { ok: true, shop_name: effShopName(ctx.book) });
  }
  if (p === '/api/settings/password' && method === 'PUT') {
    // 修改自己的登录密码
    const b = await getBody(req);
    if (!verifyPassword(String(b.old_password || ''), ctx.account.password)) return sendJSON(res, 400, { error: '旧密码错误' });
    if (String(b.new_password || '').length < 4) return sendJSON(res, 400, { error: '新密码至少 4 位' });
    db.prepare('UPDATE accounts SET password=? WHERE id=?').run(hashPassword(String(b.new_password)), ctx.account.id);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------- 意见反馈（2026-10-15）----------
  // 任何登录用户都能提交；只有 is_admin 管理员能看全部 + 回复。
  // 附件走 uploads/feedback/ 目录，接口上传时只允许白名单扩展名，且重新生成安全文件名
  //（原始文件名仅作展示，杜绝 ../ 路径穿越与「双扩展名」伪装可执行文件）。
  if (p === '/api/feedback-types' && method === 'GET') {
    return sendJSON(res, 200, [
      { id: 'bug', label: 'Bug 反馈', icon: '🐞', hint: '功能报错、数据显示不对、打印异常等' },
      { id: 'feature', label: '功能需求', icon: '💡', hint: '希望新增或改进某个功能' },
      { id: 'account', label: '账户问题', icon: '👤', hint: '登录、密码、权限、角色等' },
      { id: 'other', label: '其他', icon: '💬', hint: '其他问题或建议，用文字说明' }
    ]);
  }
  // 提交反馈（登录即可）。attachments: [{name, data(base64)}]
  if (p === '/api/feedbacks' && method === 'POST') {
    const b = await getBody(req).catch(() => ({}));
    const type = String(b.type || 'other');
    if (!['bug', 'feature', 'account', 'other'].includes(type)) return sendJSON(res, 400, { error: '反馈类型不正确' });
    const content = String(b.content || '').trim();
    if (!content && !(Array.isArray(b.attachments) && b.attachments.length)) {
      return sendJSON(res, 400, { error: '请填写描述内容，或上传截图附件' });
    }
    if (content.length > 4000) return sendJSON(res, 400, { error: '描述太长（最多 4000 字）' });
    // ---- 附件落盘 ----
    const atts = Array.isArray(b.attachments) ? b.attachments.slice(0, 5) : [];
    if (atts.length === 5 && (b.attachments || []).length > 5) return sendJSON(res, 400, { error: '最多上传 5 个附件' });
    const saved = [];
    // 🔴 saved 存的是 saveFeedbackFile 的**整个返回对象 r**（含 keep），
    // 后面统一用 s.keep.xxx 取值。若这里只 push(r.keep)，下面写 s.safe_name/s.id 全是
    // undefined → UPDATE 绑不上参数 → 整条反馈提交直接 500。
    for (const a of atts) {
      const r = saveFeedbackFile(a, ctx.account.id);
      if (r.error) {
        // 中途失败要回滚：已落盘的附件文件删掉、feedback_files 记录删掉，
        // 否则会攒下一堆没人引用的孤儿文件（删反馈时文件是故意保留的，这里是另一回事）。
        for (const s of saved) {
          try { fs.unlinkSync(path.join(UPLOAD_DIR, s.keep.safe_name)); } catch (e) {}
          db.prepare('DELETE FROM feedback_files WHERE id=?').run(s.keep.id);
        }
        return sendJSON(res, 400, { error: r.error });
      }
      if (r.keep) saved.push(r);
    }
    const info = db.prepare('INSERT INTO feedbacks(book_id,type,title,content,contact,app_version,page,attachments,account_id,account_name) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(bookId, type, String(b.title || '').trim().slice(0, 100), content,
        String(b.contact || '').trim().slice(0, 60), String(b.app_version || '').slice(0, 30),
        String(b.page || '').slice(0, 40),
//🔴 必须存 id（前端靠它调 /api/feedback-files/:id 下载附件）与 name（原文件名，仅供展示）
        JSON.stringify(saved.map(s => ({ id: s.keep.id, name: s.keep.name, size: s.keep.size, mime: s.keep.mime }))),
        ctx.account.id, ctx.account.display_name || ctx.account.username);
    const fid = Number(info.lastInsertRowid);
    // 🔴 saved 里装的是 saveFeedbackFile 的整个返回对象，取值必须走 s.keep.safe_name，
    // 直接写 s.safe_name 会得到 undefined → UPDATE 绑不上参数 → 整条反馈提交 500。
    for (const s of saved) db.prepare('UPDATE feedback_files SET feedback_id=? WHERE safe_name=?').run(fid, s.keep.safe_name);
    // 提醒管理员：站内未读角标（前端轮询 /api/me 的 feedbackUnread）+ 可选 Webhook 推送
    notifyAdminsOfFeedback(fid, type, content);
    return sendJSON(res, 200, { ok: true, id: fid });
  }
  // 侧栏红点：未读反馈数（单独一个轻接口，前端每 60s 轮询，不必拉整份 /api/me）
  if (p === '/api/feedback-unread' && method === 'GET') {
    const n = ctx.account.is_admin
      ? db.prepare("SELECT COUNT(*) c FROM feedbacks WHERE status='open'").get().c
      : db.prepare("SELECT COUNT(*) c FROM feedbacks WHERE account_id=? AND status='open'").get(ctx.account.id).c;
    return sendJSON(res, 200, { unread: n });
  }
  // 我的反馈（普通用户只能看自己提的；管理员走下面的全量接口）
  if (p === '/api/feedbacks/mine' && method === 'GET') {
    const rows = db.prepare('SELECT id,type,title,content,status,admin_note,created_at,updated_at FROM feedbacks WHERE account_id=? ORDER BY id DESC LIMIT 100').all(ctx.account.id);
    return sendJSON(res, 200, rows.map(r => Object.assign(r, { replies: db.prepare('SELECT id,content,created_at,account_name FROM feedback_replies WHERE feedback_id=? ORDER BY id').all(r.id) })));
  }
  // 全量反馈（仅管理员）
  if (p === '/api/feedbacks' && method === 'GET') {
    if (!ctx.account.is_admin) return sendJSON(res, 403, { error: '仅管理员可查看反馈' });
    const st = u.searchParams.get('status') || '';
    const ty = u.searchParams.get('type') || '';
    let sql = 'SELECT * FROM feedbacks WHERE 1=1', args = [];
    if (st) { sql += ' AND status=?'; args.push(st); }
    if (ty) { sql += ' AND type=?'; args.push(ty); }
    sql += ' ORDER BY (status=\'open\') DESC, id DESC LIMIT 500';
    const rows = db.prepare(sql).all(...args);
    const stc = db.prepare("SELECT status, COUNT(*) c FROM feedbacks GROUP BY status").all();
    const cnt = {}; stc.forEach(x => { cnt[x.status] = x.c; });
    return sendJSON(res, 200, { counts: { open: cnt.open || 0, replied: cnt.replied || 0, closed: cnt.closed || 0 },
      items: rows.map(r => Object.assign(r, { replies: db.prepare('SELECT id,content,created_at,account_name FROM feedback_replies WHERE feedback_id=? ORDER BY id').all(r.id) })) });
  }
  // 修改状态（仅管理员）
  m = p.match(/^\/api\/feedbacks\/(\d+)\/status$/);
  if (m && method === 'POST') {
    if (!ctx.account.is_admin) return sendJSON(res, 403, { error: '仅管理员可操作' });
    const b = await getBody(req).catch(() => ({}));
    const st = String(b.status || '');
    if (!['open', 'replied', 'closed'].includes(st)) return sendJSON(res, 400, { error: '状态不正确' });
    const r = db.prepare("UPDATE feedbacks SET status=?, admin_note=COALESCE(?,admin_note), updated_at=datetime('now','localtime') WHERE id=?")
      .run(st, b.note != null ? String(b.note) : null, m[1]);
    if (!r.changes) return sendJSON(res, 404, { error: '反馈不存在' });
    return sendJSON(res, 200, { ok: true });
  }
  // 管理员回复（仅管理员）
  m = p.match(/^\/api\/feedbacks\/(\d+)\/reply$/);
  if (m && method === 'POST') {
    if (!ctx.account.is_admin) return sendJSON(res, 403, { error: '仅管理员可回复' });
    const b = await getBody(req).catch(() => ({}));
    const content = String(b.content || '').trim();
    if (!content) return sendJSON(res, 400, { error: '回复内容不能为空' });
    if (!db.prepare('SELECT id FROM feedbacks WHERE id=?').get(m[1])) return sendJSON(res, 404, { error: '反馈不存在' });
    db.prepare('INSERT INTO feedback_replies(feedback_id,account_id,account_name,content) VALUES(?,?,?,?)')
      .run(m[1], ctx.account.id, ctx.account.display_name || ctx.account.username, content);
    db.prepare("UPDATE feedbacks SET status='replied', updated_at=datetime('now','localtime') WHERE id=?").run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }
  // 删除反馈（仅管理员，附件文件保留不删，避免误删后回复里的链接全失效）
  m = p.match(/^\/api\/feedbacks\/(\d+)$/);
  if (m && method === 'DELETE') {
    if (!ctx.account.is_admin) return sendJSON(res, 403, { error: '仅管理员可操作' });
    db.prepare('DELETE FROM feedback_replies WHERE feedback_id=?').run(m[1]);
    db.prepare('DELETE FROM feedbacks WHERE id=?').run(m[1]);
    return sendJSON(res, 200, { ok: true });
  }
  // 附件下载：管理员或提交者本人
  m = p.match(/^\/api\/feedback-files\/(\d+)$/);
  if (m && method === 'GET') {
    const f = db.prepare('SELECT * FROM feedback_files WHERE id=?').get(m[1]);
    if (!f) return sendJSON(res, 404, { error: '附件不存在' });
    if (!ctx.account.is_admin && f.account_id !== ctx.account.id) return sendJSON(res, 403, { error: '无权查看该附件' });
    const fp = path.join(UPLOAD_DIR, f.safe_name);
    if (!fp.startsWith(UPLOAD_DIR) || !fs.existsSync(fp)) return sendJSON(res, 404, { error: '附件已丢失' });
    const buf = fs.readFileSync(fp);
    res.writeHead(200, {
      'Content-Type': f.mime || 'application/octet-stream',
      'Content-Length': buf.length,
      // 中文文件名走 RFC5987，浏览器才认得；这里不落 Content-Disposition:inline 之外的东西
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.orig_name),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.end(buf);
  }

  // ---------- 统计 ----------
  if (p === '/api/stats' && method === 'GET') {
    // 🔴 今日销售额 + 订单数 + 低库存预警 = 纯经营数据，客户一律不给
    if (isCustomer(ctx)) return sendJSON(res, 403, { error: '客户账号不能查看经营统计' });
    const today = db.prepare("SELECT COALESCE(SUM(COALESCE(payable,total)),0) as sales, COUNT(*) as cnt FROM orders WHERE book_id=? AND date(COALESCE(order_date,created_at))=date('now','localtime') AND status='paid'").get(bookId);
    const low = db.prepare("SELECT p.name, COALESCE(i.qty,0) as qty, COALESCE(i.low_threshold,0) as low FROM products p LEFT JOIN inventory i ON i.product_id=p.id WHERE p.book_id=? AND COALESCE(i.low_threshold,0)>0 AND COALESCE(i.qty,0) <= COALESCE(i.low_threshold,0)").all(bookId);
    return sendJSON(res, 200, { todaySales: today.sales, todayOrders: today.cnt, lowStock: low });
  }

  return sendJSON(res, 404, { error: '接口不存在' });
}

// 对外暴露的账户/套账字段（不含密码）
function pubAcc(a) { return { id: a.id, username: a.username, display_name: a.display_name, role: a.role, roleLabel: roleLabel(a.role), book_id: a.book_id, active: a.active, is_admin: !!a.is_admin, whitelisted: !!a.whitelisted, banned_reason: a.banned_reason || null, banned_at: a.banned_at || null, created_at: a.created_at, customer_id: a.customer_id ? Number(a.customer_id) : null,
    perms: a.perms || null,
    // 2026-10-19 多门店：客户端（手机版）拿它渲染门店切换器
    customer_ids: a.role === 'customer' ? custStoreIdsOf(a, a.book_id) : [] }; }
function pubBook(b) { return b ? { id: b.id, name: b.name } : null; }
function permsOf(role) { return can(role, '*') ? ['*'] : (ROLES[role] ? ROLES[role].perms.slice() : []); }
function myBooks(acc) {
  const rows = db.prepare('SELECT b.id, b.name, b.owner_account_id FROM books b JOIN account_books ab ON ab.book_id=b.id WHERE ab.account_id=? ORDER BY b.id').all(acc.id);
  if (rows.length) return rows.map(r => ({ id: r.id, name: r.name, role: acc.role }));
  return [{ id: acc.book_id, name: (db.prepare('SELECT name FROM books WHERE id=?').get(acc.book_id) || {}).name || '默认套账', role: acc.role }];
}

const compCache = new Map(); // key: etag + ':' + enc  ->  已压缩的 Buffer；避免每个请求重复 gzip 大文件（app.js 等）

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const fp = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(fp);
    let cacheCtrl;
    if (ext === '.html') {
      // HTML 本身永不缓存，并给 JS/CSS 引用注入基于文件修改时间的版本号：
      // 安卓 App(WebView) 直接缓存了 js/app.js，导致改了服务器也看不到更新。
      // 加 ?v=<mtime> 后，每次部署文件变化版本号就变，WebView 必然当新地址重新拉取。
      let html = data.toString('utf8');
      // 🔴 v5.7.2（2026-10-22 经理「优化网页版及手机版加载速度」）：
      //   版本号从「只注入 app.js + style.css 两个文件的 mtime」→ 改成「**全部 js/css
      //   都注入，且版本号用文件内容哈希**」。三处收益：
      //     ① 覆盖全部 7 个 js + 4 个 css（原来有 9 个资源没版本号，每次都要回服务器
      //        问「有没有新的」，高延迟线路上每个多一个 RTT，白白多花 1~3 秒）；
      //     ② mtime 只有毫秒精度，同一秒内连续部署两次会撞版本号 → 浏览器把旧版
      //        永久锁死（曾出现「改了媒体查询但线上仍按旧侧栏宽度渲染」）。内容哈希
      //        只要有一个字节不同就变，同秒部署也绝不撞车；
      //     ③ 哈希可以安全配 immutable（nginx 侧 map 已就位），浏览器从此不回源问。
      //   代价是首次要读一遍文件算哈希 —— 用 mtime+size 做缓存键，文件没动就直接复用。
      const vhashCache = serveStatic._vh || (serveStatic._vh = new Map());
      const vhash = (rel) => {
        try {
          const fp2 = path.join(PUBLIC_DIR, rel);
          const st = fs.statSync(fp2);
          const key = st.mtimeMs + ':' + st.size;
          const hit = vhashCache.get(rel);
          if (hit && hit.key === key) return hit.v;
          const v = crypto.createHash('sha1').update(fs.readFileSync(fp2)).digest('hex').slice(0, 10);
          vhashCache.set(rel, { key: key, v: v });
          return v;
        } catch (e) { return '0'; }
      };
      // 一次性给所有 js/css 引用补 ?v=。
      // 🔴 踩过的坑：第一版写成 `(m, tag, rel) => m + '?v=' + vhash(rel)`，
      //    而正则的 group0 含**结尾引号** → 结果变成 href="a.css"?v=xxx ，
      //    ?v= 落在引号外面，HTML 属性破版（浏览器会当畸形属性丢弃）。
      //    正确做法：**整个属性重建**，?v= 必须落在引号里面。
      //🔴 还要跳过 HTML 注释：将来有人在注释里写一句「见 href="css/style.css"」，
      //    就会被无差别注入成 ?v=，把说明文字变成脏数据（虽不致命，但会让注释
      //    永久显示一个假版本号，且以后 diff 源码时对不上）。
      //    做法：先把注释整段抠出来占位，替换完再放回去。
      const comments = [];
      html = html.replace(/<!--[\s\S]*?-->/g, (m) => { comments.push(m); return '\u0000C' + (comments.length - 1) + '\u0000'; });
      html = html.replace(/(src|href)="((?:js|css)\/[^"?]+)"/g,
        (m, tag, rel) => tag + '="' + rel + '?v=' + vhash(rel) + '"');
      html = html.replace(/\u0000C(\d+)\u0000/g, (m, i) => comments[Number(i)]);
      data = Buffer.from(html, 'utf8');
      cacheCtrl = 'no-store';
    } else {
      // 🔴🔴 带 ?v= 的静态资源**绝不能给 immutable**。
      //    原因：?v= 用的是文件 mtime（毫秒），而同一秒内多次部署会出现相同/相近 mtime；
      //    再叠加 gzip 压缩缓存层，浏览器会把旧版 CSS/JS 永久锁死 —— 实测
      //    「移动端媒体查询改了但线上仍按 220px 侧栏渲染，MAIN 只剩 170px」。
      //    改成 must-revalidate：命中 ETag 时只发 304，几乎零开销，但内容永远是最新的。
      // 🔴🔴 2026-11-08 商品图用**内容哈希命名** → 同一个 URL 的字节永远不变，
      //   可以安全地给一年 immutable：浏览器/中转层命中后**完全不再回源**。
      //   服务器按流量计费，这一条能省掉绝大多数图片重复下载。
      if (pathname.indexOf('/uploads/products/') === 0) {
        cacheCtrl = 'public, max-age=31536000, immutable';
      } else {
        cacheCtrl = pathname.indexOf('?v=') >= 0 || (req.url && req.url.indexOf('?v=') >= 0)
          ? 'public, max-age=0, must-revalidate'
          : 'no-cache';
      }
    }
    // 用内容哈希做 ETag（必须先算：下方压缩缓存的 key 依赖它）
    const etag = 'W/"' + crypto.createHash('md5').update(data).digest('hex') + '"';
    // gzip/deflate 压缩：文本资源（js/css/html/json/svg）压缩比可达 70%+，显著加快首屏
    const compressible = ['.js', '.css', '.html', '.json', '.svg', '.txt', '.map'].includes(ext);
    const encHdr = req.headers['accept-encoding'] || '';
    let body = data, encoding = null;
    if (compressible && data.length > 512) {
      const enc = encHdr.includes('gzip') ? 'gzip' : (encHdr.includes('deflate') ? 'deflate' : null);
      if (enc) {
        const ck = etag + ':' + enc;
        let cb = compCache.get(ck);
        if (!cb) {
          cb = enc === 'gzip' ? zlib.gzipSync(data) : zlib.deflateSync(data);
          if (compCache.size > 200) compCache.clear(); // 防内存无限增长
          compCache.set(ck, cb);
        }
        body = cb; encoding = enc;
      }
    }
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    // 🔴 防外链第二道：浏览器层面禁止跨站引用我们的静态大文件
    if (pathname.indexOf('/uploads/') === 0 || pathname.indexOf('/downloads/') === 0) {
      headers['Cross-Origin-Resource-Policy'] = 'same-site';
    }
    if (encoding) headers['Content-Encoding'] = encoding;
    // 明确给出 Content-Length：否则走 chunked，客户端拿不到总大小，App 内更新进度条无法显示百分比
    headers['Content-Length'] = body.length;
    headers['ETag'] = etag;
    headers['Cache-Control'] = cacheCtrl;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, headers);
    res.end(body);
  });
}

const requestHandler = async (req, res) => {
  // 🔴🔴 2026-11-08 防外链：必须放在**最外层入口**。
  //   踩过的坑：一开始写进了 handleApi()，而那个函数只处理 /api/ 前缀，
  //   图片 (/uploads/...) 和安装包 (/downloads/...) 走的是 serveStatic，
  //   检查根本不会执行 —— 实测外站 Referer 仍然能拿到图。
  try {
    const _hp = new URL(req.url, 'http://x').pathname;
    if (isHotlinkBlocked(req, _hp)) {
      res.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-site'
      });
      return res.end('Forbidden: hotlink not allowed');
    }
  } catch (e) { /* 解析失败不拦，交给后续逻辑 */ }

  // CORS：原生打包 App 的页面源是 capacitor://localhost，访问接口属跨域，需放行
  const origin = req.headers.origin;
  if (origin) {
    const reqHost = req.headers.host || 'localhost';
    let allow = false;
    if (ALLOWED_ORIGINS.length) {
      allow = ALLOWED_ORIGINS.includes(origin);
    } else {
      try {
        const oh = new URL(origin).host;
        allow = (oh === reqHost) || origin === 'capacitor://localhost' || origin === 'ionic://localhost';
      } catch (e) { allow = false; }
    }
    if (allow) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    }
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname.startsWith('/api/')) await handleApi(req, res, u);
    // 🔴 v5.5：/downloads/apk 短链（网页版二维码 / 手机版「下载手机版」按钮都指这里）。
    //    二维码里不能写 R2 预签名 URL（7天过期，扫不出来），所以固定指这个短链，
    //    由 refresh_apk_url.sh 持续把 update.json 指向最新版，短链永不变。
    //    以前这里落到 serveStatic 找 public/downloads/apk 这个文件→ 404，扫码必然失败。
    else if (u.pathname === '/downloads/apk') redirectApk(req, res, findLocalApk());
    // 🔴🔴 2026-11-03（经理「担心移动端下载被刷流量」）：
    //    **服务器本地实体 APK 一律不再直出**，全部 302 到 R2 预签名直链。
    //    背景：erp.example.com 是 DNS-only 直连（不走 Cloudflare），服务器在香港
    //    VH Global（按流量/带宽计费的 VPS），累计出网已 160GB。而实体包的 URL
    //    是**可猜的**（HePingERP-v<版本号>-release.apk），任何人拿到就能无限拉
    //    22.9MB/次，全从服务器出网烧钱 —— 这是唯一绕过 R2 的口子。
    //    现在：.apk 直链 → 302 → R2（Cloudflare R2 出网免费）→ 服务器零出流量。
    //    保留 fallback：万一 update.json 里 r2Url 缺失（R2 配置异常/续签失败），
    //    仍回落到本地实体文件直出，保证员工永远下得到包（宁可烧流量也不能断更新）。
    else if (/^\/downloads\/[^/]+\.apk$/i.test(u.pathname)) redirectApk(req, res, u.pathname);
    else serveStatic(req, res, u.pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: String(e.message || e) });
    else res.end();
  }
};

/**
 * 🔴 找出服务器本地存在的 APK 实体文件（相对 public 的路径），用作 R2 不可用时的兜底。
 *    规则：只认 public/downloads/ 下的 .apk；若有多个，取最新修改的那个。
 *    找不到返回 null（此时只能 503）。
 */
function findLocalApk() {
  try {
    const dir = path.join(PUBLIC_DIR, 'downloads');
    const list = fs.readdirSync(dir).filter(f => /\.apk$/i.test(f)).map(f => {
      try { return { f, t: fs.statSync(path.join(dir, f)).mtimeMs }; } catch (e) { return { f, t: 0 }; }
    });
    if (!list.length) return null;
    list.sort((a, b) => b.t - a.t);
    return '/downloads/' + list[0].f;
  } catch (e) { return null; }
}

/**
 * /downloads/apk（以及任何 /downloads/*.apk 直链）→ 302 到 update.json 里的最新版 R2 预签名地址
 *
 * 🔴🔴 2026-11-03：签名从 (res) 改为 (req, res, fallbackPath)。
 *   原因：本地实体 APK 的直链是**可猜的**（HePingERP-v<版本号>-release.apk），
 *   而 erp 站点是 DNS-only 直连、服务器按流量计费 → 任何人猜到 URL 就能无限刷
 *   服务器出网（22.9MB/次）。所以实体包也一律 302 到 R2（出网免费），服务器零出流量。
 *   fallbackPath：仅当 update.json 里拿不到可用的 r2Url 时，才回落到本地实体文件直出，
 *   保证「R2 续签失败 / update.json 损坏」时员工仍能下到包（更新链路不能因为省钱而断）。
 */
function redirectApk(req, res, fallbackPath) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'downloads/update.json'), 'utf8'));
    // 🔴🔴 2026-10-23 根治「移动版 App 里点「用浏览器下载」下到的是旧版本」：
    //   update.json 的 **url 现在是永久短链**（就是本路径 /downloads/apk 自身），
    //   **r2Url** 才是 R2 预签名直链。两者不可对换！
    //
    //   为什么必须改成这样（经理实测定案）：
    //     App 内部那条 updateInfo.url 是 **App 启动时 check() 抓一次就长期复用** 的，
    //     而旧结构里它是**带版本号的 R2 直链**（.../HePingERP-v5.6.6-release.apk?X-Amz-Signature=…），
    //     它会**永久指向发版那一刻的旧包**——服务器后来再发多少版都无效。
    //     员工手机上点它下到的就是旧版。
    //   改成短链后，App 里那条 url 永远是 /downloads/apk，
    //   服务器每次请求都实时 302 到**当时的最新版**，从根上消灭「旧版直链」。
    let target = j.r2Url || j.url;
    if (!target) throw new Error('update.json 无 url/r2Url');
    // 防自环：绝不能 302 回短链自己（否则浏览器无限重定向）
    if (/\/downloads\/apk(\?|$)/.test(target)) throw new Error('update.json 目标自环');
    // 302 而不是 307：APK 是 GET，302 后浏览器/微信会正常跟随下载
    res.writeHead(302, {
      Location: target,
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    return res.end('redirecting to v' + j.versionName);
  } catch (e) {
    // 🔴 兜底：R2 地址不可用时，宁可烧服务器流量也要保证员工能下到包
    if (fallbackPath) {
      console.warn('[apk] R2 预签名不可用，回落本地实体文件：' + e.message);
      return serveStatic(req, res, fallbackPath);
    }
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('APK 暂不可用，请稍后重试');
  }
}

const server = http.createServer(requestHandler);

// ---- 内容合规治理：初始化 + 巡检定时器 ----
// 必须在 db 就绪后初始化。巡检每分钟一次：把「超期未整改」的违规记录
// 复核一遍（内容可能已被改名），仍违规则自动封禁该账号并踢下线。
MOD = modServer.init({ db, SESSIONS });
setInterval(() => { try { MOD.sweep(); } catch (e) { console.error('sweep:', e.message); } }, 60 * 1000);
MOD.sweep(); // 启动时先跑一次：重启期间超期的记录立刻生效，不必等满 1 分钟
console.log(`[moderation] 合规巡检已启动：整改窗口 ${MOD.GRACE_MINUTES} 分钟`);

// HTTP 监听地址：生产建议设 127.0.0.1（仅本机/反代可达），消除公网明文直连暴露；
// 反代(如 your-domain HTTPS)在同机转发到 127.0.0.1:PORT 即可。默认 0.0.0.0 便于本地开发。
const HTTP_BIND = process.env.ERP_BIND || '0.0.0.0';
server.listen(PORT, HTTP_BIND, () => console.log(`ERP running: http://${HTTP_BIND}:${PORT}`));

// ---- 可选 HTTPS 监听（启用网页蓝牙/USB 打印所需的安全上下文） ----
// 仅在存在证书时启动；证书由运维在服务器上生成到 /www/erp/tls/{key,cert}.pem。
// 自签证书在浏览器需手动信任一次，但 origin 仍属「安全上下文」，Web Bluetooth/Web Serial 即可用。
const TLS_KEY = process.env.ERP_TLS_KEY || path.join(__dirname, 'tls', 'key.pem');
const TLS_CRT = process.env.ERP_TLS_CRT || path.join(__dirname, 'tls', 'cert.pem');
let httpsServer = null;   // 提升到外层，优雅关闭时一并 stop
if (fs.existsSync(TLS_KEY) && fs.existsSync(TLS_CRT)) {
  try {
    const https = require('https');
    const tlsPort = process.env.TLS_PORT || 3443;
    httpsServer = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CRT) }, requestHandler);
    httpsServer.listen(tlsPort, () => console.log(`ERP HTTPS running: https://localhost:${tlsPort}`));
  } catch (e) {
    console.error('HTTPS 启动失败:', e.message);
  }
} else {
  console.log('未找到 TLS 证书（tls/key.pem, tls/cert.pem），仅启动 HTTP；网页蓝牙/USB 打印不可用。');
}
// ---- 内存计数定期清理（2026-11-23）----
// CAPTCHAS / LOGIN_FAILS / _ipFails 原先只在访问时惰性判断，过期项不会主动删除，
// 长时间运行后 Map 只增不减。这里每 5 分钟扫一次。
setInterval(() => {
  try {
    const now = Date.now();
    for (const [k, v] of CAPTCHAS) if (!v || v.exp < now) CAPTCHAS.delete(k);
    for (const [k, v] of LOGIN_FAILS) if (!v || now - v.ts > FAIL_WINDOW) LOGIN_FAILS.delete(k);
    for (const [k, v] of _ipFails) if (!v || now - v.t > IP_FAIL_WINDOW) _ipFails.delete(k);
  } catch (e) { console.error('[cleanup]', e.message); }
}, 5 * 60 * 1000).unref();

// ---- 优雅关闭（2026-11-23）----
// systemd 停止/重启时先发 SIGTERM。原实现无处理，进程被直接杀掉，
// 在途请求硬断、事务可能悬挂。这里给 10 秒排空窗口，再关库退出。
let _shuttingDown = false;
function gracefulShutdown(sig) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  console.log(`[shutdown] 收到 ${sig}，停止接收新连接，等待在途请求`);
  const force = setTimeout(() => { console.error('[shutdown] 等待超时，强制退出'); process.exit(1); }, 10000);
  if (force.unref) force.unref();
  try { if (httpsServer) httpsServer.close(); } catch (e) {}
  server.close(() => {
    try { if (db.isTransaction) db.exec('ROLLBACK'); } catch (e) {}
    try { db.close(); } catch (e) {}
    console.log('[shutdown] 已优雅退出');
    process.exit(0);
  });
  // 主动断开空闲 keep-alive 连接，否则 close 要等到超时才返回
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
// 兜底：记录未捕获异常/未处理的 rejection，避免进程静默死掉、线上无日志
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', (e && e.stack) || e);
  try { if (db.isTransaction) db.exec('ROLLBACK'); } catch (_) {}
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', (e && e.stack) || e);
});

module.exports = { server };
