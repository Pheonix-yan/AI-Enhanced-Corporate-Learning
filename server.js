const express = require('express');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');   // ✅ 新增：用于真正发送邮件

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'change-this-to-a-random-secret-string';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DEEPSEEK_API_URL = 'https://api.deepseek.com/v1/chat/completions';

// 邮件服务配置（从环境变量读取）
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '465');
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;

// PostgreSQL 连接池（从环境变量 DATABASE_URL 读取）
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }  // Supabase 需要 SSL
});

// 初始化数据库表（自动创建）
async function initDatabase() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        plan_type TEXT NOT NULL DEFAULT 'free',
        daily_quota_used INTEGER NOT NULL DEFAULT 0,
        quota_reset_date TEXT NOT NULL DEFAULT '',
        monthly_quota_used INTEGER NOT NULL DEFAULT 0,
        paid_credits INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS verify_codes (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        code TEXT NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS history (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        input_summary TEXT NOT NULL DEFAULT '',
        report_text TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('✅ 数据库表结构已就绪');
  } catch (err) {
    console.error('❌ 数据库初始化失败:', err);
  } finally {
    client.release();
  }
}
initDatabase();

// 辅助函数：获取今日日期字符串（YYYY-MM-DD）
function getToday() {
  return new Date().toISOString().split('T')[0];
}

// 重置配额（如果需要）
async function resetQuotaIfNeeded(user) {
  const today = getToday();
  if (user.quota_reset_date !== today) {
    await pool.query('UPDATE users SET daily_quota_used = 0, quota_reset_date = $1 WHERE id = $2', [today, user.id]);
    user.daily_quota_used = 0;
    user.quota_reset_date = today;
  }
}

function getQuotaLimit(planType) {
  if (planType === 'monthly') return 9999;
  return 5;
}

async function checkQuota(user) {
  await resetQuotaIfNeeded(user);
  if (user.plan_type === 'monthly') return { allowed: true, remaining: 9999, limit: 9999 };
  if (user.paid_credits > 0) return { allowed: true, remaining: user.paid_credits, limit: user.paid_credits };
  const limit = getQuotaLimit(user.plan_type);
  const remaining = Math.max(0, limit - user.daily_quota_used);
  return { allowed: remaining > 0, remaining, limit };
}

async function consumeQuota(user) {
  if (user.plan_type === 'monthly') {
    await pool.query('UPDATE users SET monthly_quota_used = monthly_quota_used + 1 WHERE id = $1', [user.id]);
    return;
  }
  if (user.paid_credits > 0) {
    await pool.query('UPDATE users SET paid_credits = paid_credits - 1 WHERE id = $1', [user.id]);
    return;
  }
  await resetQuotaIfNeeded(user);
  await pool.query('UPDATE users SET daily_quota_used = daily_quota_used + 1 WHERE id = $1', [user.id]);
}

// 认证中间件
async function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: '未登录，请先登录' });
  }
  try {
    const decoded = jwt.verify(header.slice(7), JWT_SECRET);
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: '用户不存在' });
    req.user = user;
    next();
  } catch (e) {
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

// ✅ 真正的邮件发送函数（支持 SMTP 配置）
async function sendEmail(to, subject, text) {
  // 如果 SMTP 未配置，则降级为打印（保持兼容）
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.log(`📧 邮件未发送（SMTP未配置）: ${subject} -> ${to} : ${text}`);
    return true;  // 模拟成功，让流程继续
  }

  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,   // 465 端口用 SSL，587 用 TLS
      auth: { user: SMTP_USER, pass: SMTP_PASS }
    });
    await transporter.sendMail({
      from: SMTP_FROM || SMTP_USER,
      to: to,
      subject: subject,
      text: text
    });
    console.log(`📧 邮件已发送: ${subject} -> ${to}`);
    return true;
  } catch (err) {
    console.error('❌ 邮件发送失败:', err.message);
    return false;
  }
}

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname)));

// ========== 所有 API 路由 ==========

app.post('/api/send-code', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) return res.status(400).json({ error: '请输入有效的邮箱地址' });

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rows.length > 0) return res.status(400).json({ error: '该邮箱已注册，请直接登录' });

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  await pool.query('INSERT INTO verify_codes (email, code, expires_at) VALUES ($1, $2, $3)', [email, code, expiresAt]);

  const sent = await sendEmail(email, 'AI分析引擎 - 邮箱验证码', `您的验证码是：${code}\n\n10分钟内有效。`);
  if (!sent) return res.status(500).json({ error: '验证码发送失败' });
  res.json({ message: '验证码已发送' });
});

app.post('/api/register', async (req, res) => {
  const { email, password, code } = req.body;
  if (!email || !password || !code) return res.status(400).json({ error: '请填写所有必填项' });
  if (!email.includes('@')) return res.status(400).json({ error: '请输入有效的邮箱地址' });
  if (password.length < 6) return res.status(400).json({ error: '密码至少6个字符' });
  if (code.length !== 6) return res.status(400).json({ error: '请输入6位验证码' });

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rows.length > 0) return res.status(400).json({ error: '该邮箱已注册' });

  const now = new Date();
  const validCode = await pool.query(
    'SELECT * FROM verify_codes WHERE email = $1 AND code = $2 AND used = 0 AND expires_at > $3 ORDER BY id DESC LIMIT 1',
    [email, code, now]
  );
  if (validCode.rows.length === 0) return res.status(400).json({ error: '验证码无效或已过期' });

  await pool.query('UPDATE verify_codes SET used = 1 WHERE id = $1', [validCode.rows[0].id]);

  const hash = bcrypt.hashSync(password, 10);
  const today = getToday();
  const username = email.split('@')[0];
  const result = await pool.query(
    'INSERT INTO users (email, username, password_hash, quota_reset_date) VALUES ($1, $2, $3, $4) RETURNING id',
    [email, username, hash, today]
  );
  const userId = result.rows[0].id;
  const token = jwt.sign({ userId }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, user: { id: userId, email, username, plan_type: 'free', daily_quota_used: 0, remaining: 5, limit: 5 } });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: '请填写邮箱和密码' });
  const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  const user = result.rows[0];
  if (!user) return res.status(400).json({ error: '邮箱或密码错误' });
  if (!bcrypt.compareSync(password, user.password_hash)) return res.status(400).json({ error: '邮箱或密码错误' });
  const quota = await checkQuota(user);
  const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, user: { id: user.id, email: user.email, username: user.username, plan_type: user.plan_type, daily_quota_used: user.daily_quota_used, remaining: quota.remaining, limit: quota.limit, paid_credits: user.paid_credits } });
});

app.get('/api/user', authMiddleware, async (req, res) => {
  const quota = await checkQuota(req.user);
  res.json({ id: req.user.id, email: req.user.email, username: req.user.username, plan_type: req.user.plan_type, daily_quota_used: req.user.daily_quota_used, remaining: quota.remaining, limit: quota.limit, paid_credits: req.user.paid_credits });
});

app.get('/api/history', authMiddleware, async (req, res) => {
  const result = await pool.query('SELECT id, category, input_summary, created_at FROM history WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [req.user.id]);
  res.json(result.rows);
});

app.get('/api/history/:id', authMiddleware, async (req, res) => {
  const result = await pool.query('SELECT * FROM history WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (result.rows.length === 0) return res.status(404).json({ error: '记录不存在' });
  res.json(result.rows[0]);
});

app.post('/api/generate', authMiddleware, async (req, res) => {
  const quota = await checkQuota(req.user);
  if (!quota.allowed) return res.status(429).json({ error: '今日免费额度已用完，请充值或明天再来' });
  const { systemPrompt, userPrompt, category, inputSummary } = req.body;
  if (!systemPrompt || !userPrompt) return res.status(400).json({ error: '缺少必要参数' });

  await consumeQuota(req.user);

  try {
    const response = await fetch(DEEPSEEK_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + DEEPSEEK_API_KEY },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }], temperature: 0.7, max_tokens: 4000, stream: false })
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      return res.status(response.status).json({ error: errData.error?.message || 'AI 服务请求失败' });
    }
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    await pool.query('INSERT INTO history (user_id, category, input_summary, report_text) VALUES ($1, $2, $3, $4)', [req.user.id, category || 'individual', inputSummary || '', content]);
    res.json({ content });
  } catch (e) {
    res.status(500).json({ error: '服务器错误: ' + e.message });
  }
});

app.post('/api/followup', authMiddleware, async (req, res) => {
  const { messages } = req.body;
  if (!messages || !Array.isArray(messages) || messages.length === 0) return res.status(400).json({ error: '缺少对话历史' });

  try {
    const response = await fetch(DEEPSEEK_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + DEEPSEEK_API_KEY },
      body: JSON.stringify({ model: 'deepseek-chat', messages, temperature: 0.7, max_tokens: 3000, stream: false })
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      return res.status(response.status).json({ error: errData.error?.message || 'AI 服务请求失败' });
    }
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    res.json({ content });
  } catch (e) {
    res.status(500).json({ error: '服务器错误: ' + e.message });
  }
});

app.post('/api/upgrade', authMiddleware, async (req, res) => {
  const { plan } = req.body;
  if (plan === 'credits10') {
    await pool.query('UPDATE users SET paid_credits = paid_credits + 10 WHERE id = $1', [req.user.id]);
    const newCredits = req.user.paid_credits + 10;
    res.json({ message: '充值成功：+10次', paid_credits: newCredits });
  } else if (plan === 'monthly') {
    await pool.query('UPDATE users SET plan_type = $1 WHERE id = $2', ['monthly', req.user.id]);
    res.json({ message: '月度会员开通成功', plan_type: 'monthly' });
  } else {
    res.status(400).json({ error: '无效的套餐' });
  }
});

// 启动服务器
app.listen(PORT, () => {
  console.log(`🚀 服务器运行在 http://localhost:${PORT}`);
  console.log(`📝 必须设置环境变量: DEEPSEEK_API_KEY=sk-xxxxxx, DATABASE_URL=postgresql://...`);
  console.log(`📧 如需真正发送邮件，请添加 SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM 环境变量`);
});