// routes/CommandeVenteRoutes.js
import express from 'express';
import CommandeVenteController from '../controllers/CommandeVenteController.js';
import { authenticateToken } from '../middleware/middleware.js';
import { exigeAction } from '../utils/permissions.js';
import VenteAttenteController from '../controllers/VenteAttenteController.js';

const router = express.Router();

// ==================== ROUTES STATISTIQUES ====================

router.get('/stats', authenticateToken, CommandeVenteController.getStats); 

// ==================== ROUTES D'EXPORT ====================
router.get('/export', authenticateToken, CommandeVenteController.export);

// ==================== VENTES EN ATTENTE ====================
// Paniers pas encore encaissés, repris plus tard (avant les routes /:id)
router.get('/attente', authenticateToken, VenteAttenteController.liste);
router.get('/attente/:id', authenticateToken, VenteAttenteController.detail);
router.post('/attente', authenticateToken, VenteAttenteController.enregistrer);
router.put('/attente/:id', authenticateToken, VenteAttenteController.enregistrer);
router.delete('/attente/:id', authenticateToken, VenteAttenteController.supprimer);

// ==================== ROUTES PAR TÉLÉPHONE ====================
router.get('/telephone/:telephone', authenticateToken, CommandeVenteController.getByTelephone);

// ==================== ROUTES PAR STATUT ====================
router.get('/statut/:statut', authenticateToken, CommandeVenteController.getByStatut);

// ==================== ROUTE ANNULATION ==================== 
router.patch('/:id/annuler', authenticateToken, exigeAction('ventes.annuler'), CommandeVenteController.annuler);

// ==================== ROUTE STATUT ====================
router.patch('/:id/statut', authenticateToken, CommandeVenteController.updateStatut);

// ==================== ROUTE PAIEMENT ====================
router.post('/:id/paiement', authenticateToken, CommandeVenteController.addPaiement);

// ==================== ROUTE RECHERCHE CLIENT ====================
router.get('/search-clients', authenticateToken, CommandeVenteController.searchClients);


// ==================== ROUTES CRUD PRINCIPALES ====================
router.get('/', authenticateToken, CommandeVenteController.getAll);
router.get('/:id', authenticateToken, CommandeVenteController.getById);
router.post('/', authenticateToken, CommandeVenteController.create);
router.delete('/:id', authenticateToken, exigeAction('ventes.annuler'), CommandeVenteController.delete);

export default router;