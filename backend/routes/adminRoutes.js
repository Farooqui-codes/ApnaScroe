const express = require('express');
const rateLimit = require('express-rate-limit');
const ctrl = require('../controllers/adminController');

const router = express.Router();

const ownerLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many login requests. Please wait before trying again.' }
});

router.post('/login', ownerLoginLimiter, ctrl.loginOwnerAdmin);
router.post('/logout', ctrl.logoutOwnerAdmin);

// Every endpoint below requires a valid HttpOnly owner session cookie
router.use(ctrl.requireOwnerAdmin);

router.get('/session', ctrl.getOwnerSession);
router.get('/overview', ctrl.getOverview);

router.get('/users', ctrl.listUsers);
router.patch('/users/:id/status', ctrl.updateUserStatus);
router.delete('/users/:id', ctrl.deleteUser);

router.get('/matches', ctrl.listMatches);
router.patch('/matches/:id', ctrl.updateMatch);
router.delete('/matches/:id', ctrl.deleteMatch);

router.get('/tournaments', ctrl.listTournaments);
router.post('/tournaments/:id/pro', ctrl.setTournamentPro);
router.delete('/tournaments/:id', ctrl.deleteTournament);

router.get('/payments', ctrl.listPayments);
router.get('/guests', ctrl.listGuests);
router.get('/audit-logs', ctrl.listAuditLogs);

module.exports = router;
