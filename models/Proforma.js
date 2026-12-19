// models/Proforma.js
//
// FACTURES PROFORMA
// Le client envoie sa liste (WhatsApp, appel) ; on lui renvoie une proforma avec les prix.
//  - Rien ne bouge dans le stock tant que le client n'a pas confirmé.
//  - Statuts : en_attente → acceptee (devenue une vente) | refusee | annulee.
//    « Expirée » n'est pas enregistré : une proforma en attente dont la date de validité
//    est passée est affichée « expirée » (on peut encore la prolonger ou la transformer).
//  - À la confirmation, la vente est créée au PRIX DE LA PROFORMA ; le stock est vérifié
//    et retiré à ce moment-là (voir ProformaController.transformer).
import { pool } from '../config/db.js';
import { prochainNumero, prefixeDuMois, estDoublonNumero, attendreUnPeu } from '../utils/numerotation.js';
import { analyserTelephone, formaterTelephone, indicatifDuMagasin } from '../utils/telephone.js';
import { nomUniteLigne } from '../utils/nomUnite.js';

export const VALIDITE_DEFAUT = 7; // jours

const erreur = (message, status = 400, code = null) => Object.assign(new Error(message), { status, code });
const arrondi = (x) => Math.round((Number(x) || 0) * 100) / 100;
const jourIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const texte = (v, max) => {
    const t = String(v ?? '').trim();
    return t ? t.slice(0, max) : null;
};
const dateValide = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(new Date(`${v}T00:00:00`).getTime());

// Statut affiché : « expiree » pour une proforma en attente dont la validité est passée
const SQL_STATUT = `CASE WHEN p.statut = 'en_attente' AND p.date_validite < CURDATE() THEN 'expiree' ELSE p.statut END`;

function formater(r) {
    if (!r) return r;
    return {
        ...r,
        montant_total: Number(r.montant_total) || 0,
        nb_lignes: r.nb_lignes !== undefined ? Number(r.nb_lignes) || 0 : undefined,
        nb_envois: Number(r.nb_envois) || 0,
    };
}

class Proforma {
    // ============================================================
    // LECTURE
    // ============================================================
    static async liste(id_utilisateur, { statut = null, q = null, limit = 50, offset = 0 } = {}) {
        const where = ['p.id_utilisateur = ?'];
        const params = [id_utilisateur];
        if (statut === 'expiree') where.push(`p.statut = 'en_attente' AND p.date_validite < CURDATE()`);
        else if (statut === 'en_attente') where.push(`p.statut = 'en_attente' AND p.date_validite >= CURDATE()`);
        else if (['acceptee', 'refusee', 'annulee'].includes(statut)) {
            where.push('p.statut = ?');
            params.push(statut);
        }
        if (q && String(q).trim()) {
            const t = `%${String(q).trim().replace(/[%_]/g, '\\$&')}%`;
            const chiffres = String(q).replace(/\D/g, '');
            where.push(`(p.numero_proforma LIKE ? OR p.nomclient LIKE ?${chiffres.length >= 4 ? ' OR REPLACE(REPLACE(p.telephone, " ", ""), "+", "") LIKE ?' : ''})`);
            params.push(t, t);
            if (chiffres.length >= 4) params.push(`%${chiffres}%`);
        }
        const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
        const off = Math.max(parseInt(offset, 10) || 0, 0);
        const [rows] = await pool.query(
            `SELECT p.id_proforma, p.numero_proforma, DATE_FORMAT(p.date_proforma, '%Y-%m-%d') AS date_proforma, DATE_FORMAT(p.date_validite, '%Y-%m-%d') AS date_validite, p.id_client, p.nomclient, p.telephone,
                    ${SQL_STATUT} AS statut, p.montant_total, p.notes, p.id_commande_vente, p.numero_commande_vente,
                    p.date_reponse, p.nb_envois, p.date_envoi, p.cree_par_nom, p.date_creation,
                    (SELECT COUNT(*) FROM lignes_proforma l WHERE l.id_proforma = p.id_proforma) AS nb_lignes
               FROM proformas p
              WHERE ${where.join(' AND ')}
              ORDER BY p.date_creation DESC, p.id_proforma DESC
              LIMIT ${lim} OFFSET ${off}`,
            params
        );
        const [[stats]] = await pool.query(
            `SELECT COUNT(*) AS total,
                    SUM(statut = 'en_attente' AND date_validite >= CURDATE()) AS en_attente,
                    SUM(statut = 'en_attente' AND date_validite < CURDATE()) AS expiree,
                    SUM(statut = 'acceptee') AS acceptee,
                    SUM(statut = 'refusee') AS refusee,
                    SUM(statut = 'annulee') AS annulee,
                    COALESCE(SUM(CASE WHEN statut = 'en_attente' AND date_validite >= CURDATE() THEN montant_total END), 0) AS montant_en_attente
               FROM proformas WHERE id_utilisateur = ?`,
            [id_utilisateur]
        );
        const n = (x) => Number(x) || 0;
        return {
            proformas: rows.map(formater),
            stats: {
                total: n(stats.total), en_attente: n(stats.en_attente), expiree: n(stats.expiree), acceptee: n(stats.acceptee),
                refusee: n(stats.refusee), annulee: n(stats.annulee), montant_en_attente: n(stats.montant_en_attente),
            },
        };
    }

    static async get(id_utilisateur, id_proforma, db = pool) {
        const [rows] = await db.query(
            `SELECT p.*, ${SQL_STATUT} AS statut, p.statut AS statut_enregistre,
                    DATE_FORMAT(p.date_proforma, '%Y-%m-%d') AS date_proforma, DATE_FORMAT(p.date_validite, '%Y-%m-%d') AS date_validite
               FROM proformas p WHERE p.id_proforma = ? AND p.id_utilisateur = ?`,
            [id_proforma, id_utilisateur]
        );
        if (!rows[0]) return null;
        // Lignes + stock actuel (pour prévenir avant de transformer en vente)
        const [lignes] = await db.query(
            `SELECT l.id_ligne, l.ordre, l.id_produit, l.id_unite_vente, l.nom_produit, l.nom_unite,
                    l.quantite, l.quantite_base, l.prix_vente, l.remise, l.montant,
                    pr.quantite_stock AS stock_actuel, pr.prix_vente AS prix_produit_actuel,
                    uv.prix_vente AS prix_unite_actuel,
                    ma.nom AS marque, mo.nom AS modele, un.nom AS unite_base,
                    (pr.id_produit IS NULL OR pr.supprime_le IS NOT NULL) AS produit_retire
               FROM lignes_proforma l
               LEFT JOIN produits pr ON pr.id_produit = l.id_produit AND pr.id_utilisateur = ?
               LEFT JOIN unites_vente uv ON uv.id_unite_vente = l.id_unite_vente
               LEFT JOIN marques ma ON ma.id_marque = pr.id_marque
               LEFT JOIN modeles mo ON mo.id_modele = pr.id_modele
               LEFT JOIN unites un ON un.id_unite = pr.id_unite
              WHERE l.id_proforma = ?
              ORDER BY l.ordre, l.id_ligne`,
            [id_utilisateur, id_proforma]
        );
        return {
            ...formater(rows[0]),
            lignes: lignes.map((l) => {
                const qteTotale = (Number(l.quantite) || 0) * (Number(l.quantite_base) || 1);
                const stock = l.stock_actuel === null ? null : Number(l.stock_actuel) || 0;
                const prixActuel = Number(l.id_unite_vente ? l.prix_unite_actuel : l.prix_produit_actuel) || null;
                return {
                    ...l,
                    quantite: Number(l.quantite) || 0,
                    quantite_base: Number(l.quantite_base) || 1,
                    prix_vente: Number(l.prix_vente) || 0,
                    remise: Number(l.remise) || 0,
                    montant: Number(l.montant) || 0,
                    stock_actuel: stock,
                    quantite_totale_base: qteTotale,
                    stock_suffisant: stock !== null && !l.produit_retire && qteTotale <= stock,
                    prix_actuel: prixActuel,
                    prix_a_change: prixActuel !== null && Math.round(prixActuel) !== Math.round(Number(l.prix_vente) || 0),
                    produit_retire: !!l.produit_retire,
                };
            }),
        };
    }

    // ============================================================
    // PRÉPARATION (création / modification)
    // ============================================================
    /**
     * Vérifie le client et les lignes ; calcule prix, unités et montants.
     * remise_max : baisse de prix maximum du rôle (null = pas de limite)
     */
    static async _preparer(db, id_utilisateur, data, { remise_max = null } = {}) {
        // --- Client : téléphone obligatoire (pour envoyer la proforma) ---
        let nomclient = texte(data.nomclient, 150);
        let telephone = texte(data.telephone, 40);
        let id_client = parseInt(data.id_client, 10) || null;
        if (id_client) {
            const [c] = await db.query('SELECT id_client, nom, telephone FROM clients WHERE id_client = ? AND id_utilisateur = ?', [id_client, id_utilisateur]);
            if (!c[0]) id_client = null;
            else {
                nomclient = nomclient || c[0].nom;
                telephone = telephone || c[0].telephone;
            }
        }
        if (!telephone) throw erreur('Le numéro de téléphone du client est obligatoire', 400, 'TELEPHONE_REQUIS');
        const indicatif = String(data.indicatif || '').replace(/\D/g, '') || await indicatifDuMagasin(id_utilisateur, db);
        const a = analyserTelephone(telephone, indicatif);
        if (a.erreur) throw erreur(`Téléphone du client : ${a.erreur}`, 400, 'TELEPHONE_INVALIDE');
        telephone = formaterTelephone(telephone, indicatif);

        // --- Lignes ---
        const lignes = Array.isArray(data.lignes) ? data.lignes : [];
        if (!lignes.length) throw erreur('Ajoutez au moins un produit');
        if (lignes.length > 300) throw erreur('300 produits au maximum par proforma');
        const remiseMax = remise_max === null || remise_max === undefined ? null : parseFloat(remise_max);
        const prets = [];
        let total = 0;
        for (const [i, l] of lignes.entries()) {
            const id_produit = parseInt(l.id_produit, 10);
            const [prod] = await db.query(
                `SELECT id_produit, nom, prix_vente FROM produits
                  WHERE id_produit = ? AND id_utilisateur = ? AND supprime_le IS NULL`,
                [id_produit || 0, id_utilisateur]
            );
            if (!prod[0]) throw erreur(`Produit introuvable (ligne ${i + 1})`, 404);
            const quantite = parseFloat(l.quantite);
            if (!(quantite > 0)) throw erreur(`La quantité de « ${prod[0].nom} » doit être positive`);

            let qteBase = 1;
            let prixCatalogue = parseFloat(prod[0].prix_vente) || 0;
            let nomUnite = texte(l.nom_unite || l.nom_unite_vente, 60);
            let id_unite_vente = parseInt(l.id_unite_vente, 10) || null;
            if (id_unite_vente) {
                const [uv] = await db.query(
                    'SELECT nom, quantite_base, prix_vente FROM unites_vente WHERE id_unite_vente = ? AND id_produit = ? AND actif = TRUE',
                    [id_unite_vente, id_produit]
                );
                if (uv[0]) {
                    qteBase = parseFloat(uv[0].quantite_base) || 1;
                    if (parseFloat(uv[0].prix_vente) > 0) prixCatalogue = parseFloat(uv[0].prix_vente);
                    nomUnite = uv[0].nom || nomUnite;
                } else id_unite_vente = null;
            }
            nomUnite = await nomUniteLigne(db, nomUnite, qteBase, { id_produit });

            let prix = parseFloat(l.prix_vente) || 0;
            if (!(prix > 0)) prix = prixCatalogue;
            if (!(prix > 0)) throw erreur(`Le prix de vente de « ${prod[0].nom} » n'est pas défini`);
            const remise = Math.min(Math.max(parseFloat(l.remise) || 0, 0), 100);
            if (remiseMax !== null && !Number.isNaN(remiseMax) && prixCatalogue > 0) {
                const plancher = Math.ceil(prixCatalogue * (1 - remiseMax / 100));
                if (prix * (1 - remise / 100) < plancher) {
                    throw erreur(
                        `Prix trop bas pour « ${prod[0].nom} » : baisse maximum ${remiseMax.toLocaleString('fr-FR')} %, ` +
                        `soit au moins ${plancher.toLocaleString('fr-FR').replace(/\u202f|\u00a0/g, ' ')} FCFA`,
                        400, 'PRIX_TROP_BAS'
                    );
                }
            }
            const montant = arrondi(quantite * prix * (1 - remise / 100));
            total += montant;
            prets.push({
                ordre: i, id_produit, id_unite_vente, nom_produit: String(prod[0].nom).slice(0, 255), nom_unite: nomUnite,
                quantite, quantite_base: qteBase, prix_vente: arrondi(prix), remise, montant,
            });
        }

        // --- Dates ---
        const aujourdhui = jourIso(new Date());
        const date_proforma = dateValide(data.date_proforma) ? data.date_proforma : aujourdhui;
        let date_validite = dateValide(data.date_validite) ? data.date_validite : null;
        if (!date_validite) {
            const jours = Math.min(Math.max(parseInt(data.validite_jours, 10) || VALIDITE_DEFAUT, 1), 365);
            const d = new Date(`${date_proforma}T00:00:00`);
            d.setDate(d.getDate() + jours);
            date_validite = jourIso(d);
        }
        if (date_validite < date_proforma) throw erreur("La date de validité ne peut pas être avant la date de la proforma");

        return { id_client, nomclient, telephone, notes: texte(data.notes, 500), date_proforma, date_validite, lignes: prets, total: arrondi(total) };
    }

    static async _ecrireLignes(conn, id_proforma, lignes) {
        await conn.query('DELETE FROM lignes_proforma WHERE id_proforma = ?', [id_proforma]);
        for (const l of lignes) {
            await conn.query(
                `INSERT INTO lignes_proforma (id_proforma, ordre, id_produit, id_unite_vente, nom_produit, nom_unite, quantite, quantite_base, prix_vente, remise, montant)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id_proforma, l.ordre, l.id_produit, l.id_unite_vente, l.nom_produit, l.nom_unite, l.quantite, l.quantite_base, l.prix_vente, l.remise, l.montant]
            );
        }
    }

    // ============================================================
    // ÉCRITURE
    // ============================================================
    static async creer(id_utilisateur, data, { remise_max = null, auteur = {} } = {}) {
        const conn = await pool.getConnection();
        try {
            await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
            await conn.beginTransaction();
            const p = await Proforma._preparer(conn, id_utilisateur, data, { remise_max });
            let id_proforma;
            for (let essai = 1; ; essai++) {
                const numero = await prochainNumero({ table: 'proformas', prefixe: prefixeDuMois('PF'), id_utilisateur, db: conn });
                try {
                    const [r] = await conn.query(
                        `INSERT INTO proformas (id_utilisateur, numero_proforma, date_proforma, date_validite, id_client, nomclient, telephone,
                                                statut, montant_total, notes, cree_par_nom, cree_par_id_employe)
                         VALUES (?, ?, ?, ?, ?, ?, ?, 'en_attente', ?, ?, ?, ?)`,
                        [id_utilisateur, numero, p.date_proforma, p.date_validite, p.id_client, p.nomclient, p.telephone,
                         p.total, p.notes, texte(auteur.nom, 150), auteur.id_employe || null]
                    );
                    id_proforma = r.insertId;
                    break;
                } catch (e) {
                    if (!estDoublonNumero(e) || essai >= 15) throw e;
                    await attendreUnPeu();
                }
            }
            await Proforma._ecrireLignes(conn, id_proforma, p.lignes);
            await conn.commit();
            return Proforma.get(id_utilisateur, id_proforma);
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    /** Modifier : seulement une proforma en attente (même expirée : on peut la prolonger) */
    static async modifier(id_utilisateur, id_proforma, data, { remise_max = null } = {}) {
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const [rows] = await conn.query('SELECT statut FROM proformas WHERE id_proforma = ? AND id_utilisateur = ? FOR UPDATE', [id_proforma, id_utilisateur]);
            if (!rows[0]) throw erreur('Proforma introuvable', 404);
            if (rows[0].statut !== 'en_attente') throw erreur('Seule une proforma en attente peut être modifiée', 409);
            const p = await Proforma._preparer(conn, id_utilisateur, data, { remise_max });
            await conn.query(
                `UPDATE proformas SET date_proforma = ?, date_validite = ?, id_client = ?, nomclient = ?, telephone = ?, montant_total = ?, notes = ?
                  WHERE id_proforma = ? AND id_utilisateur = ?`,
                [p.date_proforma, p.date_validite, p.id_client, p.nomclient, p.telephone, p.total, p.notes, id_proforma, id_utilisateur]
            );
            await Proforma._ecrireLignes(conn, id_proforma, p.lignes);
            await conn.commit();
            return Proforma.get(id_utilisateur, id_proforma);
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    /** Refusée par le client, annulée, ou remise en attente (avec, si besoin, une nouvelle date de validité) */
    static async changerStatut(id_utilisateur, id_proforma, statut, { date_validite = null } = {}) {
        if (!['en_attente', 'refusee', 'annulee'].includes(statut)) throw erreur('Statut non valide');
        const p = await Proforma.get(id_utilisateur, id_proforma);
        if (!p) throw erreur('Proforma introuvable', 404);
        if (p.statut_enregistre === 'acceptee') throw erreur('Cette proforma est déjà devenue une vente', 409);
        let validite = p.date_validite;
        if (statut === 'en_attente') {
            if (dateValide(date_validite)) validite = date_validite;
            else if (p.statut === 'expiree' || String(p.date_validite) < jourIso(new Date())) {
                const d = new Date();
                d.setDate(d.getDate() + VALIDITE_DEFAUT);
                validite = jourIso(d);
            }
        }
        await pool.query(
            `UPDATE proformas SET statut = ?, date_validite = ?, date_reponse = ${statut === 'en_attente' ? 'NULL' : 'NOW()'}
              WHERE id_proforma = ? AND id_utilisateur = ?`,
            [statut, validite, id_proforma, id_utilisateur]
        );
        return Proforma.get(id_utilisateur, id_proforma);
    }

    static async noterEnvoi(id_utilisateur, id_proforma) {
        await pool.query('UPDATE proformas SET nb_envois = nb_envois + 1, date_envoi = NOW() WHERE id_proforma = ? AND id_utilisateur = ?', [id_proforma, id_utilisateur]);
    }

    /** Supprimer : jamais une proforma devenue vente (la trace reste) */
    static async supprimer(id_utilisateur, id_proforma) {
        const [rows] = await pool.query('SELECT statut FROM proformas WHERE id_proforma = ? AND id_utilisateur = ?', [id_proforma, id_utilisateur]);
        if (!rows[0]) throw erreur('Proforma introuvable', 404);
        if (rows[0].statut === 'acceptee') throw erreur("Cette proforma est devenue une vente : elle ne peut pas être supprimée", 409);
        await pool.query('DELETE FROM proformas WHERE id_proforma = ? AND id_utilisateur = ?', [id_proforma, id_utilisateur]);
    }

    /** Verrou anti double-clic : réserve la proforma pour la transformation (null si déjà prise) */
    static async reserverTransformation(id_utilisateur, id_proforma) {
        const [r] = await pool.query(
            `UPDATE proformas SET statut = 'acceptee', date_reponse = NOW()
              WHERE id_proforma = ? AND id_utilisateur = ? AND statut = 'en_attente'`,
            [id_proforma, id_utilisateur]
        );
        return r.affectedRows === 1;
    }

    static async annulerReservation(id_utilisateur, id_proforma) {
        await pool.query(
            `UPDATE proformas SET statut = 'en_attente', date_reponse = NULL
              WHERE id_proforma = ? AND id_utilisateur = ? AND statut = 'acceptee' AND id_commande_vente IS NULL`,
            [id_proforma, id_utilisateur]
        );
    }

    static async lierVente(id_utilisateur, id_proforma, vente) {
        await pool.query(
            'UPDATE proformas SET id_commande_vente = ?, numero_commande_vente = ? WHERE id_proforma = ? AND id_utilisateur = ?',
            [vente.id_commande, vente.numero_commande || null, id_proforma, id_utilisateur]
        );
    }
}

export default Proforma;
