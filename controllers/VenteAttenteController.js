// controllers/VenteAttenteController.js
// Ventes mises en attente : le panier d'une vente pas encore encaissée est gardé
// sur le serveur pour être repris plus tard, depuis n'importe quel poste de la boutique.
// Rien n'est vendu ni retiré du stock tant que la vente n'est pas finalisée.
import { pool } from '../config/db.js';

const MAX_PAR_BOUTIQUE = 50;
const MAX_TAILLE = 2 * 1024 * 1024; // 2 Mo de contenu au plus
const coupe = (v, max) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, max));

const auteurDe = (req) => ({
    id_employe: req.user.type === 'employe' ? req.user.id_employe || null : null,
    auteur: coupe(req.user.fullname, 150),
});

const resume = (l) => ({
    id_vente_attente: l.id_vente_attente,
    nomclient: l.nomclient,
    telephone: l.telephone,
    nb_lignes: Number(l.nb_lignes) || 0,
    montant: Math.round(Number(l.montant) || 0),
    auteur: l.auteur,
    date_creation: l.date_creation,
    date_maj: l.date_maj,
});

class VenteAttenteController {
    /** GET /api/commandes-vente/attente — les ventes en attente de la boutique */
    static async liste(req, res) {
        try {
            const [lignes] = await pool.query(
                `SELECT id_vente_attente, nomclient, telephone, nb_lignes, montant, auteur, date_creation, date_maj
                   FROM ventes_attente WHERE id_utilisateur = ? ORDER BY date_maj DESC LIMIT ?`,
                [req.user.id_utilisateur, MAX_PAR_BOUTIQUE]
            );
            return res.json({ success: true, data: lignes.map(resume) });
        } catch (e) {
            console.error('❌ [Ventes en attente] liste :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** GET /api/commandes-vente/attente/:id — le panier complet, pour le reprendre */
    static async detail(req, res) {
        try {
            const [[l]] = await pool.query(
                'SELECT * FROM ventes_attente WHERE id_vente_attente = ? AND id_utilisateur = ?',
                [parseInt(req.params.id, 10) || 0, req.user.id_utilisateur]
            );
            if (!l) return res.status(404).json({ success: false, message: 'Cette vente en attente a déjà été reprise ou supprimée.' });
            let contenu = null;
            try { contenu = JSON.parse(l.contenu); } catch { contenu = null; }
            return res.json({ success: true, data: { ...resume(l), contenu } });
        } catch (e) {
            console.error('❌ [Ventes en attente] détail :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /**
     * POST /api/commandes-vente/attente        (nouvelle)
     * PUT  /api/commandes-vente/attente/:id    (mise à jour d'une vente reprise puis remise en attente)
     * Corps : { contenu: { ... panier ... }, nomclient, telephone }
     */
    static async enregistrer(req, res) {
        try {
            const contenu = req.body?.contenu;
            const lignes = Array.isArray(contenu?.lignes) ? contenu.lignes : [];
            if (!lignes.length) {
                return res.status(400).json({ success: false, message: 'Le panier est vide : rien à mettre en attente.' });
            }
            const texte = JSON.stringify(contenu);
            if (texte.length > MAX_TAILLE) {
                return res.status(400).json({ success: false, message: 'Cette vente est trop grande pour être mise en attente.' });
            }
            const montant = lignes.reduce((s, l) => {
                const q = Number(l.quantite) || 0;
                const p = Number(l.prix_vente) || 0;
                const r = Number(l.remise) || 0;
                return s + q * p * (1 - r / 100);
            }, 0);
            const valeurs = {
                nomclient: coupe(req.body?.nomclient ?? contenu.nomclient, 150),
                telephone: coupe(req.body?.telephone ?? contenu.telephone, 30),
                nb_lignes: lignes.length,
                montant: Math.round(montant),
                contenu: texte,
                ...auteurDe(req),
            };
            const id = parseInt(req.params.id, 10) || 0;
            if (id) {
                const [r] = await pool.query(
                    `UPDATE ventes_attente SET nomclient = ?, telephone = ?, nb_lignes = ?, montant = ?, contenu = ?, id_employe = ?, auteur = ?
                      WHERE id_vente_attente = ? AND id_utilisateur = ?`,
                    [valeurs.nomclient, valeurs.telephone, valeurs.nb_lignes, valeurs.montant, valeurs.contenu,
                        valeurs.id_employe, valeurs.auteur, id, req.user.id_utilisateur]
                );
                if (r.affectedRows) return res.json({ success: true, data: { id_vente_attente: id } });
                // Supprimée entre-temps par un autre poste : on la recrée
            }
            const [[{ nb }]] = await pool.query('SELECT COUNT(*) AS nb FROM ventes_attente WHERE id_utilisateur = ?', [req.user.id_utilisateur]);
            if (nb >= MAX_PAR_BOUTIQUE) {
                return res.status(400).json({
                    success: false,
                    message: `Déjà ${MAX_PAR_BOUTIQUE} ventes en attente : terminez ou supprimez-en avant d'en ajouter.`,
                });
            }
            const [r] = await pool.query(
                `INSERT INTO ventes_attente (id_utilisateur, id_employe, auteur, nomclient, telephone, nb_lignes, montant, contenu)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [req.user.id_utilisateur, valeurs.id_employe, valeurs.auteur, valeurs.nomclient, valeurs.telephone,
                    valeurs.nb_lignes, valeurs.montant, valeurs.contenu]
            );
            return res.status(201).json({ success: true, data: { id_vente_attente: r.insertId } });
        } catch (e) {
            console.error('❌ [Ventes en attente] enregistrement :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** DELETE /api/commandes-vente/attente/:id — reprise terminée (vendue) ou abandonnée */
    static async supprimer(req, res) {
        try {
            await pool.query('DELETE FROM ventes_attente WHERE id_vente_attente = ? AND id_utilisateur = ?',
                [parseInt(req.params.id, 10) || 0, req.user.id_utilisateur]);
            return res.json({ success: true });
        } catch (e) {
            console.error('❌ [Ventes en attente] suppression :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }
}

export default VenteAttenteController;
