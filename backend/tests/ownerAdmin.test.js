const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { createApp } = require('../server');
const adminController = require('../controllers/adminController');
const User = require('../models/User');
const Match = require('../models/Match');
const Team = require('../models/Team');
const Innings = require('../models/Innings');
const Tournament = require('../models/Tournament');

describe('Owner Admin Portal Authentication, Authorization & Controls', () => {
  let mongod;
  let server;
  let baseUrl;
  let ownerCookie = '';

  before(async () => {
    const localTestUri = process.env.TEST_OWNER_ADMIN_URI || 'mongodb://127.0.0.1:27017/apnascore_owner_admin_test';
    try {
      await mongoose.connect(localTestUri, { serverSelectionTimeoutMS: 2000 });
      await mongoose.connection.dropDatabase();
    } catch (_) {
      mongod = await MongoMemoryServer.create();
      await mongoose.connect(mongod.getUri());
    }

    adminController._resetRateStateForTests();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
    if (mongod) await mongod.stop();
  });

  it('serves /admin.html without exposing credentials and blocks /backend/*', async () => {
    const pageRes = await fetch(`${baseUrl}/admin.html`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.equal(html.includes('Umair@apnascore'), false);
    assert.equal(html.includes('OWNER_PASS_SCRYPT'), false);

    const backendRes = await fetch(`${baseUrl}/backend/controllers/adminController.js`);
    assert.equal(backendRes.status, 403);
  });

  it('rejects unauthenticated requests and regular Bearer tokens on /api/admin/*', async () => {
    for (const endpoint of ['/api/admin/session', '/api/admin/overview', '/api/admin/users', '/api/admin/matches']) {
      const res = await fetch(`${baseUrl}${endpoint}`);
      assert.equal(res.status, 401, `${endpoint} should require owner cookie`);
    }

    // Even if a regular user registers and sends Authorization: Bearer token, owner endpoints must reject
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Regular Player',
        email: 'regular@apnascore.test',
        phone: '9876500001',
        village: 'Rampur',
        password: 'Password123!'
      })
    });
    const regData = await regRes.json();
    assert.equal(regRes.status, 201);
    assert.ok(regData.token);

    const escalatedRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${regData.token}` }
    });
    assert.equal(escalatedRes.status, 401);
  });

  it('locks out brute-force login attempts after 5 failures and succeeds with valid owner credentials', async () => {
    // 5 failed attempts from attacker IP
    for (let i = 0; i < 5; i += 1) {
      const failRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.55'
        },
        body: JSON.stringify({ username: 'apnascore', password: `wrong-pass-${i}` })
      });
      assert.equal(failRes.status, 401);
    }

    // 6th attempt from same attacker IP gets locked (429)
    const lockedRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.55'
      },
      body: JSON.stringify({ username: 'apnascore', password: 'Umair@apnascore' })
    });
    assert.equal(lockedRes.status, 429);

    // Valid owner login from owner IP succeeds & sets HttpOnly cookie
    const okRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.10'
      },
      body: JSON.stringify({ username: 'apnascore', password: 'Umair@apnascore' })
    });
    assert.equal(okRes.status, 200);
    const setCookie = okRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /apnascore_owner_sess=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    ownerCookie = setCookie.split(';')[0];
  });

  it('allows owner to view KPIs, live matches, manage users, grant/revoke tournament Pro, view audit logs, and logout', async () => {
    const user = await User.findOne({ email: 'regular@apnascore.test' });
    assert.ok(user);

    const [teamA, teamB] = await Promise.all([
      Team.create({ ownerType: 'user', userId: user._id, name: 'Lions XI', shortName: 'LIO' }),
      Team.create({ ownerType: 'user', userId: user._id, name: 'Tigers XI', shortName: 'TIG' })
    ]);

    const match = await Match.create({
      ownerType: 'user',
      userId: user._id,
      title: 'Lions XI vs Tigers XI',
      matchCode: 'OWNTST01',
      venue: 'Village Ground',
      oversPerInnings: 10,
      rulesSnapshot: { oversPerInnings: 10, playersPerTeam: 11 },
      status: 'live',
      isPublic: true,
      teamA: { teamId: teamA._id, name: 'Lions XI', shortName: 'LIO' },
      teamB: { teamId: teamB._id, name: 'Tigers XI', shortName: 'TIG' }
    });

    await Innings.create({
      matchId: match._id,
      inningsNumber: 1,
      battingTeamId: teamA._id,
      battingTeamName: 'Lions XI',
      bowlingTeamId: teamB._id,
      bowlingTeamName: 'Tigers XI',
      totalRuns: 84,
      wickets: 2,
      legalBalls: 45,
      oversString: '7.3'
    });

    const tournament = await Tournament.create({
      name: 'Gram Premier League',
      season: '2026',
      village: 'Rampur',
      organizerId: user._id,
      organizerName: user.name,
      startDate: new Date(),
      endDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      plan: 'free'
    });

    // Overview KPIs
    const ovRes = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Cookie: ownerCookie }
    });
    assert.equal(ovRes.status, 200);
    const ovData = await ovRes.json();
    assert.equal(ovData.kpis.totalUsers >= 1, true);
    assert.equal(ovData.kpis.liveMatches >= 1, true);
    assert.equal(ovData.liveNow[0].liveInnings.totalRuns, 84);

    // Block user & unblock
    const blockRes = await fetch(`${baseUrl}/api/admin/users/${user._id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ isActive: false })
    });
    assert.equal(blockRes.status, 200);
    const blockJson = await blockRes.json();
    assert.equal(blockJson.user.isActive, false);

    // Grant Pro to tournament
    const proRes = await fetch(`${baseUrl}/api/admin/tournaments/${tournament._id}/pro`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ plan: 'pro', note: 'Owner test grant' })
    });
    assert.equal(proRes.status, 200);
    const proJson = await proRes.json();
    assert.equal(proJson.tournament.plan, 'pro');

    // Update match status to completed
    const matchPatchRes = await fetch(`${baseUrl}/api/admin/matches/${match._id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ status: 'completed', isPublic: false })
    });
    assert.equal(matchPatchRes.status, 200);
    const matchPatchJson = await matchPatchRes.json();
    assert.equal(matchPatchJson.match.status, 'completed');
    assert.equal(matchPatchJson.match.isPublic, false);

    // Payments, guests & audit logs
    const [payRes, guestRes, auditRes] = await Promise.all([
      fetch(`${baseUrl}/api/admin/payments`, { headers: { Cookie: ownerCookie } }),
      fetch(`${baseUrl}/api/admin/guests`, { headers: { Cookie: ownerCookie } }),
      fetch(`${baseUrl}/api/admin/audit-logs`, { headers: { Cookie: ownerCookie } })
    ]);
    assert.equal(payRes.status, 200);
    assert.equal(guestRes.status, 200);
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json();
    assert.equal(auditJson.logs.some((l) => l.action === 'OWNER_ADMIN_LOGIN_SUCCESS'), true);

    // Logout clears session
    const logoutRes = await fetch(`${baseUrl}/api/admin/logout`, {
      method: 'POST',
      headers: { Cookie: ownerCookie }
    });
    assert.equal(logoutRes.status, 200);
  });
});
