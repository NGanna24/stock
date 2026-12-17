// routes/RappelRoutes.js
// Rappels (tâches à ne pas oublier, avec notification) : /api/rappels
import express from 'express';
import { authenticateToken } from '../middleware/middleware.js';
import RappelController from '../controllers/RappelController.js';

const router = express.Router();

router.get('/', authenticateToken, RappelController.liste);
router.get('/compte', authenticateToken, RappelController.compte);
router.get('/personnes', authenticateToken, RappelController.personnes);
router.post('/', authenticateToken, RappelController.creer);
router.put('/:id', authenticateToken, RappelController.modifier);
router.patch('/:id/fait', authenticateToken, RappelController.fait);
router.patch('/:id/reporter', authenticateToken, RappelController.reporter);
router.delete('/:id', authenticateToken, RappelController.supprimer);

export default router;
