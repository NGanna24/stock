// routes/ProformaRoutes.js
// Factures proforma (accès : comme la vente, voir REGLES dans utils/permissions.js)
import express from 'express';
import ProformaController from '../controllers/ProformaController.js';
import { authenticateToken } from '../middleware/middleware.js';

const router = express.Router();

router.get('/', authenticateToken, ProformaController.liste);
router.post('/', authenticateToken, ProformaController.creer);
router.get('/:id', authenticateToken, ProformaController.get);
router.put('/:id', authenticateToken, ProformaController.modifier);
router.patch('/:id/statut', authenticateToken, ProformaController.statut);
router.post('/:id/envoi', authenticateToken, ProformaController.envoi);
router.post('/:id/transformer', authenticateToken, ProformaController.transformer);
router.delete('/:id', authenticateToken, ProformaController.supprimer);

export default router;
