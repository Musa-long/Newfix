require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const expressLayouts = require('express-ejs-layouts');
const path = require('path');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@goalfix.local').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme123';

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, httpOnly: true, sameSite: 'lax' }
}));

/* ---------- settings ---------- */
const DEFAULTS = {
  site_name: 'GoalFix',
  tagline: 'The outcome is already known.',
  price_weekly: '25',
  price_monthly: '70',
  wallet_address: 'PASTE_YOUR_WALLET_ADDRESS_HERE',
  wallet_currency: 'USDT',
  network: 'TRC20',
  odds_weekly: '5',
  odds_monthly: '15'
};
const seedIns = db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)');
Object.entries(DEFAULTS).forEach(([k, v]) => seedIns.run(k, v));

const getSettings = () => {
  const out = {};
  db.prepare('SELECT key,value FROM settings').all().forEach(r => { out[r.key] = r.value; });
  return out;
};
const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(k, String(v ?? ''));

app.locals.money = n => Number(n || 0).toFixed(2);
app.locals.fmtDate = ts => new Date(Number(ts)).toLocaleString('en-GB', {
  weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  timeZone: process.env.TZ || 'UTC'
}) + ' ' + (process.env.TZ || 'UTC');

/* ---------- request context ---------- */
app.use((req, res, next) => {
  res.locals.settings = getSettings();
  res.locals.currentPath = req.path;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.user = null;
  res.locals.isAdmin = !!req.session.admin;
  res.locals.unlocked = false;
  if (req.session.uid) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.uid);
    if (u) {
      if (u.sub_status === 'active' && u.sub_expires && u.sub_expires < Date.now()) {
        db.prepare("UPDATE users SET sub_status='expired' WHERE id=?").run(u.id);
        u.sub_status = 'expired';
      }
      res.locals.user = u;
      res.locals.unlocked = u.sub_status === 'active';
    }
  }
  next();
});

const flash = (req, type, msg) => { req.session.flash = { type, msg }; };
const auth = (req, res, next) => req.locals?.user || res.locals.user ? next() : res.redirect('/login');
const adminOnly = (req, res, next) => req.session.admin ? next() : res.redirect('/admin/login');

const oddsToday = () => {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = start.getTime() + 86400000;
  const r = db.prepare('SELECT COALESCE(SUM(odds),0) s FROM matches WHERE published=1 AND kickoff>=? AND kickoff<?')
    .get(start.getTime(), end);
  return Number(r.s).toFixed(2);
};

/* ---------- public ---------- */
app.get('/', (req, res) => {
  const upcoming = db.prepare('SELECT * FROM matches WHERE published=1 AND kickoff>? ORDER BY kickoff ASC LIMIT 6')
    .all(Date.now());
  const counts = db.prepare('SELECT COUNT(*) c FROM matches WHERE published=1').get();
  const won = db.prepare("SELECT COUNT(*) c FROM matches WHERE result='won'").get();
  res.render('index', { title: 'Fixed matches, verified outcomes', upcoming, totalPicks: counts.c, won: won.c, oddsToday: oddsToday() });
});

/* ---------- auth ---------- */
app.get('/register', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('register', { title: 'Create account' });
});

app.post('/register', async (req, res) => {
  const name = (req.body.name || '').trim();
  const email = (req.body.email || '').trim().toLowerCase();
  const password = req.body.password || '';
  if (!name || !email || password.length < 6) {
    flash(req, 'err', 'Name, valid email and a password of 6+ characters are required.');
    return res.redirect('/register');
  }
  if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) {
    flash(req, 'err', 'That email is already registered.');
    return res.redirect('/login');
  }
  const hash = await bcrypt.hash(password, 10);
  const info = db.prepare('INSERT INTO users (name,email,password,created_at) VALUES (?,?,?,?)')
    .run(name, email, hash, Date.now());
  req.session.uid = info.lastInsertRowid;
  flash(req, 'ok', 'Account created. Choose a plan to unlock today’s picks.');
  res.redirect('/subscribe');
});

app.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('login', { title: 'Log in' });
});

app.post('/login', async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u || !(await bcrypt.compare(req.body.password || '', u.password))) {
    flash(req, 'err', 'Wrong email or password.');
    return res.redirect('/login');
  }
  req.session.uid = u.id;
  res.redirect('/dashboard');
});

app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/')));

/* ---------- dashboard ---------- */
app.get('/dashboard', auth, (req, res) => {
  const matches = db.prepare('SELECT * FROM matches WHERE published=1 AND kickoff>? ORDER BY kickoff ASC LIMIT 60')
    .all(Date.now() - 3 * 3600000);
  const pending = res.locals.user
    ? db.prepare("SELECT * FROM payments WHERE user_id=? AND status='pending' ORDER BY id DESC LIMIT 1").get(res.locals.user.id)
    : null;
  res.render('dashboard', { title: 'Dashboard', matches, oddsToday: oddsToday(), pending });
});

/* ---------- subscription ---------- */
app.get('/subscribe', auth, (req, res) => {
  const mine = db.prepare('SELECT * FROM payments WHERE user_id=? ORDER BY id DESC LIMIT 10').all(res.locals.user.id);
  res.render('subscribe', { title: 'Unlock picks', mine });
});

app.post('/subscribe', auth, (req, res) => {
  const plan = req.body.plan === 'monthly' ? 'monthly' : 'weekly';
  const s = getSettings();
  const amount = Number(plan === 'monthly' ? s.price_monthly : s.price_weekly);
  const ref = 'GF-' + res.locals.user.id + '-' + Date.now().toString(36).slice(-5).toUpperCase();
  db.prepare('INSERT INTO payments (user_id,plan,amount,currency,tx_ref,note,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(res.locals.user.id, plan, amount, s.wallet_currency, ref, (req.body.txid || '').trim(), Date.now());
  db.prepare("UPDATE users SET sub_status='pending', sub_plan=? WHERE id=? AND sub_status!='active'")
    .run(plan, res.locals.user.id);
  flash(req, 'ok', 'Payment submitted. Access opens the moment it confirms — usually minutes.');
  res.redirect('/subscribe');
});

/* ---------- admin ---------- */
app.get('/admin/login', (req, res) => {
  if (req.session.admin) return res.redirect('/admin');
  res.render('admin/login', { title: 'Admin', layout: false });
});

app.post('/admin/login', (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  if (email === ADMIN_EMAIL && req.body.password === ADMIN_PASSWORD) {
    req.session.admin = true;
    return res.redirect('/admin');
  }
  flash(req, 'err', 'Invalid admin credentials.');
  res.redirect('/admin/login');
});

app.post('/admin/logout', (req, res) => { req.session.admin = false; res.redirect('/admin/login'); });

app.get('/admin', adminOnly, (req, res) => {
  const stats = {
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    active: db.prepare("SELECT COUNT(*) c FROM users WHERE sub_status='active'").get().c,
    pending: db.prepare("SELECT COUNT(*) c FROM payments WHERE status='pending'").get().c,
    matches: db.prepare('SELECT COUNT(*) c FROM matches').get().c,
    revenue: db.prepare("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE status='approved'").get().s
  };
  const queue = db.prepare(`SELECT p.*, u.name, u.email FROM payments p JOIN users u ON u.id=p.user_id
    WHERE p.status='pending' ORDER BY p.id DESC LIMIT 20`).all();
  res.render('admin/dashboard', { title: 'Admin', stats, queue });
});

app.get('/admin/matches', adminOnly, (req, res) => {
  const matches = db.prepare('SELECT * FROM matches ORDER BY kickoff DESC LIMIT 200').all();
  res.render('admin/matches', { title: 'Matches', matches });
});

const matchForm = (m) => ({
  m: m || { league: '', home: '', away: '', kickoff: Date.now() + 86400000, odds: 1.8, tip: '', confidence: 90, analysis: '', result: 'pending', published: 1 }
});

app.get('/admin/matches/new', adminOnly, (req, res) =>
  res.render('admin/match-form', { title: 'New match', ...matchForm(null) }));

app.get('/admin/matches/:id/edit', adminOnly, (req, res) => {
  const m = db.prepare('SELECT * FROM matches WHERE id=?').get(req.params.id);
  if (!m) return res.redirect('/admin/matches');
  res.render('admin/match-form', { title: 'Edit match', ...matchForm(m) });
});

const saveMatch = (req, id) => {
  const b = req.body;
  const kickoff = b.kickoff ? new Date(b.kickoff).getTime() : Date.now() + 86400000;
  const vals = [
    (b.league || '').trim(), (b.home || '').trim(), (b.away || '').trim(), kickoff,
    Number(b.odds) || 1.5, (b.tip || '').trim(), Math.min(100, Math.max(1, Number(b.confidence) || 90)),
    (b.analysis || '').trim(), ['pending', 'won', 'lost'].includes(b.result) ? b.result : 'pending',
    b.published ? 1 : 0
  ];
  if (id) {
    db.prepare(`UPDATE matches SET league=?,home=?,away=?,kickoff=?,odds=?,tip=?,confidence=?,analysis=?,result=?,published=? WHERE id=?`)
      .run(...vals, id);
  } else {
    db.prepare(`INSERT INTO matches (league,home,away,kickoff,odds,tip,confidence,analysis,result,published,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...vals, Date.now());
  }
};

app.post('/admin/matches/new', adminOnly, (req, res) => { saveMatch(req, null); flash(req, 'ok', 'Match created.'); res.redirect('/admin/matches'); });
app.post('/admin/matches/:id/edit', adminOnly, (req, res) => { saveMatch(req, req.params.id); flash(req, 'ok', 'Match updated.'); res.redirect('/admin/matches'); });
app.post('/admin/matches/:id/delete', adminOnly, (req, res) => {
  db.prepare('DELETE FROM matches WHERE id=?').run(req.params.id);
  flash(req, 'ok', 'Match deleted.');
  res.redirect('/admin/matches');
});

app.get('/admin/payments', adminOnly, (req, res) => {
  const rows = db.prepare(`SELECT p.*, u.name, u.email FROM payments p JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 200`).all();
  res.render('admin/payments', { title: 'Payments', rows });
});

app.post('/admin/payments/:id/:action', adminOnly, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id);
  if (!p) return res.redirect('/admin/payments');
  if (req.params.action === 'approve') {
    const days = p.plan === 'monthly' ? 30 : 7;
    const base = Math.max(Date.now(), db.prepare('SELECT sub_expires e FROM users WHERE id=?').get(p.user_id)?.e || 0);
    db.prepare("UPDATE users SET sub_status='active', sub_plan=?, sub_expires=? WHERE id=?")
      .run(p.plan, base + days * 86400000, p.user_id);
    db.prepare("UPDATE payments SET status='approved' WHERE id=?").run(p.id);
    flash(req, 'ok', `Approved — ${days} days added.`);
  } else {
    db.prepare("UPDATE payments SET status='rejected' WHERE id=?").run(p.id);
    const u = db.prepare('SELECT sub_status FROM users WHERE id=?').get(p.user_id);
    if (u && u.sub_status === 'pending') db.prepare("UPDATE users SET sub_status='none' WHERE id=?").run(p.user_id);
    flash(req, 'ok', 'Payment rejected.');
  }
  res.redirect('/admin/payments');
});

app.get('/admin/users', adminOnly, (req, res) => {
  const rows = db.prepare('SELECT * FROM users ORDER BY id DESC LIMIT 300').all();
  res.render('admin/users', { title: 'Users', rows });
});

app.post('/admin/users/:id/:action', adminOnly, (req, res) => {
  const id = req.params.id;
  if (req.params.action === 'grant') {
    db.prepare("UPDATE users SET sub_status='active', sub_plan='monthly', sub_expires=? WHERE id=?")
      .run(Date.now() + 30 * 86400000, id);
  } else if (req.params.action === 'revoke') {
    db.prepare("UPDATE users SET sub_status='none', sub_expires=NULL WHERE id=?").run(id);
  }
  res.redirect('/admin/users');
});

app.get('/admin/settings', adminOnly, (req, res) =>
  res.render('admin/settings', { title: 'Settings' }));

app.post('/admin/settings', adminOnly, (req, res) => {
  ['site_name', 'tagline', 'price_weekly', 'price_monthly', 'wallet_address', 'wallet_currency', 'network', 'odds_weekly', 'odds_monthly']
    .forEach(k => { if (k in req.body) setSetting(k, req.body[k]); });
  flash(req, 'ok', 'Settings saved.');
  res.redirect('/admin/settings');
});

app.use((req, res) => res.status(404).render('404', { title: 'Not found' }));

app.listen(PORT, () => console.log('Listening on ' + PORT));
