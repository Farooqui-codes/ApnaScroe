const express = require('express');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const Match = require('../models/Match');
const Innings = require('../models/Innings');
const Tournament = require('../models/Tournament');
const TournamentFixture = require('../models/TournamentFixture');
const PointsTable = require('../models/PointsTable');
const Team = require('../models/Team');
const Player = require('../models/Player');
const User = require('../models/User');
const statsService = require('../services/statsService');
const { hasProAccess } = require('../config/plans');
const router = express.Router();

const publicRegLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many registration requests. Please wait a few minutes.' }
});

router.get('/platform-stats', async (req, res, next) => {
  try {
    const [matchesCount, tournamentsCount, usersCount, teamsCount, playersCount] = await Promise.all([
      Match.countDocuments({}),
      Tournament.countDocuments({}),
      User.countDocuments({}),
      Team.countDocuments({}),
      Player.countDocuments({})
    ]);

    res.json({
      success: true,
      stats: {
        matches: matchesCount,
        tournaments: tournamentsCount,
        users: usersCount,
        teams: teamsCount,
        players: playersCount
      }
    });
  } catch (err) {
    next(err);
  }
});

router.get('/live-matches', async (req, res, next) => {
  try {
    const matches = await Match.find({
      isPublic: true,
      status: { $in: ['live', 'paused', 'innings_break'] }
    })
      .select('title matchCode venue oversPerInnings ballType status currentInningsNumber teamA teamB result updatedAt matchDate')
      .sort({ updatedAt: -1 })
      .limit(12)
      .lean();

    if (!matches.length) {
      return res.json({ success: true, matches: [] });
    }

    const matchIds = matches.map((m) => m._id);
    const innings = await Innings.find({ matchId: { $in: matchIds } })
      .select('matchId inningsNumber battingTeamName bowlingTeamName totalRuns wickets oversString target computedState.strikerId computedState.nonStrikerId computedState.currentBowlerId computedState.battingStats computedState.bowlingStats computedState.currentRunRate')
      .lean();

    const innMap = {};
    for (const inn of innings) {
      const k = String(inn.matchId);
      if (!innMap[k]) innMap[k] = [];
      innMap[k].push(inn);
    }

    const enriched = matches.map((m) => {
      const mInns = (innMap[String(m._id)] || []).sort((a, b) => a.inningsNumber - b.inningsNumber);
      return {
        ...m,
        inningsSummary: mInns.map((inn) => ({
          inningsNumber: inn.inningsNumber,
          battingTeamName: inn.battingTeamName,
          bowlingTeamName: inn.bowlingTeamName,
          totalRuns: inn.totalRuns,
          wickets: inn.wickets,
          oversString: inn.oversString,
          target: inn.target,
          currentRunRate: inn.computedState?.currentRunRate || 0,
          striker: inn.computedState?.strikerId ? inn.computedState?.battingStats?.[inn.computedState.strikerId] : null,
          bowler: inn.computedState?.currentBowlerId ? inn.computedState?.bowlingStats?.[inn.computedState.currentBowlerId] : null
        }))
      };
    });

    res.json({ success: true, matches: enriched });
  } catch (err) {
    next(err);
  }
});

router.get('/matches/:idOrCode', async (req, res, next) => {
  try {
    const val = String(req.params.idOrCode || '').trim();
    const isObjId = /^[0-9a-fA-F]{24}$/.test(val);
    const match = await Match.findOne(isObjId ? { _id: val } : { matchCode: val.toUpperCase() })
      .populate('tournamentId', 'name village')
      .lean();
    // Allow public matches, OR exact matchCode lookup shared directly by the scorer
    if (!match || (isObjId && !match.isPublic)) {
      return res.status(404).json({ success: false, message: 'Public match not found.' });
    }
    const innings = await Innings.find({ matchId: match._id }).sort({ inningsNumber: 1 }).lean();
    res.json({ success: true, readOnly: true, match, innings });
  } catch (err) {
    next(err);
  }
});

router.get('/matches/:idOrCode/qr', async (req, res, next) => {
  try {
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const targetUrl = `${baseUrl}/public-match.html?id=${encodeURIComponent(req.params.idOrCode)}`;
    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      color: { dark: '#0F3822', light: '#FFFFFF' },
      margin: 2,
      width: 240
    });
    res.json({ success: true, url: targetUrl, qrDataUrl });
  } catch (err) {
    next(err);
  }
});

router.get('/tournaments/:idOrCode', async (req, res, next) => {
  try {
    const val = req.params.idOrCode;
    const isObjId = /^[0-9a-fA-F]{24}$/.test(val);
    const tournament = await Tournament.findOne(isObjId ? { _id: val } : { shareCode: val.toUpperCase() })
      .populate('winnerTeamId', 'name logoUrl')
      .populate('registeredTeams.teamId', 'name shortName village logoUrl')
      .lean();
    if (!tournament || !tournament.isPublic) {
      return res.status(404).json({ success: false, message: 'Public tournament not found.' });
    }
    const [fixtures, pointsTable, liveMatches, leaderboards] = await Promise.all([
      TournamentFixture.find({ tournamentId: tournament._id }).sort({ roundOrder: 1, matchNumber: 1 }).lean(),
      PointsTable.find({ tournamentId: tournament._id }).sort({ points: -1, netRunRate: -1 }).lean(),
      Match.find({ tournamentId: tournament._id, status: { $in: ['live', 'paused', 'innings_break'] } })
        .select('title status venue oversPerInnings inningsSummary result')
        .sort({ updatedAt: -1 })
        .lean(),
      statsService.getFilteredLeaderboards({ tournamentId: tournament._id })
    ]);
    res.json({ success: true, readOnly: true, tournament, fixtures, pointsTable, liveMatches, leaderboards });
  } catch (err) {
    next(err);
  }
});

// Public team self-registration for Tournament Manager Pro tournaments
router.post('/tournaments/:idOrCode/register', publicRegLimiter, async (req, res, next) => {
  try {
    const val = req.params.idOrCode;
    const isObjId = /^[0-9a-fA-F]{24}$/.test(val);
    const tournament = await Tournament.findOne(isObjId ? { _id: val } : { shareCode: val.toUpperCase() });
    if (!tournament || !tournament.isPublic) {
      return res.status(404).json({ success: false, message: 'Tournament not found.' });
    }
    if (!hasProAccess(tournament, null)) {
      return res.status(403).json({
        success: false,
        requiresPro: true,
        message: 'Public team registration is a Tournament Manager Pro feature.'
      });
    }
    if (!tournament.publicRegistrationEnabled) {
      return res.status(400).json({ success: false, message: 'Registration is currently closed for this tournament.' });
    }

    const { teamName, captainName, captainPhone, playerNames } = req.body || {};
    const cleanTeam = String(teamName || '').trim();
    const cleanCap = String(captainName || '').trim();
    const cleanPhone = String(captainPhone || '').replace(/[^\d+\s-]/g, '').trim();
    if (!cleanTeam || !cleanCap || cleanPhone.length < 8) {
      return res.status(400).json({ success: false, message: 'Team name, captain name, and valid phone number are required.' });
    }

    const dup = (tournament.registeredTeams || []).find(
      (r) => r.captainPhone && r.captainPhone === cleanPhone && r.status !== 'rejected'
    );
    if (dup) {
      return res.status(409).json({ success: false, message: 'A team with this phone number is already registered.' });
    }

    const parsedPlayers = Array.isArray(playerNames)
      ? playerNames.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 20)
      : String(playerNames || '').split(/[\n,]+/).map((p) => p.trim()).filter(Boolean).slice(0, 20);

    const short = cleanTeam.split(/\s+/).map((w) => w[0]).join('').toUpperCase().slice(0, 4) || 'TEAM';
    const teamDoc = await Team.create({
      ownerType: 'user',
      userId: tournament.organizerId,
      managerId: tournament.organizerId,
      name: cleanTeam,
      shortName: short,
      village: tournament.village,
      ownerName: cleanCap
    });

    if (parsedPlayers.length > 0) {
      const pDocs = await Promise.all(
        parsedPlayers.map((pName) =>
          Player.create({
            ownerType: 'user',
            userId: tournament.organizerId,
            createdBy: tournament.organizerId,
            name: pName,
            village: tournament.village,
            teams: [teamDoc._id]
          })
        )
      );
      teamDoc.players = pDocs.map((p) => p._id);
      await teamDoc.save();
    }

    tournament.registeredTeams.push({
      teamId: teamDoc._id,
      groupName: 'Group A',
      status: 'pending',
      captainName: cleanCap,
      captainPhone: cleanPhone,
      playerNames: parsedPlayers,
      feeStatus: tournament.entryFee > 0 ? 'pending' : 'waived'
    });
    await tournament.save();

    res.status(201).json({
      success: true,
      message: 'Team registration submitted! Waiting for organizer approval.',
      team: teamDoc
    });
  } catch (err) {
    next(err);
  }
});

// Privacy-safe public user profile (never exposes email or hidden private fields)
router.get('/profiles/:idOrUsername', async (req, res, next) => {
  try {
    const val = String(req.params.idOrUsername || '').trim();
    const isObjId = /^[0-9a-fA-F]{24}$/.test(val);
    const user = await User.findOne(isObjId ? { _id: val } : { username: val.toLowerCase() }).lean();
    if (!user || !user.isActive) {
      return res.status(404).json({ success: false, message: 'Profile not found.' });
    }

    const priv = user.preferences?.privacy || {};
    if (priv.showProfilePublicly === false) {
      return res.status(403).json({ success: false, message: 'This profile is set to private.' });
    }

    const [linkedPlayer, recentMatches] = await Promise.all([
      user.linkedPlayerId ? Player.findById(user.linkedPlayerId).lean() : null,
      Match.find({ userId: user._id, isPublic: true })
        .select('title status matchDate oversPerInnings result')
        .sort({ matchDate: -1 })
        .limit(6)
        .lean()
    ]);

    const computedAge = user.age || (user.dob ? Math.floor((Date.now() - new Date(user.dob).getTime()) / (365.25 * 24 * 3600 * 1000)) : null);

    res.json({
      success: true,
      profile: {
        _id: user._id,
        name: user.displayName || user.name,
        username: user.username || '',
        avatarUrl: user.avatarUrl || '',
        role: user.role,
        bio: user.bio || '',
        cricketProfile: user.cricketProfile || {},
        organizerProfile: user.organizerProfile || {},
        location: priv.showLocation !== false ? [user.village, user.district, user.state].filter(Boolean).join(', ') : '',
        age: priv.showAge !== false ? computedAge : null,
        phone: priv.showPhone === true ? (user.phone || '') : ''
      },
      stats: linkedPlayer ? linkedPlayer.stats : null,
      recentMatches
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
