// routes/DemandeProduitRoutes.js
// Le cahier des produits demandés par les clients : /api/demandes-produits
import express from 'express';
import { authenticateToken } from '../middleware/middleware.js';
import DemandeProduitController from '../controllers/DemandeProduitController.js';

const router = express.Router();

router.get('/', authenticateToken, DemandeProduitController.liste);
router.get('/compte', authenticateToken, DemandeProduitController.compte);
router.post('/', authenticateToken, DemandeProduitController.creer);
router.patch('/statut', authenticateToken, DemandeProduitController.changerStatut);
router.patch('/associer', authenticateToken, DemandeProduitController.associer);
router.post('/commander', authenticateToken, DemandeProduitController.commander);
router.put('/:id', authenticateToken, DemandeProduitController.modifier);
router.delete('/:id', authenticateToken, DemandeProduitController.supprimer);

export default router;
