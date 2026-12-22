// routes/ProduitEntrepotRoutes.js
import express from 'express';
import ProduitEntrepotController from '../controllers/ProduitEntrepotController.js';
import UniteVenteEntrepotController from '../controllers/UniteVenteEntrepotController.js';
import ImportProduitController from '../controllers/ImportProduitController.js';
import { authenticateToken } from '../middleware/middleware.js';
import { uploadExcel } from '../middleware/uploadExcel.js';

const router = express.Router();

// ============================================================
// CATALOGUE DE L'ENTREPÔT
// Les produits d'entrepôt sont indépendants des produits du magasin :
// aucune route d'import depuis le magasin. Le seul pont entre les deux
// est le transfert (module transferts).
//
// ⚠️ ORDRE IMPORTANT : STATIQUES → PARAMÉTRÉES → CRUD
// Les routes avec segment fixe DOIVENT être avant /:id_produit_entrepot
// ============================================================

// ==================== ROUTES STATIQUES ====================

router.get(
    '/entrepots/:id_entrepot/produits',
    authenticateToken,
    ProduitEntrepotController.getAllProduits
);

router.get(
    '/entrepots/:id_entrepot/produits/search',
    authenticateToken,
    ProduitEntrepotController.searchProduits
);

router.get(
    '/entrepots/:id_entrepot/produits/stats',
    authenticateToken,
    ProduitEntrepotController.getProduitsStats
);

router.get(
    '/entrepots/:id_entrepot/produits/filter',
    authenticateToken,
    ProduitEntrepotController.filterProduits
);

// ==================== IMPORT EXCEL ====================
// Même fiche et mêmes vérifications que l'import de la page Produits,
// mais les produits vont dans le catalogue de cet entrepôt.
router.get(
    '/entrepots/:id_entrepot/produits/import/modele',
    authenticateToken,
    ImportProduitController.modele
);

router.post(
    '/entrepots/:id_entrepot/produits/import/apercu',
    authenticateToken,
    uploadExcel,
    ImportProduitController.apercu
);

router.post(
    '/entrepots/:id_entrepot/produits/import',
    authenticateToken,
    uploadExcel,
    ImportProduitController.importer
);

// ==================== CRÉATION ====================

router.post(
    '/entrepots/:id_entrepot/produits',
    authenticateToken,
    ProduitEntrepotController.createProduit
);

// ==================== UNITÉS DE VENTE ENTREPÔT ====================
// ⚠️ AVANT la route générique /:id_produit_entrepot pour rester lisible

router.get(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot/unites-vente',
    authenticateToken,
    UniteVenteEntrepotController.getByProduitEntrepot
);

router.post(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot/unites-vente',
    authenticateToken,
    UniteVenteEntrepotController.create
);

router.put(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot/unites-vente/:id',
    authenticateToken,
    UniteVenteEntrepotController.update
);

router.delete(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot/unites-vente/:id',
    authenticateToken,
    UniteVenteEntrepotController.delete
);

// ==================== RANGER PLUSIEURS PRODUITS ====================

router.patch(
    '/entrepots/:id_entrepot/produits/emplacement',
    authenticateToken,
    ProduitEntrepotController.rangerProduits
);

// ==================== STOCK (PATCH rapide) ====================

router.patch(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot/stock',
    authenticateToken,
    ProduitEntrepotController.updateStock
);

// ==================== UPDATE / DELETE ====================

router.put(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot',
    authenticateToken,
    ProduitEntrepotController.updateProduit
);

router.delete(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot',
    authenticateToken,
    ProduitEntrepotController.deleteProduit
);

// ============================================================
// ⚠️⚠️ ROUTE DYNAMIQUE GÉNÉRIQUE - TOUJOURS EN DERNIER ⚠️⚠️
// ============================================================
router.get(
    '/entrepots/:id_entrepot/produits/:id_produit_entrepot',
    authenticateToken,
    ProduitEntrepotController.getProduitById
);

export default router;