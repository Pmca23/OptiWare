// Serviços centrais: registo de armazéns, autenticação, visão global e coordenação de transferências.
// Várias instâncias sem estado + BD PostgreSQL com primário/standby.
const express = require('express');
const C = require('./common');
 
const { httpError, wrap, audit, auth } = C;
const INSTANCE = process.env.INSTANCE_ID || require('os').hostname();
const ANY = auth();
const OPERATOR = auth(['operator', 'admin']);
const ADMIN = auth(['admin']);
const ROLES = ['admin', 'operator', 'viewer'];
 
// Proteção contra adivinhar passwords: depois de MAX_FAILS tentativas falhadas em LOCK_MIN minutos,
// a conta fica bloqueada durante esse tempo. As tentativas ficam no audit_log (partilhado pelas 2 instâncias).
const MAX_FAILS = Number(process.env.LOGIN_MAX_FAILS || 5);
const LOCK_MIN = Number(process.env.LOGIN_LOCK_MINUTES || 15);
 
const db = new C.HAPool(process.env.PG_HOSTS.split(','), {
  user: 'postgres',
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.PG_DB || 'optiware_central',
  retryMs: 20000, // tempo máximo à espera de um novo primário (failover)
});
const mq = new C.MQ(process.env.AMQP_URL);
 
const SCHEMA = `
create table if not exists users (username text primary key, password_hash text not null, role text not null check (role in ('admin','operator','viewer')));
create table if not exists warehouses (id text primary key, name text not null, url text not null, last_seen timestamptz not null default now());
create table if not exists snapshots (warehouse_id text primary key, data jsonb not null, taken_at timestamptz not null default now());
create table if not exists transfers (
  id text primary key, from_wh text not null, to_wh text not null, sku text not null, qty int not null check (qty > 0),
  status text not null, reason text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
${C.OUTBOX_AUDIT_SQL}
create index if not exists audit_actor_at on audit_log(actor, at);`;
 
async function seedUsers() {
  const users = [
    ['admin', process.env.ADMIN_PASSWORD || 'admin123', 'admin'],
    ['operador', process.env.OPERATOR_PASSWORD || 'operador123', 'operator'],
    ['consulta', process.env.VIEWER_PASSWORD || 'consulta123', 'viewer'],
  ];
  for (const [u, p, r] of users) await db.query('insert into users values($1,$2,$3) on conflict do nothing', [u, C.hashPassword(p), r]);
}
 
// ---------- eventos dos armazéns -> máquina de estados da transferência ----------
// REQUESTED -> IN_TRANSIT -> COMPLETED   (ou REQUESTED -> REJECTED)
// As transições condicionais ao estado tornam o processamento idempotente (mensagens repetidas são ignoradas).
async function onEvent(msg) {
  await db.tx(async (c) => {
    const t = (await c.query('select * from transfers where id=$1 for update', [msg.transferId])).rows[0];
    if (!t) return;
    if (msg.type === 'TRANSFER_SHIPPED' && t.status === 'REQUESTED') {
      await c.query("update transfers set status='IN_TRANSIT', updated_at=now() where id=$1", [t.id]);
      await c.query('insert into outbox(topic, payload) values($1,$2)', [`wh.${t.to_wh}`, JSON.stringify({ type: 'TRANSFER_IN', transferId: t.id, sku: t.sku, qty: t.qty, from: t.from_wh, product: msg.product })]);
    } else if (msg.type === 'TRANSFER_REJECTED' && t.status === 'REQUESTED') {
      await c.query("update transfers set status='REJECTED', reason=$2, updated_at=now() where id=$1", [t.id, msg.reason]);
    } else if (msg.type === 'TRANSFER_RECEIVED' && t.status === 'IN_TRANSIT') {
      await c.query("update transfers set status='COMPLETED', updated_at=now() where id=$1", [t.id]);
    }
  });
}
mq.consume('central.events', onEvent);
 
// ---------- API HTTP ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use((req, res, next) => {
  res.set('X-Served-By', INSTANCE);
  next();
});
 
app.get('/live', (req, res) => res.send('ok'));
app.get(
  '/health',
  wrap(async (req, res) => {
    await db.query('select 1');
    res.json({ instance: INSTANCE, db: 'up', broker: mq.up ? 'up' : 'down' });
  })
);
app.get(
  '/stats',
  wrap(async (req, res) => {
    const s = await C.infraStats(db, mq, async () => {
      const w = await db.query("select count(*) filter (where last_seen > now() - interval '20 seconds')::int up, count(*)::int total from warehouses");
      return { warehousesUp: w.rows[0].up, warehousesTotal: w.rows[0].total };
    });
    res.json({ instance: INSTANCE, service: 'central', ...s });
  })
);
 
app.post(
  '/auth/login',
  wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const ip = req.headers['x-real-ip'] || req.ip;
    if (typeof username !== 'string' || typeof password !== 'string' || username.length > 64 || password.length > 128) throw httpError(400, 'pedido inválido');
    const fails = (
      await db.query(
        `select count(*)::int n from audit_log where actor=$1 and action='LOGIN_FAILED'
           and at > now() - make_interval(mins => $2)
           and at > coalesce((select max(at) from audit_log where actor=$1 and action in ('LOGIN','UNLOCKED')), '-infinity')`,
        [username, LOCK_MIN]
      )
    ).rows[0].n;
    if (fails >= MAX_FAILS) {
      await audit(db, username, 'LOGIN_BLOCKED', { ip });
      throw httpError(429, `conta bloqueada por ${LOCK_MIN} minutos devido a demasiadas tentativas falhadas`);
    }
    const u = (await db.query('select * from users where username=$1', [username])).rows[0];
    if (!u || !C.verifyPassword(password, u.password_hash)) {
      await audit(db, username, 'LOGIN_FAILED', { ip });
      throw httpError(401, 'credenciais inválidas');
    }
    await audit(db, u.username, 'LOGIN', { ip });
    res.json({ token: C.signToken(u), role: u.role });
  })
);
 
// Registo/heartbeat de armazéns (qualquer número de armazéns, sem lista fixa)
app.post(
  '/warehouses/heartbeat',
  C.serviceAuth,
  wrap(async (req, res) => {
    const { id, name, url } = req.body || {};
    if (!id || !url) throw httpError(400, 'id e url obrigatórios');
    await db.query(
      'insert into warehouses(id,name,url,last_seen) values($1,$2,$3,now()) on conflict (id) do update set name=$2, url=$3, last_seen=now()',
      [id, name || id, url]
    );
    res.json({ ok: true });
  })
);
app.get(
  '/warehouses',
  ANY,
  wrap(async (req, res) => {
    const { rows } = await db.query("select id, name, url, last_seen, case when last_seen > now() - interval '20 seconds' then 'UP' else 'DOWN' end as status from warehouses order by id");
    res.json(rows);
  })
);
 
// Visão global: consulta cada armazém; se algum não responder usa o último snapshot (marcado como stale).
async function fetchWarehouse(w) {
  try {
    const r = await fetch(`${w.url}/internal/stock`, { headers: { 'x-service-key': C.SERVICE_KEY }, signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    db.query('insert into snapshots(warehouse_id,data,taken_at) values($1,$2,now()) on conflict (warehouse_id) do update set data=$2, taken_at=now()', [w.id, JSON.stringify(data.items)]).catch(() => {});
    return { warehouse: w.id, state: 'live', asOf: new Date().toISOString(), items: data.items };
  } catch (_) {
    const s = (await db.query('select data, taken_at from snapshots where warehouse_id=$1', [w.id])).rows[0];
    return { warehouse: w.id, state: s ? 'stale' : 'unavailable', asOf: s ? s.taken_at : null, items: s ? s.data : [] };
  }
}
// Atualiza snapshots em segundo plano, para haver sempre um "último estado conhecido" quando um armazém cai.
setInterval(() => db.query('select id, url from warehouses').then((r) => Promise.all(r.rows.map(fetchWarehouse))).catch(() => {}), 10000);
 
app.get(
  '/stock',
  ANY,
  wrap(async (req, res) => {
    const whs = (await db.query('select id, url from warehouses order by id')).rows;
    const results = await Promise.all(whs.map(fetchWarehouse));
    const filter = req.query.sku;
    const totals = {};
    for (const r of results)
      for (const i of r.items)
        if (!filter || i.sku === filter) {
          totals[i.sku] = totals[i.sku] || { sku: i.sku, name: i.name, total: 0, available: 0 };
          totals[i.sku].total += i.total;
          totals[i.sku].available += i.available;
        }
    res.json({ warehouses: results.map((r) => ({ ...r, items: filter ? r.items.filter((i) => i.sku === filter) : r.items })), totals: Object.values(totals) });
  })
);
 
// Transferências: o pedido é aceite (202) e gravado de forma duradoura mesmo que o broker esteja em baixo.
app.post(
  '/transfers',
  OPERATOR,
  wrap(async (req, res) => {
    const b = req.body || {};
    const id = b.id || require('crypto').randomUUID();
    if (!b.from || !b.to || !b.sku || !Number.isInteger(b.qty) || b.qty <= 0 || b.from === b.to) throw httpError(400, 'from, to (diferentes), sku e qty (inteiro > 0) obrigatórios');
    const known = (await db.query('select id from warehouses where id = any($1)', [[b.from, b.to]])).rowCount;
    if (known < 2) throw httpError(404, 'armazém de origem ou destino não registado');
    const created = await db.tx(async (c) => {
      const ins = await c.query("insert into transfers(id,from_wh,to_wh,sku,qty,status) values($1,$2,$3,$4,$5,'REQUESTED') on conflict do nothing returning 1", [id, b.from, b.to, b.sku, b.qty]);
      if (!ins.rowCount) return false;
      await c.query('insert into outbox(topic,payload) values($1,$2)', [`wh.${b.from}`, JSON.stringify({ type: 'TRANSFER_OUT', transferId: id, sku: b.sku, qty: b.qty, to: b.to })]);
      return true;
    });
    if (created) await audit(db, req.user.sub, 'TRANSFER_REQUESTED', { id, ...b });
    res.status(202).json({ id, status: 'REQUESTED', duplicate: !created });
  })
);
app.get('/transfers', ANY, wrap(async (req, res) => res.json((await db.query('select * from transfers order by created_at desc limit 100')).rows)));
app.get(
  '/transfers/:id',
  ANY,
  wrap(async (req, res) => {
    const t = (await db.query('select * from transfers where id=$1', [req.params.id])).rows[0];
    if (!t) throw httpError(404, 'transferência inexistente');
    res.json(t);
  })
);
app.get('/audit', ADMIN, wrap(async (req, res) => res.json((await db.query('select * from audit_log order by id desc limit 100')).rows)));
 
// ---------- Administração (só papel admin) ----------
app.get('/admin/users', ADMIN, wrap(async (req, res) => res.json((await db.query('select username, role from users order by username')).rows)));
 
// Cria um utilizador ou, se já existir, muda-lhe a password e o papel.
app.post(
  '/admin/users',
  ADMIN,
  wrap(async (req, res) => {
    const { username, password, role } = req.body || {};
    if (typeof username !== 'string' || !/^[a-z0-9._-]{3,32}$/.test(username)) throw httpError(400, 'utilizador: 3 a 32 caracteres (a-z, 0-9, . _ -)');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw httpError(400, 'a password tem de ter pelo menos 8 caracteres');
    if (!ROLES.includes(role)) throw httpError(400, `papel inválido (${ROLES.join(', ')})`);
    if (username === req.user.sub && role !== 'admin') throw httpError(400, 'não podes retirar o papel de admin a ti próprio');
    await db.query('insert into users values($1,$2,$3) on conflict (username) do update set password_hash=$2, role=$3', [username, C.hashPassword(password), role]);
    await audit(db, req.user.sub, 'USER_SAVED', { username, role });
    res.json({ ok: true });
  })
);
app.delete(
  '/admin/users/:username',
  ADMIN,
  wrap(async (req, res) => {
    const name = req.params.username;
    if (name === req.user.sub) throw httpError(400, 'não podes apagar a tua própria conta');
    const r = await db.query('delete from users where username=$1', [name]);
    if (!r.rowCount) throw httpError(404, 'utilizador inexistente');
    await audit(db, req.user.sub, 'USER_DELETED', { username: name });
    res.json({ ok: true });
  })
);
// Desbloqueia uma conta bloqueada por tentativas falhadas.
app.post(
  '/admin/users/:username/unlock',
  ADMIN,
  wrap(async (req, res) => {
    await audit(db, req.params.username, 'UNLOCKED', { by: req.user.sub });
    res.json({ ok: true });
  })
);
// Resumo de segurança: tentativas falhadas nas últimas 24 h e contas bloqueadas agora.
app.get(
  '/admin/security',
  ADMIN,
  wrap(async (req, res) => {
    const failed = (
      await db.query(
        `select actor as username, count(*)::int fails, max(at) last_at, max(detail->>'ip') last_ip
           from audit_log where action='LOGIN_FAILED' and at > now() - interval '24 hours'
          group by actor order by fails desc limit 20`
      )
    ).rows;
    const locked = (
      await db.query(
        `select f.actor as username from audit_log f
          where f.action='LOGIN_FAILED' and f.at > now() - make_interval(mins => $2)
            and f.at > coalesce((select max(at) from audit_log o where o.actor=f.actor and o.action in ('LOGIN','UNLOCKED')), '-infinity')
          group by f.actor having count(*) >= $1`,
        [MAX_FAILS, LOCK_MIN]
      )
    ).rows.map((r) => r.username);
    res.json({ failed, locked, maxFails: MAX_FAILS, lockMinutes: LOCK_MIN });
  })
);
 
app.use((err, req, res, next) => res.status(err.status || 400).json({ error: err.message }));
 
(async () => {
  if (!process.env.JWT_SECRET || /change-me|dev-secret/.test(process.env.JWT_SECRET)) console.log('[segurança] AVISO: JWT_SECRET de desenvolvimento. Define um valor forte no ficheiro .env antes de usar em produção.');
  await db.migrate(SCHEMA);
  await seedUsers();
  C.startOutbox(db, mq);
  app.listen(3000, () => console.log(`[${INSTANCE}] serviço central a escutar em :3000`));
})();
 