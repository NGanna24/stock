// models/Inventaire.js
import { pool } from '../config/db.js';
import { prochainNumero, prefixeDuMois } from '../utils/numerotation.js';
import MouvementStock from './MouvementStock.js';

class Inventaire {
    /**
     * ============================================================
     * Générer une référence unique PAR WORKSPACE
     * ============================================================
     */
    static async genererReference(id_utilisateur, db = pool) {
        return prochainNumero({ table: 'inventaires', prefixe: prefixeDuMois('INV'), id_utilisateur, db });
    }

    /**
     * ============================================================
     * Créer un inventaire (statut = 'planifie')
     * ============================================================
     */
    static async create(data) {
        const {
            libelle,
            date_debut,
            type_inventaire = 'complet',
            notes = null,
            id_utilisateur
        } = data;

        if (!id_utilisateur) throw new Error('id_utilisateur requis');
        if (!libelle || libelle.trim() === '') throw new Error('Le libellé est obligatoire');
        if (!date_debut) throw new Error('La date de début est obligatoire');
        if (!['complet', 'partiel', 'tournant'].includes(type_inventaire)) {
            throw new Error('Type d\'inventaire invalide');
        }

        const connection = await pool.getConnection();
        let connexionRendue = false;
        try {
            await connection.beginTransaction();

            const reference = await this.genererReference(id_utilisateur, connection);

            const [result] = await connection.execute(
                `INSERT INTO inventaires (
                    id_utilisateur, reference, libelle, date_debut,
                    type_inventaire, statut, notes
                ) VALUES (?, ?, ?, ?, ?, 'planifie', ?)`,
                [
                    id_utilisateur,
                    reference,
                    libelle.trim(),
                    date_debut,
                    type_inventaire,
                    notes
                ]
            );

            await connection.commit();
            connection.release(); // rendue au pool AVANT la relecture (sinon blocage quand le pool est plein)
            connexionRendue = true;
            return await this.findById(result.insertId, id_utilisateur);

        } catch (error) {
            if (!connexionRendue) await connection.rollback();
            throw error;
        } finally {
            if (!connexionRendue) connection.release();
        }
    }

    /**
     * ============================================================
     * Démarrer un inventaire (planifie → en_cours)
     * ============================================================
     */
    static async demarrer(id, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour demarrer');

        const connection = await pool.getConnection();
        let connexionRendue = false;
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT * FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?
                 FOR UPDATE`,
                [id, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');
            const inventaire = invRows[0];

            if (inventaire.statut !== 'planifie') {
                throw new Error(`Impossible de démarrer un inventaire avec statut "${inventaire.statut}"`);
            }

            const produitsQuery = `
                SELECT id_produit, nom, quantite_stock
                FROM produits
                WHERE id_utilisateur = ? AND supprime_le IS NULL
                ORDER BY nom ASC
            `;
            const params = [id_utilisateur];

            const [produits] = await connection.execute(produitsQuery, params);

            if (produits.length === 0) {
                throw new Error('Aucun produit à inventorier');
            }

            for (const p of produits) {
                await connection.execute(
                    `INSERT INTO inventaire_lignes (
                        id_inventaire, id_produit,
                        quantite_theorique, quantite_reelle, ecart
                    ) VALUES (?, ?, ?, 0, 0)`,
                    [
                        id,
                        p.id_produit,
                        parseFloat(p.quantite_stock) || 0
                    ]
                );
            }

            await connection.execute(
                `UPDATE inventaires SET statut = 'en_cours'
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );

            await connection.commit();
            connection.release(); // rendue au pool AVANT la relecture (sinon blocage quand le pool est plein)
            connexionRendue = true;
            return await this.findById(id, id_utilisateur);

        } catch (error) {
            if (!connexionRendue) await connection.rollback();
            throw error;
        } finally {
            if (!connexionRendue) connection.release();
        }
    }

    /**
     * ============================================================
     * Saisir la quantité réelle d'une ligne
     * ============================================================
     */
    static async saisirLigne(id_inventaire, id_ligne, quantite_reelle, notes = null, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour saisirLigne');

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT statut FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id_inventaire, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');
            if (invRows[0].statut !== 'en_cours') {
                throw new Error(`Impossible de saisir : inventaire au statut "${invRows[0].statut}"`);
            }

            const qteReelle = parseFloat(quantite_reelle);
            if (isNaN(qteReelle) || qteReelle < 0) {
                throw new Error('La quantité réelle doit être un nombre positif');
            }

            const [ligneRows] = await connection.execute(
                `SELECT il.quantite_theorique, p.quantite_stock
                   FROM inventaire_lignes il
                   LEFT JOIN produits p ON p.id_produit = il.id_produit AND p.id_utilisateur = ?
                  WHERE il.id_ligne = ? AND il.id_inventaire = ?`,
                [id_utilisateur, id_ligne, id_inventaire]
            );
            if (ligneRows.length === 0) throw new Error('Ligne d\'inventaire non trouvée');

            // Théorique = stock au moment du comptage (des ventes ont pu avoir lieu depuis le début)
            const theorique = ligneRows[0].quantite_stock !== null && ligneRows[0].quantite_stock !== undefined
                ? parseFloat(ligneRows[0].quantite_stock) || 0
                : parseFloat(ligneRows[0].quantite_theorique) || 0;
            const ecart = theorique - qteReelle;

            await connection.execute(
                `UPDATE inventaire_lignes
                 SET quantite_theorique = ?,
                     quantite_reelle = ?,
                     ecart = ?,
                     notes = COALESCE(?, notes),
                     date_scannage = NOW()
                 WHERE id_ligne = ?`,
                [theorique, qteReelle, ecart, notes, id_ligne]
            );

            await connection.commit();
            return { id_ligne, quantite_theorique: theorique, quantite_reelle: qteReelle, ecart };

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ============================================================
     * Saisie en masse
     * ============================================================
     */
    static async saisirLignesEnMasse(id_inventaire, lignes, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour saisirLignesEnMasse');

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT statut FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id_inventaire, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');
            if (invRows[0].statut !== 'en_cours') {
                throw new Error(`Inventaire au statut "${invRows[0].statut}"`);
            }

            let count = 0;
            for (const ligne of lignes) {
                const { id_ligne, quantite_reelle, notes = null } = ligne;
                const qteReelle = parseFloat(quantite_reelle);
                if (isNaN(qteReelle) || qteReelle < 0) continue;

                const [lRows] = await connection.execute(
                    `SELECT il.quantite_theorique, p.quantite_stock
                       FROM inventaire_lignes il
                       LEFT JOIN produits p ON p.id_produit = il.id_produit AND p.id_utilisateur = ?
                      WHERE il.id_ligne = ? AND il.id_inventaire = ?`,
                    [id_utilisateur, id_ligne, id_inventaire]
                );
                if (lRows.length === 0) continue;

                // Théorique = stock au moment du comptage
                const theorique = lRows[0].quantite_stock !== null && lRows[0].quantite_stock !== undefined
                    ? parseFloat(lRows[0].quantite_stock) || 0
                    : parseFloat(lRows[0].quantite_theorique) || 0;
                const ecart = theorique - qteReelle;

                await connection.execute(
                    `UPDATE inventaire_lignes
                     SET quantite_theorique = ?, quantite_reelle = ?, ecart = ?,
                         notes = COALESCE(?, notes),
                         date_scannage = NOW()
                     WHERE id_ligne = ?`,
                    [theorique, qteReelle, ecart, notes, id_ligne]
                );
                count++;
            }

            await connection.commit();
            return { success: true, count };

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ============================================================
     * ✅ VALIDER un inventaire
     * ============================================================
     */
    static async valider(id, id_utilisateur, valide_par_nom = null) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour valider');

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT * FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?
                 FOR UPDATE`,
                [id, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');
            const inventaire = invRows[0];

            if (inventaire.statut !== 'en_cours') {
                throw new Error(`Impossible de valider un inventaire au statut "${inventaire.statut}"`);
            }

            const [lignes] = await connection.execute(
                `SELECT * FROM inventaire_lignes
                 WHERE id_inventaire = ? AND date_scannage IS NOT NULL`,
                [id]
            );

            if (lignes.length === 0) {
                throw new Error("Saisissez au moins un produit avant de valider l'inventaire");
            }

            let nbAjustements = 0;
            let valeurEcartTotal = 0;

            for (const ligne of lignes) {
                const theorique = parseFloat(ligne.quantite_theorique) || 0;
                const reelle = parseFloat(ligne.quantite_reelle) || 0;
                const ecart = theorique - reelle;

                // Écart nul : le stock ne bouge pas (il a pu changer depuis le comptage avec des ventes,
                // le remettre au chiffre compté effacerait ces ventes du stock)
                if (Math.abs(ecart) < 0.0001) continue;

                // Sinon on applique l'écart compté au stock ACTUEL (ventes faites après le comptage gardées)
                const [stockRows] = await connection.execute(
                    `SELECT quantite_stock FROM produits WHERE id_produit = ? AND id_utilisateur = ? FOR UPDATE`,
                    [ligne.id_produit, id_utilisateur]
                );
                if (!stockRows.length) continue; // produit supprimé depuis
                const actuel = parseFloat(stockRows[0].quantite_stock) || 0;
                const nouvelle = Math.max(0, actuel - ecart);
                await connection.execute(
                    `UPDATE produits
                     SET quantite_stock = ?,
                         statut = CASE WHEN ? > 0 THEN 'disponible' ELSE 'rupture' END
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [nouvelle, nouvelle, ligne.id_produit, id_utilisateur]
                );

                const quantiteAjustement = nouvelle - actuel;

                const [prodRows] = await connection.execute(
                    `SELECT prix_achat FROM produits WHERE id_produit = ? AND id_utilisateur = ?`,
                    [ligne.id_produit, id_utilisateur]
                );
                const prixAchat = parseFloat(prodRows[0]?.prix_achat) || 0;
                valeurEcartTotal += Math.abs(ecart) * prixAchat;

                const refAjust = `AJU-INV-${id}-${ligne.id_ligne}`;
                const [ajustResult] = await connection.execute(
                    `INSERT INTO ajustements_stock (
                        id_utilisateur, reference, date_ajustement, id_produit,
                        quantite, ancienne_quantite, nouvelle_quantite,
                        motif, notes
                    ) VALUES (?, ?, CURDATE(), ?, ?, ?, ?, 'inventaire', ?)`,
                    [
                        id_utilisateur,
                        refAjust,
                        ligne.id_produit,
                        quantiteAjustement,
                        actuel,
                        nouvelle,
                        `Ajustement suite à inventaire ${inventaire.reference} (écart: ${ecart})`
                    ]
                );
                const id_ajustement = ajustResult.insertId;

                await MouvementStock.enregistrer({
                    id_produit: ligne.id_produit,
                    type_mouvement: 'ajustement',
                    quantite: quantiteAjustement,
                    id_reference: id_ajustement,
                    type_reference: 'ajustement',
                    id_utilisateur,
                    notes: `Inventaire ${inventaire.reference} - Écart ${ecart}`
                }, connection, id_utilisateur);

                nbAjustements++;
            }

            await connection.execute(
                `UPDATE inventaires
                 SET statut = 'termine',
                     date_fin = CURDATE(),
                     date_validation = NOW(),
                     valide_par = ?
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [valide_par_nom || 'Système', id, id_utilisateur]
            );

            await connection.commit();

            return {
                inventaire: await this.findById(id, id_utilisateur),
                nb_ajustements: nbAjustements,
                valeur_ecarts: valeurEcartTotal
            };

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ============================================================
     * Annuler un inventaire
     * ============================================================
     */
    static async annuler(id, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour annuler');

        const connection = await pool.getConnection();
        let connexionRendue = false;
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT statut FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');

            if (!['planifie', 'en_cours'].includes(invRows[0].statut)) {
                throw new Error(`Impossible d'annuler un inventaire "${invRows[0].statut}"`);
            }

            await connection.execute(
                `UPDATE inventaires SET statut = 'annule'
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );

            await connection.commit();
            connection.release(); // rendue au pool AVANT la relecture (sinon blocage quand le pool est plein)
            connexionRendue = true;
            return await this.findById(id, id_utilisateur);

        } catch (error) {
            if (!connexionRendue) await connection.rollback();
            throw error;
        } finally {
            if (!connexionRendue) connection.release();
        }
    }

    /**
     * ============================================================
     * Supprimer un inventaire
     * ============================================================
     */
    static async delete(id, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour delete');

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [invRows] = await connection.execute(
                `SELECT statut FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );
            if (invRows.length === 0) throw new Error('Inventaire non trouvé');

            if (!['planifie', 'annule'].includes(invRows[0].statut)) {
                throw new Error(`Impossible de supprimer un inventaire "${invRows[0].statut}"`);
            }

            await connection.execute(
                `DELETE FROM inventaires
                 WHERE id_inventaire = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );

            await connection.commit();
            return true;

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ============================================================
     * ✅ Récupérer un inventaire avec ses lignes + unités de vente
     *    (VERSION CORRIGÉE avec TOUTES les unités de vente)
     * ============================================================
     */
    static async findById(id, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour findById');

        const [rows] = await pool.execute(
            `SELECT i.*,
                    u.fullname AS utilisateur_nom
             FROM inventaires i
             LEFT JOIN utilisateurs u ON i.id_utilisateur = u.id_utilisateur
             WHERE i.id_inventaire = ?
               AND i.id_utilisateur = ?`,
            [id, id_utilisateur]
        );
        if (rows.length === 0) return null;
        const inventaire = rows[0];

        // ✅ 1. Charger les lignes de base (sans les unités de vente)
        const [lignes] = await pool.execute(
            `SELECT il.*,
                    p.nom AS produit_nom, mdl.nom AS modele_nom,
                    p.id_marque,
                    p.prix_achat,
                    m.nom AS marque_nom,
                    p.id_unite,
                    un.nom AS unite_nom,
                    un.symbole AS unite_symbole
             FROM inventaire_lignes il
             LEFT JOIN produits p ON il.id_produit = p.id_produit
             LEFT JOIN marques m ON p.id_marque = m.id_marque
             LEFT JOIN unites un ON p.id_unite = un.id_unite
            LEFT JOIN modeles mdl ON mdl.id_modele = p.id_modele
            WHERE il.id_inventaire = ?
             ORDER BY p.nom ASC`,
            [id]
        );

        // ✅ 2. Charger TOUTES les unités de vente en UNE requête
        let unitesParProduit = {};
        if (lignes.length > 0) {
            const produitIds = [...new Set(lignes.map(l => l.id_produit))];
            const placeholders = produitIds.map(() => '?').join(',');

            const [allUnites] = await pool.execute(
                `SELECT id_unite_vente, id_produit, nom, quantite_base,
                        prix_vente, prix_achat, est_principal
                 FROM unites_vente
                 WHERE id_produit IN (${placeholders}) AND actif = TRUE
                 ORDER BY est_principal DESC, quantite_base ASC`,
                produitIds
            );

            allUnites.forEach(u => {
                if (!unitesParProduit[u.id_produit]) {
                    unitesParProduit[u.id_produit] = [];
                }
                unitesParProduit[u.id_produit].push({
                    id_unite_vente: u.id_unite_vente,
                    nom: u.nom,
                    quantite_base: parseFloat(u.quantite_base) || 1,
                    prix_vente: parseFloat(u.prix_vente) || 0,
                    prix_achat: parseFloat(u.prix_achat) || 0,
                    est_principal: u.est_principal === 1 || u.est_principal === true,
                });
            });
        }

        // ✅ 3. Attacher les unités à chaque ligne
        inventaire.lignes = lignes.map(l => ({
            ...l,
            unites_vente: unitesParProduit[l.id_produit] || [],
        }));

        // ✅ 4. Résumé calculé
        const nbLignes = lignes.length;
        const nbSaisis = lignes.filter(l => l.date_scannage).length;
        const lignesAvecEcart = lignes.filter(l => parseFloat(l.ecart) !== 0);
        const nbEcarts = lignesAvecEcart.length;

        let valeurEcartTotal = 0;
        let valeurManquant = 0;
        let valeurSurplus = 0;

        lignesAvecEcart.forEach(l => {
            const ecart = parseFloat(l.ecart) || 0;
            const prix = parseFloat(l.prix_achat) || 0;
            const valeur = Math.abs(ecart) * prix;
            valeurEcartTotal += valeur;

            if (ecart > 0) valeurManquant += valeur;
            else valeurSurplus += valeur;
        });

        inventaire.resume = {
            nb_lignes: nbLignes,
            nb_saisis: nbSaisis,
            nb_ecarts: nbEcarts,
            pourcentage_saisi: nbLignes > 0 ? Math.round((nbSaisis / nbLignes) * 100) : 0,
            valeur_ecart_total: valeurEcartTotal,
            valeur_manquant: valeurManquant,
            valeur_surplus: valeurSurplus,
        };

        return inventaire;
    }

    /**
     * ============================================================
     * Récupérer tous les inventaires
     * ============================================================
     */
    static async findAll(filters = {}, id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour findAll');

        let query = `
            SELECT i.*,
                   u.fullname AS utilisateur_nom,
                   (SELECT COUNT(*) FROM inventaire_lignes
                    WHERE id_inventaire = i.id_inventaire) AS nb_lignes,
                   (SELECT COUNT(*) FROM inventaire_lignes
                    WHERE id_inventaire = i.id_inventaire AND ecart <> 0) AS nb_ecarts
            FROM inventaires i
            LEFT JOIN utilisateurs u ON i.id_utilisateur = u.id_utilisateur
            WHERE i.id_utilisateur = ?
        `;
        const params = [id_utilisateur];

        if (filters.statut) {
            query += ' AND i.statut = ?';
            params.push(filters.statut);
        }
        if (filters.type_inventaire) {
            query += ' AND i.type_inventaire = ?';
            params.push(filters.type_inventaire);
        }
        if (filters.date_debut) {
            query += ' AND i.date_debut >= ?';
            params.push(filters.date_debut);
        }
        if (filters.date_fin) {
            query += ' AND i.date_debut <= ?';
            params.push(filters.date_fin);
        }
        if (filters.search) {
            query += ' AND (i.reference LIKE ? OR i.libelle LIKE ?)';
            const s = `%${filters.search}%`;
            params.push(s, s);
        }

        query += ' ORDER BY i.date_creation DESC';

        if (filters.limit) {
            const limit = Math.min(parseInt(filters.limit) || 50, 500);
            query += ` LIMIT ${limit}`;
        }
        if (filters.offset) {
            const offset = Math.max(parseInt(filters.offset) || 0, 0);
            query += ` OFFSET ${offset}`;
        }

        const [rows] = await pool.query(query, params);
        return rows;
    }

    /**
     * ============================================================
     * Statistiques des inventaires
     * ============================================================
     */
    static async getStats(id_utilisateur) {
        if (!id_utilisateur) throw new Error('id_utilisateur requis pour getStats');

        const [rows] = await pool.execute(
            `SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN statut = 'planifie' THEN 1 ELSE 0 END) AS planifie,
                SUM(CASE WHEN statut = 'en_cours' THEN 1 ELSE 0 END) AS en_cours,
                SUM(CASE WHEN statut = 'termine'  THEN 1 ELSE 0 END) AS termine,
                SUM(CASE WHEN statut = 'annule'   THEN 1 ELSE 0 END) AS annule,
                SUM(CASE WHEN DATE(date_creation) = CURDATE() THEN 1 ELSE 0 END) AS aujourdhui
             FROM inventaires
             WHERE id_utilisateur = ?`,
            [id_utilisateur]
        );

        const s = rows[0];
        return {
            total: parseInt(s.total) || 0,
            planifie: parseInt(s.planifie) || 0,
            en_cours: parseInt(s.en_cours) || 0,
            termine: parseInt(s.termine) || 0,
            annule: parseInt(s.annule) || 0,
            aujourdhui: parseInt(s.aujourdhui) || 0
        };
    }
}

export default Inventaire;