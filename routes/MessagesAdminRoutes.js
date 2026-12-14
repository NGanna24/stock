// routes/MessagesAdminRoutes.js
// Console Super Admin : /api/super-admin/messages (jeton obligatoire, monté dans app.js)
import express from 'express';
import MessagesAdminController from '../controllers/MessagesAdminController.js';

const router = express.Router();

router.get('/annonces', MessagesAdminController.annonces);
router.post('/annonces', MessagesAdminController.creerAnnonce);
router.delete('/annonces/:id', MessagesAdminController.annulerAnnonce);
router.get('/destinataires', MessagesAdminController.destinataires);

router.get('/fetes', MessagesAdminController.fetes);
router.post('/fetes', MessagesAdminController.creerFete);
router.put('/fetes/:id', MessagesAdminController.modifierFete);
router.delete('/fetes/:id', MessagesAdminController.supprimerFete);

router.get('/reglages', MessagesAdminController.reglages);
router.put('/reglages', MessagesAdminController.modifierReglages);

export default router;
