// controllers/BrouillonCommandeController.js
//
// Brouillons de commande fournisseur : une commande commencée et pas encore validée est gardée
// sur le serveur (enregistrée toute seule pendant qu'on ajoute les produits). On la reprend plus
// tard, sur l'ordinateur ou le téléphone. Rien n'est commandé tant qu'elle n'est pas validée.
//
// Contenu (même forme partout) :
//   { id_fournisseur, date_commande, lignes: [{ id_produit, id_unite_vente, nom_unite_vente,
//     quantite_base, quantite, quantite_totale_base, prix_achat, produit_nom, modele_nom, unite, reference }] }
import { pool } from '../config/db.js';

const MAX_PAR_BOUTIQUE = 30;
const MAX_TAILLE = 2 * 1024 * 1024;
const coupe = (v, max) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, max));
const num = (v) => { const x = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(x) ? x : 0; };
const destinationValide = (d) => (d === 'magasin' || /^e:\d{1,10}$/.test(String(d || '')) ? String(d) : 'magasin');

const erreur = (res, e, ou) => {
    console.error(`❌ [Brouillons commande] ${ou} :`, e.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
};

const resume = (b) => ({
    id_brouillon: b.id_brouillon,
    destination: b.destination,
    id_fournisseur: b.id_fournisseur,
    fournisseur_nom: b.fournisseur_nom,
    nb_lignes: Number(b.nb_lignes) || 0,
    montant: Math.round(Number(b.montant) || 0),
    auteur: b.auteur,
    date_creation: b.date_creation,
    date_maj: b.date_maj,
});

/** Nettoie le contenu reçu et calcule le résumé (nombre de produits, montant) */
async function lireContenu(id_utilisateur, brut) {
    const lignes = (Array.isArray(brut?.lignes) ? brut.lignes : []).slice(0, 500).map((l) => ({
        id_produit: Number(l.id_produit) || 0,
        id_unite_vente: l.id_unite_vente === null || l.id_unite_vente === undefined || l.id_unite_vente === '' ? null : Number(l.id_unite_vente) || null,
        nom_unite_vente: coupe(l.nom_unite_vente, 60),
        quantite_base: num(l.quantite_base) || 1,
        quantite: l.quantite === '' ? '' : num(l.quantite),
        quantite_totale_base: num(l.quantite_totale_base) || num(l.quantite) * (num(l.quantite_base) || 1),
        prix_achat: l.prix_achat === null || l.prix_achat === undefined || l.prix_achat === '' ? null : num(l.prix_achat),
        produit_nom: coupe(l.produit_nom, 150) || 'Produit',
        modele_nom: coupe(l.modele_nom, 100) || '',
        unite: coupe(l.unite, 60) || '',
        reference: coupe(l.reference, 60) || '',
    })).filter((l) => l.id_produit);
    const id_fournisseur = parseInt(brut?.id_fournisseur, 10) || null;
    let fournisseur_nom = null;
    if (id_fournisseur) {
        const [[f]] = await pool.query('SELECT nom FROM fournisseurs WHERE id_fournisseur = ? AND id_utilisateur = ?', [id_fournisseur, id_utilisateur]);
        fournisseur_nom = f?.nom || null;
    }
    const contenu = {
        id_fournisseur: fournisseur_nom ? id_fournisseur : null,
        date_commande: /^\d{4}-\d{2}-\d{2}$/.test(String(brut?.date_commande || '')) ? brut.date_commande : null,
        lignes,
    };
    const montant = lignes.reduce((s, l) => s + num(l.quantite) * num(l.prix_achat), 0);
    return { contenu, fournisseur_nom, montant };
}

class BrouillonCommandeController {
    /** GET /api/brouillons-commande?destination=magasin */
    static async liste(req, res) {
        try {
            const params = [req.user.id_utilisateur];
            let filtre = '';
            if (req.query.destination) { filtre = 'AND destination = ?'; params.push(destinationValide(req.query.destination)); }
            const [rows] = await pool.query(
                `SELECT id_brouillon, destination, id_fournisseur, fournisseur_nom, nb_lignes, montant, auteur, date_creation, date_maj
                   FROM brouillons_commande WHERE id_utilisateur = ? ${filtre} ORDER BY date_maj DESC LIMIT ?`,
                [...params, MAX_PAR_BOUTIQUE]
            );
            return res.json({ success: true, data: rows.map(resume) });
        } catch (e) { return erreur(res, e, 'liste'); }
    }

    /** GET /api/brouillons-commande/:id — le brouillon complet, pour le reprendre */
    static async detail(req, res) {
        try {
            const [[b]] = await pool.query('SELECT * FROM brouillons_commande WHERE id_brouillon = ? AND id_utilisateur = ?',
                [parseInt(req.params.id, 10) || 0, req.user.id_utilisateur]);
            if (!b) return res.status(404).json({ success: false, message: 'Ce brouillon a déjà été validé ou supprimé.' });
            let contenu = null;
            try { contenu = JSON.parse(b.contenu); } catch { contenu = null; }
            return res.json({ success: true, data: { ...resume(b), contenu } });
        } catch (e) { return erreur(res, e, 'detail'); }
    }

    /**
     * POST /api/brouillons-commande       (nouveau)
     * PUT  /api/brouillons-commande/:id   (mise à jour, faite toute seule pendant la saisie)
     * { destination, contenu }
     */
    static async enregistrer(req, res) {
        try {
            const idU = req.user.id_utilisateur;
            const { contenu, fournisseur_nom, montant } = await lireContenu(idU, req.body?.contenu);
            if (!contenu.id_fournisseur && !contenu.lignes.length) {
                return res.status(400).json({ success: false, message: 'Brouillon vide : rien à garder.' });
            }
            const texte = JSON.stringify(contenu);
            if (texte.length > MAX_TAILLE) return res.status(400).json({ success: false, message: 'Cette commande est trop grande.' });
            const valeurs = {
                destination: destinationValide(req.body?.destination),
                id_fournisseur: contenu.id_fournisseur,
                fournisseur_nom,
                nb_lignes: contenu.lignes.length,
                montant,
                contenu: texte,
                id_employe: req.user.type === 'employe' ? Number(req.user.id_employe) || null : null,
                auteur: coupe(req.user.fullname, 150),
            };
            const id = parseInt(req.params.id, 10) || 0;
            if (id) {
                const [r] = await pool.query('UPDATE brouillons_commande SET ? WHERE id_brouillon = ? AND id_utilisateur = ?', [valeurs, id, idU]);
                if (r.affectedRows) return res.json({ success: true, data: { id_brouillon: id } });
                // Supprimé entre-temps (validé ailleurs ?) : on le recrée
            }
            const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM brouillons_commande WHERE id_utilisateur = ?', [idU]);
            if (Number(n) >= MAX_PAR_BOUTIQUE) {
                // On fait de la place : le plus ancien brouillon part
                await pool.query('DELETE FROM brouillons_commande WHERE id_utilisateur = ? ORDER BY date_maj ASC LIMIT 1', [idU]);
            }
            const [r] = await pool.query('INSERT INTO brouillons_commande SET ?', [{ ...valeurs, id_utilisateur: idU }]);
            return res.status(201).json({ success: true, data: { id_brouillon: r.insertId } });
        } catch (e) { return erreur(res, e, 'enregistrer'); }
    }

    /** DELETE /api/brouillons-commande/:id */
    static async supprimer(req, res) {
        try {
            await pool.query('DELETE FROM brouillons_commande WHERE id_brouillon = ? AND id_utilisateur = ?',
                [parseInt(req.params.id, 10) || 0, req.user.id_utilisateur]);
            return res.json({ success: true, message: 'Brouillon supprimé' });
        } catch (e) { return erreur(res, e, 'supprimer'); }
    }
}

export default BrouillonCommandeController;
