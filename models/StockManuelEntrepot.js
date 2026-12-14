// models/StockManuelEntrepot.js
// Entrées et sorties de stock saisies à la main dans un entrepôt (plusieurs produits à la fois,
// tout ou rien) :
//   - entrée : marchandise arrivée hors commande (provenance, bon de livraison, note) ;
//   - sortie : casse, perte ou vol, périmé, vente directe, usage interne, don, retour, autre
//     (motif obligatoire, stock insuffisant refusé).
// Chaque ligne laisse une trace : mouvements_entrepot + entrees_stock_entrepot / sorties_stock_entrepot.
import { pool } from '../config/db.js';

const num = (v) => parseFloat(v) || 0;
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const MOTIFS_SORTIE = {
    casse: 'Casse',
    perte: 'Perte ou vol',
    perime: 'Périmé',
    vente: 'Vente directe',
    usage: 'Usage interne',
    don: 'Don',
    retour_fournisseur: 'Retour au fournisseur',
    autre: 'Autre',
};
// Motifs comptés comme « perte » dans le journal (les autres sont des sorties normales)
const MOTIFS_PERTE = new Set(['casse', 'perte', 'perime']);

class StockManuelEntrepot {
    /** Prochaine référence de saisie : EN-E3-00012 (entrée) ou SO-E3-00004 (sortie) */
    static async _prochaineReference(conn, id_entrepot, prefixe) {
        const debut = `${prefixe}-E${id_entrepot}-`;
        const table = prefixe === 'EN' ? 'entrees_stock_entrepot' : 'sorties_stock_entrepot';
        const [rows] = await conn.query(
            `SELECT reference FROM ${table}
              WHERE id_entrepot = ? AND reference LIKE ?
              ORDER BY reference DESC LIMIT 1 FOR UPDATE`,
            [id_entrepot, `${debut}%`]
        );
        const dernier = rows[0] ? parseInt(String(rows[0].reference).slice(debut.length), 10) || 0 : 0;
        return `${debut}${String(dernier + 1).padStart(5, '0')}`;
    }

    /**
     * Enregistre une entrée ou une sortie (sens = 'entree' | 'sortie').
     * items : [{ id_produit_entrepot, id_unite_vente?, quantite }]  (quantité dans l'unité choisie)
     */
    static async enregistrer({
        id_entrepot, id_utilisateur, sens, items,
        motif = null, provenance = null, bon_livraison = null, notes = null, date = null,
    }) {
        if (!['entree', 'sortie'].includes(sens)) throw fail('Type de mouvement invalide');
        if (!Array.isArray(items) || items.length === 0) throw fail('Choisissez au moins un produit');
        if (sens === 'sortie' && !MOTIFS_SORTIE[motif]) throw fail('Choisissez le motif de la sortie');
        const vus = new Set();
        for (const it of items) {
            const cle = String(it.id_produit_entrepot);
            if (vus.has(cle)) throw fail('Un produit apparaît deux fois dans la liste');
            vus.add(cle);
            if (!(num(it.quantite) > 0)) throw fail('Chaque quantité doit être supérieure à 0');
        }
        const dateMvt = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : today();
        const note = notes ? String(notes).trim().slice(0, 500) : '';
        const prov = provenance ? String(provenance).trim().slice(0, 120) : '';
        const bl = bon_livraison ? String(bon_livraison).trim().slice(0, 50) : '';

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const reference = await this._prochaineReference(conn, id_entrepot, sens === 'entree' ? 'EN' : 'SO');
            const lignes = [];

            for (const [index, it] of items.entries()) {
                // Une référence par ligne (unique en base) : EN-E3-00012-1, EN-E3-00012-2…
                const refLigne = items.length > 1 ? `${reference}-${index + 1}` : reference;
                const [pRows] = await conn.execute(
                    `SELECT p.id_produit_entrepot, p.nom, p.quantite_stock, u.nom AS unite_nom
                       FROM produits_entrepot p
                       LEFT JOIN unites u ON u.id_unite = p.id_unite
                      WHERE p.id_produit_entrepot = ? AND p.id_entrepot = ? AND p.actif = 1
                      FOR UPDATE`,
                    [it.id_produit_entrepot, id_entrepot]
                );
                const p = pRows[0];
                if (!p) throw fail("Un des produits n'existe plus dans cet entrepôt", 404);

                // Unité choisie (carton…) ou unité de base
                let uv = { id: null, nom: p.unite_nom || 'Unité', base: 1 };
                if (it.id_unite_vente) {
                    const [uRows] = await conn.execute(
                        `SELECT id_unite_vente_entrepot, nom, quantite_base FROM unites_vente_entrepot
                          WHERE id_unite_vente_entrepot = ? AND id_produit_entrepot = ? AND actif = 1`,
                        [it.id_unite_vente, p.id_produit_entrepot]
                    );
                    if (!uRows[0]) throw fail(`${p.nom} : unité introuvable`);
                    uv = { id: uRows[0].id_unite_vente_entrepot, nom: uRows[0].nom, base: num(uRows[0].quantite_base) || 1 };
                }
                const saisie = round2(num(it.quantite));
                const quantite = round2(saisie * uv.base);
                const avant = num(p.quantite_stock);
                if (sens === 'sortie' && quantite > avant) {
                    throw fail(`${p.nom} : stock insuffisant (${avant} ${p.unite_nom || ''} disponible(s), ${quantite} demandé(s))`);
                }
                const apres = round2(sens === 'entree' ? avant + quantite : avant - quantite);

                await conn.execute(
                    'UPDATE produits_entrepot SET quantite_stock = ? WHERE id_produit_entrepot = ?',
                    [apres, p.id_produit_entrepot]
                );

                const detail = sens === 'entree'
                    ? ['Entrée de marchandise', prov && `provenance : ${prov}`, bl && `bon de livraison ${bl}`, note].filter(Boolean).join(' · ')
                    : [`Sortie : ${MOTIFS_SORTIE[motif]}`, note].filter(Boolean).join(' · ');

                let idRef;
                if (sens === 'entree') {
                    const [ins] = await conn.execute(
                        `INSERT INTO entrees_stock_entrepot
                            (id_entrepot, id_utilisateur, reference, id_produit_entrepot, id_unite_vente_entrepot,
                             nom_unite_vente, quantite_base, quantite, quantite_totale_base, notes, date_entree)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [id_entrepot, id_utilisateur, refLigne, p.id_produit_entrepot, uv.id,
                         uv.nom, uv.base, saisie, quantite, detail, `${dateMvt} ${new Date().toTimeString().slice(0, 8)}`]
                    );
                    idRef = ins.insertId;
                } else {
                    const [ins] = await conn.execute(
                        `INSERT INTO sorties_stock_entrepot
                            (id_entrepot, id_utilisateur, reference, date_sortie, id_produit_entrepot, id_unite_vente_entrepot,
                             nom_unite_vente, quantite_base, quantite, quantite_totale_base, type_sortie, notes)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [id_entrepot, id_utilisateur, refLigne, dateMvt, p.id_produit_entrepot, uv.id,
                         uv.nom, uv.base, saisie, quantite, motif, detail]
                    );
                    idRef = ins.insertId;
                }

                await conn.execute(
                    `INSERT INTO mouvements_entrepot
                        (id_entrepot, id_produit_entrepot, id_utilisateur, type_mouvement,
                         quantite, ancienne_quantite, nouvelle_quantite,
                         id_unite_vente_entrepot, nom_unite_vente, quantite_base, quantite_saisie,
                         type_reference, id_reference, notes)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [id_entrepot, p.id_produit_entrepot, id_utilisateur,
                     sens === 'entree' ? 'entree' : (MOTIFS_PERTE.has(motif) ? 'perte' : 'sortie'),
                     quantite, avant, apres, uv.id, uv.nom, uv.base, saisie,
                     sens === 'entree' ? 'entree_manuelle' : 'sortie_manuelle', idRef, `${reference} · ${detail}`]
                );

                lignes.push({ id_produit_entrepot: p.id_produit_entrepot, nom: p.nom, quantite, avant, apres });
            }

            await conn.commit();
            return { reference, lignes };
        } catch (error) {
            await conn.rollback();
            throw error;
        } finally {
            conn.release();
        }
    }
}

export default StockManuelEntrepot;
