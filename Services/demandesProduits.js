// Services/demandesProduits.js
//
// Le cahier des produits demandés :
//   - un client demande un produit qu'on n'a pas (ou plus) : on le note en quelques secondes ;
//   - on voit ce qui est le plus demandé, pour décider quoi commander ;
//   - quand le stock du produit remonte (réception, transfert, ajustement…), la demande passe
//     « arrivée » et le patron est prévenu, avec les clients à rappeler.
import { pool } from '../config/db.js';
import { envoyerAuPatron } from './notificationsPush.js';
import { formaterTelephone } from '../utils/telephone.js';

export const OUVERTES = ['attente', 'commandee', 'arrivee'];

/** « Rétroviseur  HAOJUE-150 » -> « retroviseur haojue 150 » (pour regrouper les mêmes demandes) */
export const simplifier = (t) => String(t || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    .slice(0, 150);

export const cleDe = ({ id_produit, libelle }) => (id_produit ? `p:${id_produit}` : `t:${simplifier(libelle)}`);

/* ============================================================
   ARRIVÉES : le stock est remonté depuis la demande
   ============================================================ */

const nomComplet = (r) => [r.produit_nom || r.libelle, r.modele_nom].filter(Boolean).join(' ');

/**
 * Passe en « arrivée » les demandes dont le produit est revenu en stock, et prévient le patron
 * (un message par produit). Renvoie le nombre de produits arrivés.
 */
export async function verifierArrivees(id_utilisateur, { prevenir = true } = {}) {
    const [rows] = await pool.query(
        `SELECT d.id_demande, d.id_produit, d.libelle, d.nomclient, d.telephone, d.quantite,
                p.nom AS produit_nom, mdl.nom AS modele_nom, p.quantite_stock
           FROM demandes_produits d
           JOIN produits p ON p.id_produit = d.id_produit AND p.id_utilisateur = d.id_utilisateur
           LEFT JOIN modeles mdl ON mdl.id_modele = p.id_modele
          WHERE d.id_utilisateur = ? AND d.statut IN ('attente', 'commandee')
            AND p.supprime_le IS NULL
            AND p.quantite_stock > 0 AND p.quantite_stock > COALESCE(d.stock_demande, 0)`,
        [id_utilisateur]
    );
    if (!rows.length) return 0;
    await pool.query(
        `UPDATE demandes_produits SET statut = 'arrivee', date_arrivee = NOW()
          WHERE id_demande IN (?) AND statut IN ('attente', 'commandee')`,
        [rows.map((r) => r.id_demande)]
    );
    const parProduit = new Map();
    for (const r of rows) {
        if (!parProduit.has(r.id_produit)) parProduit.set(r.id_produit, []);
        parProduit.get(r.id_produit).push(r);
    }
    if (prevenir) {
        for (const liste of parProduit.values()) {
            const nom = nomComplet(liste[0]);
            const avecNumero = liste.filter((d) => d.telephone);
            const n = liste.length;
            const qui = avecNumero.length
                ? `Appelez ${avecNumero[0].nomclient || formaterTelephone(avecNumero[0].telephone)}${avecNumero[0].nomclient ? ` (${formaterTelephone(avecNumero[0].telephone)})` : ''}${avecNumero.length > 1 ? ` et ${avecNumero.length - 1} autre${avecNumero.length > 2 ? 's' : ''}` : ''}.`
                : 'Pensez à prévenir les clients qui le cherchaient.';
            envoyerAuPatron(id_utilisateur, {
                titre: `${nom} est arrivé`,
                texte: `${n} demande${n > 1 ? 's' : ''} en attente pour ce produit (${Number(liste[0].quantite_stock)} en stock). ${qui}`,
                donnees: { type: 'demande', ecran: '/demandes' },
            }).catch((e) => console.warn('⚠️ [Demandes] notification :', e.message));
        }
    }
    return parProduit.size;
}

/** Pour toutes les boutiques qui ont des demandes ouvertes (appelé par le tour des notifications) */
export async function verifierToutesArrivees() {
    const [rows] = await pool.query(
        `SELECT DISTINCT id_utilisateur FROM demandes_produits
          WHERE statut IN ('attente', 'commandee') AND id_produit IS NOT NULL`
    );
    for (const { id_utilisateur } of rows) {
        try { await verifierArrivees(id_utilisateur); } catch (e) { console.warn(`⚠️ [Demandes] boutique ${id_utilisateur} :`, e.message); }
    }
}

/* ============================================================
   LISTE REGROUPÉE PAR PRODUIT
   ============================================================ */

/**
 * Demandes de la boutique regroupées par produit, les plus demandés d'abord.
 * vue : 'ouvertes' (à traiter) | 'toutes' (90 derniers jours, y compris servies et abandonnées)
 */
export async function liste(id_utilisateur, { vue = 'ouvertes' } = {}) {
    await verifierArrivees(id_utilisateur);
    const filtre = vue === 'toutes'
        ? 'AND d.date_creation >= NOW() - INTERVAL 90 DAY'
        : "AND d.statut IN ('attente', 'commandee', 'arrivee')";
    const [rows] = await pool.query(
        `SELECT d.*, p.nom AS produit_nom, p.quantite_stock, p.prix_achat, p.prix_vente, p.id_fournisseur,
                p.supprime_le, f.nom AS fournisseur_nom, mdl.nom AS modele_nom, mq.nom AS marque_nom,
                u.symbole AS unite_symbole, u.nom AS unite_nom
           FROM demandes_produits d
           LEFT JOIN produits p ON p.id_produit = d.id_produit AND p.id_utilisateur = d.id_utilisateur
           LEFT JOIN fournisseurs f ON f.id_fournisseur = p.id_fournisseur
           LEFT JOIN modeles mdl ON mdl.id_modele = p.id_modele
           LEFT JOIN marques mq ON mq.id_marque = p.id_marque
           LEFT JOIN unites u ON u.id_unite = p.id_unite
          WHERE d.id_utilisateur = ? ${filtre}
          ORDER BY d.date_creation DESC
          LIMIT 2000`,
        [id_utilisateur]
    );
    const il30 = Date.now() - 30 * 86400000;
    const groupes = new Map();
    for (const r of rows) {
        if (!groupes.has(r.cle)) {
            groupes.set(r.cle, {
                cle: r.cle,
                id_produit: r.id_produit && !r.supprime_le ? r.id_produit : null,
                libelle: r.id_produit && r.produit_nom ? r.produit_nom : r.libelle,
                modele_nom: r.modele_nom || null,
                marque_nom: r.marque_nom || null,
                stock: r.id_produit && r.quantite_stock !== null ? Number(r.quantite_stock) : null,
                unite: r.unite_symbole || r.unite_nom || null,
                prix_achat: r.prix_achat !== null && r.prix_achat !== undefined ? Number(r.prix_achat) : null,
                id_fournisseur: r.id_fournisseur || null,
                fournisseur_nom: r.fournisseur_nom || null,
                nb_demandes: 0,
                nb_30_jours: 0,
                quantite_totale: 0,
                nb_clients: 0,
                a_prevenir: 0,
                derniere: r.date_creation,
                premiere: r.date_creation,
                statuts: {},
                demandes: [],
            });
        }
        const g = groupes.get(r.cle);
        g.nb_demandes += 1;
        if (new Date(r.date_creation).getTime() >= il30) g.nb_30_jours += 1;
        g.quantite_totale += Number(r.quantite) || 0;
        g.premiere = r.date_creation;
        g.statuts[r.statut] = (g.statuts[r.statut] || 0) + 1;
        if (r.statut === 'arrivee') g.a_prevenir += 1;
        g.demandes.push({
            id_demande: r.id_demande,
            libelle: r.libelle,
            quantite: Number(r.quantite) || 1,
            nomclient: r.nomclient,
            telephone: r.telephone,
            note: r.note,
            statut: r.statut,
            date_creation: r.date_creation,
            date_arrivee: r.date_arrivee,
            cree_par_nom: r.cree_par_nom,
        });
    }
    for (const g of groupes.values()) {
        const tels = new Set(g.demandes.map((d) => d.telephone || d.nomclient || `#${d.id_demande}`));
        g.nb_clients = tels.size;
        // État du groupe : le plus « urgent » d'abord
        g.statut = g.statuts.arrivee ? 'arrivee' : g.statuts.attente ? 'attente' : g.statuts.commandee ? 'commandee'
            : g.statuts.servie ? 'servie' : 'abandonnee';
    }
    const liste = [...groupes.values()].sort((a, b) =>
        (b.statut === 'arrivee') - (a.statut === 'arrivee')
        || b.nb_30_jours - a.nb_30_jours
        || b.nb_demandes - a.nb_demandes
        || new Date(b.derniere) - new Date(a.derniere));
    const resume = {
        produits: liste.length,
        demandes: rows.length,
        a_prevenir: liste.reduce((n, g) => n + g.a_prevenir, 0),
        sans_produit: liste.filter((g) => !g.id_produit).length,
    };
    return { groupes: liste, resume };
}

/** Nombre de demandes par produit (30 derniers jours, ouvertes) : pour l'assistant achat */
export async function demandesParProduit(id_utilisateur) {
    const [rows] = await pool.query(
        `SELECT id_produit, COUNT(*) AS nb, SUM(quantite) AS quantite
           FROM demandes_produits
          WHERE id_utilisateur = ? AND id_produit IS NOT NULL AND statut IN ('attente', 'commandee')
          GROUP BY id_produit`,
        [id_utilisateur]
    );
    return new Map(rows.map((r) => [Number(r.id_produit), { nb: Number(r.nb), quantite: Number(r.quantite) }]));
}

export default { liste, verifierArrivees, verifierToutesArrivees, demandesParProduit, simplifier, cleDe, OUVERTES };
