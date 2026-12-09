// Services/NettoyageMagasin.js
// Console Super Admin : après la formation d'un client,
//   - effacer les données de test d'un magasin (ventes, dépenses, achats…) en gardant
//     le catalogue, les fournisseurs, les employés et les réglages ;
//   - ou supprimer le magasin entier (le compte du patron et tout ce qui lui est lié).
// Les deux actions demandent trois fois le mot de passe du Super Admin (voir verifierMotsDePasse).
import bcrypt from 'bcrypt';
import { pool } from '../config/db.js';
import { effacerCompte } from './SuppressionCompte.js';

// Mouvements qui fixent le stock de départ : gardés quand on efface les tests
const MOUVEMENTS_INITIAUX = ['import', 'stock_initial'];
export const CHOIX_STOCK = ['avant', 'zero', 'actuel', 'garder'];

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** Le mot de passe du Super Admin, saisi trois fois, doit être juste les trois fois. */
export async function verifierMotsDePasse(idSuperAdmin, motsDePasse) {
    if (!Array.isArray(motsDePasse) || motsDePasse.length !== 3 || motsDePasse.some((m) => typeof m !== 'string' || !m)) {
        throw fail('Saisis ton mot de passe trois fois pour confirmer.');
    }
    const [[sa]] = await pool.query('SELECT password, actif FROM super_admins WHERE id_super_admin = ?', [idSuperAdmin]);
    if (!sa || !sa.actif) throw fail('Compte de la console introuvable ou désactivé.', 403);
    for (const [i, mdp] of motsDePasse.entries()) {
        // eslint-disable-next-line no-await-in-loop
        if (!(await bcrypt.compare(mdp, sa.password))) {
            throw fail(`Mot de passe incorrect (confirmation ${i + 1} sur 3). Rien n'a été effacé.`, 403);
        }
    }
}

/** Le magasin, son patron et les entrepôts dont le patron est propriétaire. */
async function cible(conn, idMagasin) {
    const [[m]] = await conn.query(
        `SELECT m.id_magasin, m.nom_commercial, m.id_utilisateur, u.fullname AS nom_patron
           FROM magasins m JOIN utilisateurs u ON u.id_utilisateur = m.id_utilisateur
          WHERE m.id_magasin = ?`,
        [idMagasin]
    );
    if (!m) throw fail('Magasin introuvable.', 404);
    const [e] = await conn.query(
        'SELECT id_entrepot, nom FROM entrepots WHERE id_utilisateur_proprietaire = ? ORDER BY nom', [m.id_utilisateur]
    );
    return { ...m, entrepots: e.map((r) => r.id_entrepot), listeEntrepots: e };
}

const tablesExistantes = async (conn) => {
    const [r] = await conn.query('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
    return new Set(r.map((x) => x.t));
};

const listeOuZero = (ids) => (ids.length ? ids : [0]);

/**
 * Ce qui serait effacé, par groupe (affiché avant de confirmer).
 * Chaque requête : [groupe, libellé, table, condition, paramètres].
 */
function requetesComptage(c) {
    const u = c.id_utilisateur;
    const E = listeOuZero(c.entrepots);
    const ini = MOUVEMENTS_INITIAUX;
    return [
        ['ventes', 'Ventes', 'commandes_vente', 'id_utilisateur = ?', [u]],
        ['ventes', 'Factures', 'factures_vente', 'id_utilisateur = ?', [u]],
        ['ventes', 'Paiements et encaissements', 'paiements', 'id_utilisateur = ?', [u]],
        ['ventes', 'Retours clients', 'retours_clients', 'id_utilisateur = ?', [u]],
        ['ventes', 'Sessions de caisse', 'sessions_caisse', 'id_utilisateur = ?', [u]],
        ['ventes', 'Relances clients', 'relances_clients', 'id_utilisateur = ?', [u]],
        ['depenses', 'Dépenses', 'depenses', 'id_utilisateur = ?', [u]],
        ['achats', 'Commandes fournisseurs', 'commandes_achat', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]],
        ['achats', 'Réceptions', 'receptions', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]],
        ['achats', 'Retours fournisseurs', 'retours_fournisseurs', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]],
        ['achats', 'Paiements aux fournisseurs', 'operations_compte_fournisseur', 'id_utilisateur = ?', [u]],
        ['achats', "Transferts reçus d'autres entrepôts", 'transferts_stock', 'id_utilisateur_destination = ? AND id_entrepot_source NOT IN (?)', [u, E]],
        ['achats', 'Inventaires', 'inventaires', 'id_utilisateur = ?', [u]],
        ['clients', 'Clients', 'clients', 'id_utilisateur = ?', [u]],
        ['journal', "Lignes du journal d'activité", 'journal_activite', 'id_utilisateur = ?', [u]],
        ['stock', 'Mouvements de stock (boutique)', 'mouvements_stock',
            "id_utilisateur = ? AND COALESCE(type_reference, '') NOT IN (?)", [u, ini]],
    ];
}

/** Ce que contient chaque entrepôt du patron (une requête par compteur). */
const COMPTEURS_ENTREPOT = [
    ['produits', 'produits_entrepot', 'id_entrepot = ?'],
    ['mouvements', 'mouvements_entrepot', "id_entrepot = ? AND COALESCE(type_reference, '') NOT IN (?)"],
    ['entrees', 'entrees_stock_entrepot', 'id_entrepot = ?'],
    ['sorties', 'sorties_stock_entrepot', 'id_entrepot = ?'],
    ['ajustements', 'ajustements_stock_entrepot', 'id_entrepot = ?'],
    ['commandes', 'commandes_achat', 'id_entrepot = ?'],
    ['receptions', 'receptions', 'id_entrepot = ?'],
    ['retours', 'retours_fournisseurs', 'id_entrepot = ?'],
    ['transferts', 'transferts_stock', 'id_entrepot_source = ?'],
    ['inventaires', 'inventaires_entrepot', 'id_entrepot = ?'],
];

async function resumeEntrepots(conn, c, tables) {
    const liste = [];
    for (const e of c.listeEntrepots) {
        const compteurs = {};
        for (const [cle, table, where] of COMPTEURS_ENTREPOT) {
            if (!tables.has(table)) { compteurs[cle] = 0; continue; }
            // eslint-disable-next-line no-await-in-loop
            const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, [e.id_entrepot, MOUVEMENTS_INITIAUX]);
            compteurs[cle] = Number(n);
        }
        liste.push({ id_entrepot: e.id_entrepot, nom: e.nom, compteurs });
    }
    return liste;
}

/** GET : ce que contient le magasin, pour choisir quoi effacer. */
export async function resumeDonneesTest(idMagasin) {
    const conn = await pool.getConnection();
    try {
        const c = await cible(conn, idMagasin);
        const tables = await tablesExistantes(conn);
        const groupes = {};
        for (const [groupe, libelle, table, where, params] of requetesComptage(c)) {
            if (!tables.has(table)) continue;
            // eslint-disable-next-line no-await-in-loop
            const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params);
            (groupes[groupe] ||= []).push({ libelle, nombre: Number(n) });
        }
        const [[g]] = await conn.query(
            `SELECT (SELECT COUNT(*) FROM produits WHERE id_utilisateur = ?) AS produits,
                    (SELECT COUNT(*) FROM employes WHERE id_utilisateur = ?) AS employes,
                    (SELECT COUNT(*) FROM fournisseurs WHERE id_utilisateur = ?) AS fournisseurs`,
            [c.id_utilisateur, c.id_utilisateur, c.id_utilisateur]
        );
        return {
            magasin: { id_magasin: c.id_magasin, nom: c.nom_commercial, patron: c.nom_patron, nb_entrepots: c.entrepots.length },
            groupes,
            entrepots: await resumeEntrepots(conn, c, tables),
            gardes: { produits: Number(g.produits), employes: Number(g.employes), fournisseurs: Number(g.fournisseurs) },
        };
    } finally {
        conn.release();
    }
}

/**
 * Efface les données de test d'un magasin, en une seule transaction (tout ou rien).
 * options (boutique) : { ventes, depenses, achats, clients, journal : booléens, stock : 'avant' | 'zero' | 'garder' }
 *   - stock 'avant'  : chaque produit retrouve le stock qu'il avait avant sa première opération effacée ;
 *   - stock 'zero'   : tout le stock de la boutique repasse à 0 ;
 *   - stock 'actuel' : le stock d'aujourd'hui est gardé, l'historique des mouvements est effacé et repart
 *                      d'une seule ligne « Stock de départ » par produit (la quantité actuelle) ;
 *   - stock 'garder' : le stock et ses mouvements ne changent pas.
 * options.entrepot (entrepôts du patron, choisis un par un) :
 *   { ids : [id_entrepot…], achats, transferts, inventaires, produits : booléens, stock : comme ci-dessus }
 *   - achats      : commandes, réceptions, retours fournisseurs, entrées, sorties et ajustements de l'entrepôt ;
 *   - transferts  : les transferts partis de l'entrepôt (et leurs sorties) ;
 *   - inventaires : les inventaires de l'entrepôt ;
 *   - produits    : tout le catalogue de l'entrepôt (efface aussi tout le reste de l'entrepôt).
 * Sans options.entrepot (ancienne fenêtre), les entrepôts suivent les choix « achats » et « stock ».
 */
export async function effacerDonneesTest(idMagasin, options = {}) {
    const o = {
        ventes: !!options.ventes,
        depenses: !!options.depenses,
        achats: !!options.achats,
        clients: !!options.clients,
        journal: !!options.journal,
        stock: CHOIX_STOCK.includes(options.stock) ? options.stock : 'garder',
    };
    const oe = options.entrepot && typeof options.entrepot === 'object' ? options.entrepot : null;
    const ent = oe
        ? {
            ids: Array.isArray(oe.ids) ? [...new Set(oe.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [],
            achats: !!oe.achats, transferts: !!oe.transferts, inventaires: !!oe.inventaires, produits: !!oe.produits,
            stock: CHOIX_STOCK.includes(oe.stock) ? oe.stock : 'garder',
        }
        : { ids: null, achats: o.achats, transferts: o.achats, inventaires: o.achats, produits: false, stock: o.stock };
    // Effacer le catalogue de l'entrepôt efface forcément tout ce qui s'y rattache
    if (ent.produits) Object.assign(ent, { achats: true, transferts: true, inventaires: true, stock: 'zero' });
    o.entrepot = ent;
    const rienEntrepot = !ent.achats && !ent.transferts && !ent.inventaires && !ent.produits && ent.stock === 'garder';
    if (o.clients && !o.ventes) throw fail('Pour effacer les clients, efface aussi les ventes (elles leur sont liées).');
    if (!o.ventes && !o.depenses && !o.achats && !o.clients && !o.journal && o.stock === 'garder'
        && (rienEntrepot || (ent.ids && !ent.ids.length))) {
        throw fail('Choisis au moins une chose à effacer.');
    }

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const c = await cible(conn, idMagasin);
        const tables = await tablesExistantes(conn);
        const u = c.id_utilisateur;
        const E = listeOuZero(c.entrepots);
        // Entrepôts à nettoyer : seulement ceux du patron
        if (ent.ids) {
            const etrangers = ent.ids.filter((id) => !c.entrepots.includes(id));
            if (etrangers.length) throw fail("Un des entrepôts choisis n'appartient pas à ce magasin.");
        }
        const idsE = ent.ids ? ent.ids : c.entrepots;
        const S = listeOuZero(idsE);
        const bilan = {};
        const effacer = async (cle, table, where, params) => {
            if (!tables.has(table)) return;
            const [r] = await conn.query(`DELETE FROM ${table} WHERE ${where}`, params);
            bilan[cle] = (bilan[cle] || 0) + r.affectedRows;
        };

        // 1. Stock : on lit l'état d'avant les tests AVANT d'effacer les mouvements
        if (o.stock === 'avant') {
            const ini = MOUVEMENTS_INITIAUX;
            const [rb] = await conn.query(
                `UPDATE produits p
                   JOIN (SELECT m.id_produit, m.ancienne_quantite
                           FROM mouvements_stock m
                           JOIN (SELECT id_produit, MIN(id_mouvement) AS premier
                                   FROM mouvements_stock
                                  WHERE id_utilisateur = ? AND COALESCE(type_reference, '') NOT IN (?)
                                  GROUP BY id_produit) f ON f.premier = m.id_mouvement) a ON a.id_produit = p.id_produit
                    SET p.quantite_stock = GREATEST(COALESCE(a.ancienne_quantite, 0), 0)
                  WHERE p.id_utilisateur = ?`,
                [u, ini, u]
            );
            bilan.produits_stock_remis = rb.affectedRows;
            await effacer('mouvements_stock', 'mouvements_stock', "id_utilisateur = ? AND COALESCE(type_reference, '') NOT IN (?)", [u, ini]);
        } else if (o.stock === 'zero') {
            const [rz] = await conn.query('UPDATE produits SET quantite_stock = 0 WHERE id_utilisateur = ?', [u]);
            bilan.produits_stock_remis = rz.affectedRows;
            await effacer('mouvements_stock', 'mouvements_stock', 'id_utilisateur = ?', [u]);
        } else if (o.stock === 'actuel') {
            await effacer('mouvements_stock', 'mouvements_stock', 'id_utilisateur = ?', [u]);
            const [rd] = await conn.query(
                `INSERT INTO mouvements_stock
                    (id_utilisateur, id_produit, type_mouvement, quantite, ancienne_quantite, nouvelle_quantite, type_reference, notes)
                 SELECT id_utilisateur, id_produit, 'entree', quantite_stock, 0, quantite_stock, 'stock_initial', 'Stock de départ'
                   FROM produits WHERE id_utilisateur = ? AND quantite_stock > 0`,
                [u]
            );
            bilan.produits_stock_depart = rd.affectedRows;
        }

        // 1 bis. Stock des entrepôts choisis
        if (idsE.length && ent.stock === 'avant') {
            const ini = MOUVEMENTS_INITIAUX;
            if (tables.has('mouvements_entrepot')) {
                const [re] = await conn.query(
                    `UPDATE produits_entrepot p
                       JOIN (SELECT m.id_produit_entrepot, m.ancienne_quantite
                               FROM mouvements_entrepot m
                               JOIN (SELECT id_produit_entrepot, MIN(id_mouvement_entrepot) AS premier
                                       FROM mouvements_entrepot
                                      WHERE id_entrepot IN (?) AND COALESCE(type_reference, '') NOT IN (?)
                                      GROUP BY id_produit_entrepot) f ON f.premier = m.id_mouvement_entrepot) a
                         ON a.id_produit_entrepot = p.id_produit_entrepot
                        SET p.quantite_stock = GREATEST(COALESCE(a.ancienne_quantite, 0), 0)
                      WHERE p.id_entrepot IN (?)`,
                    [S, ini, S]
                );
                bilan.produits_entrepot_stock_remis = re.affectedRows;
            }
            await effacer('mouvements_entrepot', 'mouvements_entrepot', "id_entrepot IN (?) AND COALESCE(type_reference, '') NOT IN (?)", [S, ini]);
        } else if (idsE.length && ent.stock === 'zero') {
            const [rze] = await conn.query('UPDATE produits_entrepot SET quantite_stock = 0 WHERE id_entrepot IN (?)', [S]);
            bilan.produits_entrepot_stock_remis = rze.affectedRows;
            await effacer('mouvements_entrepot', 'mouvements_entrepot', 'id_entrepot IN (?)', [S]);
        } else if (idsE.length && ent.stock === 'actuel') {
            await effacer('mouvements_entrepot', 'mouvements_entrepot', 'id_entrepot IN (?)', [S]);
            if (tables.has('mouvements_entrepot')) {
                const [rde] = await conn.query(
                    `INSERT INTO mouvements_entrepot
                        (id_entrepot, id_produit_entrepot, id_utilisateur, type_mouvement, quantite,
                         ancienne_quantite, nouvelle_quantite, type_reference, notes)
                     SELECT id_entrepot, id_produit_entrepot, ?, 'entree', quantite_stock, 0, quantite_stock, 'stock_initial', 'Stock de départ'
                       FROM produits_entrepot WHERE id_entrepot IN (?) AND quantite_stock > 0`,
                    [u, S]
                );
                bilan.produits_entrepot_stock_depart = rde.affectedRows;
            }
        }

        // 2. Ventes, caisse, encaissements
        if (o.ventes) {
            await effacer('paiements', 'paiements', 'id_utilisateur = ?', [u]);
            await effacer('paiements', 'reglements', 'id_utilisateur = ?', [u]);
            await effacer('retours_clients', 'retours_clients', 'id_utilisateur = ?', [u]);
            await effacer('factures', 'factures_vente', 'id_utilisateur = ?', [u]);
            await effacer('sorties_stock', 'sorties_stock', 'id_utilisateur = ?', [u]);
            await effacer('ventes', 'commandes_vente', 'id_utilisateur = ?', [u]);
            await effacer('ventes', 'ventes_hors_ligne', 'id_utilisateur = ?', [u]);
            await effacer('sessions_caisse', 'sessions_caisse', 'id_utilisateur = ?', [u]);
            await effacer('relances', 'relances_clients', 'id_utilisateur = ?', [u]);
            await effacer('alertes', 'alertes_stock', 'id_utilisateur = ?', [u]);
        }

        // 3. Dépenses (les catégories de dépenses sont gardées)
        if (o.depenses) await effacer('depenses', 'depenses', 'id_utilisateur = ?', [u]);

        // 4. Achats, transferts, inventaires (fournisseurs et comptes fournisseurs gardés)
        if (o.achats) {
            // Transferts reçus d'entrepôts d'autres patrons (ceux des siens : choix de l'entrepôt)
            await effacer('transferts', 'transferts_stock', 'id_utilisateur_destination = ? AND id_entrepot_source NOT IN (?)', [u, E]);
            await effacer('retours_fournisseurs', 'retours_fournisseurs', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]);
            await effacer('receptions', 'receptions', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]);
            await effacer('paiements_fournisseurs', 'paiements_fournisseurs', 'id_utilisateur = ?', [u]);
            await effacer('paiements_fournisseurs', 'operations_compte_fournisseur', 'id_utilisateur = ?', [u]);
            await effacer('paiements_fournisseurs', 'rapprochements_fournisseur', 'id_utilisateur = ?', [u]);
            await effacer('commandes_achat', 'commandes_achat', 'id_utilisateur = ? AND id_entrepot IS NULL', [u]);
            await effacer('entrees_stock', 'entrees_stock', 'id_utilisateur = ?', [u]);
            await effacer('inventaires', 'inventaires', 'id_utilisateur = ?', [u]);
            await effacer('ajustements', 'ajustements_stock', 'id_utilisateur = ?', [u]);
        }

        // 4 bis. Entrepôts choisis
        if (idsE.length) {
            if (ent.transferts) {
                await effacer('entrepot_transferts', 'sorties_stock_entrepot', 'id_entrepot IN (?) AND id_transfert IS NOT NULL', [S]);
                await effacer('entrepot_transferts', 'transferts_stock', 'id_entrepot_source IN (?)', [S]);
            }
            if (ent.achats) {
                await effacer('entrepot_retours', 'retours_fournisseurs', 'id_entrepot IN (?)', [S]);
                await effacer('entrepot_receptions', 'receptions', 'id_entrepot IN (?)', [S]);
                await effacer('entrepot_commandes', 'commandes_achat', 'id_entrepot IN (?)', [S]);
                await effacer('entrepot_entrees', 'entrees_stock_entrepot', 'id_entrepot IN (?)', [S]);
                await effacer('entrepot_sorties', 'sorties_stock_entrepot', 'id_entrepot IN (?)', [S]);
                await effacer('entrepot_ajustements', 'ajustements_stock_entrepot', 'id_entrepot IN (?)', [S]);
            }
            if (ent.inventaires) await effacer('entrepot_inventaires', 'inventaires_entrepot', 'id_entrepot IN (?)', [S]);
            // Le catalogue en dernier : ses unités, mouvements et lignes partent avec lui
            if (ent.produits) await effacer('entrepot_produits', 'produits_entrepot', 'id_entrepot IN (?)', [S]);
        }

        // 5. Clients (après leurs ventes)
        if (o.clients) await effacer('clients', 'clients', 'id_utilisateur = ?', [u]);

        // 6. Journal d'activité du magasin
        if (o.journal) await effacer('journal', 'journal_activite', 'id_utilisateur = ?', [u]);

        await conn.commit();
        return { magasin: { id_magasin: c.id_magasin, nom: c.nom_commercial, patron: c.nom_patron }, options: o, bilan };
    } catch (e) {
        await conn.rollback();
        throw e;
    } finally {
        conn.release();
    }
}

/**
 * Supprime le magasin entier : le compte du patron, ses employés, ses entrepôts
 * et toutes leurs données. Le nom du magasin doit être retapé à l'identique.
 */
export async function supprimerMagasin(idMagasin, confirmationNom) {
    const conn = await pool.getConnection();
    let c;
    try {
        c = await cible(conn, idMagasin);
    } finally {
        conn.release();
    }
    const attendu = String(c.nom_commercial || '').trim().toLowerCase();
    if (!attendu || String(confirmationNom || '').trim().toLowerCase() !== attendu) {
        throw fail(`Tape exactement le nom du magasin (« ${c.nom_commercial} ») pour confirmer.`);
    }
    const ok = await effacerCompte(c.id_utilisateur);
    if (!ok) throw fail('Le compte du patron était déjà supprimé.', 404);
    return { magasin: { id_magasin: c.id_magasin, nom: c.nom_commercial, patron: c.nom_patron, id_utilisateur: c.id_utilisateur } };
}
