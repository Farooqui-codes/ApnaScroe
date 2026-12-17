const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const config = require('../config/env');
const User = require('../models/User');
const Match = require('../models/Match');
const Innings = require('../models/Innings');
const Delivery = require('../models/Delivery');
const Tournament = require('../models/Tournament');
const TournamentFixture = require('../models/TournamentFixture');
const Team = require('../models/Team');
const Player = require('../models/Player');
const Payment = require('../models/Payment');
const GuestSession = require('../models/GuestSession');
const AuditLog = require('../models/AuditLog');
const { logAudit } = require('../utils/logger');

const OWNER_COOKIE_NAME = 'apnascore_owner_sess';
const OWNER_COOKIE_TTL_SEC = 8 * 60 * 60; // 8 hours
const OWNER_ISSUER = 'apnascore-owner-guard';
const OWNER_SCOPE = 'apnascore_owner_admin';

// Precomputed scrypt hex digests (no plaintext credentials stored in source)
const USER_SALT = 'apnascore-owner-u-v1';
const PASS_SALT = 'apnascore-owner-p-v1';
const OWNER_USER_SCRYPT = '9c994221a18e82a3671c8df9a5413daafa7cd6a2837b80c9338b3557453fe265';
const OWNER_PASS_SCRYPT = 'ded85782534ab807c1d1ef88895ff50fca4555958cc508cde7a3ae5a017ed51020049f34299e1a7c5325d40cd27e9c4937592ce2dcf2450c0911af49fda85b25';

// Brute-force protection store per IP
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedLoginStore = new Map();

function getAdminJwtSecret() {
  const baseSecret = config.jwtSecret || 'apnascore-local-dev-secret-change-in-production';
  return crypto.createHmac('sha256', baseSecret).update('apnascore:owner-admin:jwt:v1').digest('hex');
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkLockout(ip) {
  const entry = failedLoginStore.get(ip);
  if (!entry) return { locked: false };
  if (entry.lockUntil && entry.lockUntil > Date.now()) {
    return {
      locked: true,
      retryAfterSec: Math.max(1, Math.ceil((entry.lockUntil - Date.now()) / 1000))
    };
  }
  if (entry.lockUntil && entry.lockUntil <= Date.now()) {
    failedLoginStore.delete(ip);
  }
  return { locked: false };
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const prev = failedLoginStore.get(ip) || { count: 0, firstAt: now, lockUntil: 0 };
  if (now - prev.firstAt > LOCKOUT_MS) {
    failedLoginStore.set(ip, { count: 1, firstAt: now, lockUntil: 0 });
    return;
  }
  const count = prev.count + 1;
  const lockUntil = count >= MAX_FAILED_ATTEMPTS ? now + LOCKOUT_MS : 0;
  failedLoginStore.set(ip, { count, firstAt: prev.firstAt, lockUntil });
}

function clearFailedAttempts(ip) {
  failedLoginStore.delete(ip);
}

function safeEqualTextSha(input, expectedText) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(String(expectedText || '')).digest();
  return crypto.timingSafeEqual(a, b);
}

function verifyOwnerCredentials(username, password) {
  const cleanUser = String(username || '').trim();
  const rawPass = String(password || '');
  if (!cleanUser || !rawPass) return false;

  const envUser = process.env.ADMIN_USERNAME;
  const envPass = process.env.ADMIN_PASSWORD;

  const userOk = envUser
    ? safeEqualTextSha(cleanUser, envUser)
    : crypto.timingSafeEqual(
        crypto.scryptSync(cleanUser, USER_SALT, 32),
        Buffer.from(OWNER_USER_SCRYPT, 'hex')
      );

  const passOk = envPass
    ? safeEqualTextSha(rawPass, envPass)
    : crypto.timingSafeEqual(
        crypto.scryptSync(rawPass, PASS_SALT, 64),
        Buffer.from(OWNER_PASS_SCRYPT, 'hex')
      );

  return Boolean(userOk && passOk);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch (_) {
        out[key] = val;
      }
    }
  }
  return out;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return xfProto.split(',')[0].trim() === 'https';
}

function buildOwnerCookieHeader(req, token, maxAgeSec) {
  const parts = [
    `${OWNER_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/api/admin',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function setNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

function requireOwnerAdmin(req, res, next) {
  setNoStoreHeaders(res);
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[OWNER_COOKIE_NAME];
  if (!token) {
    return res.status(401).json({ success: false, message: 'Owner authentication required.' });
  }
  try {
    const payload = jwt.verify(token, getAdminJwtSecret(), {
      issuer: OWNER_ISSUER
    });
    if (!payload || payload.scope !== OWNER_SCOPE) {
      return res.status(401).json({ success: false, message: 'Invalid owner session.' });
    }
    req.ownerAdmin = {
      sub: payload.sub,
      scope: payload.scope,
      iat: payload.iat,
      exp: payload.exp
    };
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, message: 'Owner session expired or invalid.' });
  }
}

async function safeAudit(req, action, entityType, entityId, details) {
  if (mongoose.connection.readyState !== 1) return;
  await logAudit({
    req: { ip: getClientIp(req), user: { _id: null, role: 'owner_admin' } },
    action,
    entityType,
    entityId: entityId || '',
    details: details || {}
  });
}

async function loginOwnerAdmin(req, res) {
  setNoStoreHeaders(res);
  const ip = getClientIp(req);
  const lock = checkLockout(ip);
  if (lock.locked) {
    res.setHeader('Retry-After', String(lock.retryAfterSec));
    return res.status(429).json({
      success: false,
      message: `Too many failed attempts. Try again in ${Math.ceil(lock.retryAfterSec / 60)} minute(s).`
    });
  }

  const { username, password } = req.body || {};
  const valid = verifyOwnerCredentials(username, password);
  if (!valid) {
    recordFailedAttempt(ip);
    await safeAudit(req, 'OWNER_ADMIN_LOGIN_FAILED', 'OwnerAdmin', 'auth', {
      attemptedUser: String(username || '').slice(0, 40)
    });
    return res.status(401).json({ success: false, message: 'Invalid username or password.' });
  }

  clearFailedAttempts(ip);
  const token = jwt.sign(
    {
      sub: 'owner',
      scope: OWNER_SCOPE,
      jti: crypto.randomUUID()
    },
    getAdminJwtSecret(),
    {
      expiresIn: OWNER_COOKIE_TTL_SEC,
      issuer: OWNER_ISSUER
    }
  );

  res.setHeader('Set-Cookie', buildOwnerCookieHeader(req, token, OWNER_COOKIE_TTL_SEC));
  await safeAudit(req, 'OWNER_ADMIN_LOGIN_SUCCESS', 'OwnerAdmin', 'auth', {});

  return res.json({
    success: true,
    admin: {
      role: 'owner_admin',
      expiresInSec: OWNER_COOKIE_TTL_SEC
    }
  });
}

async function logoutOwnerAdmin(req, res) {
  setNoStoreHeaders(res);
  res.setHeader('Set-Cookie', buildOwnerCookieHeader(req, '', 0));
  await safeAudit(req, 'OWNER_ADMIN_LOGOUT', 'OwnerAdmin', 'auth', {});
  return res.json({ success: true, message: 'Signed out cleanly.' });
}

function getOwnerSession(req, res) {
  return res.json({
    success: true,
    admin: {
      role: 'owner_admin',
      issuedAt: req.ownerAdmin.iat ? new Date(req.ownerAdmin.iat * 1000).toISOString() : null,
      expiresAt: req.ownerAdmin.exp ? new Date(req.ownerAdmin.exp * 1000).toISOString() : null
    }
  });
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function attachLatestInnings(matches) {
  if (!matches.length) return [];
  const matchIds = matches.map((m) => m._id);
  const inningsList = await Innings.find({ matchId: { $in: matchIds } })
    .sort({ inningsNumber: -1 })
    .lean();

  const latestByMatch = new Map();
  for (const inn of inningsList) {
    const key = String(inn.matchId);
    if (!latestByMatch.has(key)) {
      latestByMatch.set(key, inn);
    }
  }

  return matches.map((m) => {
    const inn = latestByMatch.get(String(m._id));
    return {
      ...m,
      liveInnings: inn
        ? {
            inningsNumber: inn.inningsNumber,
            battingTeamName: inn.battingTeamName,
            bowlingTeamName: inn.bowlingTeamName,
            totalRuns: inn.totalRuns || 0,
            wickets: inn.wickets || 0,
            oversString: inn.oversString || '0.0',
            target: inn.target
          }
        : null
    };
  });
}

async function getOverview(req, res, next) {
  try {
    const [
      totalUsers,
      activeUsers,
      blockedUsers,
      activeGuests,
      migratedGuests,
      totalMatches,
      liveMatches,
      completedMatches,
      publicMatches,
      totalTournaments,
      proTournaments,
      totalTeams,
      totalPlayers,
      totalDeliveries,
      paidStats,
      failedPayments,
      auditCount,
      liveNowRaw,
      recentAuditLogs
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ isActive: true }),
      User.countDocuments({ isActive: false }),
      GuestSession.countDocuments({ status: 'active' }),
      GuestSession.countDocuments({ status: 'migrated' }),
      Match.countDocuments(),
      Match.countDocuments({ status: { $in: ['live', 'paused', 'innings_break'] } }),
      Match.countDocuments({ status: { $in: ['completed', 'tied'] } }),
      Match.countDocuments({ isPublic: true }),
      Tournament.countDocuments(),
      Tournament.countDocuments({ plan: 'pro' }),
      Team.countDocuments(),
      Player.countDocuments(),
      Delivery.countDocuments(),
      Payment.aggregate([
        { $match: { status: 'paid' } },
        { $group: { _id: null, revenueInr: { $sum: '$amountInr' }, count: { $sum: 1 } } }
      ]),
      Payment.countDocuments({ status: 'failed' }),
      AuditLog.countDocuments(),
      Match.find({ status: { $in: ['live', 'paused', 'innings_break'] } })
        .sort({ updatedAt: -1 })
        .limit(12)
        .lean(),
      AuditLog.find().sort({ createdAt: -1 }).limit(12).lean()
    ]);

    const liveNow = await attachLatestInnings(liveNowRaw);
    const paidSummary = paidStats[0] || { revenueInr: 0, count: 0 };
    const mem = process.memoryUsage();

    res.json({
      success: true,
      kpis: {
        totalUsers,
        activeUsers,
        blockedUsers,
        activeGuests,
        migratedGuests,
        totalMatches,
        liveMatches,
        completedMatches,
        publicMatches,
        totalTournaments,
        proTournaments,
        totalTeams,
        totalPlayers,
        totalDeliveries,
        paidPayments: paidSummary.count || 0,
        failedPayments,
        totalRevenueInr: paidSummary.revenueInr || 0,
        auditCount
      },
      server: {
        status: 'online',
        dbState: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
        uptimeSeconds: Math.floor(process.uptime()),
        memoryRssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        nodeVersion: process.version,
        env: config.nodeEnv,
        timestamp: new Date().toISOString()
      },
      liveNow,
      recentAuditLogs
    });
  } catch (err) {
    next(err);
  }
}

async function listUsers(req, res, next) {
  try {
    const search = String(req.query.search || '').trim();
    const statusFilter = String(req.query.status || 'all').trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

    const filter = {};
    if (statusFilter === 'active') filter.isActive = true;
    else if (statusFilter === 'blocked') filter.isActive = false;

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: rx }, { email: rx }, { phone: rx }, { village: rx }, { username: rx }];
    }

    const users = await User.find(filter)
      .select('-passwordHash')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    res.json({ success: true, users });
  } catch (err) {
    next(err);
  }
}

async function updateUserStatus(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid user ID' });
    }
    const update = {};
    if (typeof req.body.isActive === 'boolean') {
      update.isActive = req.body.isActive;
    }
    const allowedRoles = ['super_admin', 'organizer', 'team_manager', 'scorer', 'viewer'];
    if (req.body.role && allowedRoles.includes(req.body.role)) {
      update.role = req.body.role;
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ success: false, message: 'No valid update fields provided' });
    }

    const user = await User.findByIdAndUpdate(id, update, { new: true }).select('-passwordHash').lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    await safeAudit(req, 'OWNER_UPDATE_USER', 'User', id, update);
    res.json({ success: true, user });
  } catch (err) {
    next(err);
  }
}

async function deleteUser(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid user ID' });
    }
    const deleted = await User.findByIdAndDelete(id).select('name email phone').lean();
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    await safeAudit(req, 'OWNER_DELETE_USER', 'User', id, { name: deleted.name, email: deleted.email });
    res.json({ success: true, message: 'User removed' });
  } catch (err) {
    next(err);
  }
}

async function listMatches(req, res, next) {
  try {
    const search = String(req.query.search || '').trim();
    const statusFilter = String(req.query.status || 'all').trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

    const filter = {};
    if (statusFilter === 'live') {
      filter.status = { $in: ['live', 'paused', 'innings_break'] };
    } else if (statusFilter !== 'all') {
      filter.status = statusFilter;
    }

    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [
        { title: rx },
        { matchCode: rx },
        { venue: rx },
        { 'teamA.name': rx },
        { 'teamB.name': rx }
      ];
    }

    const rawMatches = await Match.find(filter).sort({ updatedAt: -1 }).limit(limit).lean();
    const matches = await attachLatestInnings(rawMatches);
    res.json({ success: true, matches });
  } catch (err) {
    next(err);
  }
}

async function updateMatch(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid match ID' });
    }
    const update = {};
    const allowedStatus = ['upcoming', 'live', 'paused', 'innings_break', 'completed', 'tied', 'abandoned'];
    if (req.body.status && allowedStatus.includes(req.body.status)) {
      update.status = req.body.status;
    }
    if (typeof req.body.isPublic === 'boolean') {
      update.isPublic = req.body.isPublic;
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ success: false, message: 'No valid match update provided' });
    }

    const match = await Match.findByIdAndUpdate(id, update, { new: true }).lean();
    if (!match) {
      return res.status(404).json({ success: false, message: 'Match not found' });
    }

    await safeAudit(req, 'OWNER_UPDATE_MATCH', 'Match', id, { matchCode: match.matchCode, ...update });
    res.json({ success: true, match });
  } catch (err) {
    next(err);
  }
}

async function deleteMatch(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid match ID' });
    }
    const match = await Match.findByIdAndDelete(id).lean();
    if (!match) {
      return res.status(404).json({ success: false, message: 'Match not found' });
    }
    await Promise.all([
      Innings.deleteMany({ matchId: id }),
      Delivery.deleteMany({ matchId: id })
    ]);
    await safeAudit(req, 'OWNER_DELETE_MATCH', 'Match', id, {
      title: match.title,
      matchCode: match.matchCode
    });
    res.json({ success: true, message: 'Match and related innings deleted' });
  } catch (err) {
    next(err);
  }
}

async function listTournaments(req, res, next) {
  try {
    const search = String(req.query.search || '').trim();
    const planFilter = String(req.query.plan || 'all').trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

    const filter = {};
    if (planFilter === 'pro' || planFilter === 'free') {
      filter.plan = planFilter;
    }
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: rx }, { village: rx }, { organizerName: rx }, { shareCode: rx }];
    }

    const tournaments = await Tournament.find(filter)
      .populate('organizerId', 'name email phone village')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    res.json({ success: true, tournaments });
  } catch (err) {
    next(err);
  }
}

async function setTournamentPro(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid tournament ID' });
    }
    const targetPlan = req.body.plan === 'free' ? 'free' : 'pro';
    const note = String(req.body.note || '').trim().slice(0, 200);

    const update =
      targetPlan === 'pro'
        ? { plan: 'pro', proUnlockedAt: new Date() }
        : { plan: 'free', proUnlockedAt: null };

    const tournament = await Tournament.findByIdAndUpdate(id, update, { new: true })
      .populate('organizerId', 'name email phone')
      .lean();
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }

    if (targetPlan === 'pro' && tournament.organizerId) {
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
      await Payment.create({
        userId: tournament.organizerId._id || tournament.organizerId,
        tournamentId: tournament._id,
        planId: 'per_tournament',
        gateway: 'manual_admin',
        amountPaise: 0,
        amountInr: 0,
        status: 'paid',
        receiptNumber: `OWN-${stamp}-${rand}`,
        note: note || 'Granted by Owner Admin'
      });
    }

    await safeAudit(req, 'OWNER_SET_TOURNAMENT_PLAN', 'Tournament', id, {
      name: tournament.name,
      plan: targetPlan,
      note
    });
    res.json({ success: true, tournament });
  } catch (err) {
    next(err);
  }
}

async function deleteTournament(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid tournament ID' });
    }
    const tournament = await Tournament.findByIdAndDelete(id).lean();
    if (!tournament) {
      return res.status(404).json({ success: false, message: 'Tournament not found' });
    }
    await TournamentFixture.deleteMany({ tournamentId: id });
    await safeAudit(req, 'OWNER_DELETE_TOURNAMENT', 'Tournament', id, { name: tournament.name });
    res.json({ success: true, message: 'Tournament deleted' });
  } catch (err) {
    next(err);
  }
}

async function listPayments(req, res, next) {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 60));
    const payments = await Payment.find()
      .populate('userId', 'name email phone')
      .populate('tournamentId', 'name village plan')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({ success: true, payments });
  } catch (err) {
    next(err);
  }
}

async function listGuests(req, res, next) {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const [guests, activeCount, migratedCount, expiredCount] = await Promise.all([
      GuestSession.find()
        .populate('linkedUserId', 'name email phone')
        .sort({ lastActiveAt: -1 })
        .limit(limit)
        .lean(),
      GuestSession.countDocuments({ status: 'active' }),
      GuestSession.countDocuments({ status: 'migrated' }),
      GuestSession.countDocuments({ status: 'expired' })
    ]);
    res.json({
      success: true,
      summary: { activeCount, migratedCount, expiredCount },
      guests
    });
  } catch (err) {
    next(err);
  }
}

async function listAuditLogs(req, res, next) {
  try {
    const limit = Math.min(150, Math.max(1, Number(req.query.limit) || 100));
    const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(limit).lean();
    res.json({ success: true, logs });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  loginOwnerAdmin,
  logoutOwnerAdmin,
  requireOwnerAdmin,
  getOwnerSession,
  getOverview,
  listUsers,
  updateUserStatus,
  deleteUser,
  listMatches,
  updateMatch,
  deleteMatch,
  listTournaments,
  setTournamentPro,
  deleteTournament,
  listPayments,
  listGuests,
  listAuditLogs,
  _resetRateStateForTests: () => failedLoginStore.clear()
};
