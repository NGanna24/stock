// routes/NotificationRoutes.js
import express from 'express';
import NotificationController from '../controllers/NotificationController.js';
import { authenticateToken } from '../middleware/middleware.js';

const router = express.Router();

router.post('/appareils', authenticateToken, NotificationController.enregistrer);
router.delete('/appareils', authenticateToken, NotificationController.retirer);
router.post('/test', authenticateToken, NotificationController.tester);
router.post('/test-resume', authenticateToken, NotificationController.testerResume);

// Ce que la personne veut recevoir : bonjour du matin, fêtes, rappel de caisse
router.get('/preferences', authenticateToken, NotificationController.preferences);
router.put('/preferences', authenticateToken, NotificationController.modifierPreferences);

// Historique des notifications reçues (chacun ne voit que les siennes)
router.get('/historique', authenticateToken, NotificationController.historique);
router.get('/historique/non-lues', authenticateToken, NotificationController.nonLues);
router.post('/historique/lues', authenticateToken, NotificationController.marquerLues);
router.delete('/historique/:id', authenticateToken, NotificationController.supprimer);
router.delete('/historique', authenticateToken, NotificationController.vider);

export default router;
