import http from 'node:http';
import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { exportCatalog,readCatalog } from './catalog-excel.mjs';

const db = new DatabaseSync(process.env.KHO_DB || new URL('./kho.sqlite', import.meta.url));
db.exec(`PRAGMA foreign_keys = ON;
PRAGMA secure_delete = ON;
CREATE TABLE IF NOT EXISTS medicine (id INTEGER PRIMARY KEY, code TEXT UNIQUE COLLATE NOCASE, name TEXT, unit TEXT);
CREATE TABLE IF NOT EXISTS lot (id INTEGER PRIMARY KEY, medicine INTEGER REFERENCES medicine, batch TEXT, expiry TEXT, stock INTEGER CHECK(stock >= 0), UNIQUE(medicine,batch));
CREATE TABLE IF NOT EXISTS movement (id INTEGER PRIMARY KEY, lot INTEGER REFERENCES lot, delta INTEGER, note TEXT, time TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS asset (id INTEGER PRIMARY KEY, code TEXT UNIQUE COLLATE NOCASE, name TEXT, category TEXT, location TEXT, keeper TEXT, status TEXT, note TEXT);`);

const root = '/kho/';
const medicineColumns = db.prepare('PRAGMA table_info(medicine)').all();
if (!medicineColumns.some(column => column.name === 'category')) {
  db.exec("ALTER TABLE medicine ADD COLUMN category TEXT NOT NULL DEFAULT ''");
}
if (!medicineColumns.some(column => column.name === 'archived')) db.exec('ALTER TABLE medicine ADD COLUMN archived TEXT');
for (const [name,type] of Object.entries({manager:"TEXT NOT NULL DEFAULT ''", quick_expiry:'TEXT', quick_buy:'INTEGER', quick_sell:'INTEGER', stock_kind:"TEXT NOT NULL DEFAULT 'medicine'"})) {
  if (!medicineColumns.some(column => column.name === name)) db.exec(`ALTER TABLE medicine ADD COLUMN ${name} ${type}`);
}
const movementColumns = db.prepare('PRAGMA table_info(movement)').all();
if (!movementColumns.some(column => column.name === 'price')) {
  db.exec('ALTER TABLE movement ADD COLUMN price INTEGER');
}
if (!movementColumns.some(column => column.name === 'purpose')) db.exec("ALTER TABLE movement ADD COLUMN purpose TEXT NOT NULL DEFAULT ''");
if (!movementColumns.some(column => column.name === 'location')) db.exec("ALTER TABLE movement ADD COLUMN location TEXT NOT NULL DEFAULT 'warehouse'");
if (!movementColumns.some(column => column.name === 'price_pending')) db.exec('ALTER TABLE movement ADD COLUMN price_pending INTEGER NOT NULL DEFAULT 0');
if (!movementColumns.some(column => column.name === 'actor')) db.exec('ALTER TABLE movement ADD COLUMN actor INTEGER REFERENCES account(id)');
if (!movementColumns.some(column => column.name === 'hidden_at')) db.exec('ALTER TABLE movement ADD COLUMN hidden_at TEXT');
if (!db.prepare('PRAGMA table_info(lot)').all().some(column => column.name === 'counter_stock')) db.exec('ALTER TABLE lot ADD COLUMN counter_stock INTEGER NOT NULL DEFAULT 0 CHECK(counter_stock>=0)');
db.exec('CREATE INDEX IF NOT EXISTS movement_time ON movement(time)');
db.exec(`CREATE TABLE IF NOT EXISTS handover (
  id INTEGER PRIMARY KEY, asset INTEGER NOT NULL REFERENCES asset,
  recipient TEXT NOT NULL, confirmer TEXT, note TEXT,
  requested TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, confirmed TEXT, cancelled TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_handover ON handover(asset) WHERE confirmed IS NULL AND cancelled IS NULL;
CREATE INDEX IF NOT EXISTS handover_asset ON handover(asset,id);`);
db.exec(`CREATE TABLE IF NOT EXISTS account (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session (
  token TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES account ON DELETE CASCADE, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS password_request (
  account INTEGER PRIMARY KEY REFERENCES account ON DELETE CASCADE, requested TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
db.exec(`CREATE TABLE IF NOT EXISTS receipt_draft (
  account INTEGER NOT NULL REFERENCES account, medicine INTEGER NOT NULL REFERENCES medicine,
  expiry TEXT NOT NULL, price INTEGER NOT NULL, price_set INTEGER NOT NULL, note TEXT NOT NULL, PRIMARY KEY(account,medicine)
);`);
db.exec(`CREATE TABLE IF NOT EXISTS catalog_import (
  token TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES account ON DELETE CASCADE,
  expires INTEGER NOT NULL, plan TEXT NOT NULL
);`);
const accountColumns = db.prepare('PRAGMA table_info(account)').all();
for (const column of ['email','phone']) {
  if (!accountColumns.some(existing => existing.name === column)) db.exec(`ALTER TABLE account ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
}
if (!accountColumns.some(column => column.name === 'hidden_catalog_columns')) db.exec("ALTER TABLE account ADD COLUMN hidden_catalog_columns TEXT NOT NULL DEFAULT '[]'");
if (!accountColumns.some(column => column.name === 'archived')) db.exec('ALTER TABLE account ADD COLUMN archived TEXT');
const assetColumns = db.prepare('PRAGMA table_info(asset)').all();
for (const [name,type] of Object.entries({quantity:'INTEGER NOT NULL DEFAULT 1',manager_id:'INTEGER REFERENCES account(id)',archived:'TEXT',stock_item:'INTEGER REFERENCES medicine(id)',catalog_code:'TEXT COLLATE NOCASE',latest_issue:'INTEGER',latest_issue_at:'TEXT',issued_total:'INTEGER'})) {
  if (!assetColumns.some(column => column.name === name)) db.exec(`ALTER TABLE asset ADD COLUMN ${name} ${type}`);
}
db.exec(`CREATE TABLE IF NOT EXISTS asset_change (
  id INTEGER PRIMARY KEY, asset INTEGER REFERENCES asset, action TEXT NOT NULL,
  draft TEXT NOT NULL, requester INTEGER NOT NULL REFERENCES account,
  reviewer INTEGER REFERENCES account, decision TEXT, decided_by INTEGER REFERENCES account,
  requested TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, decided TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS asset_pending_change ON asset_change(asset) WHERE decision IS NULL AND asset IS NOT NULL;`);
db.exec(`CREATE TABLE IF NOT EXISTS asset_stock (
  asset INTEGER NOT NULL REFERENCES asset(id), lot INTEGER NOT NULL REFERENCES lot(id),
  quantity INTEGER NOT NULL CHECK(quantity>0), PRIMARY KEY(asset,lot)
);`);
db.exec('CREATE INDEX IF NOT EXISTS asset_display_code ON asset(COALESCE(catalog_code,code) COLLATE NOCASE)');
const handoverColumns = db.prepare('PRAGMA table_info(handover)').all();
for (const column of ['recipient_user','approved_by','confirmed_by','requested_by']) {
  if (!handoverColumns.some(existing => existing.name === column)) db.exec(`ALTER TABLE handover ADD COLUMN ${column} INTEGER REFERENCES account(id)`);
}
if (!handoverColumns.some(column => column.name === 'approved_at')) db.exec('ALTER TABLE handover ADD COLUMN approved_at TEXT');
if (!handoverColumns.some(column => column.name === 'self_service')) {
  db.exec(`BEGIN IMMEDIATE;
    ALTER TABLE handover ADD COLUMN self_service INTEGER NOT NULL DEFAULT 0;
    UPDATE handover SET self_service=1 WHERE approved_by IS NULL AND recipient_user IS NOT NULL AND confirmed IS NULL AND cancelled IS NULL
      AND asset IN (SELECT id FROM asset WHERE archived IS NULL AND status='Trong kho')
      AND COALESCE((SELECT previous.recipient FROM handover previous WHERE previous.asset=handover.asset AND previous.confirmed IS NOT NULL ORDER BY previous.id DESC LIMIT 1),'')='';
    COMMIT;`);
}
const css = readFileSync(new URL('./style.css', import.meta.url));
const assetLookupScript = readFileSync(new URL('./asset-lookup.js', import.meta.url));
const catalogFilterScript = readFileSync(new URL('./catalog-filters.js', import.meta.url));
const notificationScript = readFileSync(new URL('./notifications.js', import.meta.url));
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const query = (sql, ...args) => db.prepare(sql).all(...args);
const field = (label, name, type = 'text', value = '', required = true) => `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${type === 'number' ? 'min="1" max="1000000000"' : 'maxlength="250"'} ${required ? 'required' : ''}></label>`;
const select = (label, name, options) => `<label>${label}<select name="${name}" required>${options}</select></label>`;
const option = (value, label, selected = false) => `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(label)}</option>`;
const form = (action, fields, label) => `<form method="post" action="${root}${action}"><div class="fields">${fields}</div><button>${label}</button></form>`;
const table = (headers, rows, empty, variant = '') => rows.length ? `<div class="scroll${variant ? ' '+variant : ''}"><table role="table"><thead role="rowgroup"><tr role="row">${headers.map(h => `<th role="columnheader" scope="col">${h}</th>`).join('')}</tr></thead><tbody role="rowgroup">${rows.map(row => `<tr role="row"${row.highlight ? ' class="expiry-alert"' : ''}>${row.map((cell,index) => `<td role="cell"${row.columns ? ` data-column="${row.columns[index]}"` : ''}><span class="mobile-label" aria-hidden="true">${esc(headers[index])}</span><div class="cell-value">${cell}</div></td>`).join('')}</tr>`).join('')}</tbody></table></div>` : `<p class="empty">${empty}</p>`;

const iconPaths = {
  brand:'M9 3h6v6h6v6h-6v6H9v-6H3V9h6z',
  stock:'M3 10 12 4l9 6v10H3z M8 20v-7h8v7 M8 16h8',
  report:'M3 20h18 M6 16v-4 M12 16V8 M18 16V4',
  asset:'M3 7h18v13H3z M8 7V4h8v3 M3 12h18 M10 12v2h4v-2',
  users:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 20v-2a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v2',
  logout:'M10 4H4v16h6 M9 12h12m-4-4 4 4-4 4',
  add:'M12 5v14 M5 12h14',
  download:'M12 3v12m-4-4 4 4 4-4 M4 17v4h16v-4',
  history:'M3 12a9 9 0 1 1 2 6 M3 5v7h7 M12 7v5l3 2',
  bell:'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21h4'
};
const icon = name => `<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[name]}"/></svg>`;
const today = () => new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Ho_Chi_Minh'}).format(new Date());
const noExpiry = '9999-12-31';
const date = value => value === noExpiry ? 'Không hạn dùng' : value ? value.split('-').reverse().join('/') : 'Chưa nhập hạn dùng';
const priceMissing = row => row.price_pending || row.price === null;
const statuses = ['Đang sử dụng', 'Trong kho', 'Đang sửa chữa', 'Đã thanh lý'];
const roles = {admin:'Quản trị', manager:'Quản lý kho', staff:'Nhân viên'};
const isManagerRole = role => role === 'admin' || role === 'manager';
const manages = user => isManagerRole(user?.role);
const permissionGroups = {
  'Kho thuốc': {stock_add:'Thêm thuốc',stock_edit:'Sửa thuốc',stock_delete:'Xóa / khôi phục thuốc',warehouse_in:'Nhập kho',counter_in:'Nhập quầy / chỉnh tồn quầy',counter_out:'Xuất quầy'},
  'Tài sản': {asset_add:'Thêm / yêu cầu cấp',asset_edit:'Sửa tài sản',asset_delete:'Xóa tài sản',asset_review:'Duyệt yêu cầu',asset_handover:'Bàn giao'}
};
db.exec('CREATE TABLE IF NOT EXISTS account_permission (account INTEGER REFERENCES account(id) ON DELETE CASCADE, permission TEXT NOT NULL, PRIMARY KEY(account,permission))');
db.exec('CREATE TABLE IF NOT EXISTS account_permission_custom (account INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE)');
const defaultPermission = (role,key) => ['warehouse_in','counter_in'].includes(key) ? role === 'admin' :
  key.startsWith('stock_') || ['counter_out','asset_review','asset_handover'].includes(key) ? isManagerRole(role) : true;
const warehousePermissions = Object.keys(permissionGroups['Kho thuốc']);
const permissionEligible = (role,key) => warehousePermissions.includes(key) || defaultPermission(role,key);
const hasPermission = (user,key) => db.prepare('SELECT 1 FROM account_permission_custom WHERE account=?').get(user.id)
  ? permissionEligible(user.role,key) && Boolean(db.prepare('SELECT 1 FROM account_permission WHERE account=? AND permission=?').get(user.id,key))
  : defaultPermission(user.role,key);
const canAccessStock = user => manages(user) || Boolean(user && warehousePermissions.some(key => hasPermission(user,key)));
const actionPermissions = {
  archive:'stock_delete',restore:'stock_delete',editExpiry:'stock_edit',
  receive:'warehouse_in',adjustStock:'warehouse_in',completeReceipt:'warehouse_in',
  issue:'counter_out',issueDrug:'counter_out',assetRemove:'asset_delete',
  handover:'asset_handover',request:'asset_add'
};
function requiredPermissions(action,data) {
  if (action === 'medicine') return [data.get('id')?.trim() ? 'stock_edit' : 'stock_add',...(hasFields(data,initialReceiptFields) ? ['warehouse_in'] : [])];
  if (action === 'assets') return [data.get('id')?.trim() ? 'asset_edit' : 'asset_add'];
  if (action === 'assetReplenish') return ['asset_add'];
  if (action === 'applyCatalog') return ['stock_add','stock_edit'];
  if (action === 'quick') return [
    ...(hasFields(data,['in']) ? ['warehouse_in'] : []),
    ...(hasFields(data,['counter_in','counter']) || data.has('transfer_expiry') ? ['counter_in'] : []),
    ...(hasFields(data,['out']) ? ['counter_out'] : [])
  ];
  if (action === 'saveMedicineDetail') return ['stock_edit',
    ...(['detail_warehouse','detail_buy','detail_note',...initialReceiptFields.map(key => `receipt_${key}`)].some(key => data.has(key)) ? ['warehouse_in'] : []),
    ...(data.has('detail_counter') ? ['counter_in'] : [])
  ];
  return actionPermissions[action] ? [actionPermissions[action]] : [];
}
const needsSetup = () => !db.prepare('SELECT 1 FROM account LIMIT 1').get();
const hash = value => createHash('sha256').update(value).digest('hex');
const sessionToken = req => (req.headers.cookie || '').match(/(?:^|;\s*)kho_session=([a-f0-9]{64})(?:;|$)/)?.[1];
const sessionUser = req => {
  const token = sessionToken(req);
  if (!token) return;
  return db.prepare('SELECT account.id,username,name,role,hidden_catalog_columns FROM account JOIN session ON account.id=session.account WHERE token=? AND expires>? AND account.archived IS NULL').get(hash(token),Date.now());
};
const cookie = (token, age) => `kho_session=${token}; Path=${root}; HttpOnly; SameSite=Strict; Max-Age=${age}${process.env.KHO_HTTPS === '1' ? '; Secure' : ''}`;
function passwordHash(password) {
  if (!password.length || password.length > 128) throw Error('Nhập mật khẩu tối đa 128 ký tự.');
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password,salt,64).toString('hex')}`;
}

function matchesPassword(password, encoded) {
  if (password.length > 128) return false;
  const [salt, stored] = (encoded || `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':');
  return timingSafeEqual(scryptSync(password,salt,64),Buffer.from(stored,'hex')) && Boolean(encoded);
}

function createAccount(data, role) {
  const username = (data.get('username') || '').trim();
  const name = (data.get('name') || '').trim();
  const password = data.get('password') || '';
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) throw Error('Tên đăng nhập gồm 3–40 ký tự: chữ không dấu, số, dấu chấm, gạch dưới hoặc gạch ngang.');
  if (!name || name.length > 100) throw Error('Nhập họ tên tối đa 100 ký tự.');
  if (!Object.hasOwn(roles,role)) throw Error('Quyền tài khoản không hợp lệ.');
  db.prepare('INSERT INTO account(username,name,role,password) VALUES (?,?,?,?)').run(username,name,role,passwordHash(password));
}

function pendingAssetReceipts(user,returnField) {
  const receipts = query(`SELECT handover.id,asset.id AS asset,COALESCE(asset.catalog_code,asset.code) AS code,asset.name,asset.quantity,asset.keeper
    FROM handover JOIN asset ON asset.id=handover.asset
    WHERE handover.recipient_user=? AND (handover.self_service=1 OR handover.approved_by IS NOT NULL) AND handover.confirmed IS NULL AND handover.cancelled IS NULL AND asset.archived IS NULL
    ORDER BY handover.id DESC`,user.id);
  return `<section id="xac-nhan-tai-san" data-live-kho aria-live="polite"><h2>Tài sản chờ bạn xác nhận</h2>${table(['Mã','Tên tài sản','Số lượng','Người quản lý','Thao tác'],receipts.map(row => [esc(row.code),esc(row.name),row.quantity,esc(row.keeper || '—'),form('confirm',hidden('id',row.asset)+hidden('handover',row.id)+hidden(returnField,'1'),'Xác nhận đã nhận')]),'Bạn không có tài sản nào chờ xác nhận.')}</section>`;
}

function profilePage(user,formState) {
  const profile = db.prepare('SELECT email,phone FROM account WHERE id=?').get(user.id);
  const value = (name,fallback) => formState?.data.get(name) ?? fallback;
  const passwordField = (label,name,autocomplete) => `<label>${label}<input name="${name}" type="password" autocomplete="${autocomplete}" maxlength="128" required></label>`;
  return `<h1>Cá nhân</h1><section><h2>Thông tin cá nhân</h2><p>Tên đăng nhập <strong>${esc(user.username)}</strong> · ${roles[user.role]}</p>${form('profile',field('Họ tên','name','text',value('name',user.name))+field('Email','email','email',value('email',profile.email),false)+field('Số điện thoại','phone','tel',value('phone',profile.phone),false),'Lưu thông tin')}</section>
    <section><h2>Đổi mật khẩu</h2>${form('password',passwordField('Mật khẩu hiện tại','current_password','current-password')+passwordField('Mật khẩu mới','new_password','new-password')+passwordField('Nhập lại mật khẩu mới','repeat_password','new-password'),'Đổi mật khẩu')}</section>
    ${pendingAssetReceipts(user,'return_profile')}`;
}

const accountSearch = params => (params.get('q') || '').slice(0,120).trim();
const accountPageNumber = params => Math.max(1,Math.min(1000000,Number.parseInt(params.get('page'),10) || 1));
const accountListReturn = (data,notice) => `users?${new URLSearchParams({...notice,q:accountSearch(data),page:accountPageNumber(data)})}#danh-sach-tai-khoan`;

function accountsPage(user,params) {
  const search = accountSearch(params);
  const term = normalize(search);
  const accounts = query('SELECT id,username,name,role FROM account WHERE archived IS NULL ORDER BY name COLLATE NOCASE,username')
    .filter(account => normalize(account.name).includes(term) || normalize(account.username).includes(term));
  const pageSize = 12;
  const pages = Math.max(1,Math.ceil(accounts.length/pageSize));
  const page = Math.min(pages,accountPageNumber(params));
  const selection = hidden('q',search)+hidden('page',page);
  const pageUrl = number => `${root}users?${esc(new URLSearchParams({q:search,page:number}))}#danh-sach-tai-khoan`;
  const pageLink = (number,label) => `<a href="${pageUrl(number)}">${label}</a>`;
  const pagination = pages > 1 ? `<div class="pagination catalog-pagination" aria-label="Trang tài khoản">${page > 1 ? pageLink(page-1,'Trang trước') : ''}<span>Trang ${page} / ${pages}</span>${page < pages ? pageLink(page+1,'Trang sau') : ''}
    <form method="get" action="${root}users#danh-sach-tai-khoan">${hidden('q',search)}<input aria-label="Số trang" type="number" name="page" inputmode="numeric" min="1" max="${pages}" value="${page}" required><button>Đến trang</button></form></div>` : '';
  const requests = query('SELECT account.id,account.username,account.name,password_request.requested FROM password_request JOIN account ON account.id=password_request.account ORDER BY requested DESC,account.id');
  const resetForm = id => `<details><summary>Đặt lại mật khẩu</summary>${form('resetPassword',hidden('id',id)+selection+'<label>Mật khẩu mới<input type="password" name="password" maxlength="128" autocomplete="new-password" required></label>','Xác nhận đặt lại')}</details>`;
  const resetAction = id => id === user.id ? `<a href="${root}profile">Đổi mật khẩu của tôi</a>` : resetForm(id);
  const permissionForm = account => `<details class="column-settings"><summary>Quyền Kho và Tài sản</summary><form method="post" action="${root}permissions">${hidden('id',account.id)}${selection}
    ${Object.entries(permissionGroups).map(([group,items]) => `<fieldset><legend>${group}</legend><div class="column-options">${Object.entries(items).map(([key,label]) => `<label><input type="checkbox" name="permission" value="${key}" ${hasPermission(account,key) ? 'checked' : ''} ${permissionEligible(account.role,key) ? '' : 'disabled'}>${label}</label>`).join('')}</div></fieldset>`).join('')}
    <div class="row-actions"><button>Lưu quyền</button><button name="reset" value="1">Theo vai trò</button></div></form></details>`;
  return `<h1>Tài khoản</h1><section><h2>Yêu cầu đặt lại mật khẩu${requests.length ? ` (${requests.length})` : ''}</h2>${table(['Tên đăng nhập','Họ tên','Thời gian gửi','Thao tác'],requests.map(a => [esc(a.username),esc(a.name),esc(timestamp(a.requested)),resetAction(a.id)]),'Chưa có yêu cầu chờ xử lý.')}</section>
    <section><h2>Tạo tài khoản</h2>${form('users',field('Tên đăng nhập','username')+field('Họ tên','name')+field('Mật khẩu','password','password')+select('Quyền','role',Object.entries(roles).reverse().map(([id,label]) => option(id,label)).join('')),'Tạo tài khoản')}</section>
    <section id="danh-sach-tai-khoan"><h2>Phân quyền và mật khẩu</h2>
      <form class="daily-filter" method="get" action="${root}users#danh-sach-tai-khoan">${field('Tìm theo họ tên hoặc tên đăng nhập','q','search',search,false)}<button>Tìm</button></form>
      ${table(['Tên đăng nhập','Họ tên','Vai trò','Quyền thao tác','Mật khẩu','Thao tác'],accounts.slice((page-1)*pageSize,page*pageSize).map(a => {
        const id = `role-${a.id}`;
        const own = a.id === user.id;
        const role = own ? esc(roles[a.role]) : `<select name="role" form="${id}" aria-label="Vai trò của ${esc(a.username)}">${Object.entries(roles).map(([key,label]) => option(key,label,key === a.role)).join('')}</select>`;
        const removeLink = `${root}users?${esc(new URLSearchParams({q:search,page,remove_account:a.id}))}#account-${a.id}`;
        const action = own ? '—' : `<div id="account-${a.id}" class="row-actions account-role-actions"><form id="${id}" class="account-role-action" method="post" action="${root}role">${hidden('id',a.id)}${selection}<button>Lưu vai trò</button></form>
          <a class="button danger" href="${removeLink}">Xóa</a></div>${params.get('remove_account') === String(a.id) ? `<form class="account-remove" method="post" action="${root}deleteAccount">${hidden('id',a.id)}${selection}
          <p>Xóa tài khoản <strong>${esc(a.username)}</strong>? Tài khoản sẽ bị đăng xuất và mất quyền đăng nhập.</p><div class="row-actions"><button class="danger-button">Xác nhận xóa</button><a href="${pageUrl(page)}">Hủy</a></div></form>` : ''}`;
        return [esc(a.username),esc(a.name),role,permissionForm(a),resetAction(a.id),action];
      }),'Không tìm thấy tài khoản phù hợp.')}${pagination}</section>`;
}

function loginPage(params) {
  const setup = needsSetup();
  if (setup) return `<section class="login"><h1>Tạo tài khoản quản trị đầu tiên</h1>${form('setup',field('Tên đăng nhập','username')+field('Họ tên','name')+field('Mật khẩu','password','password'),'Tạo tài khoản quản trị')}</section>`;
  const forgot = params.get('forgot') === '1';
  return `<section class="login"><h1>${forgot ? 'Quên mật khẩu' : 'Đăng nhập'}</h1>
    <form method="post" action="${root}${forgot ? 'forgotPassword' : 'login'}"><div class="fields">
    <label>Tên đăng nhập<input name="username" maxlength="128" autocomplete="username" required></label>
    ${forgot ? '' : '<label>Mật khẩu<input name="password" type="password" maxlength="128" autocomplete="current-password" required></label>'}</div>
    <div class="login-actions"><button>${forgot ? 'Gửi yêu cầu' : 'Đăng nhập'}</button>
    <a class="button login-secondary" href="${root}login${forgot ? '' : '?forgot=1'}">${forgot ? 'Quay lại đăng nhập' : 'Quên mật khẩu'}</a></div></form></section>`;
}

const normalize = value => value.toLowerCase().normalize('NFD').replace(/\p{M}/gu,'').replace(/đ/g,'d');
const timestamp = value => new Date(value.replace(' ','T')+'Z').toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'});
const hidden = (name,value) => `<input type="hidden" name="${name}" value="${esc(value)}">`;
const money = value => `${new Intl.NumberFormat('vi-VN').format(value)} ₫`;
const priceField = (label,value = '',required = true) => `<label>${label} (₫)<input type="number" name="price" min="0" max="1000000000" step="1" value="${esc(value)}" ${required ? 'required' : ''}></label>`;
const validDay = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0,10) === value;
};
const shiftDay = (value,days) => new Date(Date.parse(`${value}T00:00:00Z`)+days*86400000).toISOString().slice(0,10);
const utcBoundary = value => new Date(`${value}T00:00:00+07:00`).toISOString().slice(0,19).replace('T',' ');
const dailyHeaders = ['Ngày','Mã thuốc','Tên thuốc','Đơn vị','Hạn dùng','Tồn đầu','Nhập','Xuất','Tồn cuối','Tồn kho cuối','Tồn quầy cuối'];
const reportLocations = {all:'Tổng kho và quầy',warehouse:'Kho',counter:'Quầy'};
const reportLocation = params => Object.hasOwn(reportLocations,params.get('location')) ? params.get('location') : 'all';
const reportStockHeaders = location => location === 'all' ? dailyHeaders : dailyHeaders.slice(0,9);
const searchText = params => (params.get('q') || '').slice(0,250).trim();
const matchesDrug = (row,search) => normalize(`${row.code} ${row.name}`).includes(search);
function matchMedicine(search) {
  const exact = search ? db.prepare('SELECT code FROM medicine WHERE code=?').get(search) : null;
  const partial = normalize(search);
  return exact ? row => row.code === exact.code : row => matchesDrug(row,partial);
}
const shiftMonths = (value,months) => {
  const [year,month,day] = value.split('-').map(Number);
  const next = new Date(Date.UTC(year,month-1+months,1));
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate();
  next.setUTCDate(Math.min(day,lastDay));
  return next.toISOString().slice(0,10);
};
const threeMonthsAfter = value => shiftMonths(value,3);

function reportPeriod(params) {
  const now = today();
  const requestedMode = params.get('mode');
  const mode = ['day','month','recent'].includes(requestedMode) ? requestedMode : 'day';
  const requestedDay = params.get('day') || '';
  const day = validDay(requestedDay) && requestedDay >= '1900' && requestedDay < '9999' ? requestedDay : now;
  const requestedMonth = params.get('month') || '';
  const month = validDay(`${requestedMonth}-01`) && requestedMonth >= '1900' && requestedMonth < '9999' ? requestedMonth : now.slice(0,7);
  const rawDays = Number(params.get('days') || 7);
  const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 3660 ? rawDays : 7;
  const monthStart = `${month}-01`;
  const followingMonth = `${shiftDay(monthStart,32).slice(0,7)}-01`;
  const first = mode === 'month' ? monthStart : mode === 'recent' ? shiftDay(now,1-days) : day;
  const last = mode === 'month' ? shiftDay(followingMonth,-1) : mode === 'recent' ? now : day;
  const detail = params.get('detail') || '';
  if (detail >= '1900' && detail <= now && validDay(detail) && (detail < first || detail > last)) return {mode:'day',day:detail,month,days,first:detail,last:detail};
  return {mode,day,month,days,first,last};
}

function dailyStock(first,last,match,location = 'all') {
  if (first > last) return [];
  const start = utcBoundary(first);
  const end = utcBoundary(shiftDay(last,1));
  const balances = query(`SELECT lot.id, medicine.id AS medicine, medicine.code, medicine.name, medicine.unit, lot.expiry,
    lot.stock+lot.counter_stock-COALESCE(SUM(movement.delta),0) AS opening,
    lot.counter_stock-COALESCE(SUM(CASE WHEN movement.location='counter' THEN movement.delta ELSE 0 END),0) AS counter
    FROM lot JOIN medicine ON medicine.id=lot.medicine
    LEFT JOIN movement ON movement.lot=lot.id AND movement.time>=?
    GROUP BY lot.id ORDER BY medicine.name COLLATE NOCASE, medicine.code, lot.expiry, lot.id`,start).filter(match);
  const movements = query(`SELECT lot, date(time,'+7 hours') AS day,
    SUM(CASE WHEN purpose<>'transfer' AND delta>0 THEN delta ELSE 0 END) AS received,
    SUM(CASE WHEN purpose<>'transfer' AND delta<0 THEN -delta ELSE 0 END) AS issued,
    SUM(CASE WHEN location='counter' AND delta>0 THEN delta ELSE 0 END) AS counterIn,
    SUM(CASE WHEN location='counter' AND delta<0 THEN -delta ELSE 0 END) AS counterOut,
    SUM(CASE WHEN location='warehouse' AND delta>0 THEN delta ELSE 0 END) AS warehouseIn,
    SUM(CASE WHEN location='warehouse' AND delta<0 THEN -delta ELSE 0 END) AS warehouseOut
    FROM movement WHERE time>=? AND time<? GROUP BY day,lot`,start,end);
  const byDay = new Map();
  for (const row of movements) {
    if (!byDay.has(row.day)) byDay.set(row.day,new Map());
    byDay.get(row.day).set(row.lot,row);
  }
  return (function* () {
    for (let day = first; day <= last; day = shiftDay(day,1)) {
      const changes = byDay.get(day);
      const totals = new Map();
      for (const lot of balances) {
        const movement = changes?.get(lot.id);
        const opening = lot.opening;
        const received = movement?.received || 0;
        const issued = movement?.issued || 0;
        const openingCounter = lot.counter;
        const openingWarehouse = opening-openingCounter;
        const counterIn = movement?.counterIn || 0;
        const counterOut = movement?.counterOut || 0;
        lot.opening = opening+received-issued;
        lot.counter += counterIn-counterOut;
        const numbers = location === 'warehouse' ? [openingWarehouse,movement?.warehouseIn || 0,movement?.warehouseOut || 0,lot.opening-lot.counter] :
          location === 'counter' ? [openingCounter,counterIn,counterOut,lot.counter] : [opening,received,issued,lot.opening,lot.opening-lot.counter,lot.counter];
        if (!numbers.some(Boolean)) continue;
        const key = `${lot.medicine}:${lot.expiry}`;
        const row = totals.get(key) || [day,lot.code,lot.name,lot.unit,lot.expiry,...numbers.map(() => 0)];
        numbers.forEach((value,index) => { row[5+index] += value; });
        totals.set(key,row);
      }
      yield* totals.values();
    }
  })();
}

const dailyOverviewHeaders = ['Thông tin thuốc','Tồn kho','Tồn quầy','Xuất quầy','Tổng số tiền'];
const quantityText = new Intl.NumberFormat('vi-VN');

function* groupDailyMedicines(rows) {
  let currentDay;
  const byMedicine = new Map();
  for (const row of rows) {
    const [day,code,name,unit,expiry] = row;
    const warehouse = row[9];
    const counter = row[10];
    if (day !== currentDay) {
      yield* byMedicine.values();
      byMedicine.clear();
      currentDay = day;
    }
    if (!byMedicine.has(code)) byMedicine.set(code,{day,code,name,unit,warehouse:0,counter:0,expiries:[]});
    const item = byMedicine.get(code);
    item.warehouse += warehouse ?? 0;
    item.counter += counter ?? 0;
    item.expiries.push({expiry,warehouse,counter});
  }
  yield* byMedicine.values();
}

function summarizeCounterSales(rows,closingDay) {
  const days = new Map();
  for (const row of rows) {
    if (row.purpose || row.location !== 'counter' || row.delta >= 0) continue;
    const key = `${closingDay ?? row.day}:${row.code}`;
    const sale = days.get(key) || {quantity:0,total:0n,unpriced:0};
    sale.quantity -= row.delta;
    if (priceMissing(row)) sale.unpriced++;
    else sale.total += BigInt(-row.delta)*BigInt(row.price);
    days.set(key,sale);
  }
  return days;
}

const salesAt = (sales,item) => sales.get(`${item.day}:${item.code}`) || {quantity:0,total:0n,unpriced:0};

function dailyOverviewCells(item,sales,saleDetails,showSaleDate = false) {
  const format = value => quantityText.format(value);
  const expiry = item.expiries.length === 0 ? '' : item.expiries.length === 1 ? `<small class="report-stock-meta">${date(item.expiries[0].expiry)}</small>` : `<details class="report-expiries"><summary>Xem ${item.expiries.length} hạn dùng</summary><ul>${item.expiries.map(row => `<li><strong>${date(row.expiry)}</strong><span>Kho ${format(row.warehouse)} · Quầy ${format(row.counter)}</span></li>`).join('')}</ul></details>`;
  const sale = salesAt(sales,item);
  const transactions = saleDetails?.get(item.code) || [];
  const detail = transactions.length ? `<details class="report-expiries"><summary>Chi tiết xuất quầy</summary><ul>${transactions.map(row => {
    const quantity = -row.delta;
    const amount = priceMissing(row) ? 'Chưa nhập đơn giá' : `${money(row.price)} = ${money(BigInt(quantity)*BigInt(row.price))}`;
    return `<li>${showSaleDate ? `<span>Ngày xuất ${date(row.day)}</span>` : ''}<strong>${date(row.expiry)}</strong><span>${format(quantity)}${priceMissing(row) ? ' · ' : ' × '}${amount}</span></li>`;
  }).join('')}</ul></details>` : '';
  return [
    `<strong>${esc(item.name)}</strong><small class="report-stock-meta">${esc(item.code)}${item.unit ? ` · ${esc(item.unit)}` : ''}</small>${expiry}`,
    format(item.warehouse),format(item.counter),format(sale.quantity),`<strong>${money(sale.total)}</strong>${sale.unpriced ? `<small class="report-stock-meta">${sale.unpriced} giao dịch chưa có giá</small>` : ''}${detail}`
  ];
}

function reportPage(params,user) {
  if (params.get('location') === 'equipment' || params.has('equipment')) return equipmentReportPage(params);
  const period = reportPeriod(params);
  const {day,month,days,first,last} = period;
  const search = searchText(params);
  const match = matchMedicine(search);
  const location = reportLocation(params);
  const dailyEnd = last < today() ? last : today();
  const requestedDetail = params.get('detail');
  const detail = requestedDetail && requestedDetail >= first && requestedDetail <= dailyEnd && validDay(requestedDetail) ? requestedDetail : '';
  const overviewFirst = detail || first;
  const closingDay = detail || dailyEnd;
  const multiDay = overviewFirst < closingDay;
  const savedSelection = new URLSearchParams({mode:period.mode,day,month,days,q:search,location});
  const paramsFor = (key,value) => { const result = new URLSearchParams(savedSelection); result.set(key,value); return esc(result); };
  const overview = new Map(first <= dailyEnd ? Array.from(groupDailyMedicines(dailyStock(closingDay,closingDay,match)), item => [item.code,item]) : []);
  const rows = reportMovements(first,last,match);
  const overviewRows = rows.filter(row => row.day >= overviewFirst && row.day <= closingDay && !row.purpose && row.location === 'counter' && row.delta < 0);
  const sales = summarizeCounterSales(overviewRows,closingDay);
  const scoped = location === 'all' ? rows : rows.filter(row => row.location === location);
  const history = scoped.filter(row => !row.hidden_at);
  const saleDetails = new Map();
  for (const row of overviewRows) {
    if (!overview.has(row.code)) overview.set(row.code,{day:closingDay,code:row.code,name:row.name,unit:row.unit,warehouse:0,counter:0,expiries:[]});
    if (user.role === 'admin' && !row.hidden_at) {
      if (!saleDetails.has(row.code)) saleDetails.set(row.code,[]);
      saleDetails.get(row.code).push(row);
    }
  }
  const historyUrl = `${root}reports?${paramsFor('history','1')}`;
  const reportFilter = (type,label,input) => `<form method="get" action="${root}reports">${hidden('mode',type)}${hidden('q',search)}${hidden('location',location)}${input}<button>${label}</button></form>`;
  return `<div class="heading report-title"><h1>Báo cáo nhập xuất tồn</h1><div class="report-downloads"><a class="button" href="${root}reports?${paramsFor('export','xml')}">Xuất XML mở bằng Excel</a><a class="button" href="${root}reports?${paramsFor('export','html')}">Xuất HTML</a></div></div>
    <section><form class="daily-filter report-search" method="get" action="${root}reports">${[...savedSelection].filter(([key]) => !['q','location'].includes(key)).map(([key,value]) => hidden(key,value)).join('')}${detail ? hidden('detail',detail) : ''}${field('Tìm theo mã hoặc tên thuốc','q','search',search,false)}${select('Vị trí lịch sử và tổng kỳ','location',Object.entries(reportLocations).map(([key,label]) => option(key,label,key === location)).join('')+option('equipment','Vật tư'))}<button>Lọc báo cáo</button><a href="${root}reports?equipment=1">Báo cáo vật tư</a></form></section>
    <section class="report-totals"><h2>Tổng số tiền${search ? ` · ${esc(search)}` : ''}</h2><p class="report-equation">${reportLocations[location]} · Kỳ ${date(first)} – ${date(last)}</p><div class="cards">${reportSummary(scoped,1)}${reportSummary(scoped,-1)}</div></section>
    <section><h2>Tồn theo từng thuốc${first <= dailyEnd ? ` · ${date(overviewFirst)}${multiDay ? ` – ${date(closingDay)}` : ''}` : ''}</h2><p class="report-equation">Tồn kho và tồn quầy chốt tại ngày cuối đang xem. Số lượng xuất và tiền cộng dồn trong khoảng ngày hiển thị.</p>
    <div class="cards report-filters">
      ${reportFilter('day','Xem ngày',field('Ngày','day','date',detail || day))}
      ${reportFilter('month','Xem tháng',field('Tháng','month','month',month))}
      ${reportFilter('recent','Xem số ngày',`<label>Số ngày gần đây (tính cả hôm nay)<input type="number" name="days" min="1" max="3660" value="${days}" required></label>`)}
    </div>
    ${table(dailyOverviewHeaders,Array.from(overview.values(),item => dailyOverviewCells(item,sales,saleDetails,multiDay)),'Không có tồn kho hoặc xuất quầy trong kỳ.','report-table')}</section>
    ${user.role === 'admin' ? `<section><div class="heading"><h2>Lịch sử nhập xuất kho và quầy</h2><a class="button icon-action" href="${historyUrl}">${icon('history')}<span>Xem lịch sử và xuất Excel</span></a></div>${table(movementHeaders,history.slice(0,8).map(movementCells),'Chưa có giao dịch trong kỳ.')}</section>` : ''}`;
}

function equipmentReportPage(params) {
  const search = searchText(params);
  const people = new Map();
  for (const row of query(`WITH usage AS (
      SELECT a.stock_item, h.recipient_user AS holder, SUM(COALESCE(a.latest_issue,a.quantity)) AS in_use
      FROM asset a JOIN handover h ON h.id=(SELECT id FROM handover WHERE asset=a.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1)
      WHERE a.archived IS NULL AND a.status='Đang sử dụng' AND h.recipient_user IS NOT NULL GROUP BY a.stock_item,h.recipient_user
    ), totals AS (
      SELECT stock_item,holder,SUM(quantity) AS issued,0 AS in_use FROM equipment_issue WHERE holder IS NOT NULL GROUP BY stock_item,holder
      UNION ALL SELECT stock_item,holder,0,in_use FROM usage
    )
    SELECT stock_item,account.name,account.username,SUM(issued) AS issued,SUM(in_use) AS in_use
    FROM totals JOIN account ON account.id=totals.holder GROUP BY stock_item,holder HAVING SUM(in_use)>0
    ORDER BY account.name,account.username`)) {
    if (!people.has(row.stock_item)) people.set(row.stock_item,[]);
    people.get(row.stock_item).push(row);
  }
  const rows = query(`WITH issued AS (
      SELECT stock_item AS medicine,SUM(issued_total) AS total FROM asset WHERE stock_item IS NOT NULL GROUP BY stock_item
    ), in_use AS (
      SELECT a.stock_item, SUM(COALESCE(a.latest_issue,a.quantity)) AS total FROM asset a
      WHERE a.archived IS NULL AND a.status='Đang sử dụng'
        AND (EXISTS (SELECT 1 FROM handover WHERE asset=a.id AND confirmed IS NOT NULL)
          OR NOT EXISTS (SELECT 1 FROM handover WHERE asset=a.id AND confirmed IS NULL AND cancelled IS NULL))
      GROUP BY a.stock_item
    )
    SELECT m.id,m.code,m.name,m.unit,COALESCE(issued.total,0) AS issued,COALESCE(in_use.total,0) AS in_use
    FROM medicine m LEFT JOIN issued ON issued.medicine=m.id LEFT JOIN in_use ON in_use.stock_item=m.id
    WHERE m.stock_kind='equipment' AND (m.archived IS NULL OR issued.total>0)
    ORDER BY m.name COLLATE NOCASE,m.code`).filter(matchMedicine(search));
  return `<p><a class="back" href="${root}reports">Quay lại báo cáo kho thuốc</a></p>
    <div class="heading"><h1>Báo cáo vật tư</h1></div>
    <section><form class="daily-filter" method="get" action="${root}reports">${hidden('equipment','1')}
      ${field('Tìm theo mã hoặc tên vật tư','q','search',search,false)}<button>Tìm</button></form>
      <p class="report-equation">Tổng đã cấp cộng dồn các lần cấp từ kho. Số lượng đang dùng lấy theo lần cấp gần nhất trên từng dòng tài sản đang sử dụng.</p>
      ${table(['Mã vật tư','Tên vật tư','Đơn vị tính','Tổng đã cấp','Số lượng đang dùng'],
        rows.map(row => {
          const holders = people.get(row.id) || [];
          const details = holders.length ? `<details><summary>Người đang dùng (${holders.length})</summary><ul>${holders.map(person =>
            `<li>${esc(person.name)} (${esc(person.username)}) · Đã cấp <strong>${person.issued}</strong> · Đang dùng <strong>${person.in_use}</strong></li>`).join('')}</ul></details>` : '';
          return [esc(row.code),esc(row.name)+details,esc(row.unit),row.issued,row.in_use];
        }),'Không tìm thấy vật tư phù hợp.','report-table')}</section>`;
}

const movementHeaders = ['Thời điểm','Thuốc','Hạn dùng','Nghiệp vụ','Số lượng','Đơn giá','Thành tiền','Người thao tác','Ghi chú'];
function movementLabel(row) {
  if (row.purpose === 'asset') return row.delta > 0 ? 'Hoàn từ tài sản' : 'Cấp tài sản';
  if (row.purpose === 'adjustment') return 'Điều chỉnh tồn kho';
  const place = row.location === 'counter' ? 'quầy' : 'kho';
  if (row.purpose === 'transfer') return `${row.delta > 0 ? 'Chuyển vào' : 'Chuyển ra từ'} ${place}`;
  return `${row.delta > 0 ? 'Nhập' : 'Xuất'} ${place}`;
}
const movementCells = row => [timestamp(row.time),`${esc(row.code)} · ${esc(row.name)}`,date(row.expiry),movementLabel(row),`${Math.abs(row.delta)} ${esc(row.unit)}`,row.purpose ? '—' : priceMissing(row) ? `${money(0)} · Chưa nhập giá` : money(row.price),row.price === null ? '—' : money(BigInt(row.price)*BigInt(Math.abs(row.delta))),esc(row.actor_name || '—'),esc(row.note)];
function reportMovements(first,last,match) {
  return query(`SELECT movement.id,time,date(time,'+7 hours') AS day,delta,price,price_pending,note,purpose,location,hidden_at,lot.expiry,medicine.code,medicine.name,medicine.unit,account.name AS actor_name
    FROM movement JOIN lot ON lot.id=movement.lot JOIN medicine ON medicine.id=lot.medicine
    LEFT JOIN account ON account.id=movement.actor
    WHERE time>=? AND time<? ORDER BY time DESC,movement.id DESC`,utcBoundary(first),utcBoundary(shiftDay(last,1))).filter(match);
}

const supportedHistoryDay = value => value >= '1900' && value < '9999' && validDay(value);

function stockHistorySelection(params) {
  const period = reportPeriod(params);
  const from = params.get('from') || '';
  const to = params.get('to') || '';
  const useRange = supportedHistoryDay(from) && supportedHistoryDay(to) && from <= to;
  return {history:'1',from:useRange ? from : period.first,to:useRange ? to : period.last,q:searchText(params),location:reportLocation(params),hidden:params.get('hidden') === '1' ? '1' : ''};
}

function stockHistoryRows(selection) {
  const rows = reportMovements(selection.from,selection.to,matchMedicine(selection.q));
  return rows.filter(row => Boolean(row.hidden_at) === (selection.hidden === '1') && (selection.location === 'all' || row.location === selection.location));
}

function stockHistoryPage(params) {
  const selection = stockHistorySelection(params);
  const rows = stockHistoryRows(selection);
  const pageSize = 50;
  const pages = Math.max(1,Math.ceil(rows.length/pageSize));
  const page = Math.min(pages,Math.max(1,Number.parseInt(params.get('page'),10) || 1));
  const href = values => `${root}reports?${esc(new URLSearchParams({...selection,...values}))}`;
  const cutoff = (months) => date(shiftMonths(today(),-months));
  const scope = Object.entries(selection).map(([key,value]) => hidden(`view_${key}`,value)).join('');
  const cleanup = `<details><summary>Dọn lịch sử</summary><p>Các giao dịch được đưa vào mục Đã ẩn và vẫn được tính trong tồn kho, tồn quầy và tổng tiền.</p>
    <form method="post" action="${root}manageHistory">${scope}<div class="fields">${select('Mốc dọn','range',option('3',`Trước ${cutoff(3)} (3 tháng)`)+option('6',`Trước ${cutoff(6)} (6 tháng)`)+option('custom','Khoảng ngày tự chọn')+option('all','Toàn bộ lịch sử'))}${field('Từ ngày (mốc tự chọn)','clean_from','date','',false)}${field('Đến ngày (mốc tự chọn)','clean_to','date','',false)}</div><label class="inline-confirm"><input type="checkbox" name="confirm_cleanup" value="1" required>Áp dụng cho mọi thuốc ở kho và quầy trong mốc dọn</label>
    <p>Xóa vĩnh viễn áp dụng cho cả giao dịch đã ẩn và xóa dữ liệu lịch sử dùng để tính báo cáo. Số tồn hiện tại được giữ nguyên.</p>
    <label class="inline-confirm"><input type="checkbox" name="confirm_delete" value="1">Tôi xác nhận xóa vĩnh viễn nếu bấm nút Xóa vĩnh viễn</label>
    <div class="row-actions"><button>Ẩn giao dịch</button><button class="danger-button" name="delete_history" value="1">Xóa vĩnh viễn</button></div></form></details>`;
  const restore = `<form method="post" action="${root}manageHistory">${scope}${hidden('restore_history','1')}<button>Khôi phục các dòng đã ẩn trong bộ lọc</button></form>`;
  return `<p><a class="back" href="${root}reports">Quay lại báo cáo</a></p><div class="heading"><h1>Lịch sử giao dịch</h1><a class="button icon-action" href="${href({export:'xlsx'})}">${icon('download')}<span>Xuất Excel</span></a></div>
    <section><form class="daily-filter" method="get" action="${root}reports">${hidden('history','1')}${hidden('hidden',selection.hidden)}${field('Từ ngày','from','date',selection.from)}${field('Đến ngày','to','date',selection.to)}${field('Tìm mã hoặc tên thuốc','q','search',selection.q,false)}${select('Vị trí','location',Object.entries(reportLocations).map(([key,label]) => option(key,label,key === selection.location)).join(''))}<button>Lọc lịch sử</button></form>
    <div class="row-actions"><a href="${href({hidden:''})}" ${!selection.hidden ? 'aria-current="page"' : ''}>Đang hiển thị</a><a href="${href({hidden:'1'})}" ${selection.hidden ? 'aria-current="page"' : ''}>Đã ẩn</a></div></section>
    <section>${selection.hidden ? restore : ''}${cleanup}</section>
    <section><h2>${selection.hidden ? 'Giao dịch đã ẩn' : 'Giao dịch'} <span class="muted">${rows.length} dòng</span></h2>${table(movementHeaders,rows.slice((page-1)*pageSize,page*pageSize).map(movementCells),'Không có giao dịch phù hợp.')}
      ${pages > 1 ? `<div class="pagination">${page > 1 ? `<a href="${href({page:page-1})}">Trang trước</a>` : ''}<span>Trang ${page} / ${pages}</span>${page < pages ? `<a href="${href({page:page+1})}">Trang sau</a>` : ''}</div>` : ''}</section>`;
}

async function exportStockHistory(res,params) {
  const selection = stockHistorySelection(params);
  const rows = stockHistoryRows(selection).map(row => {
    const quantity = Math.abs(row.delta);
    const price = row.purpose || priceMissing(row) ? '' : row.price;
    const amount = price === '' ? '' : BigInt(quantity)*BigInt(price);
    return [timestamp(row.time),`${row.code} · ${row.name}`,date(row.expiry),movementLabel(row),quantity,price,amount === '' ? '' : amount <= 999999999999999n ? Number(amount) : String(amount),row.actor_name || '',row.note || ''];
  });
  const bytes = await exportCatalog(movementHeaders,rows,[],'Lịch sử kho và quầy');
  res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':`attachment; filename="lich-su-kho-quay_${selection.from}_${selection.to}.xlsx"`,'Cache-Control':'no-store'}).end(bytes);
}

function reportSummary(rows,direction) {
  const matching = rows.filter(row => !row.purpose && Math.sign(row.delta) === direction);
  const total = matching.reduce((sum,row) => priceMissing(row) ? sum : sum+BigInt(Math.abs(row.delta))*BigInt(row.price),0n);
  return `<section><h2>${direction > 0 ? 'Tổng giá trị nhập' : 'Tổng giá trị xuất'}</h2><strong>${money(total)}</strong><p>${matching.length} giao dịch · ${matching.filter(priceMissing).length} chưa có giá</p></section>`;
}

async function exportHtmlReport(res,params,user) {
  const {first,last} = reportPeriod(params);
  const search = searchText(params);
  const match = matchMedicine(search);
  const location = reportLocation(params);
  const daily = dailyStock(first,last < today() ? last : today(),match);
  const allTransactions = reportMovements(first,last,match);
  const sales = summarizeCounterSales(allTransactions);
  const transactions = location === 'all' ? allTransactions : allTransactions.filter(row => row.location === location);
  function* reportTable(headers,rows,cells,empty) {
    yield `<div class="scroll"><table><thead><tr>${headers.map(header => `<th scope="col">${header}</th>`).join('')}</tr></thead><tbody>`;
    let hasRows = false;
    for (const row of rows) {
      hasRows = true;
      yield `<tr>${cells(row).map(value => `<td>${value}</td>`).join('')}</tr>\n`;
    }
    if (!hasRows) yield `<tr><td colspan="${headers.length}">${empty}</td></tr>`;
    yield '</tbody></table></div>';
  }
  function* document() {
    yield `<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Báo cáo nhập xuất tồn thuốc</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:20px;color:#182d39}h1{margin-bottom:8px}.totals{display:flex;gap:24px;flex-wrap:wrap}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;text-align:left}td,th{border:1px solid #d4e0e3;padding:7px 10px}th{background:#eaf2f3}tbody tr:nth-child(even){background:#f3f7f8}.report-stock-meta,.report-expiries li span{display:block;color:#536872}.report-expiries ul{padding-left:18px}</style><main><h1>Báo cáo nhập xuất tồn thuốc</h1><p>Kỳ báo cáo ${date(first)} – ${date(last)}${search ? ` · Thuốc lọc: ${esc(search)}` : ''}</p><div class="totals">${reportSummary(transactions,1)}${reportSummary(transactions,-1)}</div><h2>Tồn theo từng thuốc</h2>`;
    yield `<p>Vị trí: ${reportLocations[location]}</p>`;
    yield* reportTable(['Ngày',...dailyOverviewHeaders],groupDailyMedicines(daily),item => [date(item.day),...dailyOverviewCells(item,sales)],'Không có tồn kho hoặc giao dịch trong kỳ.');
    if (user.role === 'admin') {
      yield '<h2>Chi tiết giao dịch</h2>';
      yield* reportTable(movementHeaders,transactions.filter(row => !row.hidden_at),movementCells,'Chưa có giao dịch trong kỳ.');
    }
    yield '</main></html>';
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Disposition':`attachment; filename="nhap-xuat-ton_${first}_${last}.html"`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; sandbox"});
  try { await pipeline(Readable.from(document()),res); }
  catch (error) { if (!res.destroyed) res.destroy(error); }
}

async function exportDailyReport(res,params) {
  const {first,last} = reportPeriod(params);
  const location = reportLocation(params);
  const match = matchMedicine(searchText(params));
  const end = last < today() ? last : today();
  const sales = summarizeCounterSales(reportMovements(first,last,match));
  const summaries = groupDailyMedicines(dailyStock(first,end,match));
  const rows = dailyStock(first,end,match,location);
  const xmlRow = values => `<Row>${values.map(value => {
    const type = typeof value === 'number' ? 'Number' : 'String';
    const xml = String(value).replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,'');
    return `<Cell><Data ss:Type="${type}">${esc(xml)}</Data></Cell>`;
  }).join('')}</Row>\n`;
  function* sheets(name,headers,data) {
    const sheet = index => `<Worksheet ss:Name="${name} ${index}"><Table>\n${xmlRow(headers)}`;
    let index = 1;
    let count = 0;
    yield sheet(index);
    for (const row of data) {
      if (count === 60000) { yield '</Table></Worksheet>\n'; yield sheet(++index); count = 0; }
      yield xmlRow(row);
      count++;
    }
    yield '</Table></Worksheet>\n';
  }
  function* summaryData() {
    for (const item of summaries) {
      const sale = salesAt(sales,item);
      yield [item.day,item.code,item.name,item.unit,item.warehouse,item.counter,sale.quantity,sale.total <= 999999999999999n ? Number(sale.total) : String(sale.total)];
    }
  }
  function* detailData() {
    for (const row of rows) yield row.map((value,column) => column === 4 && value === noExpiry ? date(value) : value ?? '');
  }
  function* workbook() {
    yield '<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n';
    yield* sheets('Tong hop',['Ngày','Mã thuốc','Tên thuốc','Đơn vị',...dailyOverviewHeaders.slice(1)],summaryData());
    yield* sheets('Nhap xuat ton',reportStockHeaders(location),detailData());
    yield '</Workbook>';
  }
  res.writeHead(200,{'Content-Type':'application/xml; charset=utf-8','Content-Disposition':`attachment; filename="nhap-xuat-ton_${first}_${last}.xml"`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  try { await pipeline(Readable.from(workbook()),res); }
  catch (error) { if (!res.destroyed) res.destroy(error); }
}

const initialReceiptFields = ['expiry','quantity','price','note'];
const hasFields = (data,fields) => fields.some(name => (data.get(name) || '').trim());

function newMedicineForm(groups,state,canReceive) {
  const errors = state?.errors || {};
  const focus = Object.keys(errors)[0] || 'name';
  const input = (label,name,type = 'text',attributes = '') => {
    const id = `new-${name}`;
    const error = errors[name];
    return `<label for="${id}">${label}<input id="${id}" name="${name}" type="${type}" value="${esc(state?.data.get(name) || '')}" ${attributes} ${focus === name ? 'autofocus' : ''} ${error ? `aria-invalid="true" aria-describedby="${id}-error"` : ''}>${error ? `<span id="${id}-error" class="field-error">${esc(error)}</span>` : ''}</label>`;
  };
  return `<form method="post" action="${root}medicine" novalidate>
    ${state ? `<p class="notice error" role="alert">${esc(state.message)}</p>` : ''}
    <div class="fields">
      ${input('Mã thuốc','code','text','maxlength="250" placeholder="Tự tạo nếu bỏ trống"')}
      ${input('Tên thuốc','name','text','required maxlength="250"')}
      <label>Loại hàng<select name="stock_kind">${option('medicine','Thuốc',state?.data.get('stock_kind') !== 'equipment')}${option('equipment','Thiết bị / vật tư',state?.data.get('stock_kind') === 'equipment')}</select></label>
      ${input('Đơn vị tính','unit','text','maxlength="250"')}
      ${input('Nhóm thuốc','category','text','maxlength="250" list="groups"')}
      ${input('Người quản lý','manager','text','maxlength="250"')}
      <datalist id="groups">${groups.map(g => option(g,g)).join('')}</datalist>
      ${canReceive ? `<fieldset><legend>Nhập tồn đầu (tùy chọn)</legend><div class="fields">
        ${input('Hạn dùng','expiry','date')}
        ${input('Số lượng','quantity','number','min="1" max="1000000000" step="1"')}
        ${input('Đơn giá nhập (₫)','price','number','min="0" max="1000000000" step="1"')}
        ${input('Đơn giá bán (₫)','sell_price','number','min="0" max="1000000000" step="1"')}
        ${input('Ghi chú nhập','note','text','maxlength="250"')}
      </div></fieldset>` : ''}
    </div><button>Lưu thuốc</button></form>`;
}

function validateNewMedicine(data,{checkCode = true} = {}) {
  const errors = {};
  const value = name => (data.get(name) || '').trim();
  for (const name of ['code','name','unit','category','manager']) {
    if (value(name).length > 250) errors[name] = 'Dùng tối đa 250 ký tự.';
  }
  if (!value('name')) errors.name = 'Nhập tên thuốc.';
  if (checkCode && value('code') && !errors.code) {
    const existing = db.prepare('SELECT archived FROM medicine WHERE code=?').get(value('code'));
    if (existing) errors.code = existing.archived ? 'Mã thuốc này nằm trong mục Đã xóa. Hãy khôi phục thuốc cũ hoặc dùng mã khác.' : 'Mã thuốc này đã tồn tại. Hãy dùng mã khác.';
  }
  const sellPrice = value('sell_price');
  if (sellPrice && (!/^\d+$/.test(sellPrice) || Number(sellPrice) > 1e9)) errors.sell_price = 'Nhập đơn giá bán nguyên từ 0 đến 1 tỷ đồng.';
  if (hasFields(data,initialReceiptFields)) {
    const expiry = value('expiry');
    if (expiry) {
      if (!validDay(expiry)) errors.expiry = 'Nhập hạn dùng hợp lệ.';
      else if (expiry < today()) errors.expiry = 'Hạn dùng đã qua. Hãy kiểm tra lại ngày.';
    }
    const quantity = Number(value('quantity'));
    if (value('quantity') && (!Number.isInteger(quantity) || quantity < 0 || quantity > 1e9)) errors.quantity = 'Nhập số lượng nguyên từ 0 đến 1 tỷ.';
    if (value('price') && (!/^\d+$/.test(value('price')) || Number(value('price')) > 1e9)) errors.price = 'Nhập đơn giá nguyên từ 0 đến 1 tỷ đồng.';
    if (value('note').length > 250) errors.note = 'Dùng tối đa 250 ký tự.';
  }
  if (Object.keys(errors).length) {
    const error = new Error('Kiểm tra các ô được đánh dấu rồi bấm Lưu thuốc.');
    error.fields = errors;
    throw error;
  }
  return Number(sellPrice);
}

const catalogColumns = [
  ['code','Mã thuốc'], ['name','Tên thuốc',true], ['category','Nhóm thuốc'], ['manager','Người quản lý'],
  ['warehouse','Tồn kho'], ['receive','Nhập kho',false,true], ['counter','Tồn quầy'], ['transfer','Nhập quầy',false,true],
  ['issue','Xuất quầy'], ['expiry','Hạn gần nhất'], ['actions','Thao tác',true]
];
const excelFields = [
  ['code','Mã thuốc'],['name','Tên thuốc'],['stock_kind','Loại hàng'],['unit','Đơn vị tính'],
  ['category','Nhóm thuốc'],['manager','Người quản lý'],['sell_price','Đơn giá bán'],['expiry','Hạn dùng'],
  ['quantity','Số lượng nhập'],['price','Đơn giá nhập'],['note','Ghi chú nhập']
];

async function downloadCatalog(res,template,user) {
  const admin = user.role === 'admin';
  const rows = template ? [] : query(`SELECT medicine.*,COALESCE(SUM(lot.stock),0) AS warehouse,COALESCE(SUM(lot.counter_stock),0) AS counter,
    MIN(CASE WHEN lot.stock+lot.counter_stock>0 THEN NULLIF(lot.expiry,'') END) AS expiry,
    (SELECT movement.note FROM movement JOIN lot AS received ON received.id=movement.lot WHERE received.medicine=medicine.id
      AND movement.delta>0 AND movement.purpose='' AND movement.location='warehouse' ORDER BY movement.id DESC LIMIT 1) AS receipt_note
    FROM medicine LEFT JOIN lot ON lot.medicine=medicine.id WHERE medicine.archived IS NULL GROUP BY medicine.id ORDER BY medicine.name,medicine.code`)
    .map(m => [m.code,m.name,m.stock_kind === 'equipment' ? 'Thiết bị / vật tư' : 'Thuốc',m.unit || '',m.category || '',m.manager || '',m.quick_sell ?? 0,
      m.expiry && m.expiry !== noExpiry ? m.expiry : '', '',admin ? m.quick_buy ?? 0 : '',admin ? m.receipt_note || '' : '',m.warehouse,m.counter]);
  const balances = template ? [] : query(`SELECT medicine.code,medicine.name,medicine.unit,lot.expiry,SUM(lot.stock) AS warehouse,SUM(lot.counter_stock) AS counter
    FROM lot JOIN medicine ON medicine.id=lot.medicine WHERE medicine.archived IS NULL AND lot.stock+lot.counter_stock>0
    GROUP BY medicine.id,lot.expiry ORDER BY medicine.name,medicine.code,lot.expiry`)
    .map(row => [row.code,row.name,row.unit || '',row.expiry === noExpiry ? '' : row.expiry,row.warehouse,row.counter]);
  const bytes = await exportCatalog([...excelFields.map(([,label]) => label),'Tồn kho tham chiếu','Tồn quầy tham chiếu'],rows,template ? [] : [{name:'Tồn theo hạn dùng',headers:['Mã thuốc','Tên thuốc','Đơn vị tính','Hạn dùng','Tồn kho','Tồn quầy'],rows:balances}]);
  res.writeHead(200,{'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':`attachment; filename="${template ? 'mau-danh-muc-thuoc' : 'danh-muc-thuoc'}.xlsx"`,'Cache-Control':'no-store'}).end(bytes);
}

async function uploadCatalog(req,user) {
  const chunks = [];
  let size = 0;
  const type = req.headers['content-type'] || '';
  if (!type.startsWith('multipart/form-data;')) throw Error('Chọn tệp Excel .xlsx để nhập.');
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8*1024*1024) throw Error('Tệp Excel tối đa 8 MB.');
    chunks.push(chunk);
  }
  const formData = await new Response(Buffer.concat(chunks),{headers:{'Content-Type':type}}).formData();
  const file = formData.get('workbook');
  if (!file || typeof file === 'string' || !file.name.toLowerCase().endsWith('.xlsx')) throw Error('Chọn tệp Excel .xlsx để nhập.');
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length < 4 || bytes.readUInt16LE(0) !== 0x4b50) throw Error('Tệp này không phải Excel .xlsx hợp lệ.');
  const rows = await readCatalog(bytes);
  const headings = (rows[0] || []).map(value => normalize(String(value ?? '').trim()).replace(/\s*\(.*\)$/,''));
  const columns = new Map(excelFields.map(([key,label]) => [key,headings.indexOf(normalize(label))]).filter(([,index]) => index >= 0));
  if (!columns.has('name') && !columns.has('code')) throw Error('Dòng đầu tiên cần có cột Tên thuốc hoặc Mã thuốc.');
  const find = db.prepare('SELECT * FROM medicine WHERE code=?');
  const names = new Map();
  const nameKey = name => name.trim().normalize().toLocaleLowerCase('vi');
  for (const item of query('SELECT id,code,name FROM medicine WHERE archived IS NULL')) {
    const key = nameKey(item.name);
    names.set(key,[...(names.get(key) || []),item]);
  }
  const seen = new Set();
  const plans = [];
  for (let index = 1; index < rows.length; index++) {
      const row = rows[index];
      const data = new URLSearchParams([...columns].map(([key,column]) => [key,String(row[column] ?? '').trim()]));
      if (![...data.values()].some(Boolean)) continue;
      try {
        const code = data.get('code') || '';
        const name = data.get('name') || '';
        const sameName = !code && name ? names.get(nameKey(name)) || [] : [];
        if (sameName.length > 1) throw Error('Nhiều thuốc cùng tên. Nhập mã thuốc để chọn chính xác.');
        const existing = code ? find.get(code) : sameName[0];
        if (existing?.archived) throw Error('Mã này đang nằm trong mục Đã xóa.');
        const key = code || existing ? `code:${(code || existing.code).toLowerCase()}` : `name:${nameKey(name)}`;
        if (seen.has(key)) throw Error('Mặt hàng bị lặp trong tệp. Gộp số lượng vào một dòng.');
        seen.add(key);
        if (data.get('expiry')) {
          const original = row[columns.get('expiry')];
          const dmy = /^([0-9]{1,2})\/([0-9]{1,2})\/([0-9]{4})$/.exec(data.get('expiry'));
          if (typeof original === 'number' && Number.isInteger(original) && original >= 61 && original < 2958465) data.set('expiry',shiftDay('1899-12-30',original));
          else if (dmy) data.set('expiry',`${dmy[3]}-${dmy[2].padStart(2,'0')}-${dmy[1].padStart(2,'0')}`);
        }
        const kind = normalize(data.get('stock_kind') || '');
        if (kind && !existing) {
          if (['thiet bi / vat tu','thiet bi','vat tu','equipment'].includes(kind)) data.set('stock_kind','equipment');
          else if (['thuoc','medicine'].includes(kind)) data.set('stock_kind','medicine');
          else throw Error('Loại hàng phải là Thuốc hoặc Thiết bị / vật tư.');
        }
        if (existing) {
          data.set('name',existing.name);
          data.set('code',existing.code);
          for (const key of ['unit','category','manager','stock_kind','sell_price']) data.delete(key);
          if (!Number(data.get('quantity'))) for (const key of ['expiry','price','note']) data.delete(key);
        }
        validateNewMedicine(data,{checkCode:false});
        if (Number(data.get('quantity')) > 0 && !hasPermission(user,'warehouse_in')) throw Error('Tài khoản không có quyền nhập số lượng vào kho.');
        if (!hasPermission(user,'warehouse_in')) for (const key of initialReceiptFields) data.delete(key);
        plans.push({line:index+1,id:existing?.id ?? null,values:[...data]});
      } catch (error) {
        throw Error(`Dòng ${index+1}: ${error.fields ? Object.values(error.fields).join(' ') : error.message}`);
      }
  }
  if (!plans.length) throw Error('Tệp chưa có dòng thuốc để nhập.');
  const token = randomBytes(24).toString('hex');
  db.prepare('DELETE FROM catalog_import WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO catalog_import(token,account,expires,plan) VALUES (?,?,?,?)').run(token,user.id,Date.now()+30*60000,JSON.stringify(plans));
  return token;
}

function pendingCatalogImport(token,user) {
  return db.prepare('SELECT plan FROM catalog_import WHERE token=? AND account=? AND expires>?').get(token,user.id,Date.now());
}

function catalogImportPage(params,user) {
  const token = params.get('importPlan');
  const pending = pendingCatalogImport(token,user);
  const back = `<a class="back" href="${root}">Quay lại danh mục thuốc</a>`;
  if (!pending) return `<p>${back}</p><h1>Nhập danh mục Excel</h1><p>Phiếu xem trước đã hết hạn hoặc đã được xử lý. Hãy chọn lại tệp nếu cần nhập tiếp.</p>`;
  const plans = JSON.parse(pending.plan);
  const rows = plans.map(row => {
    const data = new URLSearchParams(row.values);
    const qty = Number(data.get('quantity'));
    return [row.line,esc(data.get('code') || 'Tự tạo'),esc(data.get('name')),qty,row.id ? 'Trùng với danh mục' : 'Thuốc mới',row.id ? qty ? `<label><input type="checkbox" name="add_stock" value="${row.line}"> Cộng vào tồn kho</label>` : 'Bỏ qua · Chưa có số lượng nhập' : 'Thêm thuốc'];
  });
  return `<p>${back}</p><h1>Xem trước danh mục Excel</h1><section><p>Chưa có dữ liệu nào được nhập. Dòng trùng được bỏ qua mặc định. Chỉ chọn <strong>Cộng vào tồn kho</strong> cho dòng bạn muốn ghi thêm số lượng. Các cột tồn tham chiếu trong tệp xuất chỉ để xem.</p>
    <form class="catalog-import" method="post" action="${root}applyCatalog">${hidden('importPlan',token)}${table(['Dòng Excel','Mã thuốc','Tên thuốc','Số lượng nhập','Kết quả kiểm tra','Xử lý'],rows,'Tệp không có dữ liệu.')}<div class="row-actions"><button>Xác nhận nhập</button><a href="${root}">Hủy</a></div></form></section>`;
}

function searchableCatalogFilter(label,name,choices,value,mobile = false) {
  const options = choices.map(([key,text]) => option(key,text,key === value)).join('');
  if (mobile) return `<label>${label}<select aria-label="${label}" name="${name}">${options}</select></label>`;
  const selected = choices.find(([key]) => value === key)?.[1] || choices[0][1];
  return `<details class="catalog-filter" data-catalog-filter><summary><span>${label}</span><strong data-filter-value>${esc(selected)}</strong></summary><div class="catalog-filter-menu">
    <label>Tìm ${label.toLowerCase()}<input data-filter-search type="search" placeholder="Gõ để tìm" autocomplete="off"></label>
    <select name="${name}" size="${Math.min(6,choices.length)}" aria-label="${label}">${options}</select>
    <p data-filter-empty hidden>Không có lựa chọn phù hợp.</p></div></details>`;
}

function medicinePage(params, formState, user) {
  if (params.has('importPlan')) return catalogImportPage(params,user);
  const canReceive = hasPermission(user,'warehouse_in');
  const canCounterIn = hasPermission(user,'counter_in');
  const canCounterOut = hasPermission(user,'counter_out');
  const canAdd = hasPermission(user,'stock_add');
  const canEditStock = hasPermission(user,'stock_edit');
  const canDeleteStock = hasPermission(user,'stock_delete');
  const canImport = canAdd && canEditStock;
  const medicines = query(`SELECT medicine.*, COALESCE(SUM(lot.stock),0) AS stock,COALESCE(SUM(lot.counter_stock),0) AS counter,
    MIN(CASE WHEN lot.stock+lot.counter_stock > 0 THEN NULLIF(lot.expiry,'') END) AS nextExpiry,
    MIN(CASE WHEN lot.stock+lot.counter_stock > 0 AND lot.expiry>=date('now','+7 hours') THEN lot.expiry END) AS nextValidExpiry,
    MAX(CASE WHEN lot.stock+lot.counter_stock > 0 AND lot.expiry<date('now','+7 hours') THEN NULLIF(lot.expiry,'') END) AS latestExpired,
    MAX(CASE WHEN lot.stock+lot.counter_stock > 0 AND lot.expiry='' THEN 1 ELSE 0 END) AS missingExpiry
    FROM medicine LEFT JOIN lot ON medicine.id=lot.medicine GROUP BY medicine.id ORDER BY medicine.name COLLATE NOCASE, medicine.code`);
  const groups = [...new Set(medicines.map(m => m.category).filter(Boolean))].sort((a,b) => a.localeCompare(b,'vi'));
  const item = medicines.find(m => String(m.id) === params.get('medicine'));
  if (item) {
    const back = `<p><a class="back" href="${root}${item.archived ? '?filter=archived' : ''}">Quay lại danh mục thuốc</a></p>`;
    if (canDeleteStock && params.has('delete') && !item.archived) {
      return `${back}<h1>Xóa thuốc</h1><section><h2>${esc(item.code)} · ${esc(item.name)}</h2><p>Thuốc sẽ chuyển vào mục Đã xóa. Tồn hiện tại là <strong>${item.stock} ${esc(item.unit)}</strong>. Lịch sử nhập xuất vẫn có trong báo cáo và bạn có thể khôi phục thuốc để tiếp tục nhập xuất.</p>${form('archive',hidden('id',item.id),'Xác nhận xóa')}</section>`;
    }
    const lots = query('SELECT expiry,SUM(stock) AS stock,SUM(counter_stock) AS counter FROM lot WHERE medicine=? GROUP BY expiry ORDER BY expiry',item.id);
    const available = lots.filter(l => l.counter > 0 && (!l.expiry || l.expiry >= today()));
    const adjustment = user.role === 'admin' && canReceive && !item.archived && lots.length ? `<section id="ton-kho"><h2>Chỉnh tồn kho</h2><p>Nhập số tồn mới trong kho cho hạn dùng đã chọn.</p>${form('adjustStock',hidden('medicine',item.id)+select('Hạn dùng','expiry',lots.map(l => option(l.expiry || 'blank',`${date(l.expiry)} · hiện có ${l.stock}`)).join(''))+`<label>Tồn kho mới<input type="number" name="target" min="0" max="1000000000" step="1" required></label>`+field('Lý do','note'),'Lưu tồn kho')}</section>` : '';
    const movements = user.role === 'admin' ? query('SELECT movement.*,lot.expiry,account.name AS actor_name FROM movement JOIN lot ON lot.id=movement.lot LEFT JOIN account ON account.id=movement.actor WHERE lot.medicine=? ORDER BY movement.id DESC',item.id) : [];
    const receiptDraft = canReceive ? db.prepare('SELECT expiry,price,price_set,note FROM receipt_draft WHERE account=? AND medicine=?').get(user.id,item.id) : null;
    const firstReceipt = movements.findLast(move => !move.purpose && move.delta > 0 && move.location === 'warehouse');
    const fields = values => `<dl class="medicine-facts">${values.map(([label,value]) => `<div><dt>${label}</dt><dd>${esc(value || '—')}</dd></div>`).join('')}</dl>`;
    const amount = quantity => [quantity,item.unit].filter(value => value !== '').join(' ');
    const expiry = value => date(value || (item.stock_kind === 'equipment' ? noExpiry : ''));
    const opening = firstReceipt || receiptDraft;
    const overview = `<section class="medicine-overview"><div class="heading medicine-heading"><div><span class="medicine-code">${esc(item.code)}</span><h1>${esc(item.name)}</h1></div></div>
      <h2>Thông tin thuốc</h2>${fields([
        ['Mã thuốc',item.code],['Loại hàng',item.stock_kind === 'equipment' ? 'Thiết bị / vật tư' : 'Thuốc'],['Đơn vị tính',item.unit],
        ['Nhóm thuốc',item.category || 'Chưa phân loại'],['Người quản lý',item.manager],['Đơn giá bán hiện tại',money(item.quick_sell ?? 0)]
      ])}</section>
      <div class="medicine-stock"><section><span>Tồn kho</span><strong>${esc(amount(item.stock))}</strong></section><section><span>Tồn quầy</span><strong>${esc(amount(item.counter))}</strong></section><section><span>Hạn gần nhất</span><strong>${esc(item.nextExpiry || item.missingExpiry ? expiry(item.nextExpiry) : '—')}</strong>${item.nextExpiry && item.nextExpiry < today() ? '<span class="expired">Hết hạn</span>' : ''}</section></div>
      ${canReceive ? `<section><h2>${firstReceipt ? 'Phiếu nhập đầu tiên' : receiptDraft ? 'Phiếu nhập nháp' : 'Thông tin nhập tồn đầu'}</h2>${fields([
        ['Hạn dùng',opening ? expiry(opening.expiry) : ''],['Số lượng nhập',amount(firstReceipt?.delta ?? 0)],
        ['Đơn giá nhập',money(opening?.price ?? 0)],['Ghi chú nhập',opening?.note || '']
      ])}</section>` : ''}`;
    const stockPage = params.get('stock') === '1';
    const detailDraft = formState?.kind === 'detail' ? formState.data : undefined;
    const current = (key,value) => detailDraft?.get(key) ?? value;
    const liveGroups = lots.filter(row => row.stock+row.counter > 0);
    const adminCanSetWarehouse = user.role === 'admin' && canReceive && liveGroups.length <= 1;
    const shownExpiry = item.nextExpiry || (!liveGroups.length ? item.quick_expiry || '' : '');
    const numeric = (label,name,value) => `<label>${label}<input name="${name}" type="number" min="0" max="1000000000" step="1" value="${esc(current(name,value))}"></label>`;
    const readOnly = (label,value) => `<div class="medicine-detail-value"><span>${label}</span><strong>${esc(value)}</strong></div>`;
    const summaryTitle = `<div class="heading medicine-heading"><div><span class="medicine-code">${esc(item.code)}</span><h1>${esc(item.name)}</h1></div></div>`;
    const detail = `<section class="medicine-overview">${summaryTitle}<h2>Thông tin thuốc</h2>
      ${form('saveMedicineDetail',hidden('id',item.id)+hidden('detail_old_expiry',current('detail_old_expiry',shownExpiry))+hidden('detail_before_warehouse',current('detail_before_warehouse',item.stock))+hidden('detail_before_counter',current('detail_before_counter',item.counter))+
      field('Mã thuốc','code','text',current('code',item.code),false)+field('Tên thuốc','name','text',current('name',item.name))+
      select('Loại hàng','stock_kind',option('medicine','Thuốc',current('stock_kind',item.stock_kind) !== 'equipment')+option('equipment','Thiết bị / vật tư',current('stock_kind',item.stock_kind) === 'equipment'))+
      field('Đơn vị tính','unit','text',current('unit',item.unit),false)+`<label>Nhóm thuốc<input name="category" list="groups" maxlength="250" value="${esc(current('category',item.category))}"></label><datalist id="groups">${groups.map(g => option(g,g)).join('')}</datalist>`+
      field('Người quản lý','manager','text',current('manager',item.manager),false)+
      `<fieldset><legend>Hạn dùng, số lượng và đơn giá</legend><div class="fields">${field('Hạn gần nhất','detail_expiry','date',current('detail_expiry',shownExpiry === noExpiry ? '' : shownExpiry),false)}
      ${adminCanSetWarehouse ? numeric('Tồn kho','detail_warehouse',item.stock) : readOnly('Tồn kho',amount(item.stock))}
      ${canCounterIn ? numeric('Tồn quầy','detail_counter',item.counter) : readOnly('Tồn quầy',amount(item.counter))}
      ${numeric('Đơn giá bán (₫)','detail_sell',item.quick_sell ?? 0)}
      ${canReceive ? readOnly('Số lượng nhập đầu',amount(firstReceipt?.delta ?? 0))+numeric('Đơn giá nhập đầu (₫)','detail_buy',opening?.price ?? 0)+field('Ghi chú nhập','detail_note','text',current('detail_note',opening?.note || ''),false) : ''}</div></fieldset>`+
      (canReceive ? `<fieldset id="nhap-kho"><legend>Nhập kho (tùy chọn)</legend><div class="fields">
        ${field('Hạn dùng','receipt_expiry','date',current('receipt_expiry',receiptDraft?.expiry || ''),false)}
        ${numeric('Số lượng nhập','receipt_quantity','')}${numeric('Đơn giá nhập (₫)','receipt_price',receiptDraft?.price_set ? receiptDraft.price : '')}
        ${field('Ghi chú nhập kho','receipt_note','text',current('receipt_note',receiptDraft?.note || ''),false)}</div></fieldset>` : ''),'Lưu thay đổi')}</section>`;
    const incomplete = movements.filter(move => !move.purpose && move.delta > 0 && move.location === 'warehouse' && (priceMissing(move) || (!move.expiry && item.stock_kind !== 'equipment')));
    const completion = canReceive && !item.archived && incomplete.length ? `<section><h2>Bổ sung thông tin phiếu nhập</h2>${table(['Ngày nhập','Số lượng','Hạn dùng','Đơn giá','Thao tác'],incomplete.map(move => {
      const id = `receipt-${move.id}`;
      return [timestamp(move.time),move.delta,!move.expiry && item.stock_kind !== 'equipment' ? `<input aria-label="Bổ sung hạn dùng" type="date" name="expiry" form="${id}">` : date(move.expiry || (item.stock_kind === 'equipment' ? noExpiry : '')),priceMissing(move) ? `<input aria-label="Bổ sung đơn giá nhập" type="number" name="price" min="0" max="1000000000" step="1" form="${id}">` : money(move.price),`<form id="${id}" method="post" action="${root}completeReceipt">${hidden('medicine',item.id)}${hidden('movement',move.id)}<button>Lưu bổ sung</button></form>`];
    }),'')}</section>` : '';
    const history = user.role === 'admin' ? `<section><div class="heading"><h2>Lịch sử nhập xuất kho và quầy</h2><a class="button" href="${root}reports?history=1&amp;mode=recent&amp;days=30&amp;q=${encodeURIComponent(item.code)}">Xem đầy đủ</a></div>${table(['Thời điểm','Hạn dùng','Nghiệp vụ','Số lượng','Đơn giá','Người thao tác','Ghi chú'],movements.filter(m => !m.hidden_at).slice(0,8).map(m => [timestamp(m.time),date(m.expiry),movementLabel(m),Math.abs(m.delta),m.purpose ? '—' : priceMissing(m) ? `${money(0)} · Chưa nhập giá` : money(m.price),esc(m.actor_name || '—'),esc(m.note)]),'Chưa có giao dịch.')}</section>` : '';
    const balancesByExpiry = `<section><h2>Tồn theo hạn dùng</h2>${table(['Hạn dùng','Tồn kho','Tồn quầy'],lots.filter(l => l.stock+l.counter>0).map(l => [date(l.expiry || (item.stock_kind === 'equipment' ? noExpiry : ''))+(l.expiry && l.expiry < today() ? ' <span class="expired">Hết hạn</span>' : ''),l.stock,l.counter]),'Chưa có tồn kho.')}</section>`;
    const directReceipt = canReceive && !canEditStock ? `<section id="nhap-kho"><h2>Nhập kho</h2>${form('receive',hidden('medicine',item.id)+hidden('from_detail','1')+field('Hạn dùng','expiry','date','',false)+field('Số lượng','quantity','number','',false)+priceField('Đơn giá nhập',0,false)+field('Ghi chú','note','text','',false),'Ghi phiếu nhập')}</section>` : '';
    if (!stockPage && !item.archived) return `${back}${canEditStock ? detail : overview}${directReceipt}${balancesByExpiry}${history}`;
    return `${back}${overview}
      ${item.archived ? `<section><h2>Thuốc đã xóa</h2>${canDeleteStock ? form('restore',hidden('id',item.id),'Khôi phục thuốc') : ''}</section>` : `<div class="cards">${canReceive ? `<section><h2>Nhập kho</h2><a class="button" href="${root}?medicine=${item.id}#nhap-kho">Nhập kho trong chi tiết thuốc</a></section>` : ''}
      <section><h2>Xuất quầy</h2>${canCounterOut && available.length ? form('issueDrug',hidden('medicine',item.id)+field('Số lượng','quantity','number')+priceField('Đơn giá xuất',item.quick_sell)+field('Ghi chú','note','text','',false),'Ghi phiếu xuất') : '<p>Quầy chưa có hàng còn hạn để xuất.</p>'}</section></div>`}
      ${balancesByExpiry}${adjustment}${completion}
      ${history}`;
  }
  const search = (params.get('q') || '').slice(0,250).trim();
  const match = matchMedicine(search);
  const currentDay = today();
  const group = params.get('group') || '';
  const filter = params.get('filter') || '';
  const manager = params.get('manager') || '';
  const managers = [...new Set(medicines.map(m => m.manager).filter(Boolean))].sort((a,b) => a.localeCompare(b,'vi'));
  const catalog = medicines.filter(m => Boolean(m.archived) === (filter === 'archived'));
  const alertDay = threeMonthsAfter(currentDay);
  const hasExpired = item => Boolean(item.latestExpired);
  const outOfStock = item => item.stock+item.counter === 0;
  const soonDate = item => item.nextValidExpiry && item.nextValidExpiry < alertDay ? item.nextValidExpiry : noExpiry;
  const rows = catalog.filter(m => (!group || (group === 'ungrouped' ? !m.category : `group:${m.category}` === group)) &&
    (!manager || (manager === 'none' ? !m.manager : `person:${m.manager}` === manager)) &&
    (filter !== 'out' || outOfStock(m)) && (filter !== 'expired' || hasExpired(m)) &&
    (filter !== 'soon' || (m.nextValidExpiry && m.nextValidExpiry < alertDay)) && match(m))
    .sort((a,b) => {
      const emptyFirst = Number(outOfStock(b))-Number(outOfStock(a));
      if (emptyFirst) return emptyFirst;
      if (filter !== 'soon' && (hasExpired(a) || hasExpired(b))) return (b.latestExpired || '').localeCompare(a.latestExpired || '');
      return soonDate(a).localeCompare(soonDate(b));
    });
  const pageSize = 12;
  const pages = Math.max(1,Math.ceil(rows.length/pageSize));
  const page = Math.min(pages,Math.max(1,Number.parseInt(params.get('page'),10) || 1));
  const selection = {q:search,group,filter,manager,page};
  const hiddenColumns = new Set(JSON.parse(user.hidden_catalog_columns));
  const permitsColumn = key => ({receive:canReceive,transfer:canCounterIn,issue:canCounterOut}[key] ?? true);
  const visibleColumns = catalogColumns.map(([key,label,required],index) => ({key,label,index,visible:permitsColumn(key) && (required || !hiddenColumns.has(key))})).filter(column => column.visible);
  const columnSettings = `<details class="column-settings"><summary>Tùy chỉnh cột</summary><form method="post" action="${root}catalogColumns">
    ${Object.entries(selection).map(([key,value]) => hidden(key,value)).join('')}
    <div class="column-options">${catalogColumns.filter(([key, , required]) => !required && permitsColumn(key)).map(([key,label]) => `<label><input type="checkbox" name="column" value="${key}" ${hiddenColumns.has(key) ? '' : 'checked'}>${label}</label>`).join('')}</div>
    <div class="row-actions"><button>Lưu hiển thị</button><button class="secondary" type="submit" name="reset_columns" value="1">Khôi phục mặc định</button></div></form></details>`;
  const pageLink = (number,label) => `<a href="${root}?${esc(new URLSearchParams({...selection,page:number}))}#danh-muc-thuoc">${label}</a>`;
  const pagination = pages > 1 ? `<nav class="pagination catalog-pagination" aria-label="Trang danh mục thuốc">
    ${page > 1 ? pageLink(page-1,'Trang trước') : ''}<span>Trang ${page} / ${pages}</span>${page < pages ? pageLink(page+1,'Trang sau') : ''}
    <form method="get" action="${root}#danh-muc-thuoc">
      ${Object.entries(selection).filter(([key]) => key !== 'page').map(([key,value]) => hidden(key,value)).join('')}
      <input aria-label="Số trang" type="number" name="page" inputmode="numeric" min="1" max="${pages}" value="${page}" required><button>Đến trang</button>
    </form></nav>` : '';
  const pageRows = rows.slice((page-1)*pageSize,page*pageSize);
  const expiryGroups = new Map();
  if (pageRows.length) {
    const ids = pageRows.map(m => m.id);
    for (const entry of query(`SELECT medicine,COALESCE(expiry,'') AS expiry,SUM(stock) AS stock
      FROM lot WHERE medicine IN (${ids.map(() => '?').join(',')}) AND stock+counter_stock>0
      GROUP BY medicine,COALESCE(expiry,'') ORDER BY expiry='',expiry`,...ids)) {
      if (!expiryGroups.has(entry.medicine)) expiryGroups.set(entry.medicine,[]);
      expiryGroups.get(entry.medicine).push(entry);
    }
  }
  const visibleRows = pageRows.map(m => {
    const formId = `stock-${m.id}`;
    const isDraftRow = Number(formState?.data.get('id')) === m.id;
    const draft = isDraftRow && formState.kind !== 'expiry' ? formState : undefined;
    const expiryDraft = isDraftRow && formState.kind === 'expiry' ? formState : undefined;
    const chosenExpiries = new Set(draft?.data.getAll('transfer_expiry'));
    const qty = (name,label) => m.archived ? '—' : `<input class="row-quantity" type="number" inputmode="numeric" min="0" max="1000000000" step="1" name="${name}" form="${formId}" aria-label="${label} ${esc(m.name)}" value="${esc(draft?.data.get(name) || '')}">`;
    const actions = m.archived ? `<a href="${root}?medicine=${m.id}">Xem / khôi phục</a>` :
      `<form id="${formId}" method="post" action="${root}quick">${hidden('id',m.id)}${hidden('counter_before',draft?.data.get('counter_before') ?? m.counter)}${Object.entries(selection).map(([key,value]) => hidden(key,value)).join('')}<div class="row-actions">${canReceive || canCounterIn || canCounterOut ? `<button>Lưu</button>` : ''}${canEditStock ? `<a href="${root}?medicine=${m.id}">Sửa</a>` : ''}${canDeleteStock ? `<a class="danger" href="${root}?medicine=${m.id}&amp;delete=1">Xóa</a>` : ''}</div>${draft ? `<p class="field-error" role="alert">${esc(draft.message)} <a href="${root}?medicine=${m.id}">Mở chi tiết thuốc</a></p>` : ''}</form>`;
    const listedExpiry = filter === 'soon' ? m.nextValidExpiry : m.latestExpired || m.nextExpiry;
    const alert = listedExpiry && listedExpiry < alertDay;
    const warehouse = `<span data-stock-total aria-live="polite">${m.stock} ${esc(m.unit)}</span>`;
    const counter = m.archived || !canCounterIn ? `${m.counter} ${esc(m.unit)}` : `<input class="row-quantity" type="number" min="0" max="1000000000" step="1" name="counter" form="${formId}" aria-label="Tồn quầy ${esc(m.name)}" value="${esc(draft?.data.get('counter') ?? m.counter)}">`;
    const groups = expiryGroups.get(m.id) || [];
    const primaryExpiry = listedExpiry || '';
    const ordered = [...groups.filter(entry => entry.expiry === primaryExpiry),...groups.filter(entry => entry.expiry !== primaryExpiry)];
    const expiry = ordered.length ? `<div id="expiry-${m.id}" class="catalog-expiries">${ordered.map(entry => {
      const draft = expiryDraft?.data.get('previous_expiry') === entry.expiry ? expiryDraft : undefined;
      const label = date(entry.expiry || (m.stock_kind === 'equipment' ? noExpiry : ''));
      const warning = entry.expiry && entry.expiry < alertDay ? ` <span class="expired">${entry.expiry < currentDay ? 'Hết hạn' : 'Sắp hết hạn'}</span>` : '';
      const quantity = `${entry.stock} ${esc(m.unit)}`.trim();
      const editor = m.archived || !canEditStock ? '' : form('editExpiry',hidden('id',m.id)+hidden('previous_expiry',entry.expiry)+Object.entries(selection).map(([key,value]) => hidden(key,value)).join('')+field('Hạn dùng','expiry','date',draft?.data.get('expiry') ?? (entry.expiry !== noExpiry ? entry.expiry : ''),false),'Lưu hạn dùng');
      const checkbox = canCounterIn && !m.archived && entry.stock > 0 && (!entry.expiry || entry.expiry >= currentDay)
        ? `<input type="checkbox" name="transfer_expiry" form="${formId}" value="${esc(entry.expiry)}" aria-label="Chọn ${esc(label)} để nhập quầy" title="Chọn hạn này để nhập quầy" ${chosenExpiries.has(entry.expiry) ? 'checked' : ''}>` : '';
      return `<div class="catalog-expiry-row"><details name="expiry-${m.id}" data-expiry-stock="${quantity}" ${draft ? 'open' : ''}><summary>${label}${warning}</summary><p>Tồn kho theo hạn: <strong>${quantity}</strong></p>${draft ? `<p class="field-error" role="alert">${esc(draft.message)}</p>` : ''}${editor}</details>${checkbox}</div>`;
    }).join('')}</div>` : '—';
    const mobileIssueDraft = draft?.data.get('mobile_issue') === '1';
    const mobileIssue = canCounterOut && !m.archived && m.stock_kind !== 'equipment' ? mobileQuantityAction('quick','Xuất quầy','out',
      hidden('id',m.id)+hidden('mobile_issue','1')+Object.entries(selection).map(([key,value]) => hidden(key,value)).join(''),
      mobileIssueDraft ? draft.data.get('out') : '') : '';
    const nameCell = `<div class="stock-mobile-heading"><details class="stock-mobile-toggle" ${search || draft || expiryDraft ? 'open' : ''}><summary>${esc(m.code)} · ${esc(m.name)}</summary></details>${mobileIssue}</div><a class="stock-name-link" href="${root}?medicine=${m.id}"><span class="stock-desktop-name">${esc(m.name)}</span><span class="stock-mobile-detail">Xem chi tiết thuốc</span></a>`;
    const row = [esc(m.code),nameCell,esc(m.category || 'Chưa phân loại'),esc(m.manager || '—'),user.role === 'admin' && !m.archived ? `<a href="${root}?medicine=${m.id}&amp;stock=1#ton-kho" title="Chỉnh tồn kho theo hạn dùng">${warehouse}</a>` : warehouse,qty('in','Số lượng nhập kho'),counter,qty('counter_in','Số lượng nhập quầy'),qty('out','Số lượng xuất quầy'),expiry,actions];
    const shown = visibleColumns.map(column => row[column.index]);
    shown.highlight = alert;
    shown.columns = visibleColumns.map(column => column.key);
    return shown;
  });
  const catalogFilterForm = mobile => `<form class="filters desktop-search ${mobile ? 'catalog-mobile-filters' : 'catalog-desktop-filters'}" method="get" action="${root}">${field('Tìm theo mã hoặc tên thuốc','q','search',search,false)}
      ${searchableCatalogFilter('Nhóm thuốc','group',[['','Tất cả nhóm'],['ungrouped','Chưa phân loại'],...groups.map(g => [`group:${g}`,g])],group,mobile)}
      ${searchableCatalogFilter('Người quản lý','manager',[['','Tất cả'],['none','Chưa gán'],...managers.map(name => [`person:${name}`,name])],manager,mobile)}
      <label>Tình trạng<select name="filter">${option('','Tất cả đang theo dõi')}${option('out','Hết hàng',filter === 'out')}${option('soon','Sắp hết hạn (dưới 3 tháng)',filter === 'soon')}${option('expired','Có tồn hết hạn',filter === 'expired')}${option('archived','Đã xóa',filter === 'archived')}</select></label><button>Tìm</button><a href="${root}">Xóa bộ lọc</a></form>`;
  return `<div class="heading"><h1>Kho thuốc</h1>${canAdd ? `<a class="button icon-action" href="${root}?add=1">${icon('add')}<span>Thêm thuốc</span></a>` : ''}</div>
    ${canAdd && params.has('add') ? `<section id="new-medicine"><p><a class="back" href="${root}">Quay lại danh mục thuốc</a></p><h2>Thêm thuốc</h2>${params.has('medicineAdded') ? '<p class="notice success" role="status">Đã lưu thuốc. Bạn có thể thêm thuốc tiếp theo.</p>' : ''}${newMedicineForm(groups,formState,canReceive)}</section>` : ''}
    <section>${mobileSearch(root,'Tìm theo mã hoặc tên thuốc',search,group || manager || filter)}${catalogFilterForm(true)}${catalogFilterForm(false)}</section>
    <section id="danh-muc-thuoc"><div class="heading catalog-heading"><h2>Danh mục thuốc <span class="muted">${rows.length} / ${catalog.length} mặt hàng</span></h2><div class="report-downloads"><a class="button catalog-excel-action" href="${root}?catalog=xlsx">Xuất Excel</a>${canImport ? `<details class="column-settings catalog-excel-action" ${params.has('excel') ? 'open' : ''}><summary>Nhập Excel</summary><form method="post" enctype="multipart/form-data" action="${root}importCatalog"><label>Tệp danh mục (.xlsx)<input name="workbook" type="file" accept=".xlsx" required></label><p><a href="${root}?catalog=template">Tải tệp mẫu Excel</a></p><button>Xem trước danh mục</button></form></details>` : ''}${columnSettings}</div></div><p class="muted">${canReceive ? 'Nhập kho cộng vào kho. Nhập quầy chuyển hàng từ kho ra quầy. ' : ''}Xuất quầy trừ từ quầy.</p>
    ${table(visibleColumns.map(column => column.label),visibleRows,'Không tìm thấy thuốc phù hợp.','inventory-table')}
    ${pagination}</section>`;
}

const assetDraftLabels = {create:'Thêm',update:'Sửa',remove:'Xóa'};
if (!db.prepare('PRAGMA table_info(handover)').all().some(column => column.name === 'quantity_snapshot')) {
  db.exec('ALTER TABLE handover ADD COLUMN quantity_snapshot INTEGER');
}
db.exec(`CREATE TRIGGER IF NOT EXISTS handover_quantity_snapshot AFTER INSERT ON handover
  WHEN NEW.quantity_snapshot IS NULL BEGIN
    UPDATE handover SET quantity_snapshot=(SELECT quantity FROM asset WHERE id=NEW.asset) WHERE id=NEW.id;
  END;`);
const canReviewAsset = (change,user) => change.recipient_review != null
  ? change.recipient_review === user.id
  : hasPermission(user,'asset_review') && (JSON.parse(change.draft).forwardRecipient ? change.reviewer === user.id : change.open_review === 1 ||
    (hasPermission({id:change.reviewer,role:change.reviewer_role},'asset_review') ? change.reviewer === user.id : user.role === 'admin'));
const managerAccounts = () => query("SELECT id,name,username FROM account WHERE archived IS NULL AND role IN ('admin','manager') ORDER BY name,username");
const currentHolder = id => db.prepare('SELECT id,recipient,recipient_user FROM handover WHERE asset=? AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1').get(id);
const mergeableAssets = `SELECT a.id,a.quantity,a.latest_issue,a.latest_issue_at,COALESCE(a.catalog_code,a.code) AS code,a.manager_id,a.keeper,a.status,a.stock_item,
    COALESCE(h.recipient,'') AS recipient,h.recipient_user
  FROM asset a LEFT JOIN handover h ON h.id=(SELECT id FROM handover WHERE asset=a.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1)
  WHERE a.archived IS NULL
    AND NOT EXISTS (SELECT 1 FROM handover WHERE asset=a.id AND confirmed IS NULL AND cancelled IS NULL)
    AND NOT EXISTS (SELECT 1 FROM asset_change WHERE asset=a.id AND decision IS NULL)`;

function mergeAssetAllocations(id) {
  const source = db.prepare(`${mergeableAssets} AND a.id=?`).get(id);
  if (!source) return id;
  const matches = query(`SELECT * FROM (${mergeableAssets})
    WHERE code=? COLLATE NOCASE AND manager_id IS ? AND (? IS NOT NULL OR keeper IS ?)
    AND status IS ? AND stock_item IS ? AND recipient_user IS ?
    AND (? IS NOT NULL OR recipient=?) ORDER BY id`,
    source.code,source.manager_id,source.manager_id,source.keeper,source.status,source.stock_item,
    source.recipient_user,source.recipient_user,source.recipient);
  if (matches.length < 2) return id;
  const canonical = matches[0].id;
  const latest = matches.reduce((current,row) => (row.latest_issue_at || '') >= (current.latest_issue_at || '') ? row : current);
  const moveLots = db.prepare(`INSERT INTO asset_stock(asset,lot,quantity)
    SELECT ?,lot,quantity FROM asset_stock WHERE asset=?
    ON CONFLICT(asset,lot) DO UPDATE SET quantity=asset_stock.quantity+excluded.quantity`);
  for (const duplicate of matches.slice(1)) {
    moveLots.run(canonical,duplicate.id);
    db.prepare('DELETE FROM asset_stock WHERE asset=?').run(duplicate.id);
    db.prepare('UPDATE asset SET archived=CURRENT_TIMESTAMP WHERE id=?').run(duplicate.id);
  }
  db.prepare('UPDATE asset SET quantity=?,latest_issue=?,latest_issue_at=? WHERE id=?').run(matches.reduce((total,row) => total+row.quantity,0),latest.latest_issue ?? latest.quantity,latest.latest_issue_at,canonical);
  return canonical;
}

db.exec('BEGIN IMMEDIATE');
try {
  db.exec(`CREATE TABLE IF NOT EXISTS equipment_issue (
    asset INTEGER NOT NULL REFERENCES asset(id), stock_item INTEGER NOT NULL REFERENCES medicine(id),
    holder INTEGER REFERENCES account(id), quantity INTEGER NOT NULL CHECK(quantity>0)
  ); CREATE INDEX IF NOT EXISTS equipment_issue_asset ON equipment_issue(asset)`);
  db.exec(`UPDATE asset SET issued_total=(SELECT COALESCE(SUM(quantity),0) FROM asset_stock WHERE asset=asset.id)
    WHERE issued_total IS NULL AND stock_item IN (SELECT id FROM medicine WHERE stock_kind='equipment')`);
  db.exec(`INSERT INTO equipment_issue(asset,stock_item,holder,quantity)
    SELECT a.id,a.stock_item,(SELECT recipient_user FROM handover WHERE asset=a.id AND cancelled IS NULL
      AND recipient_user IS NOT NULL ORDER BY id LIMIT 1),a.issued_total
    FROM asset a WHERE a.issued_total>0 AND a.stock_item IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM equipment_issue WHERE asset=a.id)`);
  db.exec(`UPDATE asset AS a SET (latest_issue,latest_issue_at) = (
      SELECT COALESCE(json_extract(c.draft,'$.additional'),json_extract(c.draft,'$.quantity')),c.decided
      FROM asset_change c JOIN asset issued ON issued.id=c.asset
      WHERE c.decision='approve' AND (c.action='create' OR json_extract(c.draft,'$.additional') IS NOT NULL)
        AND (issued.id=a.id OR (issued.archived IS NOT NULL AND issued.stock_item=a.stock_item
          AND issued.manager_id IS a.manager_id AND issued.status IS a.status
          AND COALESCE(issued.catalog_code,issued.code)=COALESCE(a.catalog_code,a.code) COLLATE NOCASE
          AND NOT EXISTS (SELECT 1 FROM asset_stock WHERE asset=issued.id)
          AND (SELECT recipient_user FROM handover WHERE asset=issued.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1)
           IS (SELECT recipient_user FROM handover WHERE asset=a.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1)))
      ORDER BY c.decided DESC,c.id DESC LIMIT 1
    ) WHERE a.latest_issue IS NULL AND a.archived IS NULL AND a.stock_item IN (SELECT id FROM medicine WHERE stock_kind='equipment')`);
  for (const {id} of query(`SELECT a.id FROM asset a WHERE a.archived IS NULL AND EXISTS (
    SELECT 1 FROM asset b WHERE b.id<>a.id AND b.archived IS NULL
      AND COALESCE(b.catalog_code,b.code)=COALESCE(a.catalog_code,a.code) COLLATE NOCASE)`)) mergeAssetAllocations(id);
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

function canSeeAsset(id,user) {
  if (manages(user)) return true;
  return currentHolder(id)?.recipient_user === user.id || Boolean(db.prepare('SELECT 1 FROM handover WHERE asset=? AND recipient_user=? AND (self_service=1 OR approved_by IS NOT NULL) AND confirmed IS NULL AND cancelled IS NULL').get(id,user.id));
}
function assetHistoryPage(params) {
  const page = Math.min(1e6,Math.max(1,Number.parseInt(params.get('page'),10) || 1));
  const rows = query(`SELECT * FROM (
    SELECT h.id,'Bàn giao' AS kind, COALESCE(a.catalog_code,a.code) AS code,a.name,h.quantity_snapshot AS quantity, requester.name AS requester,h.recipient,h.requested,
      approver.name AS reviewer,h.approved_at AS reviewed,h.confirmer,h.confirmed,h.cancelled AS closed,
      CASE WHEN h.cancelled IS NOT NULL THEN 'Đã hủy' WHEN h.confirmed IS NOT NULL AND h.recipient='' THEN 'Đã bỏ người giữ' WHEN h.confirmed IS NOT NULL THEN 'Đã nhận' WHEN h.self_service=1 OR h.approved_by IS NOT NULL THEN 'Chờ nhận' ELSE 'Cần bàn giao trực tiếp' END AS status
    FROM handover h JOIN asset a ON a.id=h.asset LEFT JOIN account requester ON requester.id=h.requested_by LEFT JOIN account approver ON approver.id=h.approved_by
    UNION ALL
    SELECT c.id, CASE WHEN json_type(c.draft,'$.additional') IS NOT NULL THEN 'Cấp thêm' WHEN c.action='create' THEN 'Thêm' WHEN c.action='update' THEN 'Sửa' ELSE 'Xóa' END,
      COALESCE(json_extract(c.draft,'$.code'),a.catalog_code,a.code), COALESCE(json_extract(c.draft,'$.name'),a.name),
      COALESCE(json_extract(c.draft,'$.additional'),json_extract(c.draft,'$.quantity')), requester.name,'',c.requested,
      reviewer.name,c.decided,NULL,NULL,NULL,CASE c.decision WHEN 'approve' THEN 'Đã xác nhận' WHEN 'reject' THEN 'Đã từ chối' ELSE 'Chờ xác nhận' END
    FROM asset_change c LEFT JOIN asset a ON a.id=c.asset LEFT JOIN account requester ON requester.id=c.requester LEFT JOIN account reviewer ON reviewer.id=c.decided_by
    ) ORDER BY requested DESC,id DESC,kind LIMIT 51 OFFSET ?`,(page-1)*50);
  const time = value => value ? timestamp(value) : '—';
  const action = (label,number) => `<a href="${root}assets?history=1&amp;page=${number}">${label}</a>`;
  return `<p><a class="back" href="${root}assets">Quay lại danh sách tài sản</a></p><h1>Lịch sử tài sản</h1><section>${table(['Tài sản','Nghiệp vụ','Số lượng','Người gửi','Người nhận','Ngày giờ yêu cầu','Người duyệt','Ngày giờ duyệt','Người xác nhận nhận','Ngày giờ xác nhận nhận','Ngày giờ hủy','Trạng thái'],rows.slice(0,50).map(row => [`${esc(row.code || '—')} · ${esc(row.name || '—')}`,row.kind,row.quantity ?? '—',esc(row.requester || '—'),esc(row.recipient || '—'),time(row.requested),esc(row.reviewer || '—'),time(row.reviewed),esc(row.confirmer || '—'),time(row.confirmed),time(row.closed),row.status]),'Chưa có lịch sử.')}
    <div class="pagination">${page > 1 ? action('Trang trước',page-1) : ''}${rows.length > 50 ? action('Trang sau',page+1) : ''}</div></section>`;
}
const assetFilterKeys = ['q','manager','status','holder'];
const assetFilters = (params,prefix = '') => Object.fromEntries(assetFilterKeys.map(key => {
  const value = (params.get(prefix+key) || '').slice(0,250);
  return [key,key === 'q' || value.startsWith('v:') ? value : ''];
}));

function equipmentLookup(params,filters) {
  const term = normalize(filters.q);
  if (!term) return '';
  const path = `${root}assets`;
  const section = 'tim-thiet-bi-trong-kho';
  const items = query(`SELECT m.id,m.code,m.name,m.manager,m.category,m.unit,
    COALESCE(SUM(CASE WHEN l.expiry='' OR l.expiry>=? THEN l.stock ELSE 0 END),0) AS available
    FROM medicine m LEFT JOIN lot l ON l.medicine=m.id
    WHERE m.archived IS NULL AND m.stock_kind='equipment'
    GROUP BY m.id ORDER BY m.name COLLATE NOCASE,m.code`,today())
    .filter(item => [item.code,item.name,item.manager,item.category].some(value => normalize(value || '').includes(term)));
  const pages = Math.max(1,Math.ceil(items.length/12));
  const page = Math.min(pages,Math.max(1,Number.parseInt(params.get('stock_page'),10) || 1));
  const pageLink = (number,label) => `<a href="${path}?${esc(new URLSearchParams({...filters,stock_page:number}))}#${section}">${label}</a>`;
  const rows = items.slice((page-1)*12,page*12).map(item => {
    const href = esc(new URLSearchParams({...filters,edit:'add',stock_item:item.id}));
    return [esc(item.code),esc(item.name),esc(item.category || '—'),esc(item.manager || '—'),
      `${item.available} ${esc(item.unit || '')}`,`<a class="button" href="${path}?${href}#yeu-cau-cap-tai-san">Chọn để cấp</a>`];
  });
  return `<section id="${section}"><h2>Thiết bị / vật tư trong kho</h2>
    ${table(['Mã hàng','Tên thiết bị / vật tư','Nhóm','Người quản lý','Tồn khả dụng','Thao tác'],rows,'Không tìm thấy thiết bị hoặc vật tư phù hợp.')}
    ${pages > 1 ? `<div class="pagination catalog-pagination">${page > 1 ? pageLink(page-1,'Trang trước') : ''}<span>Trang ${page} / ${pages}</span>${page < pages ? pageLink(page+1,'Trang sau') : ''}</div>` : ''}</section>`;
}

function assetsPage(params,user,formState) {
  if (user.role === 'admin' && params.has('history')) return assetHistoryPage(params);
  const edit = params.get('edit');
  const filters = assetFilters(params);
  if (!params.has('q')) filters.q = (params.get('stock_q') || '').slice(0,250).trim();
  const links = values => `${root}assets?${esc(new URLSearchParams({...filters,...values}))}`;
  const assets = query(`SELECT asset.*,COALESCE(asset.catalog_code,asset.code) AS display_code,linked.code AS linked_code,linked.stock_kind AS linked_kind,matching.code AS matching_code,
    pending.id AS pending_id,pending.recipient AS pending_recipient,(pending.self_service=1 OR pending.approved_by IS NOT NULL) AS pending_ready,pending.recipient_user AS pending_user,
    (SELECT recipient FROM handover WHERE asset=asset.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1) AS holder,
    (SELECT recipient_user FROM handover WHERE asset=asset.id AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1) AS holder_id
    FROM asset LEFT JOIN medicine linked ON linked.id=asset.stock_item
    LEFT JOIN medicine matching ON matching.code=COALESCE(asset.catalog_code,asset.code) AND matching.archived IS NULL
    LEFT JOIN handover pending ON pending.asset=asset.id AND pending.confirmed IS NULL AND pending.cancelled IS NULL
    WHERE asset.archived IS NULL ORDER BY asset.name,display_code,asset.id`).filter(a => manages(user) || a.holder_id === user.id || (a.pending_ready && a.pending_user === user.id));
  const stockLabel = asset => asset.linked_code ? `Đã cấp từ kho · ${asset.linked_code}` : asset.matching_code ? `Chưa cấp từ kho · ${asset.matching_code}` : '—';
  const accounts = managerAccounts();
  const holders = manages(user) || assets.some(asset => asset.holder_id === user.id) ? query('SELECT id,name,username FROM account WHERE archived IS NULL ORDER BY name,username') : [];
  const holderOptions = (current,legacy,choices = holders) => option('none','Chưa bàn giao',current === 'none')+
    (legacy ? option('keep',legacy,current === 'keep') : '')+choices.map(a => option(a.id,`${a.name} (${a.username})`,String(current) === String(a.id))).join('');
  const accountOptions = current => option('','Chọn tài khoản quản lý')+accounts.map(a => option(a.id,`${a.name} (${a.username})`,String(current) === String(a.id))).join('');
  const draft = formState?.data;
  const adding = edit === 'add' && hasPermission(user,'asset_add');
  const assetHeaders = ['Mã','Tên tài sản','Số lượng','Người quản lý','Người đang giữ','Tình trạng','Thao tác'];
  if (adding) {
    const id = 'asset-add-form';
    const itemId = params.get('stock_item');
    const selectedStock = itemId && /^\d+$/.test(itemId) ? db.prepare("SELECT code,name FROM medicine WHERE id=? AND archived IS NULL AND stock_kind='equipment'").get(itemId) : null;
    const defaults = {code:selectedStock?.code,name:selectedStock?.name};
    const input = (label,name,type = 'text',required = true,attributes = '') => `<input form="${id}" aria-label="${label}" name="${name}" type="${type}" placeholder="${label}" value="${esc(draft?.get(name) ?? defaults[name] ?? '')}" ${type === 'number' ? 'min="1" max="1000000000" step="1"' : 'maxlength="250"'} ${required ? 'required' : ''} ${attributes}>`;
    const dropdown = (label,name,options,required = true) => `<select form="${id}" aria-label="${label}" name="${name}" ${required ? 'required' : ''}>${options}</select>`;
    const personPicker = (label,name,options,searchable = true) => searchable ? `<div class="asset-person-picker" data-person-picker>
      <input type="search" aria-label="Tìm ${label.toLowerCase()}" placeholder="Tìm theo tên hoặc tài khoản" autocomplete="off" data-person-search>
      ${dropdown(label,name,options,false)}<small data-person-empty role="status" hidden>Không tìm thấy người phù hợp.</small>
    </div>` : dropdown(label,name,options,false);
    const filterFields = Object.entries(filters).map(([key,value]) => hidden(`filter_${key}`,value)).join('');
    const statusOptions = statuses.map(s => option(s,s,s === (draft?.get('status') || 'Đang sử dụng'))).join('');
    const stockCodes = manages(user) ? query('SELECT code,name FROM medicine WHERE archived IS NULL ORDER BY code') : [];
    const codeList = stockCodes.length ? `<datalist id="asset-stock-codes">${stockCodes.map(item => `<option value="${esc(item.code)}" data-name="${esc(item.name)}">${esc(item.name)}</option>`).join('')}</datalist>` : '';
    const lookup = manages(user) ? 'list="asset-stock-codes"' : `data-lookup-url="${root}asset-stock-name"`;
    const addAssetRow = [input('Mã tài sản','code','text',true,`id="asset-stock-code" ${lookup} autocomplete="off"`)+codeList,input('Tên tài sản','name','text',false,'id="asset-stock-name"'),input('Số lượng','quantity','number'),
      personPicker('Người quản lý','manager_id',option('','Gửi tất cả quản lý',!draft?.get('manager_id'))+accounts.map(a => option(a.id,`${a.name} (${a.username})`,String(a.id) === draft?.get('manager_id'))).join('')),
      personPicker('Người đang giữ','holder_id',option('','Chọn người đang giữ')+holderOptions(draft?.get('holder_id') || (manages(user) ? '' : user.id),'',manages(user) ? holders : [user]),manages(user)),
      dropdown('Tình trạng','status',statusOptions),`<form id="${id}" method="post" action="${root}assets">${filterFields}${input('Ghi chú','note','text',false)}<div class="row-actions"><button>Gửi yêu cầu lưu</button><a href="${links({})}">Hủy</a></div></form>`];
    return `<p><a class="back" href="${links({})}">Quay lại Tài sản</a></p>
      <section id="yeu-cau-cap-tai-san"><h1>Yêu cầu cấp tài sản</h1>${table(assetHeaders,[addAssetRow],'','assets-table')}</section>`;
  }
  const changes = query(`SELECT change.*,json_extract(change.draft,'$.claimManager') AS open_review,json_extract(change.draft,'$.recipientReview') AS recipient_review,COALESCE(asset.catalog_code,asset.code) AS original_code,asset.name AS original_name,asset.quantity AS original_quantity,asset.keeper AS original_keeper,asset.status AS original_status, requester.name AS requester_name,reviewer.name AS reviewer_name,reviewer.role AS reviewer_role,
    (SELECT recipient FROM handover WHERE handover.asset=change.asset AND confirmed IS NOT NULL ORDER BY id DESC LIMIT 1) AS original_holder
    FROM asset_change change LEFT JOIN asset ON asset.id=change.asset JOIN account requester ON requester.id=change.requester
    LEFT JOIN account reviewer ON reviewer.id=change.reviewer AND reviewer.archived IS NULL WHERE decision IS NULL ORDER BY change.id`).filter(change => manages(user) || change.recipient_review === user.id || (change.requester === user.id && (change.action === 'create' || assets.some(a => a.id === change.asset))));
  const pendingByAsset = new Map(changes.map(c => [c.asset,c]));
  const a = assets.find(item => String(item.id) === edit) || {};
  if (a.id) {
    const history = query(`SELECT handover.*, approver.name AS approver FROM handover LEFT JOIN account approver ON approver.id=handover.approved_by WHERE asset=? ORDER BY handover.id DESC`,a.id).filter(h => manages(user) || h.recipient_user === user.id);
    const pending = history.find(h => !h.confirmed && !h.cancelled);
    let workflow;
    if (pending) {
      const ids = hidden('id',a.id)+hidden('handover',pending.id);
      const ready = pending.self_service || pending.approved_by;
      workflow = `<p>${ready ? 'Chờ xác nhận đã nhận' : 'Phiếu cũ cần hủy và bàn giao lại'} · <strong>${esc(pending.recipient)}</strong></p>`;
      if (ready && pending.recipient_user === user.id) workflow += form('confirm',ids,'Xác nhận đã nhận');
      if (manages(user) || (!pending.approved_by && pending.recipient_user === user.id)) workflow += form('cancel',ids,'Hủy phiếu đang chờ');
    } else if (a.pending_id) workflow = '<p>Tài sản đang có phiếu bàn giao.</p>';
    else if (a.status !== 'Đã thanh lý' && (manages(user) || a.holder_id !== user.id)) {
      workflow = a.status === 'Trong kho' && !a.holder && hasPermission(user,'asset_add') ? form('request',hidden('id',a.id)+field('Ghi chú','note','text','',false),'Đăng ký nhận tài sản') : '';
      if (hasPermission(user,'asset_handover')) {
        const recipients = query('SELECT id,name,username FROM account WHERE archived IS NULL ORDER BY name,username');
        workflow += `<details><summary>Bàn giao trực tiếp</summary>${form('handover',hidden('id',a.id)+select('Tài khoản người nhận','recipient_user',recipients.map(r => option(r.id,`${r.name} (${r.username})`)).join(''))+field('Ghi chú','note','text','',false),'Tạo phiếu bàn giao')}</details>`;
      }
    } else workflow = `<p>${a.status === 'Đã thanh lý' ? 'Tài sản đã thanh lý.' : 'Bạn đang giữ tài sản này.'}</p>`;
    return `<p><a class="back" href="${root}assets">Quay lại danh sách tài sản</a></p><h1>${esc(a.name)}</h1><p>${esc(a.display_code)} · Người quản lý ${esc(a.keeper || 'chưa thiết lập')} · Người đang giữ ${esc(a.holder || 'chưa bàn giao')}</p>
      <section><h2>Bàn giao tài sản</h2>${workflow}</section>
      <section><h2>Số lượng ${a.linked_kind === 'equipment' ? (a.latest_issue ?? a.quantity) : a.quantity}</h2><p>${esc(stockLabel(a))}</p><a href="${links({row:a.id})}">Sửa trong danh sách</a></section>
      ${user.role === 'admin' ? `<p><a href="${root}assets?history=1">Lịch sử tài sản</a></p>` : ''}`;
  }
  const dropdown = (key,label,values,emptyLabel = 'Chưa gán') => `<label>${label}<select name="${key}">${option('','Tất cả')}${values.map(value => option(`v:${value}`,value || emptyLabel,filters[key] === `v:${value}`)).join('')}</select></label>`;
  const unique = values => [...new Set(values)].sort((x,y) => x.localeCompare(y,'vi'));
  const term = normalize(filters.q);
  const filtered = assets.filter(item => (matchesDrug({code:item.display_code,name:item.name},term) || [item.keeper,item.holder].some(value => normalize(value || '').includes(term))) && (!filters.manager || filters.manager === `v:${item.keeper || ''}`) &&
    (!filters.status || filters.status === `v:${item.status}`) && (!filters.holder || filters.holder === `v:${item.holder || ''}`));
  const rows = filtered.map(item => {
    const waiting = pendingByAsset.get(item.id);
    const editing = params.get('row') === String(item.id);
    const removing = editing && params.has('remove');
    const replenishing = params.get('replenish') === String(item.id);
    const id = `asset-row-${item.id}`;
    const submitted = draft?.get('id') === String(item.id) ? draft : undefined;
    const value = (name,fallback) => submitted?.get(name) ?? fallback;
    const inputs = (label,name,content,type = 'text') => `<input aria-label="${label}" form="${id}" name="${name}" type="${type}" ${type === 'number' ? 'min="1" max="1000000000"' : 'maxlength="250"'} value="${esc(value(name,content))}" required>`;
    const selector = (label,name,options) => `<select aria-label="${label}" form="${id}" name="${name}" required>${options}</select>`;
    const canManageRow = manages(user) || item.holder_id === user.id;
    const canEdit = canManageRow && hasPermission(user,'asset_edit');
    const canRemove = canManageRow && hasPermission(user,'asset_delete');
    const canReplenish = canManageRow && hasPermission(user,'asset_add') && item.stock_item != null &&
      item.linked_code === item.matching_code && item.status !== 'Đã thanh lý';
    const editable = canEdit && !waiting && !removing;
    const filterFields = Object.entries(filters).map(([key,v]) => hidden(`filter_${key}`,v)).join('');
    const canShowReplenish = canReplenish && !waiting && !removing;
    const replenishFields = hidden('id',item.id)+filterFields;
    const replenishQuantity = submitted?.get('additional') || '';
    const replenishAction = canShowReplenish ? `<details class="asset-replenish" ${replenishing ? 'open' : ''}><summary class="button">Cấp thêm</summary>${form('assetReplenish',replenishFields+field('Số lượng cấp thêm','additional','number',replenishQuantity),'Gửi yêu cầu')}</details>` : '';
    const holder = item.pending_id ? `${esc(item.holder || '—')}<br>${manages(user) || item.pending_user === user.id ? `<a href="${root}assets?edit=${item.id}">${item.pending_ready ? 'Chờ nhận' : 'Phiếu đang chờ'} · ${esc(item.pending_recipient)}</a>` : 'Đang bàn giao'}` :
      editable ? selector('Người đang giữ','holder_id',holderOptions(value('holder_id',item.holder_id ?? (item.holder ? 'keep' : 'none')),item.holder_id == null ? item.holder : '')) : esc(item.holder || '—');
    const action = waiting ? 'Chờ xác nhận' : removing && canRemove ? `<form method="post" action="${root}assetRemove">${hidden('id',item.id)}${filterFields}${item.stock_item ? '<p>Việc xóa chỉ gỡ tài sản khỏi danh sách. Số lượng đã cấp vẫn được ghi trong kho.</p>' : ''}<button>Gửi yêu cầu xóa</button> <a href="${links({})}">Hủy</a></form>` :
      `<div class="row-actions asset-row-actions">${canEdit ? `<form id="${id}" method="post" action="${root}assets">${hidden('id',item.id)}${filterFields}${editing ? '' : hidden('code',item.display_code)+hidden('name',item.name)}<button>Lưu</button></form>` : ''}
      ${replenishAction}
      ${canEdit ? `<a href="${links({row:item.id})}">Sửa</a>` : `<a href="${root}assets?edit=${item.id}">Chi tiết</a>`}${canRemove ? `<a class="danger" href="${links({row:item.id,remove:1})}">Xóa</a>` : ''}</div>`;
    const codeValue = editable && editing ? inputs('Mã tài sản','code',item.display_code) : esc(item.display_code);
    const mobileReplenish = canShowReplenish ? mobileQuantityAction('assetReplenish','Cấp thêm','additional',replenishFields,replenishQuantity) : '';
    const codeCell = `<div class="asset-mobile-heading"><details class="asset-mobile-toggle" ${editing ? 'open' : ''}><summary>Mã ${esc(item.display_code)}</summary></details>${mobileReplenish}</div><span class="asset-code-value">${codeValue}</span>`;
    return [codeCell,editable && editing ? inputs('Tên tài sản','name',item.name) : `<a href="${root}assets?edit=${item.id}">${esc(item.name)}</a>`,
      editable ? inputs('Số lượng','quantity',item.linked_kind === 'equipment' ? (item.latest_issue ?? item.quantity) : item.quantity,'number') : item.linked_kind === 'equipment' ? (item.latest_issue ?? item.quantity) : item.quantity,
      editable ? selector('Người quản lý','manager_id',(!item.manager_id ? option('legacy',item.keeper || 'Chưa gán',value('manager_id','legacy') === 'legacy') : !accounts.some(account => account.id === item.manager_id) ? option(item.manager_id,item.keeper,String(value('manager_id',item.manager_id)) === String(item.manager_id)) : '')+accountOptions(value('manager_id',item.manager_id))) : esc(item.keeper || '—'),
      holder,editable ? selector('Tình trạng','status',statuses.map(s => option(s,s,s === value('status',item.status))).join('')) : esc(item.status),action];
  });
  const reviews = changes.map(change => {
    const proposed = JSON.parse(change.draft);
    const buttons = canReviewAsset(change,user) ? `<form method="post" action="${root}assetReview">${hidden('change',change.id)}<div class="row-actions"><button name="decision" value="approve">${change.recipient_review ? 'Xác nhận đã nhận' : 'Xác nhận'}</button>${!change.open_review || user.role === 'admin' ? '<button name="decision" value="reject">Từ chối</button>' : ''}</div></form>${change.asset ? `<a href="${root}assets?edit=${change.asset}">Chi tiết tài sản</a>` : ''}` : '—';
    const previous = change.asset ? `${change.original_code} · ${change.original_name} · SL ${change.original_quantity} · Quản lý: ${change.original_keeper || 'Chưa gán'} · Giữ: ${change.original_holder || 'Chưa bàn giao'} · ${change.original_status}` : '—';
    const holder = proposed.holder ? proposed.holder.name || 'Chưa bàn giao' : change.original_holder || 'Chưa bàn giao';
    const next = change.action === 'remove' ? 'Xóa khỏi danh sách' : `${proposed.code} · ${proposed.name} · SL ${proposed.quantity} · Quản lý: ${proposed.keeper || 'Chưa gán'} · Giữ: ${holder} · ${proposed.status}`;
    const label = proposed.additional ? `Cấp thêm ${proposed.additional}` : change.action === 'create' && proposed.stockItem != null ? 'Cấp từ kho' : assetDraftLabels[change.action];
    return [label,esc(next),esc(change.open_review ? 'Tất cả quản lý có quyền duyệt' : change.recipient_review || isManagerRole(change.reviewer_role) ? change.reviewer_name : 'Quản trị'),change.asset ? `Chờ xác nhận<br><small>Hiện tại: ${esc(previous)}</small>` : 'Chờ xác nhận',buttons];
  });
  const handovers = query(`SELECT handover.*,COALESCE(asset.catalog_code,asset.code) AS code,asset.name,asset.quantity,requester.name AS requester_name
    FROM handover JOIN asset ON asset.id=handover.asset LEFT JOIN account requester ON requester.id=handover.requested_by
    WHERE asset.archived IS NULL AND handover.confirmed IS NULL AND handover.cancelled IS NULL ORDER BY handover.id DESC`)
    .filter(row => manages(user) || (row.recipient_user === user.id && (row.self_service || row.approved_by || row.requested_by === user.id)))
    .map(row => {
      const ready = row.self_service || row.approved_by;
      const ids = hidden('id',row.asset)+hidden('handover',row.id)+hidden('return_assets','1');
      const actions = [];
      if (ready && row.recipient_user === user.id) actions.push(form('confirm',ids,'Xác nhận đã nhận'));
      if (manages(user) || (row.recipient_user === user.id && !row.approved_by)) actions.push(form('cancel',ids,'Hủy phiếu'));
      return [row.self_service ? 'Yêu cầu nhận' : 'Bàn giao',`${esc(row.code)} · ${esc(row.name)} · SL ${row.quantity}`,esc(row.requester_name || '—'),esc(row.recipient),ready ? 'Chờ người nhận xác nhận' : 'Cần bàn giao lại',actions.length ? `<div class="row-actions">${actions.join('')}</div>` : '—'];
    });
  const equipment = hasPermission(user,'asset_add') ? equipmentLookup(params,filters) : '';
  const searchLabel = 'Tìm theo mã, tên hoặc người quản lý';
  return `<div class="heading"><h1>Tài sản</h1><div class="row-actions">${user.role === 'admin' ? `<a class="button" href="${root}assets?history=1">Lịch sử tài sản</a>` : ''}${hasPermission(user,'asset_add') ? `<a class="button icon-action" href="${links({edit:'add'})}#yeu-cau-cap-tai-san">${icon('add')}<span>Thêm tài sản</span></a>` : ''}</div></div>
  <section id="danh-sach-tai-san"><h2>Danh sách tài sản</h2>${mobileSearch(root+'assets',searchLabel,filters.q,filters.manager || filters.status || filters.holder)}<form class="filters asset-filters desktop-search" method="get" action="${root}assets">${field(searchLabel,'q','search',filters.q,false)}${dropdown('manager','Người quản lý',unique(assets.map(a => a.keeper || '')))}${dropdown('status','Tình trạng',statuses)}${dropdown('holder','Người đang giữ',unique(assets.map(a => a.holder || '')),'Chưa bàn giao')}<button>Tìm</button><a href="${root}assets">Xóa bộ lọc</a></form>
  ${table(assetHeaders,rows,'Không có tài sản phù hợp.','assets-table')}</section>
  ${equipment}
  <section id="yeu-cau-tai-san" data-live-kho aria-live="polite"><h2>Yêu cầu tài sản</h2>${table(['Loại yêu cầu','Tài sản / đề xuất','Người gửi','Người xử lý','Trạng thái','Thao tác'],[...reviews,...handovers],'Chưa có yêu cầu chờ xử lý.')}</section>`;
}

const stockFilters = ['q','group','filter','manager','page'];
const readStockFilters = data => new URLSearchParams(stockFilters.map(key => [key,(data.get(key) || '').slice(0,300)]));

const availableLots = medicine => query(`SELECT lot.id,lot.stock,lot.expiry FROM lot JOIN medicine ON medicine.id=lot.medicine
    WHERE medicine.id=? AND medicine.archived IS NULL AND stock>0 AND (expiry='' OR expiry>=?) ORDER BY expiry='',expiry,lot.id`,medicine,today());
const matchingStock = code => db.prepare('SELECT id,code,name,stock_kind FROM medicine WHERE code=? AND archived IS NULL').get(code);
const duplicateStandaloneAsset = (code,id) => db.prepare('SELECT 1 FROM asset WHERE COALESCE(catalog_code,code)=? COLLATE NOCASE AND id<>?').get(code,id ?? 0);

function syncAssetStock(assetId,code,quantity,actor,holder = currentHolder(assetId)?.recipient_user ?? null) {
  const asset = db.prepare('SELECT stock_item FROM asset WHERE id=?').get(assetId);
  const target = matchingStock(code);
  const held = query('SELECT lot,quantity FROM asset_stock WHERE asset=? ORDER BY lot DESC',assetId);
  const assigned = held.reduce((sum,row) => sum+row.quantity,0);
  const wanted = target ? quantity : 0;
  const same = asset.stock_item === (target?.id ?? null);
  let returning = same ? Math.max(assigned-wanted,0) : assigned;
  const issuing = same ? Math.max(wanted-assigned,0) : wanted;
  const record = db.prepare("INSERT INTO movement(lot,delta,note,purpose,actor) VALUES (?,?,?,'asset',?)");
  const changeStock = db.prepare('UPDATE lot SET stock=stock+? WHERE id=?');
  for (const row of held) {
    if (!returning) break;
    const count = Math.min(returning,row.quantity);
    changeStock.run(count,row.lot);
    record.run(row.lot,count,`Hoàn kho từ tài sản ${code}`,actor);
    if (count === row.quantity) db.prepare('DELETE FROM asset_stock WHERE asset=? AND lot=?').run(assetId,row.lot);
    else db.prepare('UPDATE asset_stock SET quantity=quantity-? WHERE asset=? AND lot=?').run(count,assetId,row.lot);
    returning -= count;
  }
  if (issuing) {
    const lots = availableLots(target.id);
    const available = lots.reduce((sum,lot) => sum+lot.stock,0);
    if (available < issuing) throw Error(`Kho mã ${target.code} chỉ còn ${available}, cần ${issuing} để cấp cho tài sản.`);
    const assign = db.prepare('INSERT INTO asset_stock(asset,lot,quantity) VALUES (?,?,?) ON CONFLICT(asset,lot) DO UPDATE SET quantity=quantity+excluded.quantity');
    let left = issuing;
    for (const lot of lots) {
      const count = Math.min(left,lot.stock);
      changeStock.run(-count,lot.id);
      record.run(lot.id,-count,`Cấp từ kho cho tài sản ${code}`,actor);
      assign.run(assetId,lot.id,count);
      left -= count;
      if (!left) break;
    }
  }
  db.prepare('UPDATE asset SET stock_item=? WHERE id=?').run(target?.id ?? null,assetId);
  if (target?.stock_kind === 'equipment' && issuing) {
    db.prepare('UPDATE asset SET issued_total=COALESCE(issued_total,0)+? WHERE id=?').run(issuing,assetId);
    db.prepare('INSERT INTO equipment_issue(asset,stock_item,holder,quantity) VALUES (?,?,?,?)').run(assetId,target.id,holder,issuing);
  }
}

function linkAssetAfterReceipt(stockId,actor) {
  const waiting = query(`SELECT asset.id,COALESCE(asset.catalog_code,asset.code) AS code,asset.quantity FROM asset JOIN medicine ON medicine.code=COALESCE(asset.catalog_code,asset.code)
    WHERE medicine.id=? AND asset.archived IS NULL AND asset.stock_item IS NULL AND (asset.status IS NULL OR asset.status<>'Đã thanh lý')
    AND NOT EXISTS (SELECT 1 FROM asset_change WHERE asset_change.asset=asset.id AND decision IS NULL) ORDER BY asset.id`,stockId);
  let available = waiting.length ? availableLots(stockId).reduce((sum,lot) => sum+lot.stock,0) : 0;
  for (const asset of waiting) {
    if (available < asset.quantity) break;
    syncAssetStock(asset.id,asset.code,asset.quantity,actor);
    available -= asset.quantity;
  }
}

function issueStock(medicine,quantity,price,note,actor) {
  const lots = query("SELECT id,counter_stock AS stock FROM lot WHERE medicine=? AND counter_stock>0 AND (expiry='' OR expiry>=?) ORDER BY expiry='',expiry,id",medicine,today());
  if (!db.prepare('SELECT 1 FROM medicine WHERE id=? AND archived IS NULL').get(medicine) || lots.reduce((sum,lot) => sum+lot.stock,0) < quantity) throw Error('Số lượng xuất vượt tồn quầy còn hạn.');
  const deduct = db.prepare('UPDATE lot SET counter_stock=counter_stock-? WHERE id=?');
  const record = db.prepare("INSERT INTO movement(lot,delta,note,price,location,actor) VALUES (?,?,?,?,'counter',?)");
  let left = quantity;
  for (const lot of lots) {
    const count = Math.min(left,lot.stock);
    deduct.run(count,lot.id);
    record.run(lot.id,-count,note,price,actor);
    left -= count;
    if (!left) break;
  }
  db.prepare('UPDATE medicine SET quick_sell=? WHERE id=?').run(price,medicine);
}

function setCounterStock(id,target,current,actor,expiries) {
  const toCounter = target > current;
  const delta = Math.abs(target-current);
  let lots = toCounter ? availableLots(id) : query('SELECT id,counter_stock AS stock FROM lot WHERE medicine=? AND counter_stock>0 ORDER BY expiry,id',id);
  if (toCounter && expiries?.size) {
    lots = lots.filter(lot => expiries.has(lot.expiry));
    if (lots.reduce((sum,lot) => sum+lot.stock,0) < delta) throw Error('Tồn kho của các hạn đã chọn không đủ để nhập quầy.');
  } else if (lots.reduce((sum,lot) => sum+lot.stock,0) < delta) throw Error('Tồn kho còn hạn không đủ để chuyển số lượng này ra quầy.');
  const move = db.prepare('UPDATE lot SET stock=stock-?,counter_stock=counter_stock+? WHERE id=?');
  const record = db.prepare("INSERT INTO movement(lot,delta,purpose,location,actor,time) VALUES (?,?,'transfer',?,?,?)");
  const time = db.prepare('SELECT CURRENT_TIMESTAMP AS time').get().time;
  let left = delta;
  for (const lot of lots) {
    const quantity = Math.min(left,lot.stock);
    const moved = toCounter ? quantity : -quantity;
    move.run(moved,moved,lot.id);
    record.run(lot.id,-moved,'warehouse',actor,time);
    record.run(lot.id,moved,'counter',actor,time);
    left -= quantity;
    if (!left) break;
  }
}

function save(action, data, user, token) {
  const input = (name, required = true) => {
    const value = (data.get(name) || '').trim();
    if ((required && !value) || value.length > 250) throw Error('Kiểm tra lại các trường bắt buộc và độ dài dữ liệu.');
    return value;
  };
  if (action === 'manageHistory') {
    const view = new URLSearchParams([...data].filter(([name]) => name.startsWith('view_')).map(([name,value]) => [name.slice(5),value]));
    const selection = stockHistorySelection(view);
    let changed = 0;
    const restoring = data.get('restore_history') === '1';
    const deleting = data.get('delete_history') === '1';
    if (restoring) {
      const restore = db.prepare('UPDATE movement SET hidden_at=NULL WHERE id=? AND hidden_at IS NOT NULL');
      for (const row of stockHistoryRows({...selection,hidden:'1'})) changed += restore.run(row.id).changes;
    } else {
      if (data.get('confirm_cleanup') !== '1') throw Error('Xác nhận mốc dọn trước khi tiếp tục.');
      if (deleting && data.get('confirm_delete') !== '1') throw Error('Đánh dấu xác nhận xóa vĩnh viễn trước khi tiếp tục.');
      const range = input('range');
      const operation = deleting ? 'DELETE FROM movement WHERE 1=1' : 'UPDATE movement SET hidden_at=CURRENT_TIMESTAMP WHERE hidden_at IS NULL';
      if (range === '3' || range === '6') {
        changed = db.prepare(`${operation} AND time<?`).run(utcBoundary(shiftMonths(today(),-Number(range)))).changes;
      } else if (range === 'custom') {
        const from = input('clean_from');
        const to = input('clean_to');
        if (!supportedHistoryDay(from) || !supportedHistoryDay(to) || from > to || to > today()) throw Error('Chọn khoảng ngày hợp lệ, đến hôm nay hoặc trước đó.');
        changed = db.prepare(`${operation} AND time>=? AND time<?`).run(utcBoundary(from),utcBoundary(shiftDay(to,1))).changes;
      } else if (range === 'all') {
        changed = db.prepare(operation).run().changes;
      } else throw Error('Chọn mốc dọn lịch sử.');
    }
    return `reports?${new URLSearchParams({...selection,changed,operation:restoring ? 'restore' : deleting ? 'delete' : 'hide'})}`;
  }
  if (action === 'saveMedicineDetail') {
    const id = input('id');
    const item = db.prepare('SELECT * FROM medicine WHERE id=? AND archived IS NULL').get(id);
    if (!item) throw Error('Không tìm thấy thuốc đang theo dõi.');
    const receiptFields = initialReceiptFields.map(key => `receipt_${key}`);
    if (user.role !== 'admin' && data.has('detail_warehouse')) throw Error('Chỉ Quản trị được chỉnh trực tiếp tồn kho.');
    const number = (key,label) => {
      const raw = input(key,false);
      const value = Number(raw);
      if ((raw && !/^\d+$/.test(raw)) || value > 1e9) throw Error(`${label} phải là số nguyên từ 0 đến 1 tỷ.`);
      return value;
    };
    const kind = input('stock_kind');
    if (!['medicine','equipment'].includes(kind)) throw Error('Loại hàng không hợp lệ.');
    const sellPrice = number('detail_sell','Đơn giá bán');
    save('medicine',data,user);
    db.prepare('UPDATE medicine SET stock_kind=?,quick_sell=? WHERE id=?').run(kind,sellPrice,id);
    const live = query('SELECT expiry,SUM(stock) AS stock,SUM(counter_stock) AS counter FROM lot WHERE medicine=? AND stock+counter_stock>0 GROUP BY expiry',id);
    const warehouse = live.reduce((sum,group) => sum+group.stock,0);
    const counter = live.reduce((sum,group) => sum+group.counter,0);
    const oldExpiry = input('detail_old_expiry',false);
    const nextExpiry = input('detail_expiry',false);
    if (nextExpiry && (!validDay(nextExpiry) || nextExpiry === noExpiry)) throw Error('Nhập hạn dùng hợp lệ.');
    const expiryChanged = nextExpiry !== (oldExpiry === noExpiry ? '' : oldExpiry);
    if (expiryChanged) {
      if (live.length) save('editExpiry',new URLSearchParams({id,previous_expiry:oldExpiry,expiry:nextExpiry}),user);
      else db.prepare('UPDATE medicine SET quick_expiry=? WHERE id=?').run(nextExpiry,id);
    }
    const warehouseTarget = data.has('detail_warehouse') ? number('detail_warehouse','Tồn kho') : warehouse;
    const counterTarget = data.has('detail_counter') ? number('detail_counter','Tồn quầy') : counter;
    const warehouseChanged = data.has('detail_warehouse') && warehouseTarget !== number('detail_before_warehouse','Tồn kho trước khi sửa');
    const counterChanged = data.has('detail_counter') && counterTarget !== number('detail_before_counter','Tồn quầy trước khi sửa');
    if (warehouseChanged && (live.length > 1 || warehouse !== number('detail_before_warehouse','Tồn kho trước khi sửa'))) throw Error('Tồn kho đã thay đổi hoặc có nhiều hạn dùng. Hãy mở lại chi tiết để kiểm tra.');
    if (counterChanged && counter !== number('detail_before_counter','Tồn quầy trước khi sửa')) throw Error('Tồn quầy đã thay đổi. Hãy mở lại chi tiết để kiểm tra.');
    const groupExpiry = expiryChanged ? nextExpiry : live[0]?.expiry ?? oldExpiry;
    const adjust = target => {
      const getGroup = db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(stock),0) AS stock FROM lot WHERE medicine=? AND expiry=?');
      const group = getGroup.get(id,groupExpiry);
      if (group.stock === target) return;
      if (!group.count) db.prepare('INSERT INTO lot(medicine,batch,expiry,stock) VALUES (?,?,?,0)').run(id,`detail:${randomBytes(8).toString('hex')}`,groupExpiry);
      save('adjustStock',new URLSearchParams({medicine:id,expiry:groupExpiry || 'blank',target,note:'Điều chỉnh từ chi tiết thuốc'}),user);
    };
    if (warehouseChanged && counterChanged && counterTarget > counter) adjust(warehouseTarget+counterTarget-counter);
    if (counterChanged) setCounterStock(id,counterTarget,counter,user.id);
    if (warehouseChanged) adjust(warehouseTarget);
    if (hasPermission(user,'warehouse_in') && data.has('detail_buy')) {
      const buy = number('detail_buy','Đơn giá nhập');
      const note = input('detail_note',false);
      const receipt = db.prepare(`SELECT movement.id,movement.price,movement.note FROM movement JOIN lot ON lot.id=movement.lot
        WHERE lot.medicine=? AND delta>0 AND purpose='' AND location='warehouse' ORDER BY movement.id LIMIT 1`).get(id);
      if (receipt) {
        if (note !== (receipt.note || '')) db.prepare('UPDATE movement SET note=? WHERE id=?').run(note,receipt.id);
        if (buy !== (receipt.price ?? 0)) {
          db.prepare('UPDATE movement SET price=?,price_pending=0 WHERE id=?').run(buy,receipt.id);
          const latest = db.prepare("SELECT MAX(movement.id) AS id FROM movement JOIN lot ON lot.id=movement.lot WHERE lot.medicine=? AND delta>0 AND purpose='' AND location='warehouse'").get(id);
          if (latest.id === receipt.id) db.prepare('UPDATE medicine SET quick_buy=? WHERE id=?').run(buy,id);
        }
      } else if (buy || note || db.prepare('SELECT 1 FROM receipt_draft WHERE account=? AND medicine=?').get(user.id,id)) {
        db.prepare(`INSERT INTO receipt_draft(account,medicine,expiry,price,price_set,note) VALUES (?,?,?,?,?,?)
          ON CONFLICT(account,medicine) DO UPDATE SET price=excluded.price,price_set=excluded.price_set,note=excluded.note`).run(user.id,id,'',buy,buy ? 1 : 0,note);
      }
    }
    if (hasFields(data,receiptFields)) {
      const receipt = new URLSearchParams({medicine:id,from_detail:'1'});
      for (const key of initialReceiptFields) receipt.set(key,input(`receipt_${key}`,false));
      return save('receive',receipt,user);
    }
    return `?medicine=${encodeURIComponent(id)}&saved=1`;
  }
  if (action === 'applyCatalog') {
    const batch = input('importPlan');
    const pending = pendingCatalogImport(batch,user);
    if (!pending) throw Error('Phiếu xem trước đã hết hạn hoặc đã được xử lý.');
    const plans = JSON.parse(pending.plan);
    const selected = new Set(data.getAll('add_stock'));
    const find = db.prepare('SELECT id,name,archived FROM medicine WHERE code=?');
    const names = new Set(query('SELECT name FROM medicine WHERE archived IS NULL').map(row => row.name.trim().normalize().toLocaleLowerCase('vi')));
    let created = 0;
    let added = 0;
    let skipped = 0;
    for (const plan of plans) {
      const row = new URLSearchParams(plan.values);
      try {
        if (plan.id && !selected.has(String(plan.line))) { skipped++; continue; }
        const code = row.get('code');
        const existing = code ? find.get(code) : null;
        const quantity = Number(row.get('quantity'));
        if (quantity && !hasPermission(user,'warehouse_in')) throw Error('Tài khoản không có quyền nhập số lượng vào kho.');
        if (plan.id) {
          if (!existing || existing.archived || existing.id !== plan.id) throw Error('Mã thuốc đã thay đổi. Hãy xem trước lại tệp.');
          if (!quantity) { skipped++; continue; }
          row.set('medicine',String(plan.id));
          row.set('keep_draft','1');
          save('receive',row,user);
          added++;
        } else {
          if (existing || (!code && names.has(row.get('name').normalize().toLocaleLowerCase('vi')))) throw Error('Thuốc đã bổ sung vào danh mục trong lúc chờ. Hãy xem trước lại tệp.');
          if (!hasPermission(user,'warehouse_in')) for (const field of initialReceiptFields) row.delete(field);
          save('medicine',row,user);
          names.add(row.get('name').normalize().toLocaleLowerCase('vi'));
          created++;
        }
      } catch (error) {
        throw Error(`Dòng ${plan.line}: ${error.fields ? Object.values(error.fields).join(' ') : error.message}`);
      }
    }
    db.prepare('DELETE FROM catalog_import WHERE token=? AND account=?').run(batch,user.id);
    return `?imported=${created}&added=${added}&skipped=${skipped}`;
  }
  if (action === 'catalogColumns') {
    const selected = new Set(data.getAll('column'));
    const previous = new Set(JSON.parse(user.hidden_catalog_columns));
    const reset = data.has('reset_columns');
    const columnRights = {receive:'warehouse_in',transfer:'counter_in',issue:'counter_out'};
    const hiddenColumns = catalogColumns.filter(([key, , required]) => !required &&
      (columnRights[key] && !hasPermission(user,columnRights[key]) ? previous.has(key) : !reset && !selected.has(key))).map(([key]) => key);
    db.prepare('UPDATE account SET hidden_catalog_columns=? WHERE id=?').run(JSON.stringify(hiddenColumns),user.id);
    return `?${readStockFilters(data)}`;
  }
  if (action === 'editExpiry') {
    const id = input('id');
    const oldExpiry = input('previous_expiry',false);
    const expiry = input('expiry',false);
    if (expiry && (!validDay(expiry) || expiry === noExpiry)) throw Error('Nhập hạn dùng hợp lệ.');
    if (!db.prepare('SELECT 1 FROM medicine WHERE id=? AND archived IS NULL').get(id)) throw Error('Không tìm thấy thuốc đang theo dõi.');
    const lots = db.prepare("UPDATE lot SET expiry=? WHERE medicine=? AND COALESCE(expiry,'')=? AND stock+counter_stock>0").run(expiry,id,oldExpiry);
    if (!lots.changes) throw Error('Hạn dùng hoặc số tồn đã thay đổi. Kiểm tra số liệu mới trên dòng này rồi lưu lại.');
    const recent = db.prepare("SELECT lot.expiry FROM movement JOIN lot ON lot.id=movement.lot WHERE lot.medicine=? AND delta>0 AND purpose='' ORDER BY movement.id DESC LIMIT 1").get(id);
    if (recent) db.prepare('UPDATE medicine SET quick_expiry=? WHERE id=?').run(recent.expiry,id);
    const filters = readStockFilters(data);
    filters.set('saved','1');
    return `?${filters}#expiry-${encodeURIComponent(id)}`;
  }
  if (action === 'profile') {
    const name = input('name');
    const email = input('email',false);
    const phone = input('phone',false);
    if (name.length > 100) throw Error('Họ tên dùng tối đa 100 ký tự.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Error('Địa chỉ email không hợp lệ.');
    if (phone.length > 40) throw Error('Số điện thoại dùng tối đa 40 ký tự.');
    db.prepare('UPDATE account SET name=?,email=?,phone=? WHERE id=?').run(name,email,phone,user.id);
    return 'profile?saved=1';
  }
  if (action === 'password') {
    const current = data.get('current_password') || '';
    const next = data.get('new_password') || '';
    const repeat = data.get('repeat_password') || '';
    const account = db.prepare('SELECT password FROM account WHERE id=?').get(user.id);
    if (!matchesPassword(current,account.password)) throw Error('Mật khẩu hiện tại không đúng.');
    if (next !== repeat) throw Error('Hai lần nhập mật khẩu mới chưa khớp.');
    db.prepare('UPDATE account SET password=? WHERE id=? AND archived IS NULL').run(passwordHash(next),user.id);
    db.prepare('DELETE FROM session WHERE account=? AND token<>?').run(user.id,hash(token));
    db.prepare('DELETE FROM password_request WHERE account=?').run(user.id);
    return 'profile?password=changed';
  }
  if (action === 'resetPassword') {
    const id = Number(input('id'));
    if (!Number.isSafeInteger(id) || id === user.id) throw Error('Dùng mục Cá nhân để đổi mật khẩu của bạn.');
    const result = db.prepare('UPDATE account SET password=? WHERE id=? AND archived IS NULL').run(passwordHash(data.get('password') || ''),id);
    if (!result.changes) throw Error('Không tìm thấy tài khoản.');
    db.prepare('DELETE FROM session WHERE account=?').run(id);
    db.prepare('DELETE FROM password_request WHERE account=?').run(id);
    return accountListReturn(data,{password:'reset'});
  }
  if (action === 'medicine') {
    const id = input('id',false);
    const sellPrice = id ? null : validateNewMedicine(data);
    let code = input('code',false);
    const unit = input('unit',false);
    const details = [input('name'),unit,input('category',false),input('manager',false)];
    if (id) {
      const existing = db.prepare('SELECT code,unit FROM medicine WHERE id=? AND archived IS NULL').get(id);
      if (!existing) throw Error('Không tìm thấy thuốc.');
      code ||= existing.code;
      if (existing.unit && existing.unit !== unit && db.prepare('SELECT 1 FROM lot WHERE medicine=?').get(id)) throw Error('Thuốc đã có giao dịch, không thể đổi đơn vị tính.');
      if (existing.code.toLowerCase() !== code.toLowerCase() && db.prepare('SELECT 1 FROM asset WHERE stock_item=? AND archived IS NULL').get(id)) throw Error('Mã kho đang liên kết với tài sản. Hãy cập nhật tài sản trước khi đổi mã kho.');
      db.prepare('UPDATE medicine SET code=?,name=?,unit=?,category=?,manager=? WHERE id=?').run(code,...details,id);
      return `?medicine=${encodeURIComponent(id)}&saved=1`;
    }
    const stockKind = input('stock_kind',false) || 'medicine';
    if (!['medicine','equipment'].includes(stockKind)) throw Error('Loại hàng không hợp lệ.');
    if (!code) {
      const used = db.prepare('SELECT 1 FROM medicine WHERE code=?');
      do { code = `TH-${randomBytes(4).toString('hex').toUpperCase()}`; } while (used.get(code));
    }
    const result = db.prepare('INSERT INTO medicine(code,name,unit,category,manager,quick_sell,stock_kind) VALUES (?,?,?,?,?,?,?)').run(code,...details,sellPrice,stockKind);
    if (hasFields(data,initialReceiptFields)) {
      data.set('medicine',String(result.lastInsertRowid));
      save('receive',data,user);
    }
    return '?add=1&medicineAdded=1#new-medicine';
  }
  if (action === 'quick') {
    const id = input('id');
    const item = db.prepare('SELECT * FROM medicine WHERE id=? AND archived IS NULL').get(id);
    if (!item) throw Error('Không tìm thấy thuốc đang theo dõi.');
    const count = (key,label) => {
      const raw = input(key,false);
      if (raw && (!/^\d+$/.test(raw) || Number(raw) > 1e9)) throw Error(`${label} phải là số nguyên từ 0 đến 1 tỷ.`);
      return Number(raw);
    };
    const received = count('in','Số lượng nhập kho');
    const moved = count('counter_in','Số lượng nhập quầy');
    const expiries = new Set(data.getAll('transfer_expiry'));
    if (expiries.size && !moved) throw Error('Điền số lượng Nhập quầy để dùng các hạn đã chọn.');
    if ([...expiries].some(expiry => expiry && (!validDay(expiry) || expiry < today()))) throw Error('Chọn hạn dùng còn hiệu lực để nhập quầy.');
    const issued = count('out','Số lượng xuất quầy');
    const target = input('counter',false);
    const original = input('counter_before',false);
    const adjusting = target !== '' && Number(target) !== Number(original);
    if (!received && !moved && !issued && !adjusting) throw Error('Điền số lượng hoặc sửa Tồn quầy rồi bấm Lưu.');
    if (adjusting && moved) throw Error('Chọn một cách cho lượt lưu này: điền Nhập quầy hoặc sửa trực tiếp Tồn quầy.');
    const recentReceipt = db.prepare("SELECT lot.expiry,movement.price,movement.price_pending FROM movement JOIN lot ON lot.id=movement.lot WHERE lot.medicine=? AND delta>0 AND purpose='' ORDER BY movement.id DESC LIMIT 1").get(id);
    const recentIssue = db.prepare("SELECT movement.price FROM movement JOIN lot ON lot.id=movement.lot WHERE lot.medicine=? AND delta<0 AND purpose='' ORDER BY movement.id DESC LIMIT 1").get(id);
    if (received) {
      const lastExpiry = item.quick_expiry ?? recentReceipt?.expiry;
      const expiry = lastExpiry >= today() && lastExpiry !== noExpiry ? lastExpiry : '';
      const price = recentReceipt && !priceMissing(recentReceipt) ? recentReceipt.price : '';
      save('receive',new URLSearchParams({medicine:id,expiry,price,quantity:received,keep_draft:'1'}),user);
    }
    if (adjusting || moved) {
      const counter = db.prepare('SELECT COALESCE(SUM(counter_stock),0) AS total FROM lot WHERE medicine=?').get(id).total;
      if (adjusting && count('counter_before','Tồn quầy trước khi sửa') !== counter) throw Error('Tồn quầy đã thay đổi. Hãy mở lại danh mục để xem số mới trước khi chỉnh.');
      setCounterStock(id,adjusting ? count('counter','Tồn quầy') : counter+moved,counter,user.id,expiries);
    }
    if (issued) {
      const price = item.quick_sell ?? recentIssue?.price;
      if (price == null) throw Error('Mở chi tiết để nhập đơn giá xuất cho lần đầu.');
      issueStock(id,issued,price,'',user.id);
    }
    const filters = readStockFilters(data);
    filters.set('saved','1');
    return `?${filters}`;
  }
  if (action === 'adjustStock') {
    const id = input('medicine');
    const raw = input('target');
    const target = Number(raw);
    const note = input('note');
    if (!/^\d+$/.test(raw) || target > 1e9) throw Error('Tồn kho mới phải là số nguyên từ 0 đến 1 tỷ.');
    const expiry = input('expiry');
    const lots = query(`SELECT lot.id,lot.stock FROM lot JOIN medicine ON medicine.id=lot.medicine
      WHERE medicine.id=? AND archived IS NULL AND expiry=? ORDER BY lot.id DESC`,id,expiry === 'blank' ? '' : expiry);
    if (!lots.length) throw Error('Không tìm thấy tồn kho theo hạn dùng đã chọn.');
    const current = lots.reduce((sum,lot) => sum+lot.stock,0);
    if (target === current) throw Error('Tồn kho chưa thay đổi.');
    const update = db.prepare('UPDATE lot SET stock=stock+? WHERE id=?');
    const log = db.prepare("INSERT INTO movement(lot,delta,note,purpose,actor) VALUES (?,?,?,'adjustment',?)");
    let difference = target-current;
    for (const lot of lots) {
      const change = difference > 0 ? difference : -Math.min(lot.stock,-difference);
      if (change) { update.run(change,lot.id); log.run(lot.id,change,note,user.id); }
      difference -= change;
      if (!difference) break;
    }
    return `?medicine=${encodeURIComponent(id)}&stock=1&saved=1#ton-kho`;
  }
  if (action === 'archive' || action === 'restore') {
    const id = input('id');
    if (action === 'archive' && db.prepare('SELECT 1 FROM asset WHERE stock_item=? AND archived IS NULL').get(id)) throw Error('Mã kho đang liên kết với tài sản đang theo dõi.');
    const statement = action === 'archive' ? 'UPDATE medicine SET archived=CURRENT_TIMESTAMP WHERE id=? AND archived IS NULL' : 'UPDATE medicine SET archived=NULL WHERE id=? AND archived IS NOT NULL';
    if (!db.prepare(statement).run(id).changes) throw Error('Không tìm thấy thuốc phù hợp.');
    return action === 'archive' ? '?saved=1' : `?medicine=${encodeURIComponent(id)}&saved=1`;
  }
  if (action === 'users') {
    createAccount(data,input('role'));
    return 'users?saved=1';
  }
  if (action === 'role') {
    const id = input('id');
    const role = input('role');
    if (!Object.hasOwn(roles,role) || Number(id) === user.id) throw Error('Không thể đổi quyền tài khoản này.');
    if (!db.prepare('UPDATE account SET role=? WHERE id=? AND archived IS NULL').run(role,id).changes) throw Error('Không tìm thấy tài khoản.');
    return accountListReturn(data,{saved:'1'});
  }
  if (action === 'permissions') {
    const id = input('id');
    const account = db.prepare('SELECT role FROM account WHERE id=? AND archived IS NULL').get(id);
    if (!account) throw Error('Không tìm thấy tài khoản.');
    db.prepare('DELETE FROM account_permission WHERE account=?').run(id);
    if (data.get('reset') === '1') db.prepare('DELETE FROM account_permission_custom WHERE account=?').run(id);
    else {
      db.prepare('INSERT OR IGNORE INTO account_permission_custom(account) VALUES (?)').run(id);
      const requested = new Set(data.getAll('permission'));
      const insert = db.prepare('INSERT INTO account_permission(account,permission) VALUES (?,?)');
      for (const group of Object.values(permissionGroups)) {
        for (const key of Object.keys(group)) if (requested.has(key) && permissionEligible(account.role,key)) insert.run(id,key);
      }
    }
    return accountListReturn(data,{saved:'1'});
  }
  if (action === 'deleteAccount') {
    const id = input('id');
    if (Number(id) === user.id) throw Error('Bạn không thể xóa tài khoản đang đăng nhập.');
    if (!db.prepare("UPDATE account SET archived=CURRENT_TIMESTAMP,password='' WHERE id=? AND archived IS NULL").run(id).changes) {
      throw Error('Tài khoản đã bị xóa hoặc không tồn tại.');
    }
    db.prepare('DELETE FROM session WHERE account=?').run(id);
    db.prepare('DELETE FROM password_request WHERE account=?').run(id);
    db.prepare('UPDATE handover SET cancelled=CURRENT_TIMESTAMP WHERE recipient_user=? AND confirmed IS NULL AND cancelled IS NULL').run(id);
    return accountListReturn(data,{accountRemoved:'1'});
  }
  if (['assets','assetRemove','assetReplenish'].includes(action)) {
    const id = input('id',action !== 'assets');
    const existing = id ? db.prepare('SELECT *,COALESCE(catalog_code,code) AS display_code FROM asset WHERE id=? AND archived IS NULL').get(id) : null;
    if (id && !existing) throw Error('Không tìm thấy tài sản.');
    if (existing && !manages(user) && currentHolder(id)?.recipient_user !== user.id) throw Error('Chỉ có thể gửi yêu cầu cho tài sản bạn đang giữ.');
    if (existing && db.prepare('SELECT 1 FROM asset_change WHERE asset=? AND decision IS NULL').get(id)) throw Error('Tài sản đang có yêu cầu chờ xác nhận.');
    const kind = action === 'assetRemove' ? 'remove' : existing ? 'update' : 'create';
    const proposed = {};
    if (action === 'assetReplenish') {
      const additional = Number(input('additional'));
      const stock = matchingStock(existing.display_code);
      if (stock?.id !== existing.stock_item || existing.status === 'Đã thanh lý') throw Error('Chỉ cấp thêm cho tài sản còn theo dõi và đã liên kết với kho.');
      if (!Number.isInteger(additional) || additional < 1 || existing.quantity + additional > 1e9) throw Error('Nhập số lượng cấp thêm hợp lệ.');
      const available = availableLots(stock.id).reduce((sum,lot) => sum+lot.stock,0);
      if (available < additional) throw Error(`Kho mã ${stock.code} chỉ còn ${available}, cần ${additional} để cấp thêm.`);
      Object.assign(proposed,{code:existing.display_code,name:existing.name,quantity:existing.quantity+additional,
        additional,manager:existing.manager_id,keeper:existing.keeper,status:existing.status,note:existing.note,stockItem:stock.id});
    } else if (kind === 'remove') {
      proposed.quantity = existing.quantity;
    } else {
      const status = input('status',Boolean(existing)) || 'Đang sử dụng';
      if (!statuses.includes(status)) throw Error('Tình trạng tài sản không hợp lệ.');
      const trackedEquipment = existing?.stock_item != null && db.prepare("SELECT 1 FROM medicine WHERE id=? AND stock_kind='equipment'").get(existing.stock_item);
      const entered = Number(input('quantity'));
      if (!Number.isInteger(entered) || entered < 1 || entered > 1e9) throw Error('Số lượng phải là số nguyên từ 1 đến 1 tỷ.');
      const currentIssue = trackedEquipment ? (existing.latest_issue ?? existing.quantity) : null;
      const quantity = trackedEquipment ? existing.quantity + entered - currentIssue : entered;
      if (trackedEquipment && entered !== currentIssue) proposed.adjustedIssue = entered;
      const managerId = input('manager_id',Boolean(existing));
      const account = managerAccounts().find(account => String(account.id) === managerId);
      const keepCurrent = existing && (existing.manager_id == null ? managerId === 'legacy' : String(existing.manager_id) === managerId);
      if (managerId && !account && !keepCurrent) throw Error('Chọn tài khoản người quản lý tài sản.');
      const code = input('code');
      const stock = matchingStock(code);
      if (trackedEquipment && stock?.id !== existing.stock_item) throw Error('Mã vật tư đã liên kết với kho. Hãy tạo yêu cầu cấp cho mã mới.');
      const name = input('name',false) || (!existing ? stock?.name : '');
      if (!name) throw Error('Nhập tên tài sản.');
      Object.assign(proposed,{code,name,quantity,manager:account?.id ?? existing?.manager_id ?? null,
        keeper:account?.name ?? existing?.keeper ?? '',status,note:existing ? existing.note : input('note',false),stockItem:stock?.id ?? null});
      if (!existing && !managerId) proposed.claimManager = true;
      const holderInput = input('holder_id',false) || (!existing && !manages(user) ? String(user.id) : '');
      const holder = existing ? currentHolder(existing.id) : null;
      if (!existing && !manages(user) && !['none',String(user.id)].includes(holderInput)) {
        throw Error('Khi thêm tài sản, nhân viên chỉ có thể chọn chính mình làm người giữ.');
      }
      if (holderInput && holderInput !== 'keep') {
        const next = holderInput === 'none' ? null : db.prepare('SELECT id,name FROM account WHERE id=? AND archived IS NULL').get(holderInput);
        if (holderInput !== 'none' && !next) throw Error('Tài khoản người giữ không tồn tại.');
        if (next ? next.id !== holder?.recipient_user : Boolean(holder?.recipient)) {
          if (next && status === 'Đã thanh lý') throw Error('Tài sản đã thanh lý không thể bàn giao.');
          if (existing && db.prepare('SELECT 1 FROM handover WHERE asset=? AND confirmed IS NULL AND cancelled IS NULL').get(existing.id)) throw Error('Tài sản đang có phiếu bàn giao. Bấm tên người nhận ở cột Người đang giữ để mở phiếu và xử lý trước khi đổi người giữ.');
          proposed.holder = {id:next?.id ?? null,name:next?.name ?? '',previous:holder?.id ?? null};
        }
      }
      if (!stock && duplicateStandaloneAsset(code,existing?.id)) throw Error('Mã tài sản đã tồn tại. Chỉ mã hàng đang theo dõi trong kho mới dùng được cho nhiều đợt cấp.');
      const needsStockLink = existing && !existing.stock_item && stock;
      if (existing && !needsStockLink && !proposed.holder && code === existing.display_code && proposed.name === existing.name && proposed.quantity === existing.quantity && proposed.manager === existing.manager_id && proposed.status === existing.status) throw Error('Thay đổi thông tin trên dòng trước khi bấm Lưu.');
      if (!stock && !existing && db.prepare("SELECT 1 FROM asset_change WHERE action='create' AND decision IS NULL AND json_extract(draft,'$.code')=? COLLATE NOCASE").get(code)) throw Error('Mã tài sản này đang có yêu cầu thêm chờ xác nhận.');
    }
    let reviewer = proposed.manager;
    if (existing) {
      const legacyName = (existing.keeper || '').trim().normalize().toLowerCase();
      const possible = managerAccounts().filter(account => legacyName && [account.name,account.username].some(value => value.normalize().toLowerCase() === legacyName));
      reviewer = existing.manager_id ?? (possible.length === 1 ? possible[0].id : null);
    }
    const recipient = proposed.holder?.id ?? (proposed.additional ? currentHolder(existing.id)?.recipient_user : null);
    if (manages(user) && recipient && matchingStock(proposed.code)?.stock_kind === 'equipment') {
      if (proposed.claimManager) {
        proposed.manager = user.id;
        proposed.keeper = user.name;
        delete proposed.claimManager;
      }
      if (proposed.manager && proposed.manager !== user.id && proposed.manager !== recipient) {
        proposed.forwardRecipient = recipient;
        reviewer = proposed.manager;
      } else {
        proposed.recipientReview = recipient;
        reviewer = recipient;
      }
    }
    db.prepare('INSERT INTO asset_change(asset,action,draft,requester,reviewer) VALUES (?,?,?,?,?)').run(existing?.id ?? null,kind,JSON.stringify(proposed),user.id,reviewer);
    const destination = new URLSearchParams({...assetFilters(data,'filter_'),queued:'1'});
    return `assets?${destination}#yeu-cau-tai-san`;
  }
  if (action === 'assetReview') {
    const change = db.prepare(`SELECT change.*,json_extract(change.draft,'$.claimManager') AS open_review,json_extract(change.draft,'$.recipientReview') AS recipient_review,reviewer.role AS reviewer_role FROM asset_change change
      LEFT JOIN account reviewer ON reviewer.id=change.reviewer AND reviewer.archived IS NULL WHERE change.id=? AND change.decision IS NULL`).get(input('change'));
    if (!change) throw Error('Yêu cầu này đã được xử lý hoặc không còn tồn tại.');
    if (!canReviewAsset(change,user)) throw Error('Tài khoản này không có quyền xác nhận yêu cầu.');
    const draft = JSON.parse(change.draft);
    const decision = input('decision');
    if (!['approve','reject'].includes(decision)) throw Error('Lựa chọn xác nhận không hợp lệ.');
    if (decision === 'reject' && change.open_review && user.role !== 'admin') throw Error('Chỉ quản trị viên có thể từ chối yêu cầu gửi chung.');
    if (decision === 'approve') {
      if (draft.forwardRecipient) {
        if (!db.prepare('SELECT 1 FROM account WHERE id=? AND archived IS NULL').get(draft.forwardRecipient)) throw Error('Tài khoản người nhận đã bị xóa.');
        draft.recipientReview = draft.forwardRecipient;
        draft.managerApproval = {id:user.id,time:new Date().toISOString()};
        delete draft.forwardRecipient;
        db.prepare('UPDATE asset_change SET reviewer=?,draft=? WHERE id=?').run(draft.recipientReview,JSON.stringify(draft),change.id);
        return 'assets?queued=1#yeu-cau-tai-san';
      }
      if (change.open_review) {
        draft.manager = user.id;
        draft.keeper = user.name;
      }
      let assetId = change.asset;
      if (draft.additional) {
        const current = db.prepare(`SELECT quantity,stock_item,status,
          (SELECT COALESCE(SUM(quantity),0) FROM asset_stock WHERE asset=asset.id) AS assigned
          FROM asset WHERE id=? AND archived IS NULL`).get(assetId);
        if (!current || current.assigned !== current.quantity || current.quantity !== draft.quantity-draft.additional || current.stock_item !== draft.stockItem || current.status === 'Đã thanh lý') {
          throw Error('Số lượng hoặc liên kết kho đã thay đổi. Hãy từ chối và gửi lại yêu cầu cấp thêm.');
        }
        if (change.recipient_review != null && currentHolder(assetId)?.recipient_user !== change.recipient_review) throw Error('Người đang giữ đã thay đổi. Hãy gửi lại yêu cầu cấp thêm.');
      }
      if (change.action !== 'remove') {
        if (draft.manager != null && !isManagerRole(db.prepare('SELECT role FROM account WHERE id=? AND archived IS NULL').get(draft.manager)?.role)) {
          throw Error('Tài khoản quản lý đã đổi quyền. Hãy từ chối yêu cầu này và gửi lại với người quản lý mới.');
        }
        const stock = matchingStock(draft.code);
        if (draft.stockItem != null && stock?.id !== draft.stockItem) throw Error('Mã kho của phiếu đã thay đổi hoặc ngừng theo dõi. Hãy từ chối và gửi lại yêu cầu.');
        if (!stock && duplicateStandaloneAsset(draft.code,assetId)) throw Error('Mã tài sản này đã được dùng và không còn là mã hàng đang theo dõi trong kho.');
      }
      if (change.action === 'create') {
        const key = db.prepare('SELECT 1 FROM asset WHERE code=?').get(draft.code) ? `@${randomBytes(16).toString('hex')}` : draft.code;
        assetId = db.prepare("INSERT INTO asset(code,catalog_code,name,category,location,keeper,status,note,quantity,manager_id) VALUES (?,?,?,'','',?,?,?,?,?)").run(key,draft.code,draft.name,draft.keeper,draft.status,draft.note,draft.quantity,draft.manager).lastInsertRowid;
      } else {
        if ((change.action === 'remove' || draft.holder || draft.status === 'Đã thanh lý') && db.prepare('SELECT 1 FROM handover WHERE asset=? AND confirmed IS NULL AND cancelled IS NULL').get(change.asset)) throw Error('Tài sản đang có phiếu bàn giao. Hãy xử lý phiếu đó trước khi xác nhận.');
        const result = change.action === 'remove' ? db.prepare('UPDATE asset SET archived=CURRENT_TIMESTAMP WHERE id=? AND archived IS NULL').run(change.asset) :
          db.prepare('UPDATE asset SET catalog_code=?,name=?,keeper=?,status=?,quantity=?,manager_id=? WHERE id=? AND archived IS NULL').run(draft.code,draft.name,draft.keeper,draft.status,draft.quantity,draft.manager,change.asset);
        if (!result.changes) throw Error('Không tìm thấy tài sản đang theo dõi.');
      }
      if (change.action !== 'remove') syncAssetStock(assetId,draft.code,draft.quantity,user.id,draft.holder ? draft.holder.id : undefined);
      if ((change.action === 'create' || draft.additional) && matchingStock(draft.code)?.stock_kind === 'equipment') {
        db.prepare("UPDATE asset SET latest_issue=?,latest_issue_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?").run(draft.additional ?? draft.quantity,assetId);
      }
      if (draft.adjustedIssue != null) db.prepare('UPDATE asset SET latest_issue=? WHERE id=?').run(draft.adjustedIssue,assetId);
      if (draft.holder) {
        if ((currentHolder(assetId)?.id ?? null) !== draft.holder.previous) throw Error('Người đang giữ đã thay đổi. Hãy từ chối yêu cầu này và tạo yêu cầu mới.');
        if (draft.holder.id) {
          if (!db.prepare('SELECT 1 FROM account WHERE id=? AND archived IS NULL').get(draft.holder.id)) throw Error('Tài khoản người nhận đã bị xóa. Hãy từ chối và gửi lại yêu cầu.');
          const completed = change.recipient_review === user.id ||
            (matchingStock(draft.code)?.stock_kind === 'equipment' && change.requester === draft.holder.id);
          db.prepare(`INSERT INTO handover(asset,recipient,note,recipient_user,requested_by,requested,approved_by,approved_at,confirmer,confirmed_by,confirmed)
            VALUES (?,?,?,?,?,?,?,COALESCE(datetime(?),CURRENT_TIMESTAMP),?,?,CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP END)`)
            .run(assetId,draft.holder.name,'Theo yêu cầu cập nhật tài sản.',draft.holder.id,change.requester,change.requested,
              draft.managerApproval?.id ?? (change.recipient_review != null ? change.requester : user.id),draft.managerApproval?.time ?? null,
              completed ? user.name : null,completed ? user.id : null,completed ? user.id : null);
        } else {
          db.prepare("INSERT INTO handover(asset,recipient,note,requested_by,requested,approved_by,approved_at,confirmer,confirmed_by,confirmed) VALUES (?,'',?,?,?,?,CURRENT_TIMESTAMP,?,?,CURRENT_TIMESTAMP)").run(assetId,'Bỏ người giữ theo yêu cầu cập nhật tài sản.',change.requester,change.requested,user.id,user.name,user.id);
        }
      }
      if (change.action === 'create') db.prepare('UPDATE asset_change SET asset=?,decision=? WHERE id=?').run(assetId,decision,change.id);
    }
    db.prepare('UPDATE asset_change SET decision=?,decided_by=?,decided=CURRENT_TIMESTAMP WHERE id=?').run(decision,user.id,change.id);
    const reviewed = db.prepare('SELECT asset FROM asset_change WHERE id=?').get(change.id);
    if (reviewed.asset) mergeAssetAllocations(reviewed.asset);
    return `assets?reviewed=${decision}#yeu-cau-tai-san`;
  }
  if (['request','handover','confirm','cancel'].includes(action)) {
    const id = input('id');
    const asset = db.prepare('SELECT keeper,status FROM asset WHERE id=? AND archived IS NULL').get(id);
    if (!asset) throw Error('Không tìm thấy tài sản.');
    if (!canSeeAsset(id,user) && !(action === 'cancel' && db.prepare('SELECT 1 FROM handover WHERE id=? AND asset=? AND recipient_user=? AND approved_by IS NULL AND confirmed IS NULL AND cancelled IS NULL').get(input('handover'),id,user.id))) throw Error('Không tìm thấy tài sản được cấp cho tài khoản này.');
    if (action === 'handover' || action === 'request') {
      if (!asset.keeper) throw Error('Hãy cập nhật người quản lý trước khi lập phiếu bàn giao.');
      if (asset.status === 'Đã thanh lý') throw Error('Tài sản đã thanh lý.');
      if (action === 'request' && (asset.status !== 'Trong kho' || currentHolder(id)?.recipient)) throw Error('Chỉ có thể tự nhận tài sản đang trong kho và chưa có người giữ.');
      if (db.prepare('SELECT 1 FROM handover WHERE asset=? AND confirmed IS NULL AND cancelled IS NULL').get(id)) throw Error('Tài sản đang có phiếu chờ xác nhận.');
      const recipient = action === 'request' ? user : db.prepare('SELECT id,name FROM account WHERE id=? AND archived IS NULL').get(input('recipient_user'));
      if (!recipient) throw Error('Không tìm thấy tài khoản người nhận.');
      const approval = action === 'handover' ? user.id : null;
      db.prepare('INSERT INTO handover(asset,recipient,note,recipient_user,requested_by,approved_by,approved_at,self_service) VALUES (?,?,?,?,?,?,CASE WHEN ? IS NOT NULL THEN CURRENT_TIMESTAMP END,?)').run(id,recipient.name,input('note',false),recipient.id,user.id,approval,approval,action === 'request' ? 1 : 0);
    } else {
      const handover = input('handover');
      const pending = db.prepare('SELECT recipient_user,approved_by,self_service FROM handover WHERE id=? AND asset=? AND confirmed IS NULL AND cancelled IS NULL').get(handover,id);
      if (!pending) throw Error('Phiếu bàn giao không còn chờ xác nhận.');
      if (action === 'cancel') {
        if (!manages(user) && (pending.recipient_user !== user.id || pending.approved_by)) throw Error('Bạn không có quyền hủy phiếu này.');
        db.prepare('UPDATE handover SET cancelled=CURRENT_TIMESTAMP WHERE id=?').run(handover);
      } else {
        if (asset.status === 'Đã thanh lý') throw Error('Tài sản đã thanh lý.');
        if ((!pending.approved_by && !pending.self_service) || pending.recipient_user !== user.id) throw Error('Chỉ tài khoản người nhận mới có thể xác nhận phiếu này.');
        if (pending.self_service && (asset.status !== 'Trong kho' || currentHolder(id)?.recipient)) throw Error('Tài sản đã thay đổi tình trạng. Hãy hủy yêu cầu hoặc liên hệ người quản lý.');
        db.prepare('UPDATE handover SET confirmer=?,confirmed_by=?,confirmed=CURRENT_TIMESTAMP WHERE id=?').run(user.name,user.id,handover);
        db.prepare('UPDATE equipment_issue SET holder=? WHERE asset=? AND holder IS NULL').run(user.id,id);
      }
    }
    if (action === 'confirm') {
      mergeAssetAllocations(id);
      return 'assets?received=1#yeu-cau-tai-san';
    }
    const destinationId = action === 'cancel' ? mergeAssetAllocations(id) : id;
    if (data.get('return_assets') === '1') return `assets?${action === 'confirm' ? 'received' : 'saved'}=1#yeu-cau-tai-san`;
    return `assets?edit=${encodeURIComponent(destinationId)}&saved=1`;
  }
  if (action === 'completeReceipt') {
    const medicine = input('medicine');
    const row = db.prepare(`SELECT movement.id,movement.lot,movement.price,movement.price_pending,lot.expiry FROM movement
      JOIN lot ON lot.id=movement.lot JOIN medicine ON medicine.id=lot.medicine
      WHERE movement.id=? AND medicine.id=? AND medicine.archived IS NULL AND movement.delta>0 AND movement.purpose='' AND movement.location='warehouse'`).get(input('movement'),medicine);
    if (!row) throw Error('Không tìm thấy phiếu nhập.');
    const expiry = input('expiry',false);
    const rawPrice = input('price',false);
    if (!expiry && !rawPrice) return `?medicine=${encodeURIComponent(medicine)}&stock=1`;
    if (expiry && (row.expiry || !validDay(expiry) || expiry === noExpiry)) throw Error('Hạn dùng không hợp lệ hoặc đã được nhập.');
    if (rawPrice && (!priceMissing(row) || !/^\d+$/.test(rawPrice) || Number(rawPrice)>1e9)) throw Error('Đơn giá không hợp lệ hoặc đã được nhập.');
    if (expiry) db.prepare('UPDATE lot SET expiry=? WHERE id=?').run(expiry,row.lot);
    if (rawPrice) db.prepare('UPDATE movement SET price=?,price_pending=0 WHERE id=?').run(Number(rawPrice),row.id);
    const latest = db.prepare("SELECT movement.id FROM movement JOIN lot ON lot.id=movement.lot WHERE lot.medicine=? AND movement.delta>0 AND movement.purpose='' ORDER BY movement.id DESC LIMIT 1").get(medicine);
    if (latest?.id === row.id) db.prepare('UPDATE medicine SET quick_expiry=?,quick_buy=? WHERE id=?').run(expiry || row.expiry,rawPrice ? Number(rawPrice) : row.price ?? 0,medicine);
    return `?medicine=${encodeURIComponent(medicine)}&stock=1&saved=1`;
  }
  const quantity = Number(input('quantity',action !== 'receive'));
  if (!Number.isInteger(quantity) || quantity < (action === 'receive' ? 0 : 1) || quantity > 1e9) throw Error('Số lượng phải là số nguyên hợp lệ, tối đa 1 tỷ.');
  const priceText = input('price',false);
  const price = Number(priceText);
  if (((priceText || action !== 'receive') && !/^\d+$/.test(priceText)) || price > 1e9) throw Error('Nhập đơn giá từ 0 đến 1 tỷ đồng, theo số nguyên.');
  const note = input('note',false);
  if (action === 'issueDrug') {
    const id = input('medicine');
    issueStock(id,quantity,price,note,user.id);
    return `?medicine=${encodeURIComponent(id)}&stock=1&saved=1`;
  }
  let lot;
  const location = action === 'receive' ? 'warehouse' : 'counter';
  if (action === 'receive') {
    const medicine = input('medicine');
    const item = db.prepare('SELECT stock_kind FROM medicine WHERE id=? AND archived IS NULL').get(medicine);
    if (!item) throw Error('Không tìm thấy mặt hàng đang theo dõi.');
    const expiry = input('expiry',false);
    if (expiry && (!validDay(expiry) || expiry === noExpiry)) throw Error('Hạn dùng không hợp lệ.');
    if (expiry && expiry < today()) throw Error('Lô thuốc đã hết hạn.');
    if (!quantity) {
      db.prepare(`INSERT INTO receipt_draft(account,medicine,expiry,price,price_set,note) VALUES (?,?,?,?,?,?)
        ON CONFLICT(account,medicine) DO UPDATE SET expiry=excluded.expiry,price=excluded.price,price_set=excluded.price_set,note=excluded.note`).run(user.id,medicine,expiry,price,priceText ? 1 : 0,note);
      return `?medicine=${encodeURIComponent(medicine)}${data.get('from_detail') === '1' ? '&receiptDraft=1#nhap-kho' : '&stock=1&receiptDraft=1'}`;
    }
    const existing = expiry ? db.prepare('SELECT id FROM lot WHERE medicine=? AND expiry=? ORDER BY id LIMIT 1').get(medicine,expiry) : null;
    if (existing) lot = db.prepare('UPDATE lot SET stock=stock+? WHERE id=? RETURNING id,medicine').get(quantity,existing.id);
    else {
      const batch = `expiry:${expiry}:${randomBytes(8).toString('hex')}`;
      lot = db.prepare('INSERT INTO lot(medicine,batch,expiry,stock) VALUES (?,?,?,?) RETURNING id,medicine').get(medicine,batch,expiry,quantity);
    }
    db.prepare('UPDATE medicine SET quick_expiry=?,quick_buy=? WHERE id=?').run(expiry,price,medicine);
    if (!data.has('keep_draft')) db.prepare('DELETE FROM receipt_draft WHERE account=? AND medicine=?').run(user.id,medicine);
  } else {
    lot = db.prepare("UPDATE lot SET counter_stock=counter_stock-? WHERE id=? AND counter_stock>=? AND (expiry='' OR expiry>=?) AND medicine IN (SELECT id FROM medicine WHERE archived IS NULL) RETURNING id,medicine").get(quantity,input('lot'),quantity,today());
    if (!lot) throw Error('Quầy không đủ tồn còn hạn để xuất.');
    db.prepare('UPDATE medicine SET quick_sell=? WHERE id=?').run(price,lot.medicine);
  }
  db.prepare('INSERT INTO movement(lot,delta,note,price,location,price_pending,actor) VALUES (?,?,?,?,?,?,?)').run(lot.id,action === 'receive' ? quantity : -quantity,note,price,location,action === 'receive' && !priceText ? 1 : 0,user.id);
  if (action === 'receive') linkAssetAfterReceipt(lot.medicine,user.id);
  return `?medicine=${lot.medicine}${action === 'receive' && data.get('from_detail') === '1' ? '&saved=1#nhap-kho' : '&stock=1&saved=1'}`;
}

const mobileSearch = (action,label,value,expanded) => `<form class="mobile-search" method="get" action="${action}">${field(label,'q','search',value,false)}<button>Tìm</button></form><details class="mobile-search-options" ${expanded ? 'open' : ''}><summary><span class="show-filters">Hiện bộ lọc</span><span class="hide-filters">Ẩn bộ lọc</span></summary></details>`;
const mobileQuantityAction = (action,label,name,fields,value) =>
  `<form class="mobile-quantity-action" method="post" action="${root}${action}">${fields}<input type="number" inputmode="numeric" min="1" max="1000000000" step="1" name="${name}" aria-label="Số lượng ${label.toLowerCase()}" placeholder="SL" required value="${esc(value)}"><button>${label}</button></form>`;

function notificationsFor(user) {
  const counts = [];
  const add = (key,count,label,path) => counts.push({key,count,label,href:root+path});
  const receipts = db.prepare(`SELECT COUNT(*) AS count FROM handover JOIN asset ON asset.id=handover.asset
    WHERE recipient_user=? AND (self_service=1 OR approved_by IS NOT NULL) AND confirmed IS NULL AND cancelled IS NULL AND asset.archived IS NULL`).get(user.id).count;
  add('receipts',receipts,'Tài sản chờ bạn xác nhận','assets#yeu-cau-tai-san');
  {
    const awaiting = query(`SELECT asset_change.reviewer,asset_change.draft,json_extract(asset_change.draft,'$.claimManager') AS open_review,json_extract(asset_change.draft,'$.recipientReview') AS recipient_review,account.role AS reviewer_role FROM asset_change
      LEFT JOIN account ON account.id=asset_change.reviewer AND account.archived IS NULL WHERE asset_change.decision IS NULL`);
    add('asset-review',awaiting.filter(row => canReviewAsset(row,user)).length,'Yêu cầu tài sản chờ bạn duyệt','assets#yeu-cau-tai-san');
  }
  if (user.role === 'admin') add('password',db.prepare('SELECT COUNT(*) AS count FROM password_request').get().count,'Yêu cầu đặt lại mật khẩu','users');
  if (manages(user)) {
    const day = today();
    const stock = db.prepare(`SELECT COUNT(*) FILTER(WHERE total=0) AS empty,
      COUNT(*) FILTER(WHERE expired=1) AS expired, COUNT(*) FILTER(WHERE soon=1) AS soon
      FROM (SELECT SUM(COALESCE(stock+counter_stock,0)) AS total,
        MAX(CASE WHEN stock+counter_stock>0 AND expiry<>'' AND expiry<? THEN 1 ELSE 0 END) AS expired,
        MAX(CASE WHEN stock+counter_stock>0 AND expiry>=? AND expiry<? THEN 1 ELSE 0 END) AS soon
        FROM medicine LEFT JOIN lot ON medicine.id=lot.medicine WHERE medicine.archived IS NULL GROUP BY medicine.id)`).get(day,day,threeMonthsAfter(day));
    add('expired',stock.expired,'Mặt hàng có tồn hết hạn','?filter=expired');
    add('soon',stock.soon,'Mặt hàng có hạn dùng dưới 3 tháng','?filter=soon');
    add('empty',stock.empty,'Mặt hàng hết tồn kho và quầy','?filter=out');
  }
  return counts.filter(item => item.count > 0);
}

function pendingRevision(user) {
  const all = Number(manages(user));
  const requests = query("SELECT id,reviewer FROM asset_change WHERE decision IS NULL AND (?=1 OR requester=? OR json_extract(draft,'$.recipientReview')=?) ORDER BY id",all,user.id,user.id);
  const handovers = query(`SELECT h.id,h.approved_by,h.self_service,a.quantity
    FROM handover h JOIN asset a ON a.id=h.asset WHERE h.confirmed IS NULL AND h.cancelled IS NULL AND a.archived IS NULL
    AND (?=1 OR h.recipient_user=? OR h.requested_by=?) ORDER BY h.id`,all,user.id,user.id);
  return hash(JSON.stringify([requests,handovers]));
}

function notificationsPage(user) {
  const items = notificationsFor(user);
  const recent = query(`SELECT action,decision,decided FROM asset_change WHERE requester=? AND decided>=datetime('now','-7 days') ORDER BY decided DESC,id DESC LIMIT 20`,user.id);
  const actions = {create:'Thêm tài sản',update:'Sửa tài sản',remove:'Xóa tài sản'};
  return `<h1>Thông báo</h1><section id="thong-bao-can-xu-ly" data-live-kho aria-live="polite"><h2>Cần xử lý</h2>${items.length ? `<ul class="notification-list">${items.map(item => `<li><a href="${item.href}"><strong>${item.count}</strong> ${item.label}</a></li>`).join('')}</ul>` : '<p class="empty">Chưa có thông báo cần xử lý.</p>'}</section>
    <section id="ket-qua-yeu-cau" data-live-kho aria-live="polite"><h2>Kết quả yêu cầu của bạn trong 7 ngày gần đây</h2>${table(['Yêu cầu','Kết quả','Thời gian'],recent.map(row => [actions[row.action],row.decision === 'approve' ? 'Đã duyệt' : 'Đã từ chối',esc(timestamp(row.decided))]),'Chưa có kết quả mới.')}</section>`;
}

function render(res, view, url, user, message, status = 200, formState) {
  const content = view === 'notifications' ? notificationsPage(user) : view === 'login' ? loginPage(url.searchParams) : view === 'assets' ? assetsPage(url.searchParams,user,formState) : view === 'users' ? accountsPage(user,url.searchParams) : view === 'profile' ? profilePage(user,formState) : view === 'reports' ? (url.searchParams.has('history') ? stockHistoryPage(url.searchParams) : reportPage(url.searchParams,user)) : medicinePage(url.searchParams,formState,user);
  const navLink = (path,page,symbol,label) => `<a href="${root}${path}" ${view === page ? 'aria-current="page"' : ''}>${icon(symbol)}<span>${label}</span></a>`;
  const nav = user ? `<nav aria-label="Phân hệ">${canAccessStock(user) ? navLink('','medicine','stock','Kho thuốc') : ''}${manages(user) ? navLink('reports','reports','report','Báo cáo') : ''}${navLink('assets','assets','asset','Tài sản')}${user.role === 'admin' ? navLink('users','users','users','Tài khoản') : ''}</nav>
    <form class="account-bar" method="post" action="${root}logout"><a href="${root}profile" ${view === 'profile' ? 'aria-current="page"' : ''} title="Cập nhật thông tin cá nhân"><span>${esc(user.name)} · ${roles[user.role]}</span></a><a class="notification-bell" href="${root}notifications" aria-label="Thông báo" data-notifications="${root}notification-status">${icon('bell')}<span class="notification-badge" hidden></span></a><button class="icon-action">${icon('logout')}<span>Đăng xuất</span></button></form>` : '';
  const assetLookup = view === 'assets' && user && url.searchParams.get('edit') === 'add';
  const catalogFilters = view === 'medicine' && canAccessStock(user);
  res.writeHead(status, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':`default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'${user ? "; script-src 'self'" : ''}${user ? "; connect-src 'self'" : ''}`});
  res.end(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Quản lý kho | Y Cao Hoa Hồng</title><link rel="stylesheet" href="${root}style.css?v=25">${assetLookup ? `<script defer src="${root}asset-lookup.js?v=3"></script>` : ''}${catalogFilters ? `<script defer src="${root}catalog-filters.js?v=2"></script>` : ''}${user ? `<script defer src="${root}notifications.js?v=3"></script>` : ''}</head><body><header><div class="shell bar"><a class="brand" href="${root}">${icon('brand')}<span>Y Cao Hoa Hồng</span></a>${nav}</div></header><main class="shell">${message ? `<p class="notice ${status < 400 ? 'success' : 'error'}" role="status">${esc(message)}</p>` : ''}${content}</main></body></html>`);
}

const assetActions = ['assets','assetRemove','assetReplenish','assetReview','request','handover','confirm','cancel'];
const adminActions = ['users','role','resetPassword','permissions','deleteAccount'];
const stockAdminActions = ['adjustStock','completeReceipt','manageHistory'];
const profileActions = ['profile','password'];
const stockActions = ['medicine','saveMedicineDetail','receive','issue','issueDrug','quick','archive','restore','catalogColumns','importCatalog','applyCatalog','editExpiry'];
const authActions = ['setup','login','logout','forgotPassword'];
const allowedActions = new Set([...assetActions,...adminActions,...stockAdminActions,...profileActions,...stockActions,...authActions]);
const destinationFor = user => canAccessStock(user) ? root : `${root}assets`;
const redirect = (res, location, extra = {}) => res.writeHead(303,{Location:location,...extra}).end();

function authenticate(action,data,req,res) {
  if (action === 'forgotPassword') {
    const username = (data.get('username') || '').trim();
    if (!username || username.length > 128) throw Error('Nhập tên đăng nhập hợp lệ.');
    db.prepare('INSERT OR IGNORE INTO password_request(account) SELECT id FROM account WHERE username=? AND archived IS NULL').run(username);
    return redirect(res,`${root}login?forgot=1&submitted=1`);
  }
  if (action === 'logout') {
    const token = sessionToken(req);
    if (token) db.prepare('DELETE FROM session WHERE token=?').run(hash(token));
    return redirect(res,`${root}login`,{'Set-Cookie':cookie('',0)});
  }
  if (action === 'setup') {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!needsSetup()) throw Error('Tài khoản quản trị đã được thiết lập.');
      createAccount(data,'admin');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const password = data.get('password') || '';
  const user = db.prepare('SELECT id,role,password FROM account WHERE username=? AND archived IS NULL').get((data.get('username') || '').trim());
  if (!matchesPassword(password,user?.password)) throw Error('Tên đăng nhập hoặc mật khẩu không đúng.');
  const token = randomBytes(32).toString('hex');
  const age = 12 * 60 * 60;
  db.prepare('DELETE FROM session WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO session(token,account,expires) VALUES (?,?,?)').run(hash(token),user.id,Date.now()+age*1000);
  redirect(res,destinationFor(user),{'Set-Cookie':cookie(token,age)});
}

const server = http.createServer(async (req,res) => {
  let url;
  try { url = new URL(req.url,'http://localhost'); } catch { res.writeHead(400).end(); return; }
  const action = url.pathname.slice(root.length);
  const assets = assetActions.includes(action);
  const view = action === 'notifications' ? 'notifications' : assets ? 'assets' : adminActions.includes(action) ? 'users' : profileActions.includes(action) ? 'profile' : authActions.includes(action) ? 'login' : ['reports','manageHistory'].includes(action) ? 'reports' : 'medicine';
  const user = sessionUser(req);
  if (req.method === 'GET') {
    if (['/','/kho'].includes(url.pathname)) { res.writeHead(302,{Location:root}).end(); return; }
    if (url.pathname === `${root}style.css`) { res.writeHead(200,{'Content-Type':'text/css; charset=utf-8'}).end(css); return; }
    if (url.pathname === `${root}asset-lookup.js`) { res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','X-Content-Type-Options':'nosniff'}).end(assetLookupScript); return; }
    if (url.pathname === `${root}catalog-filters.js`) { res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','X-Content-Type-Options':'nosniff'}).end(catalogFilterScript); return; }
    if (url.pathname === `${root}notifications.js`) {
      res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','X-Content-Type-Options':'nosniff'}).end(notificationScript);
      return;
    }
    if (url.pathname === `${root}notification-status`) {
      if (!user) { res.writeHead(401,{'Cache-Control':'no-store'}).end(); return; }
      const items = notificationsFor(user);
      const outcome = db.prepare("SELECT id,decided FROM asset_change WHERE requester=? AND decision IS NOT NULL ORDER BY decided DESC,id DESC LIMIT 1").get(user.id);
      const pending = url.searchParams.get('live') === '1' ? pendingRevision(user) : undefined;
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(JSON.stringify({items,outcome,pending}));
      return;
    }
    if (url.pathname === `${root}asset-stock-name`) {
      if (!user) { res.writeHead(401).end(); return; }
      const code = (url.searchParams.get('code') || '').trim();
      const result = code && code.length <= 250 ? matchingStock(code) : undefined;
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(JSON.stringify({name:result?.name ?? null}));
      return;
    }
    if (![root,`${root}assets`,`${root}users`,`${root}profile`,`${root}login`,`${root}reports`,`${root}notifications`].includes(url.pathname)) { res.writeHead(404).end(); return; }
    if (view === 'login' && user) return redirect(res,destinationFor(user));
    if (view === 'login' && url.searchParams.get('submitted') === '1') {
      return render(res,view,url,user,'Nếu tên đăng nhập hợp lệ, yêu cầu đã được gửi đến quản trị viên.');
    }
    if (!user && view !== 'login') return redirect(res,`${root}login`);
    if (view === 'medicine' && !canAccessStock(user)) return redirect(res,`${root}assets`);
    if (view === 'assets' && url.searchParams.has('history') && user.role !== 'admin') { res.writeHead(403).end('Không có quyền truy cập'); return; }
    if ((view === 'users' && user.role !== 'admin') || (view === 'reports' && !manages(user))) { res.writeHead(403).end('Không có quyền truy cập'); return; }
    if (view === 'reports') {
      try {
        if (url.searchParams.has('history')) {
          if (user.role !== 'admin') { res.writeHead(403).end('Không có quyền truy cập lịch sử'); return; }
          if (url.searchParams.get('export') === 'xlsx') return await exportStockHistory(res,url.searchParams);
          const changed = url.searchParams.get('changed');
          const operation = url.searchParams.get('operation');
          const verb = operation === 'delete' ? 'Đã xóa vĩnh viễn' : operation === 'restore' ? 'Đã khôi phục' : 'Đã ẩn';
          const message = changed === null ? '' : `${verb} ${Number(changed) || 0} giao dịch.`;
          render(res,view,url,user,message);
          return;
        }
        if (url.searchParams.get('export') === 'xml') return await exportDailyReport(res,url.searchParams);
        if (url.searchParams.get('export') === 'html') return await exportHtmlReport(res,url.searchParams,user);
        render(res,view,url,user,'');
      } catch (error) {
        console.error('Report failed:',error.message);
        if (!res.headersSent) res.writeHead(500,{'Content-Type':'text/plain; charset=utf-8'}).end('Không tạo được báo cáo. Hãy thử lại với kỳ ngắn hơn.');
      }
      return;
    }
    if (url.pathname === root && ['xlsx','template'].includes(url.searchParams.get('catalog'))) {
      try { return await downloadCatalog(res,url.searchParams.get('catalog') === 'template',user); }
      catch { render(res,'medicine',url,user,'Không thể xuất tệp Excel. Kiểm tra thư viện Excel trên máy đang chạy ứng dụng.',500); return; }
    }
    const imported = url.searchParams.has('imported') ? `Đã nhập Excel. Thêm ${Number(url.searchParams.get('imported')) || 0} thuốc, cộng tồn ${Number(url.searchParams.get('added')) || 0} dòng, bỏ qua ${Number(url.searchParams.get('skipped')) || 0} dòng trùng.` : '';
    const reviewed = url.searchParams.get('reviewed');
    const passwordNotice = {changed:'Đã đổi mật khẩu.',reset:'Đã đặt lại mật khẩu tài khoản.'};
    const passwordStatus = url.searchParams.get('password');
    const message = imported || (url.searchParams.has('receiptDraft') ? 'Đã lưu phiếu nhập nháp. Tồn kho chưa thay đổi.' : url.searchParams.has('received') ? 'Đã xác nhận nhận tài sản.' : url.searchParams.has('requested') ? 'Đã gửi yêu cầu nhận tài sản.' : url.searchParams.has('queued') ? 'Đã gửi yêu cầu. Dữ liệu sẽ thay đổi sau khi được xác nhận.' : reviewed === 'approve' ? 'Đã xác nhận và cập nhật tài sản.' : reviewed === 'reject' ? 'Đã từ chối yêu cầu.' : Object.hasOwn(passwordNotice,passwordStatus) ? passwordNotice[passwordStatus] : url.searchParams.has('accountRemoved') ? 'Đã xóa tài khoản.' : url.searchParams.has('saved') ? 'Đã lưu dữ liệu.' : '');
    render(res,view,url,user,message); return;
  }
  if (req.method !== 'POST' || !url.pathname.startsWith(root) || !allowedActions.has(action)) { res.writeHead(404).end(); return; }
  const host = req.headers.host;
  if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![`http://${host}`,`https://${host}`].includes(req.headers.origin))) { res.writeHead(403).end(); return; }
  if (!authActions.includes(action) && !user) return redirect(res,`${root}login`);
  if (action === 'importCatalog') {
    if (!hasPermission(user,'stock_add') || !hasPermission(user,'stock_edit')) { res.writeHead(403).end('Không có quyền thực hiện thao tác này.'); return; }
    try {
      const importPlan = await uploadCatalog(req,user);
      return redirect(res,`${root}?importPlan=${importPlan}`);
    } catch (error) {
      url.searchParams.set('excel','1');
      render(res,'medicine',url,user,error.message.startsWith('Dòng ') || /^(Chọn|Tệp)/.test(error.message) ? error.message : 'Không đọc được tệp Excel. Hãy kiểm tra định dạng .xlsx hoặc dùng tệp mẫu.',400);
      return;
    }
  }
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) { res.writeHead(415).end(); return; }
  let data;
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > (action === 'applyCatalog' ? 220_000 : 12_000)) { res.writeHead(413).end(); return; }
    }
    data = new URLSearchParams(body);
    if (authActions.includes(action)) return authenticate(action,data,req,res);
    const actor = sessionUser(req);
    if (!actor) return redirect(res,`${root}login`);
    if (((adminActions.includes(action) || stockAdminActions.includes(action)) && actor.role !== 'admin') || (stockActions.includes(action) && !canAccessStock(actor))) { res.writeHead(403).end('Không có quyền thực hiện thao tác này.'); return; }
    if (requiredPermissions(action,data).some(key => !hasPermission(actor,key))) { res.writeHead(403).end('Tài khoản không có quyền thực hiện thao tác này.'); return; }
    if (['role','permissions','resetPassword','deleteAccount'].includes(action)) {
      url.search = new URLSearchParams({q:accountSearch(data),page:accountPageNumber(data)});
      if (action === 'deleteAccount') url.searchParams.set('remove_account',data.get('id') || '');
    }
    if (action === 'assets' || action === 'assetRemove' || action === 'assetReplenish') {
      url.search = new URLSearchParams(assetFilters(data,'filter_')).toString();
      if (data.get('id')) url.searchParams.set('row',data.get('id'));
      else url.searchParams.set('edit','add');
      if (action === 'assetRemove') url.searchParams.set('remove','1');
      if (action === 'assetReplenish') {
        url.searchParams.delete('row');
        url.searchParams.set('replenish',data.get('id') || '');
      }
    } else if (assets && data.get('id') && data.get('return_assets') !== '1') url.searchParams.set('edit',data.get('id'));
    if (action === 'medicine') {
      url.searchParams.set('edit','1');
      if (data.get('id')?.trim()) url.searchParams.set('medicine',data.get('id'));
      else url.searchParams.set('add','1');
    }
    if (['receive','completeReceipt','issueDrug','adjustStock'].includes(action)) {
      url.searchParams.set('medicine',data.get('medicine') || '');
      if (action !== 'receive' || data.get('from_detail') !== '1') url.searchParams.set('stock','1');
    }
    if (action === 'saveMedicineDetail') url.searchParams.set('medicine',data.get('id') || '');
    if (action === 'quick' || action === 'editExpiry') url.search = readStockFilters(data).toString();
    if (action === 'applyCatalog') url.searchParams.set('importPlan',data.get('importPlan') || '');
    if (action === 'manageHistory') {
      for (const [name,value] of data) if (name.startsWith('view_')) url.searchParams.set(name.slice(5),value);
      url.searchParams.set('history','1');
    }
    if (action === 'issue') {
      const original = db.prepare('SELECT medicine FROM lot WHERE id=?').get(data.get('lot'));
      if (original) url.searchParams.set('medicine',original.medicine);
    }
    db.exec('BEGIN IMMEDIATE');
    let destination;
    try { destination = save(action,data,actor,sessionToken(req)); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    const headers = {Location:root+destination};
    if (action === 'manageHistory' && data.get('delete_history') === '1' && data.get('restore_history') !== '1') {
      headers['Clear-Site-Data'] = '"cache"';
      headers['Cache-Control'] = 'no-store';
    }
    res.writeHead(303,headers).end();
  } catch (error) {
    const message = error.message.includes('UNIQUE constraint') ? 'Mã hoặc tên đăng nhập đã tồn tại.' : error.code ? 'Không thể lưu dữ liệu.' : error.message;
    if (action === 'medicine' && data && !data.get('id')?.trim()) {
      render(res,view,url,user,'',400,{data,message,errors:error.fields});
      return;
    }
    if ((action === 'quick' || action === 'editExpiry') && data) {
      render(res,view,url,user,'',400,{data,message,kind:action === 'editExpiry' ? 'expiry' : 'quick'});
      return;
    }
    if (action === 'saveMedicineDetail' && data) {
      render(res,view,url,user,message,400,{data,kind:'detail'});
      return;
    }
    const errorView = action === 'confirm' && data?.get('return_profile') === '1' ? 'profile' : view;
    render(res,errorView,url,user,message,400,['assets','assetReplenish','profile','receive'].includes(action) && data ? {data} : undefined);
  }
});

const listenPort = Number(process.env.KHO_PORT || 8000);
const lanAddress = process.env.KHO_LAN_IP || '';
if (lanAddress && (!isIPv4(lanAddress) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(lanAddress))) {
  throw Error('KHO_LAN_IP phải là địa chỉ IPv4 nội bộ của máy chạy Kho.');
}
server.once('listening',() => {
  if (!lanAddress) return;
  const mobileServer = http.createServer(server.listeners('request')[0]);
  mobileServer.once('error',error => console.error(`Không mở được Kho trên Wi-Fi (${error.code || 'lỗi kết nối'}).`));
  mobileServer.listen(server.address().port,lanAddress,() => console.log(`Điện thoại: http://${lanAddress}:${mobileServer.address().port}${root}`));
});
server.once('error',async error => {
  if (error.code === 'EADDRINUSE') {
    const url = `http://127.0.0.1:${listenPort}${root}`;
    try {
      const response = await fetch(`${url}login`,{redirect:'manual',signal:AbortSignal.timeout(2500)});
      const body = await response.text();
      if (response.ok && body.includes('<title>Quản lý kho | Y Cao Hoa Hồng</title>') && body.includes(`href="${root}style.css`)) {
        console.log(`Kho đang chạy tại ${url}`);
        process.exitCode = 10;
        return;
      }
    } catch { /* An occupied port can belong to a non-HTTP application. */ }
    console.error(`Cổng ${listenPort} đang được chương trình khác sử dụng.`);
  } else console.error(`Không khởi động được Kho: ${error.message}`);
  process.exitCode = 1;
});
server.listen(listenPort,process.env.KHO_HOST || '127.0.0.1',()=>console.log(`http://127.0.0.1:${server.address().port}${root}`));
