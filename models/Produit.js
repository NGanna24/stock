// models/Produit.js
import { trouverProduitSemblable, rechercheSqlParMots } from '../utils/cleProduit.js';
import { pool } from '../config/db.js';

/**
 * Recherche par mots : chaque mot doit se trouver dans l'un des champs
 * (« piston cd110 » trouve « Piston » du modèle « CD110 »). Les accents et
 * majuscules sont déjà ignorés par la base (collation unicode_ci).
 */
function rechercheParMots(texte, champs) {
    return rechercheSqlParMots(texte, champs);
}

class Produit {
    /**
     * ============================================================
     * Récupérer tous les produits du workspace
     * ============================================================ 
     */
    static async findAll(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findAll');
        }
  
        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer un produit par ID (workspace)
     * ============================================================
     */
    static async findById(id, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findById');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_produit = ?
               AND p.id_utilisateur = ?`,
            [id, id_utilisateur]
        );
        return rows[0];
    }

    /**
     * ============================================================
     * ✅ NOUVEAU : Récupérer un produit avec ses unités de vente
     * ============================================================
     */
    static async findByIdWithUnites(id, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByIdWithUnites');
        }

        // 1. Récupérer le produit
        const produit = await this.findById(id, id_utilisateur);
        if (!produit) return null;

        // 2. Récupérer les unités de vente
        const [unites] = await pool.execute(
            `SELECT 
                id_unite_vente,
                id_produit,
                nom,
                quantite_base,
                prix_vente,
                prix_achat,
                est_principal,
                actif,
                date_creation
             FROM unites_vente
             WHERE id_produit = ? AND actif = TRUE
             ORDER BY est_principal DESC, quantite_base ASC`,
            [id]
        );

        return {
            ...produit,
            unites_vente: unites.map(u => ({
                ...u,
                quantite_base: parseFloat(u.quantite_base) || 1,
                prix_vente: parseFloat(u.prix_vente) || 0,
                prix_achat: parseFloat(u.prix_achat) || 0,
                est_principal: u.est_principal === 1 || u.est_principal === true
            }))
        };
    }


    
    /**
     * ============================================================
     * ✅ NOUVEAU : Récupérer plusieurs produits avec leurs unités
     * ============================================================
     */
    static async findManyWithUnites(produits, id_utilisateur) {
        if (!produits || produits.length === 0) return [];

        const produitIds = produits.map(p => p.id_produit);
        const placeholders = produitIds.map(() => '?').join(',');

        // Récupérer TOUTES les unités en UNE SEULE requête
        const [allUnites] = await pool.execute(
            `SELECT 
                id_unite_vente,
                id_produit,
                nom,
                quantite_base,
                prix_vente,
                prix_achat,
                est_principal,
                actif
             FROM unites_vente
             WHERE id_produit IN (${placeholders}) AND actif = TRUE
             ORDER BY est_principal DESC, quantite_base ASC`,
            produitIds
        );

        // Grouper par id_produit
        const unitesParProduit = {};
        for (const unite of allUnites) {
            if (!unitesParProduit[unite.id_produit]) {
                unitesParProduit[unite.id_produit] = [];
            }
            unitesParProduit[unite.id_produit].push({
                ...unite,
                quantite_base: parseFloat(unite.quantite_base) || 1,
                prix_vente: parseFloat(unite.prix_vente) || 0,
                prix_achat: parseFloat(unite.prix_achat) || 0,
                est_principal: unite.est_principal === 1 || unite.est_principal === true
            });
        }

        // Attacher à chaque produit
        return produits.map(p => ({
            ...p,
            unites_vente: unitesParProduit[p.id_produit] || []
        }));
    }

    // models/Produit.js

/**
 * ============================================================
 * ✅ Vérifie si un produit identique existe déjà (anti-doublon)
 *
 * Un produit est considéré comme doublon si :
 *   - même nom (insensible à la casse et aux espaces)
 *   - même modèle (ou les deux NULL)
 *   - même marque (ou les deux NULL)
 *   - même workspace (id_utilisateur)
 *
 * ⚠️ Les unités de vente et les prix n'entrent PAS en jeu.
 *
 * @param {Object} params
 * @param {string} params.nom
 * @param {number|null} params.idModele
 * @param {number|null} params.idMarque   ← ✅ NOUVEAU
 * @param {number} params.id_utilisateur
 * @param {number|null} [params.excludeId] - ID à exclure (pour l'update)
 * @returns {Promise<Object|null>} Le produit en doublon ou null
 * ============================================================
 */
static async findDuplicate({
    nom,
    idModele = null,
    idMarque = null,
    id_utilisateur,
    excludeId = null
}) {
    if (!id_utilisateur) {
        throw new Error('id_utilisateur requis pour findDuplicate');
    }
    // Même produit malgré majuscules, accents, espaces, tirets ou pluriel (« Amortisseurs » = « amortisseur »)
    const r = await trouverProduitSemblable(pool, {
        table: 'produits', idCol: 'id_produit', filtreSql: 'p.id_utilisateur = ? AND p.supprime_le IS NULL', filtreParams: [id_utilisateur],
        nom, idModele, idMarque, excludeId,
    });
    return r ? { id_produit: r.id, nom: r.nom, id_modele: r.id_modele, id_marque: r.id_marque, modele_nom: r.modele_nom, marque_nom: r.marque_nom } : null;
}

    /**
     * ============================================================
     * Rechercher des produits (workspace)
     * ============================================================
     */
    static async search(keyword, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour search');
        }
        const mots = rechercheParMots(keyword, ['p.nom', 'p.description', 'f.nom', 'md.nom', 'm.nom', 'c.nom']);

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
               AND ${mots.sql || '1=1'}
             ORDER BY p.nom ASC`,
            [id_utilisateur, ...mots.params]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par catégorie
     * ============================================================
     */
    static async findByCategorie(idCategorie, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByCategorie');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_categorie = ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [idCategorie, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par marque
     * ============================================================
     */
    static async findByMarque(idMarque, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByMarque');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_marque = ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [idMarque, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par fournisseur
     * ============================================================
     */
    static async findByFournisseur(idFournisseur, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByFournisseur');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_fournisseur = ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [idFournisseur, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits en rupture
     * ============================================================
     */
    static async findRupture(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findRupture');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
               AND (p.quantite_stock <= 0 OR p.quantite_stock <= p.quantite_minimale)
             ORDER BY p.nom ASC`,
            [id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits avec stock bas
     * ============================================================
     */
    static async findStockBas(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findStockBas');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
               AND p.quantite_stock <= p.quantite_minimale
               AND p.quantite_stock > 0
             ORDER BY p.quantite_stock ASC`,
            [id_utilisateur]
        );
        return rows;
    }

static async findByModele(modeleNom, id_utilisateur) {
    if (!id_utilisateur) {
        throw new Error('id_utilisateur requis pour findByModele');
    }
    // Recherche de la vente : nom, modèle, marque (mots dans n'importe quel ordre)
    const mots = rechercheParMots(modeleNom, ['p.nom', 'md.nom', 'm.nom', 'p.description']);

    const [rows] = await pool.execute(
        `SELECT p.*,
                c.nom as categorie_nom,
                m.nom as marque_nom,
                md.nom as modele_nom,
                u.nom as unite_nom,
                u.symbole as unite_symbole,
                f.nom as fournisseur_nom
         FROM produits p
         LEFT JOIN categories c ON p.id_categorie = c.id_categorie
         LEFT JOIN marques m ON p.id_marque = m.id_marque
         LEFT JOIN modeles md ON p.id_modele = md.id_modele
         LEFT JOIN unites u ON p.id_unite = u.id_unite
         LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
         WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
           AND ${mots.sql || '1=1'}
         ORDER BY p.nom ASC`,
        [id_utilisateur, ...mots.params]
    );

    // ✅ AJOUT : Charger les unités de vente
    return await this.findManyWithUnites(rows, id_utilisateur);
}

    /**
     * ============================================================
     * Récupérer les produits par ID de modèle
     * ============================================================
     */
    static async findByModeleId(idModele, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByModeleId');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_modele = ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [idModele, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par statut
     * ============================================================
     */
    static async findByStatut(statut, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByStatut');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE IF(p.quantite_stock <= 0, 'rupture', 'disponible') = ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC`,
            [statut, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par plage de prix
     * ============================================================
     */
    static async findByPrixRange(prixMin, prixMax, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByPrixRange');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.prix_vente BETWEEN ? AND ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.prix_vente ASC`,
            [prixMin, prixMax, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Récupérer les produits par plage de stock
     * ============================================================
     */
    static async findByStockRange(stockMin, stockMax, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByStockRange');
        }

        const [rows] = await pool.execute(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.quantite_stock BETWEEN ? AND ?
               AND p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.quantite_stock ASC`,
            [stockMin, stockMax, id_utilisateur]
        );
        return rows;
    }

    /**
     * ============================================================
     * Créer un nouveau produit
     * ============================================================
     */
    static async create(data, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour create');
        }

        const {
            nom,
            description,
            id_fournisseur,
            id_categorie,
            id_marque,
            id_modele,
            id_unite,
            prix_achat,
            prix_vente,
            quantite_stock,
            quantite_minimale,
            quantite_maximale,
            emplacement,
            rayon,
            etagere
        } = data;

        const [result] = await pool.execute(
            `INSERT INTO produits (
                id_utilisateur, nom, description, id_fournisseur, id_categorie,
                id_marque, id_modele, id_unite, prix_achat, prix_vente, quantite_stock,
                quantite_minimale, quantite_maximale, emplacement, rayon,
                etagere, statut
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                id_utilisateur,
                nom,
                description,
                id_fournisseur,
                id_categorie,
                id_marque,
                id_modele,
                id_unite,
                prix_achat || 0,
                prix_vente || 0,
                quantite_stock || 0,
                quantite_minimale || 0,
                quantite_maximale || 0,
                emplacement,
                rayon,
                etagere,
                (parseFloat(quantite_stock) || 0) <= 0 ? 'rupture' : 'disponible' // l'état suit le stock
            ]
        );

        // Emplacement choisi dans la liste (emplacement > rayon > étagère)
        if (data.id_emplacement_magasin !== undefined) {
            await pool.execute(
                'UPDATE produits SET id_emplacement_magasin = ? WHERE id_produit = ? AND id_utilisateur = ?',
                [data.id_emplacement_magasin || null, result.insertId, id_utilisateur]
            );
        }

        return result.insertId;
    }

    /**
     * ============================================================
     * Mettre à jour un produit
     * ============================================================
     */
    static async update(id, data, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour update');
        }

        const {
            nom,
            description,
            id_fournisseur,
            id_categorie,
            id_marque,
            id_modele,
            id_unite,
            prix_achat,
            prix_vente,
            quantite_stock,
            quantite_minimale,
            quantite_maximale,
            emplacement,
            rayon,
            etagere,
            statut: _statutIgnore
        } = data;

        // Stock : la fiche peut avoir été ouverte avant une vente. Si la quantité n'a pas été
        // touchée dans le formulaire (= valeur à l'ouverture), on garde le stock actuel au lieu
        // de le remettre à l'ancienne valeur. Une vraie correction est notée dans les mouvements.
        const [[actuel]] = await pool.execute(
            'SELECT quantite_stock FROM produits WHERE id_produit = ? AND id_utilisateur = ?',
            [id, id_utilisateur]
        );
        if (!actuel) return false;
        const stockActuel = parseFloat(actuel.quantite_stock) || 0;
        const initiale = data.quantite_stock_initiale;
        const inchange = quantite_stock === undefined || quantite_stock === null || quantite_stock === ''
            || (initiale !== undefined && initiale !== null && initiale !== ''
                && Math.abs((parseFloat(quantite_stock) || 0) - (parseFloat(initiale) || 0)) < 0.0001);
        const nouveauStock = inchange ? stockActuel : (parseFloat(quantite_stock) || 0);

        const [result] = await pool.execute(
            `UPDATE produits SET
                nom = ?,
                description = ?,
                id_fournisseur = ?,
                id_categorie = ?,
                id_marque = ?,
                id_modele = ?,
                id_unite = ?,
                prix_achat = ?,
                prix_vente = ?,
                quantite_stock = ?,
                quantite_minimale = ?,
                quantite_maximale = ?,
                emplacement = ?,
                rayon = ?,
                etagere = ?,
                statut = ?
             WHERE id_produit = ? AND id_utilisateur = ?`,
            [
                nom,
                description,
                id_fournisseur,
                id_categorie,
                id_marque,
                id_modele,
                id_unite,
                prix_achat || 0,
                prix_vente || 0,
                nouveauStock,
                quantite_minimale || 0,
                quantite_maximale || 0,
                emplacement,
                rayon,
                etagere,
                nouveauStock <= 0 ? 'rupture' : 'disponible', // l'état suit toujours le stock
                id,
                id_utilisateur
            ]
        );

        if (result.affectedRows && Math.abs(nouveauStock - stockActuel) >= 0.0001) {
            await pool.execute(
                `INSERT INTO mouvements_stock (id_utilisateur, id_produit, type_mouvement, quantite,
                    ancienne_quantite, nouvelle_quantite, type_reference, notes)
                 VALUES (?, ?, 'ajustement', ?, ?, ?, 'manuel', 'Stock corrigé dans la fiche produit')`,
                [id_utilisateur, id, nouveauStock - stockActuel, stockActuel, nouveauStock]
            );
        }

        // Emplacement choisi dans la liste ; absent (ancienne application) = inchangé
        if (data.id_emplacement_magasin !== undefined) {
            await pool.execute(
                'UPDATE produits SET id_emplacement_magasin = ? WHERE id_produit = ? AND id_utilisateur = ?',
                [data.id_emplacement_magasin || null, id, id_utilisateur]
            );
        }

        return result.affectedRows > 0;
    }

    /**
     * ============================================================
     * Mettre à jour le stock (workspace)
     * ============================================================
     */
    static async updateStock(id, quantite, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour updateStock');
        }

        const [[actuel]] = await pool.execute(
            'SELECT quantite_stock FROM produits WHERE id_produit = ? AND id_utilisateur = ?',
            [id, id_utilisateur]
        );
        if (!actuel) return false;
        const avant = parseFloat(actuel.quantite_stock) || 0;
        const apres = parseFloat(quantite) || 0;
        const [result] = await pool.execute(
            `UPDATE produits SET quantite_stock = ?, statut = ?
             WHERE id_produit = ? AND id_utilisateur = ?`,
            [apres, apres <= 0 ? 'rupture' : 'disponible', id, id_utilisateur]
        );
        // Correction manuelle : notée dans les mouvements (sinon l'historique ne colle plus au stock)
        if (result.affectedRows && Math.abs(apres - avant) >= 0.0001) {
            await pool.execute(
                `INSERT INTO mouvements_stock (id_utilisateur, id_produit, type_mouvement, quantite,
                    ancienne_quantite, nouvelle_quantite, type_reference, notes)
                 VALUES (?, ?, 'ajustement', ?, ?, ?, 'manuel', 'Correction manuelle du stock')`,
                [id_utilisateur, id, apres - avant, avant, apres]
            );
        }
        return result.affectedRows > 0;
    }

    /**
     * ============================================================
     * Mettre à jour le statut (workspace)
     * ============================================================
     */
    static async updateStatus(id, statut, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour updateStatus');
        }

        const [result] = await pool.execute(
            `UPDATE produits SET statut = ?
             WHERE id_produit = ? AND id_utilisateur = ?`,
            [statut, id, id_utilisateur]
        );
        return result.affectedRows > 0;
    }

    /**
     * ============================================================
     * Supprimer un produit (workspace)
     * Les unités de vente sont supprimées en cascade
     * ============================================================
     */
    static async delete(id, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour delete');
        }

        const [result] = await pool.execute(
            `DELETE FROM produits
             WHERE id_produit = ? AND id_utilisateur = ?`,
            [id, id_utilisateur]
        );
        return result.affectedRows > 0;
    }

    /**
     * ============================================================
     * Vérifier si un produit existe (workspace)
     * ============================================================
     */
    static async exists(id, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour exists');
        }

        const [rows] = await pool.execute(
            `SELECT COUNT(*) as count FROM produits
             WHERE id_produit = ? AND id_utilisateur = ?`,
            [id, id_utilisateur]
        );
        return rows[0].count > 0;
    }

    /**
     * ============================================================
     * Vérifier si un nom existe déjà (workspace)
     * ============================================================
     */
    static async nomExists(nom, id_utilisateur, excludeId = null) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour nomExists');
        }

        let query = `SELECT COUNT(*) as count FROM produits
                     WHERE nom = ? AND id_utilisateur = ? AND supprime_le IS NULL`;
        const params = [nom, id_utilisateur];

        if (excludeId) {
            query += ' AND id_produit != ?';
            params.push(excludeId);
        }

        const [rows] = await pool.execute(query, params);
        return rows[0].count > 0;
    }

    /**
     * ============================================================
     * Statistiques des produits (workspace)
     * ============================================================
     */
    static async getStats(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour getStats');
        }

        const [rows] = await pool.execute(
            `SELECT
                COUNT(*) as total,
                SUM(CASE WHEN quantite_stock > 0 THEN 1 ELSE 0 END) as disponibles,
                SUM(CASE WHEN quantite_stock <= 0 THEN 1 ELSE 0 END) as rupture,
                SUM(CASE WHEN quantite_stock <= quantite_minimale
                          AND quantite_stock > 0 THEN 1 ELSE 0 END) as stock_bas
             FROM produits
             WHERE id_utilisateur = ? AND supprime_le IS NULL`,
            [id_utilisateur]
        );

        const s = rows[0];
        return {
            total: parseInt(s.total) || 0,
            disponibles: parseInt(s.disponibles) || 0,
            rupture: parseInt(s.rupture) || 0,
            stockBas: parseInt(s.stock_bas) || 0
        };
    }

    /**
     * ============================================================
     * Compter les produits (workspace)
     * ============================================================
     */
    static async count(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour count');
        }

        const [rows] = await pool.execute(
            `SELECT COUNT(*) as total FROM produits WHERE id_utilisateur = ? AND supprime_le IS NULL`,
            [id_utilisateur]
        );
        return parseInt(rows[0].total) || 0;
    }

/**
 * ============================================================
 * Filtrer les produits (workspace)
 * ============================================================
 * La recherche texte (`filters.search`) porte sur :
 *   - le nom du produit
 *   - la description
 *   - le nom du fournisseur
 *   - le nom du modèle     ✅
 *   - le nom de la marque  ✅
 *   - le nom de la catégorie ✅
 */
static async filter(filters, id_utilisateur) {
    if (!id_utilisateur) {
        throw new Error('id_utilisateur requis pour filter');
    }

    let conditions = ['p.id_utilisateur = ?', 'p.supprime_le IS NULL']; // produits à la corbeille cachés
    let params = [id_utilisateur];

    // ---------- Filtres structurés ----------
    if (filters.categorie) {
        conditions.push('p.id_categorie = ?');
        params.push(filters.categorie);
    }

    if (filters.marque) {
        conditions.push('p.id_marque = ?');
        params.push(filters.marque);
    }

    if (filters.modele) {
        conditions.push('p.id_modele = ?');
        params.push(filters.modele);
    }

    if (filters.fournisseur) {
        conditions.push('p.id_fournisseur = ?');
        params.push(filters.fournisseur);
    }

    // État du stock lu sur la quantité (le statut enregistré peut être en retard)
    if (filters.statut === 'rupture') {
        conditions.push('p.quantite_stock <= 0');
    } else if (filters.statut === 'disponible') {
        conditions.push('p.quantite_stock > 0');
    }

    if (filters.stockMin !== undefined && filters.stockMin !== '') {
        conditions.push('p.quantite_stock >= ?');
        params.push(parseFloat(filters.stockMin));
    }

    if (filters.stockMax !== undefined && filters.stockMax !== '') {
        conditions.push('p.quantite_stock <= ?');
        params.push(parseFloat(filters.stockMax));
    }

    if (filters.prixMin !== undefined && filters.prixMin !== '') {
        conditions.push('p.prix_vente >= ?');
        params.push(parseFloat(filters.prixMin));
    }

    if (filters.prixMax !== undefined && filters.prixMax !== '') {
        conditions.push('p.prix_vente <= ?');
        params.push(parseFloat(filters.prixMax));
    }

    // ---------- Recherche texte (multi-champs) ----------
    if (filters.search && filters.search.trim() !== '') {
        const mots = rechercheParMots(filters.search, ['p.nom', 'p.description', 'f.nom', 'md.nom', 'm.nom', 'c.nom']);
        conditions.push(mots.sql);
        params.push(...mots.params);
    }

    const whereClause = conditions.length > 0
        ? `WHERE ${conditions.join(' AND ')}`
        : '';

    const [rows] = await pool.execute(
        `SELECT p.*,
                c.nom  AS categorie_nom,
                m.nom  AS marque_nom,
                md.nom AS modele_nom,
                u.nom  AS unite_nom,
                u.symbole AS unite_symbole,
                f.nom  AS fournisseur_nom
         FROM produits p
         LEFT JOIN categories  c  ON p.id_categorie  = c.id_categorie
         LEFT JOIN marques     m  ON p.id_marque     = m.id_marque
         LEFT JOIN modeles     md ON p.id_modele     = md.id_modele
         LEFT JOIN unites      u  ON p.id_unite      = u.id_unite
         LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
         ${whereClause}
         ORDER BY p.nom ASC`,
        params
    );

    return rows;
}

    /**
     * ============================================================
     * Pagination (workspace)
     * ============================================================
     */
    static async findPaginated(limit, offset, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findPaginated');
        }

        const limitInt = Math.max(1, Math.min(100, parseInt(limit, 10) || 20));
        const offsetInt = Math.max(0, parseInt(offset, 10) || 0);

        const [rows] = await pool.query(
            `SELECT p.*,
                    c.nom as categorie_nom,
                    m.nom as marque_nom,
                    md.nom as modele_nom,
                    u.nom as unite_nom,
                    u.symbole as unite_symbole,
                    f.nom as fournisseur_nom
             FROM produits p
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN unites u ON p.id_unite = u.id_unite
             LEFT JOIN fournisseurs f ON p.id_fournisseur = f.id_fournisseur
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NULL
             ORDER BY p.nom ASC
             LIMIT ${limitInt} OFFSET ${offsetInt}`,
            [id_utilisateur]
        );
        return rows;
    }
    // ============================================================
    // CORBEILLE : un produit supprimé est seulement caché (date dans supprime_le).
    // Ses ventes, achats et mouvements restent intacts ; on peut le remettre.
    // ============================================================

    /** Met des produits à la corbeille. ids = liste d'id, ou tous = true pour tout le catalogue. */
    static async mettreALaCorbeille({ ids = [], tous = false }, id_utilisateur, par = null) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour mettreALaCorbeille');
        const liste = [...new Set((ids || []).map(Number).filter((n) => n > 0))];
        if (!tous && liste.length === 0) return 0;
        const cond = tous ? '' : ` AND id_produit IN (${liste.map(() => '?').join(',')})`;
        const [r] = await pool.execute(
            `UPDATE produits SET supprime_le = NOW(), supprime_par = ?
             WHERE id_utilisateur = ? AND supprime_le IS NULL${cond}`,
            [par ? String(par).slice(0, 150) : null, id_utilisateur, ...(tous ? [] : liste)]
        );
        return r.affectedRows;
    }

    /** Produits à la corbeille, les plus récents d'abord */
    static async listerCorbeille(id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour listerCorbeille');
        const [rows] = await pool.execute(
            `SELECT p.id_produit, p.nom, p.quantite_stock, p.prix_achat, p.prix_vente, p.supprime_le, p.supprime_par,
                    m.nom AS marque_nom, md.nom AS modele_nom, c.nom AS categorie_nom
             FROM produits p
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN modeles md ON p.id_modele = md.id_modele
             LEFT JOIN categories c ON p.id_categorie = c.id_categorie
             WHERE p.id_utilisateur = ? AND p.supprime_le IS NOT NULL AND p.supprime_definitif = 0
             ORDER BY p.supprime_le DESC, p.nom ASC`,
            [id_utilisateur]
        );
        return rows;
    }

    /** Remet des produits de la corbeille dans le catalogue (ids, ou tous = true) */
    static async restaurer({ ids = [], tous = false }, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour restaurer');
        const liste = [...new Set((ids || []).map(Number).filter((n) => n > 0))];
        if (!tous && liste.length === 0) return 0;
        const cond = tous ? '' : ` AND id_produit IN (${liste.map(() => '?').join(',')})`;
        const [r] = await pool.execute(
            `UPDATE produits SET supprime_le = NULL, supprime_par = NULL
             WHERE id_utilisateur = ? AND supprime_le IS NOT NULL AND supprime_definitif = 0${cond}`,
            [id_utilisateur, ...(tous ? [] : liste)]
        );
        return r.affectedRows;
    }

    /**
     * Vider la corbeille (ids, ou tous = true).
     * Un produit qui figure sur une vente, un achat, une réception ou un retour n'est pas effacé
     * (les factures et bons resteraient sans ligne) : il sort de la corbeille et reste caché pour toujours.
     * Les autres sont effacés, avec leur stock, leurs mouvements et leurs unités de vente.
     * → { effaces, gardes }
     */
    static async viderCorbeille({ ids = [], tous = false }, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour viderCorbeille');
        const liste = [...new Set((ids || []).map(Number).filter((n) => n > 0))];
        if (!tous && liste.length === 0) return { effaces: 0, gardes: 0 };
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const cond = tous ? '' : ` AND id_produit IN (${liste.map(() => '?').join(',')})`;
            const [rows] = await conn.execute(
                `SELECT id_produit FROM produits
                 WHERE id_utilisateur = ? AND supprime_le IS NOT NULL AND supprime_definitif = 0${cond}
                 FOR UPDATE`,
                [id_utilisateur, ...(tous ? [] : liste)]
            );
            const cibles = rows.map((r) => r.id_produit);
            if (!cibles.length) { await conn.commit(); return { effaces: 0, gardes: 0 }; }
            const ph = cibles.map(() => '?').join(',');
            // Documents qui doivent garder leurs lignes
            const DOCUMENTS = ['ligne_commande_vente', 'ligne_commande_achat', 'reception_lignes', 'retour_lignes', 'retour_client_lignes'];
            const [tables] = await conn.query(
                `SELECT TABLE_NAME AS t FROM information_schema.TABLES
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${DOCUMENTS.map(() => '?').join(',')})`,
                DOCUMENTS
            );
            const garder = new Set();
            for (const { t } of tables) {
                const [utilises] = await conn.query(
                    `SELECT DISTINCT id_produit FROM \`${t}\` WHERE id_produit IN (${ph})`, cibles
                );
                utilises.forEach((u) => garder.add(Number(u.id_produit)));
            }
            const aGarder = cibles.filter((id) => garder.has(Number(id)));
            const aEffacer = cibles.filter((id) => !garder.has(Number(id)));
            if (aGarder.length) {
                await conn.query(
                    `UPDATE produits SET supprime_definitif = 1 WHERE id_produit IN (${aGarder.map(() => '?').join(',')})`, aGarder
                );
            }
            if (aEffacer.length) {
                await conn.query(
                    `DELETE FROM produits WHERE id_utilisateur = ? AND id_produit IN (${aEffacer.map(() => '?').join(',')})`,
                    [id_utilisateur, ...aEffacer]
                );
            }
            await conn.commit();
            return { effaces: aEffacer.length, gardes: aGarder.length };
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }
}

export default Produit;