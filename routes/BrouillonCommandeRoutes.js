// routes/BrouillonCommandeRoutes.js
// Brouillons de commande fournisseur : /api/brouillons-commande
import express from 'express';
import { authenticateToken } from '../middleware/middleware.js';
import BrouillonCommandeController from '../controllers/BrouillonCommandeController.js';

const router = express.Router();

router.get('/', authenticateToken, BrouillonCommandeController.liste);
router.get('/:id', authenticateToken, BrouillonCommandeController.detail);
router.post('/', authenticateToken, BrouillonCommandeController.enregistrer);
router.put('/:id', authenticateToken, BrouillonCommandeController.enregistrer);
router.delete('/:id', authenticateToken, BrouillonCommandeController.supprimer);

export default router;
