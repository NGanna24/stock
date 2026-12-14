// models/CommandeVente.js
import { numeroterRecu } from '../utils/recu.js';
import { pool } from '../config/db.js';
import { prochainNumero, prefixeDuMois, estDoublonNumero, attendreUnPeu } from '../utils/numerotation.js';
import MouvementStock from './MouvementStock.js';
import Client from './Client.js';
import { analyserTelephone, formaterTelephone, indicatifDuMagasin } from '../utils/telephone.js';
import { nomUniteLigne } from '../utils/nomUnite.js';

// Refus « normal » (règle de gestion) : le contrôleur renvoie ce statut HTTP et ce message tel quel.
const erreurMetier = (message, status = 400, code = null) =>
    Object.assign(new Error(message), { status, code });

class CommandeVente {
    /**
     * ============================================================
     * Générer un numéro de commande unique PAR WORKSPACE
     * ============================================================
     */
    static async genererNumero(id_utilisateur, db = pool) {
        // Plus grand numéro du mois + 1 (et non COUNT : une vente supprimée libérait un numéro déjà pris)
        return prochainNumero({ table: 'commandes_vente', prefixe: prefixeDuMois('CV'), id_utilisateur, db });
    }

    /**
     * ============================================================
     * Générer un numéro de facture unique PAR WORKSPACE
     * ============================================================
     */
    static async genererNumeroFacture(id_utilisateur, db = pool) {
        return prochainNumero({ table: 'factures_vente', prefixe: prefixeDuMois('FV'), id_utilisateur, db });
    }

    /**
     * ============================================================
     * ✅ Créer une nouvelle commande client + facture (unités de vente)
     * ============================================================
     * Règles :
     *  - quantite est en UNITÉ DE VENTE (ex: 1 carton)
     *  - quantite_base est le multiplicateur (ex: 12)
     *  - quantite_totale_base = quantite × quantite_base (ex: 12 bidons)
     *  - Le stock est TOUJOURS décrémenté en UNITÉ DE BASE
     *  - prix_vente est le prix de l'unité de vente (ex: 30000 F le carton)
     */
    static async create(data) {
        const connection = await pool.getConnection();
        let connexionRendue = false;
        try {
            // Lecture « validée » : chaque recherche de numéro voit les ventes déjà enregistrées
            // par les autres caisses (indispensable pour reprendre après un doublon de numéro)
            await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
            await connection.beginTransaction();

            const {
                nomclient = null,
                telephone: telephoneSaisi = null,
                indicatif: indicatifChoisi = null,
                date_commande,
                notes,
                id_utilisateur,
                mode_paiement = 'especes',
                date_echeance,
                lignes = []
            } = data;

            if (!id_utilisateur) {
                throw new Error('id_utilisateur requis');
            }
            if (!date_commande) {
                throw new Error('La date de commande est obligatoire');
            }
            if (lignes.length === 0) {
                throw new Error('Au moins un produit est requis');
            }

            // ============================================================
            // 1. VÉRIFICATIONS PRODUITS + CALCUL QUANTITÉS DE BASE
            // ============================================================
            const lignesCalculees = [];

            for (const ligne of lignes) {
                const {
                    id_produit,
                    id_unite_vente = null,
                    nom_unite_vente = 'Unité',
                    quantite_base = 1,
                    quantite,
                    quantite_totale_base = null,
                    prix_vente = 0,
                    remise = 0
                } = ligne;

                // --- Vérifier le produit (workspace) ---
                const [produitRows] = await connection.execute(
                    `SELECT id_produit, nom, quantite_stock, prix_vente
                     FROM produits
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [id_produit, id_utilisateur]
                );

                if (produitRows.length === 0) {
                    throw new Error(`Produit ID ${id_produit} non trouvé`);
                }

                if (!quantite || parseFloat(quantite) <= 0) {
                    throw new Error(`La quantité pour ${produitRows[0].nom} doit être positive`);
                }

                // --- Récupérer quantite_base + prix depuis unites_vente ---
                let qteBase = parseFloat(quantite_base) || 1;
                let prixUnitaire = parseFloat(prix_vente) || 0;
                let remiseLigne = parseFloat(remise) || 0;
                // Prix du catalogue (unité de vente, sinon produit) : gardé sur la ligne pour la trace
                let prixCatalogue = parseFloat(produitRows[0].prix_vente) || 0;

                if (id_unite_vente) {
                    const [uvRows] = await connection.execute(
                        `SELECT quantite_base, prix_vente
                         FROM unites_vente
                         WHERE id_unite_vente = ? AND id_produit = ? AND actif = TRUE`,
                        [id_unite_vente, id_produit]
                    );
                    if (uvRows.length > 0) {
                        qteBase = parseFloat(uvRows[0].quantite_base) || 1;
                        if (parseFloat(uvRows[0].prix_vente) > 0) prixCatalogue = parseFloat(uvRows[0].prix_vente);
                        // Utiliser le prix de l'unité de vente choisie si non fourni
                        if (!prixUnitaire || prixUnitaire === 0) {
                            prixUnitaire = parseFloat(uvRows[0].prix_vente) || 0;
                        }
                    }
                }

                // Si toujours pas de prix, fallback sur produits.prix_vente
                if (!prixUnitaire || prixUnitaire === 0) {
                    prixUnitaire = parseFloat(produitRows[0].prix_vente) || 0;
                }

                if (prixUnitaire <= 0) {
                    throw new Error(`Le prix de vente du produit "${produitRows[0].nom}" n'est pas défini`);
                }

                // --- Baisse de prix maximum du rôle (Rôles et permissions) ---
                const remiseMax = data.remise_max === null || data.remise_max === undefined ? null : parseFloat(data.remise_max);
                if (remiseMax !== null && !Number.isNaN(remiseMax) && prixCatalogue > 0) {
                    const effectif = prixUnitaire * (1 - remiseLigne / 100);
                    const plancher = Math.ceil(prixCatalogue * (1 - remiseMax / 100));
                    if (effectif < plancher - 0.5) {
                        if (data.limiter_prix) {
                            // Vente hors ligne déjà faite : on la garde, au prix le plus bas permis
                            prixUnitaire = plancher;
                            remiseLigne = 0;
                        } else {
                            throw erreurMetier(
                                `Prix trop bas pour « ${produitRows[0].nom} » : baisse maximum ${remiseMax.toLocaleString('fr-FR')} %, ` +
                                `soit au moins ${plancher.toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')} FCFA`,
                                400,
                                'PRIX_TROP_BAS'
                            );
                        }
                    }
                }

                // --- Quantité totale en unité de base ---
                const qteTotaleBase = quantite_totale_base !== null
                    ? parseFloat(quantite_totale_base)
                    : parseFloat(quantite) * qteBase;

                // --- Vérifier le stock en UNITÉ DE BASE ---
                const stockDisponible = parseFloat(produitRows[0].quantite_stock) || 0;
                // Vente faite hors ligne : elle a déjà eu lieu, on l'enregistre même si le stock
                // est devenu insuffisant (le stock peut passer en négatif ; signalé à l'utilisateur)
                if (qteTotaleBase > stockDisponible && !data.autoriser_stock_negatif) {
                    throw new Error(
                        `Stock insuffisant pour "${produitRows[0].nom}". ` +
                        `Disponible: ${stockDisponible} unités de base, Demandé: ${qteTotaleBase} unités de base`
                    );
                }

                lignesCalculees.push({
                    id_produit,
                    id_unite_vente,
                    nom_unite_vente: await nomUniteLigne(connection, nom_unite_vente, qteBase, { id_produit }),
                    quantite_base: qteBase,
                    quantite: parseFloat(quantite),
                    quantite_totale_base: qteTotaleBase,
                    prix_vente: prixUnitaire,
                    remise: remiseLigne,
                    prix_catalogue: prixCatalogue > 0 ? prixCatalogue : null
                });
            }

            // ============================================================
            // 2. GÉNÉRATION DES NUMÉROS
            // ============================================================
            // Numéro = plus grand du mois + 1. Si deux ventes sont validées au même instant,
            // la seconde reçoit « doublon » : on reprend simplement le numéro suivant.
            // Fiche client : retrouvée (ou créée) d'après le client choisi ou le téléphone saisi
            // Téléphone : vérifié selon le pays (celui choisi, sinon celui du magasin) et gardé
            // sous une seule forme lisible « +225 07 07 08 09 10 »
            let telephone = null;
            let indicatif = null;
            if (telephoneSaisi && String(telephoneSaisi).trim()) {
                indicatif = String(indicatifChoisi || '').replace(/\D/g, '') || await indicatifDuMagasin(id_utilisateur, connection);
                const a = analyserTelephone(telephoneSaisi, indicatif);
                if (a.erreur) throw erreurMetier(`Téléphone du client : ${a.erreur}`, 400, 'TELEPHONE_INVALIDE');
                telephone = formaterTelephone(telephoneSaisi, indicatif);
            }
            const fiche = await Client.rattacherVente(connection, id_utilisateur, {
                id_client: data.id_client || null, nomclient, telephone, indicatif,
            });
            const nomVente = nomclient || fiche?.nom || null;
            const telVente = telephone || fiche?.telephone || null;

            let numero_commande;
            let result;
            for (let essai = 1; ; essai++) {
                numero_commande = await this.genererNumero(id_utilisateur, connection);
                try {
                    [result] = await connection.execute(
                        `INSERT INTO commandes_vente (
                            id_utilisateur, numero_commande, date_commande,
                            nomclient, telephone, id_client, statut, montant_total, notes,
                            vendeur_nom, vendeur_id_employe
                        ) VALUES (?, ?, ?, ?, ?, ?, 'en_attente', 0.00, ?, ?, ?)`,
                        [
                            id_utilisateur,
                            numero_commande,
                            date_commande,
                            nomVente,
                            telVente,
                            fiche?.id_client || null,
                            notes || null,
                            data.vendeur?.nom ? String(data.vendeur.nom).slice(0, 150) : null,
                            data.vendeur?.id_employe || null
                        ]
                    );
                    break;
                } catch (err) {
                    if (!estDoublonNumero(err) || essai >= 15) throw err;
                    await attendreUnPeu();
                }
            }

            const id_commande = result.insertId;
            let montant_total = 0;

            // ============================================================
            // 4. TRAITEMENT DES LIGNES + SORTIE STOCK
            // ============================================================
            for (const lc of lignesCalculees) {
                // --- Insérer la ligne AVEC les infos d'unité ---
await connection.execute(
    `INSERT INTO ligne_commande_vente (
        id_commande, id_produit,
        id_unite_vente, nom_unite_vente, quantite_base,
        quantite, prix_vente, remise, prix_catalogue
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
        id_commande,
        lc.id_produit,
        lc.id_unite_vente,
        lc.nom_unite_vente,
        lc.quantite_base,
        lc.quantite,
        lc.prix_vente,
        lc.remise,
        lc.prix_catalogue
    ]
);

                const montant_ligne = lc.quantite * lc.prix_vente * (1 - lc.remise / 100);
                montant_total += montant_ligne;

                // --- Récupérer stock actuel ---
                const [stockRows] = await connection.execute(
                    `SELECT quantite_stock FROM produits
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [lc.id_produit, id_utilisateur]
                );
                const ancienne_qte = parseFloat(stockRows[0]?.quantite_stock) || 0;

                // ✅ DÉCRÉMENTER EN UNITÉ DE BASE (12 bidons, pas 1 carton)
                const nouvelle_qte = ancienne_qte - lc.quantite_totale_base;

                await connection.execute(
                    `UPDATE produits SET quantite_stock = ?
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [nouvelle_qte, lc.id_produit, id_utilisateur]
                );

                // --- Mise à jour statut produit ---
                const nouveauStatut = nouvelle_qte <= 0 ? 'rupture' : 'disponible';
                await connection.execute(
                    `UPDATE produits SET statut = ?
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [nouveauStatut, lc.id_produit, id_utilisateur]
                );

                // --- Sortie stock AVEC unité ---
                const ref_sortie = `SORTIE-VENTE-${Date.now()}-${lc.id_produit}-${Math.random().toString(36).slice(2, 7)}`;
                await connection.execute(
                    `INSERT INTO sorties_stock (
                        id_utilisateur, reference, date_sortie, id_produit,
                        id_unite_vente, nom_unite_vente, quantite_base,
                        quantite, quantite_totale_base,
                        type_sortie, id_commande_vente, notes
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'vente', ?, ?)`,
                    [
                        id_utilisateur,
                        ref_sortie,
                        date_commande,
                        lc.id_produit,
                        lc.id_unite_vente,
                        lc.nom_unite_vente,
                        lc.quantite_base,
                        lc.quantite,              // 1 carton
                        lc.quantite_totale_base,  // 12 bidons
                        id_commande,
                        `Vente ${numero_commande}`
                    ]
                );

                // --- Mouvement centralisé (en unité de base) ---
                await MouvementStock.enregistrer({
                    id_produit: lc.id_produit,
                    type_mouvement: 'sortie',
                    quantite: lc.quantite_totale_base,   // ✅ 12 bidons
                    id_reference: id_commande,
                    type_reference: 'vente',
                    id_utilisateur,
                    notes: `Vente ${numero_commande} - ${lc.quantite} ${lc.nom_unite_vente}`
                }, connection, id_utilisateur);
            }

            // ============================================================
            // 5. MISE À JOUR MONTANT TOTAL
            // ============================================================
            // FCFA : pas de centimes (une remise en % peut en créer)
            montant_total = Math.round(montant_total);
            await connection.execute(
                `UPDATE commandes_vente SET montant_total = ?
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [montant_total, id_commande, id_utilisateur]
            );

            // ============================================================
            // 6. CRÉATION DE LA FACTURE
            // ============================================================
            const date_echeance_facture = date_echeance
                || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

            for (let essai = 1; ; essai++) {
                const numero_facture = await this.genererNumeroFacture(id_utilisateur, connection);
                try {
                    await connection.execute(
                        `INSERT INTO factures_vente (
                            id_utilisateur, numero_facture, date_facture, date_echeance,
                            id_commande, montant_total, statut, mode_paiement, notes
                        ) VALUES (?, ?, ?, ?, ?, ?, 'en_attente', ?, ?)`,
                        [
                            id_utilisateur,
                            numero_facture,
                            date_commande,
                            date_echeance_facture,
                            id_commande,
                            montant_total,
                            mode_paiement || 'especes',
                            notes || `Facture pour commande ${numero_commande}`
                        ]
                    );
                    break;
                } catch (err) {
                    if (!estDoublonNumero(err) || essai >= 15) throw err;
                    await attendreUnPeu();
                }
            }

            await connection.commit();
            connection.release(); // rendue au pool AVANT la relecture (sinon blocage quand le pool est plein)
            connexionRendue = true;
            return await this.findById(id_commande, id_utilisateur);

        } catch (error) {
            if (!connexionRendue) await connection.rollback();
            throw error;
        } finally {
            if (!connexionRendue) connection.release();
        }
    }

        /**
         * ============================================================
         * ✅ Récupérer une commande par ID (avec unités de vente)
         * ✅ AJOUT : total_paye calculé via sous-requête + fallback JS
         * ============================================================
         */
        static async findById(id, id_utilisateur) {
            if (!id_utilisateur) {
                throw new Error('id_utilisateur requis pour findById');
            }
    
            try {
                const [rows] = await pool.execute(
                    `SELECT cv.*,
                            u.fullname as utilisateur_nom,
                            fv.id_facture,
                            fv.numero_facture,
                            fv.date_facture,
                            fv.date_echeance,
                            fv.statut as statut_facture,
                            fv.mode_paiement,
                            fv.montant_total as montant_facture,
                            -- ✅ AJOUT : total_paye calculé
                            COALESCE((
                                SELECT SUM(p.montant)
                                FROM paiements p
                                WHERE p.id_facture = fv.id_facture
                                  AND p.id_utilisateur = cv.id_utilisateur
                            ), 0) AS total_paye
                     FROM commandes_vente cv
                     LEFT JOIN utilisateurs u ON cv.id_utilisateur = u.id_utilisateur
                     LEFT JOIN factures_vente fv ON cv.id_commande = fv.id_commande
                     WHERE cv.id_commande = ?
                       AND cv.id_utilisateur = ?`,
                    [id, id_utilisateur]
                );
    
                if (rows.length === 0) return null;
                const commande = rows[0];
    
                // ✅ Lignes avec unités de vente
                const [lignes] = await pool.execute(
                    `SELECT lcv.*,
                            p.nom as produit_nom,
                            p.id_marque,
                            m.nom as marque_nom,
                            md.nom as modele_nom,
                            p.id_unite,
                            u.symbole as unite_symbole,
                            u.nom as unite_nom,
                            uv.nom as unite_vente_nom,
                            uv.quantite_base as unite_vente_quantite_base
                     FROM ligne_commande_vente lcv
                     LEFT JOIN produits p ON lcv.id_produit = p.id_produit
                     LEFT JOIN marques m ON p.id_marque = m.id_marque
                     LEFT JOIN modeles md ON p.id_modele = md.id_modele
                     LEFT JOIN unites u ON p.id_unite = u.id_unite
                     LEFT JOIN unites_vente uv ON lcv.id_unite_vente = uv.id_unite_vente
                     WHERE lcv.id_commande = ?`,
                    [id]
                );
    
                commande.lignes = lignes.map(l => ({
                    ...l,
                    nom_unite_vente: l.nom_unite_vente || l.unite_vente_nom || l.unite_nom || 'Unité',
                    quantite_base: parseFloat(l.quantite_base) || 1,
                    quantite_totale_base: parseFloat(l.quantite_totale_base)
                        || (parseFloat(l.quantite) * (parseFloat(l.quantite_base) || 1))
                }));
    
                // Paiements
                const [paiements] = await pool.execute(
                    `SELECT p.*
                     FROM paiements p
                     INNER JOIN factures_vente fv ON p.id_facture = fv.id_facture
                     WHERE fv.id_commande = ? AND p.id_utilisateur = ?
                     ORDER BY p.date_paiement DESC`,
                    [id, id_utilisateur]
                );
    
                commande.paiements = paiements;
    
                // ✅ Filet de sécurité : recalcul si la sous-requête n'a rien renvoyé
                if (commande.total_paye === undefined || commande.total_paye === null) {
                    commande.total_paye = paiements.reduce(
                        (sum, p) => sum + (parseFloat(p.montant) || 0),
                        0
                    );
                } else {
                    commande.total_paye = parseFloat(commande.total_paye) || 0;
                }
    
                return commande;
    
            } catch (error) {
                console.error('❌ Error finding commande vente by ID:', error);
                throw error;
            }
        }
    
        /**
         * ============================================================
         * Récupérer toutes les commandes avec filtres (par workspace)
         * ✅ AJOUT : total_paye calculé via sous-requête
         * ============================================================
         */
        static async findAll(filters = {}, id_utilisateur) {
            if (!id_utilisateur) {
                throw new Error('id_utilisateur requis pour findAll');
            }
    
            try {
                let query = `
                    SELECT cv.*,
                           u.fullname as utilisateur_nom,
                           fv.id_facture,
                           fv.numero_facture,
                           fv.date_facture,
                           fv.date_echeance,
                           fv.statut as statut_facture,
                           fv.mode_paiement,
                           fv.montant_total as montant_facture,
                           -- ✅ AJOUT : total_paye calculé pour chaque commande
                           COALESCE((
                               SELECT SUM(p.montant)
                               FROM paiements p
                               WHERE p.id_facture = fv.id_facture
                                 AND p.id_utilisateur = cv.id_utilisateur
                           ), 0) AS total_paye
                    FROM commandes_vente cv
                    LEFT JOIN utilisateurs u ON cv.id_utilisateur = u.id_utilisateur
                    LEFT JOIN factures_vente fv ON cv.id_commande = fv.id_commande
                    WHERE cv.id_utilisateur = ?
                `;
                const params = [id_utilisateur];
    
                if (filters.search) {
                    query += ` AND (cv.numero_commande LIKE ?
                                OR cv.nomclient LIKE ?
                                OR cv.telephone LIKE ?
                                OR fv.numero_facture LIKE ?)`;
                    const s = `%${filters.search}%`;
                    params.push(s, s, s, s);
                }
    
                if (filters.statut) {
                    query += ' AND cv.statut = ?';
                    params.push(filters.statut);
                }
    
                if (filters.date_debut) {
                    query += ' AND cv.date_commande >= ?';
                    params.push(filters.date_debut);
                }
    
                if (filters.date_fin) {
                    query += ' AND cv.date_commande <= ?';
                    params.push(filters.date_fin);
                }
    
                query += ' ORDER BY cv.date_commande DESC, cv.id_commande DESC';
    
                if (filters.limit) {
                    const limit = Math.min(parseInt(filters.limit) || 50, 500);
                    query += ` LIMIT ${limit}`;
                }
    
                if (filters.offset) {
                    const offset = Math.max(parseInt(filters.offset) || 0, 0);
                    query += ` OFFSET ${offset}`;
                }
    
                const [rows] = await pool.query(query, params);
    
                // ✅ Normalisation numérique
                return rows.map(r => ({
                    ...r,
                    total_paye: parseFloat(r.total_paye) || 0,
                    montant_total: parseFloat(r.montant_total) || 0,
                }));
    
            } catch (error) {
                console.error('❌ Error finding commandes vente:', error);
                throw error;
            }
        }

    /**
     * ============================================================
     * Récupérer toutes les commandes avec filtres (par workspace)
     * ============================================================
     */



    /**
     * ============================================================
     * Récupérer les commandes par statut
     * ============================================================
     */
    static async findByStatut(statut, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByStatut');
        }

        try {
            const [rows] = await pool.execute(
                `SELECT cv.*
                 FROM commandes_vente cv
                 WHERE cv.statut = ?
                   AND cv.id_utilisateur = ?
                 ORDER BY cv.date_commande DESC`,
                [statut, id_utilisateur]
            );
            return rows;
        } catch (error) {
            console.error('❌ Error finding by statut:', error);
            throw error;
        }
    }

    /**
     * ============================================================
     * Récupérer les commandes d'un client par téléphone
     * ============================================================
     */
    static async findByTelephone(telephone, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour findByTelephone');
        }

        try {
            const [rows] = await pool.execute(
                `SELECT cv.*, u.fullname as utilisateur_nom
                 FROM commandes_vente cv
                 LEFT JOIN utilisateurs u ON cv.id_utilisateur = u.id_utilisateur
                 WHERE cv.telephone = ?
                   AND cv.id_utilisateur = ?
                 ORDER BY cv.date_commande DESC`,
                [telephone, id_utilisateur]
            );
            return rows;
        } catch (error) {
            console.error('❌ Error finding by telephone:', error);
            throw error;
        }
    }

    /**
     * ============================================================
     * Mettre à jour le statut d'une commande
     * ============================================================
     */
    static async updateStatut(id, statut, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour updateStatut');
        }

        const statutsValides = ['en_attente', 'confirmee', 'en_preparation', 'expediee', 'livree', 'annulee'];
        if (!statutsValides.includes(statut)) {
            throw new Error('Statut invalide');
        }

        try {
            const [result] = await pool.execute(
                `UPDATE commandes_vente SET statut = ?
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [statut, id, id_utilisateur]
            );
            return result.affectedRows > 0;
        } catch (error) {
            console.error('❌ Error updating statut:', error);
            throw error;
        }
    }

    /**
     * ============================================================
     * Mettre à jour le statut d'une facture
     * ============================================================
     */
    static async updateFactureStatut(id_commande, statut, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour updateFactureStatut');
        }

        const statutsValides = ['en_attente', 'payee', 'partiellement_payee', 'en_retard', 'annulee'];
        if (!statutsValides.includes(statut)) {
            throw new Error('Statut de facture invalide');
        }

        try {
            const [result] = await pool.execute(
                `UPDATE factures_vente SET statut = ?
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [statut, id_commande, id_utilisateur]
            );
            return result.affectedRows > 0;
        } catch (error) {
            console.error('❌ Error updating facture statut:', error);
            throw error;
        }
    }

    /**
     * ============================================================
     * Ajouter un paiement sur une facture existante
     * ============================================================
     */
    static async addPaiement(idCommande, paiementData, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour addPaiement');
        }

        const connection = await pool.getConnection();
        let connexionRendue = false;
        try {
            await connection.beginTransaction();

            const {
                id_facture,
                date_paiement,
                montant,
                mode_paiement,
                note,
                reference
            } = paiementData;

            // Vérifier la commande
            const [commandeRows] = await connection.execute(
                `SELECT id_commande, numero_commande
                 FROM commandes_vente
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [idCommande, id_utilisateur]
            );
            if (commandeRows.length === 0) {
                throw new Error('Commande non trouvée');
            }

            // Récupérer la facture
            let factureId = id_facture;
            if (!factureId) {
                const [factureRows] = await connection.execute(
                    `SELECT id_facture, montant_total, statut
                     FROM factures_vente
                     WHERE id_commande = ? AND id_utilisateur = ?
                     ORDER BY date_creation DESC LIMIT 1`,
                    [idCommande, id_utilisateur]
                );
                if (factureRows.length === 0) {
                    throw new Error('Aucune facture trouvée pour cette commande.');
                }
                factureId = factureRows[0].id_facture;
                if (factureRows[0].statut === 'payee') {
                    throw new Error('Cette facture est déjà payée');
                }
            }

            const [factureRows] = await connection.execute(
                `SELECT id_facture, montant_total, statut
                 FROM factures_vente
                 WHERE id_facture = ? AND id_utilisateur = ?`,
                [factureId, id_utilisateur]
            );
            if (factureRows.length === 0) {
                throw new Error('Facture non trouvée');
            }
            const montantFacture = parseFloat(factureRows[0].montant_total) || 0;

            const [paiementRows] = await connection.execute(
                `SELECT COALESCE(SUM(montant), 0) as total_paye
                 FROM paiements
                 WHERE id_facture = ? AND id_utilisateur = ?`,
                [factureId, id_utilisateur]
            );
            const totalPaye = parseFloat(paiementRows[0].total_paye) || 0;
            const soldeRestant = montantFacture - totalPaye;

            if (parseFloat(montant) <= 0) {
                throw new Error('Le montant du paiement doit être supérieur à 0');
            }
            if (parseFloat(montant) > soldeRestant + 0.999) { // moins de 1 FCFA d'écart : accepté
                throw new Error(`Le paiement (${montant}) dépasse le solde restant (${soldeRestant})`);
            }

            const [result] = await connection.execute(
                `INSERT INTO paiements (
                    id_utilisateur, id_facture, date_paiement, montant,
                    mode_paiement, note, reference
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    id_utilisateur,
                    factureId,
                    date_paiement,
                    montant,
                    mode_paiement || 'especes',
                    note || null,
                    reference || null
                ]
            );

            const id_paiement = result.insertId;
            // Numéro de reçu fixe (REC-000001…)
            if (parseFloat(montant) > 0 && mode_paiement !== 'avoir') await numeroterRecu(connection, id_utilisateur, id_paiement);

            const nouveauTotalPaye = totalPaye + parseFloat(montant);
            let nouveauStatut = 'en_attente';
            if (nouveauTotalPaye >= montantFacture - 0.999) { // reste < 1 FCFA = payée
                nouveauStatut = 'payee';
            } else if (nouveauTotalPaye > 0) {
                nouveauStatut = 'partiellement_payee';
            }

            await connection.execute(
                `UPDATE factures_vente SET statut = ?
                 WHERE id_facture = ? AND id_utilisateur = ?`,
                [nouveauStatut, factureId, id_utilisateur]
            );

            await connection.commit();
            connection.release(); // rendue au pool avant la relecture (sinon blocage quand le pool est plein)
            connexionRendue = true;

            // Récupérer le paiement inséré (via pool, plus sûr)
            const [paiement] = await pool.execute(
                `SELECT p.*, u.fullname as utilisateur_nom,
                        DATE_FORMAT(p.date_paiement, '%d/%m/%Y') as date_paiement_formatee
                 FROM paiements p
                 LEFT JOIN utilisateurs u ON p.id_utilisateur = u.id_utilisateur
                 WHERE p.id_paiement = ?`,
                [id_paiement]
            );

            return paiement[0];

        } catch (error) {
            if (!connexionRendue) await connection.rollback();
            throw error;
        } finally {
            if (!connexionRendue) connection.release();
        }
    }

    /**
     * ============================================================
     * Statistiques des ventes (par workspace)
     * ============================================================
     */
    static async getStats(id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour getStats');
        }

        try {
            const [rows] = await pool.execute(
                `SELECT
                    COUNT(*) as total_commandes,
                    SUM(CASE WHEN statut = 'en_attente'     THEN 1 ELSE 0 END) as en_attente,
                    SUM(CASE WHEN statut = 'confirmee'      THEN 1 ELSE 0 END) as confirmee,
                    SUM(CASE WHEN statut = 'en_preparation' THEN 1 ELSE 0 END) as en_preparation,
                    SUM(CASE WHEN statut = 'expediee'       THEN 1 ELSE 0 END) as expediee,
                    SUM(CASE WHEN statut = 'livree'         THEN 1 ELSE 0 END) as livree,
                    SUM(CASE WHEN statut = 'annulee'        THEN 1 ELSE 0 END) as annulee,
                    COALESCE(SUM(montant_total), 0) as total_chiffre_affaires,
                    COALESCE(AVG(montant_total), 0) as panier_moyen
                 FROM commandes_vente
                 WHERE id_utilisateur = ?`,
                [id_utilisateur]
            );

            const stats = rows[0];
            return {
                total_commandes: parseInt(stats.total_commandes) || 0,
                en_attente: parseInt(stats.en_attente) || 0,
                confirmee: parseInt(stats.confirmee) || 0,
                en_preparation: parseInt(stats.en_preparation) || 0,
                expediee: parseInt(stats.expediee) || 0,
                livree: parseInt(stats.livree) || 0,
                annulee: parseInt(stats.annulee) || 0,
                total_chiffre_affaires: parseFloat(stats.total_chiffre_affaires) || 0,
                panier_moyen: parseFloat(stats.panier_moyen) || 0
            };
        } catch (error) {
            console.error('❌ Error getting stats:', error);
            throw error;
        }
    }

    /**
     * ============================================================
     * ✅ Annuler une commande + réintégrer le stock (unités de base)
     * ============================================================
     */
    static async annuler(id, id_utilisateur, { peutRembourser = true } = {}) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour annuler');
        }

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // Vérifier la commande (verrouillée : deux annulations simultanées
            // remettraient le stock deux fois)
            const [rows] = await connection.execute(
                `SELECT cv.statut, cv.numero_commande,
                        (SELECT COALESCE(SUM(p.montant), 0) FROM paiements p
                          JOIN factures_vente f ON f.id_facture = p.id_facture
                          WHERE f.id_commande = cv.id_commande AND p.id_utilisateur = cv.id_utilisateur) AS paye,
                        (SELECT COUNT(*) FROM retours_clients rc
                          WHERE rc.id_commande_vente = cv.id_commande) AS nb_retours
                 FROM commandes_vente cv
                 WHERE cv.id_commande = ? AND cv.id_utilisateur = ?
                 FOR UPDATE`,
                [id, id_utilisateur]
            );

            if (rows.length === 0) {
                throw erreurMetier('Commande non trouvée', 404);
            }
            const c = rows[0];
            if (c.statut === 'livree') {
                throw erreurMetier('Une commande livrée ne peut pas être annulée : faites un retour client');
            }
            if (c.statut === 'annulee') {
                throw erreurMetier('Cette commande est déjà annulée');
            }
            // Vente déjà encaissée : l'annulation est permise, mais l'argent reçu est
            // rendu par un remboursement enregistré (sinon la recette resterait comptée
            // pour une vente qui n'existe plus). Réservé au patron et aux managers,
            // car de l'argent sort de la caisse.
            const paye = parseFloat(c.paye) || 0;
            if (paye > 0.009 && !peutRembourser) {
                throw erreurMetier(
                    `La vente ${c.numero_commande} a déjà été encaissée : seuls le patron ou un manager peuvent l'annuler (le client sera remboursé)`,
                    403, 'ANNULATION_RESERVEE'
                );
            }

            // ✅ Récupérer les lignes avec quantite_totale_base
            const [lignes] = await connection.execute(
                `SELECT id_produit, quantite, quantite_totale_base, quantite_retournee_base,
                        id_unite_vente, nom_unite_vente
                 FROM ligne_commande_vente
                 WHERE id_commande = ?`,
                [id]
            );

            for (const ligne of lignes) {
                // ✅ Réintégrer la quantité en UNITÉ DE BASE
                const qteVendue = parseFloat(ligne.quantite_totale_base)
                    || parseFloat(ligne.quantite)
                    || 0;
                // Les articles déjà rapportés par un retour client sont déjà revenus en stock
                const qteBase = Math.max(0, qteVendue - (parseFloat(ligne.quantite_retournee_base) || 0));
                if (qteBase <= 0) continue;

                const [stockRows] = await connection.execute(
                    `SELECT quantite_stock FROM produits
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [ligne.id_produit, id_utilisateur]
                );
                const ancienne = parseFloat(stockRows[0]?.quantite_stock) || 0;
                const nouvelle = ancienne + qteBase;

                await connection.execute(
                    `UPDATE produits SET quantite_stock = ?
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [nouvelle, ligne.id_produit, id_utilisateur]
                );

                // Mise à jour statut produit
                const nouveauStatut = nouvelle <= 0 ? 'rupture' : 'disponible';
                await connection.execute(
                    `UPDATE produits SET statut = ?
                     WHERE id_produit = ? AND id_utilisateur = ?`,
                    [nouveauStatut, ligne.id_produit, id_utilisateur]
                );

                // Mouvement d'entrée (en unité de base)
                await MouvementStock.enregistrer({
                    id_produit: ligne.id_produit,
                    type_mouvement: 'entree',
                    quantite: qteBase,   // ✅ 12 bidons
                    id_reference: id,
                    type_reference: 'vente_annulee',
                    id_utilisateur,
                    notes: `Annulation commande ${id}`
                }, connection, id_utilisateur);
            }

            // Rembourser ce qui a été encaissé, mode par mode (espèces rendues en
            // espèces, Mobile Money en Mobile Money…) : la caisse et les recettes
            // retombent juste. Les remboursements des retours déjà faits sont déduits.
            let rembourse = 0;
            if (paye > 0.009) {
                const [parMode] = await connection.execute(
                    `SELECT p.mode_paiement, p.id_facture, SUM(p.montant) AS net
                     FROM paiements p
                     JOIN factures_vente f ON f.id_facture = p.id_facture
                     WHERE f.id_commande = ? AND p.id_utilisateur = ?
                       AND p.mode_paiement <> 'avoir'   -- part de retour déduite : rien à rendre
                     GROUP BY p.id_facture, p.mode_paiement
                     HAVING SUM(p.montant) > 0.009`,
                    [id, id_utilisateur]
                );
                for (const m of parMode) {
                    const montant = Math.round(parseFloat(m.net) * 100) / 100;
                    await connection.execute(
                        `INSERT INTO paiements (
                            id_utilisateur, id_facture, date_paiement,
                            montant, mode_paiement, note, reference
                        ) VALUES (?, ?, CURDATE(), ?, ?, ?, ?)`,
                        [
                            id_utilisateur, m.id_facture, -montant, m.mode_paiement || 'especes',
                            `Remboursement annulation ${c.numero_commande}`, c.numero_commande
                        ]
                    );
                    rembourse += montant;
                }
            }

            // Mettre à jour statut commande
            await connection.execute(
                `UPDATE commandes_vente SET statut = 'annulee'
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );

            // Mettre à jour statut facture
            await connection.execute(
                `UPDATE factures_vente SET statut = 'annulee'
                 WHERE id_commande = ? AND id_utilisateur = ?`,
                [id, id_utilisateur]
            );

            await connection.commit();
            return { rembourse: Math.round(rembourse * 100) / 100 };

        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ============================================================
     * Supprimer une commande (seulement si en attente)
     * ============================================================
     */
    static async delete(id, id_utilisateur) {
        if (!id_utilisateur) {
            throw new Error('id_utilisateur requis pour delete');
        }

        const [rows] = await pool.execute(
            `SELECT cv.statut, cv.numero_commande,
                    (SELECT COALESCE(SUM(p.montant), 0) FROM paiements p
                      JOIN factures_vente f ON f.id_facture = p.id_facture
                      WHERE f.id_commande = cv.id_commande AND p.id_utilisateur = cv.id_utilisateur) AS paye,
                    (SELECT COUNT(*) FROM retours_clients rc WHERE rc.id_commande_vente = cv.id_commande) AS nb_retours
             FROM commandes_vente cv
             WHERE cv.id_commande = ? AND cv.id_utilisateur = ?`,
            [id, id_utilisateur]
        );

        if (rows.length === 0) {
            throw new Error('Commande non trouvée');
        }
        const c = rows[0];
        if (c.statut !== 'en_attente' && c.statut !== 'annulee') {
            throw erreurMetier(`Impossible de supprimer une commande ${c.statut}`);
        }
        // Une vente déjà encaissée ne se supprime pas : l'argent reçu disparaîtrait des recettes
        // et de la caisse. Il faut l'annuler (le stock revient) puis rembourser si besoin.
        if (parseFloat(c.paye) > 0.009) {
            throw erreurMetier(`La vente ${c.numero_commande} a déjà été encaissée : elle ne peut pas être supprimée. Annulez-la : les articles reviennent en stock et le client est remboursé.`, 409, 'VENTE_ENCAISSEE');
        }
        if (parseInt(c.nb_retours, 10) > 0) {
            throw erreurMetier(`La vente ${c.numero_commande} a des retours clients : elle ne peut pas être supprimée`, 409, 'VENTE_AVEC_RETOURS');
        }

        // Remettre le stock (comme une annulation), puis supprimer la facture et la vente.
        // Avant : la vente disparaissait mais le stock vendu n'était jamais rendu,
        // et la facture restait (sans vente) avec ses paiements.
        if (c.statut === 'en_attente') {
            await this.annuler(id, id_utilisateur);
        }

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            await connection.execute(
                'DELETE FROM factures_vente WHERE id_commande = ? AND id_utilisateur = ?',
                [id, id_utilisateur]
            );
            const [result] = await connection.execute(
                'DELETE FROM commandes_vente WHERE id_commande = ? AND id_utilisateur = ?',
                [id, id_utilisateur]
            );
            await connection.commit();
            return result.affectedRows > 0;
        } catch (error) {
            await connection.rollback();
            console.error('❌ Error deleting commande:', error);
            throw error;
        } finally {
            connection.release();
        }
    }

        /**
 * ============================================================
 * 🔍 Rechercher des clients à partir de l'historique des ventes
 * ============================================================
 * Retourne les clients distincts (nom + téléphone) ayant déjà
 * commandé dans ce workspace, filtrés par nom ou téléphone.
 */
static async searchClientsHistorique(query, id_utilisateur, limit = 10) {
    if (!id_utilisateur) {
        throw new Error('id_utilisateur requis pour searchClientsHistorique');
    }

    const trimmed = (query || '').trim();
    if (trimmed.length < 2) return [];

    const like = `%${trimmed}%`;
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 20);

    const [rows] = await pool.execute(
        `SELECT
            nomclient AS nom,
            telephone,
            COUNT(*) AS nb_commandes,
            MAX(date_commande) AS derniere_vente,
            SUM(montant_total) AS chiffre_affaires
         FROM commandes_vente
         WHERE id_utilisateur = ?
           AND statut != 'annulee'
           AND nomclient IS NOT NULL
           AND nomclient != ''
           AND (nomclient LIKE ? OR telephone LIKE ? OR REPLACE(REPLACE(telephone, ' ', ''), '+', '') LIKE ?)
         GROUP BY nomclient, telephone
         ORDER BY
            derniere_vente DESC,
            nb_commandes DESC
         LIMIT ${safeLimit}`,
        [id_utilisateur, like, like, `%${trimmed.replace(/\D/g, '') || trimmed}%`]
    );

    return rows.map((r) => ({
        nom: r.nom,
        telephone: r.telephone || '',
        nb_commandes: parseInt(r.nb_commandes) || 0,
        derniere_vente: r.derniere_vente,
        chiffre_affaires: parseFloat(r.chiffre_affaires) || 0,
    }));
}
}

export default CommandeVente;