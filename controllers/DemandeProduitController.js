// controllers/DemandeProduitController.js
// Le cahier des produits demandés par les clients (voir Services/demandesProduits.js).
// Tout le monde dans la boutique (patron et employés) peut noter une demande et la traiter.
import { pool } from '../config/db.js';
import { liste, cleDe, OUVERTES } from '../Services/demandesProduits.js';
import { analyserTelephone, normaliserTelephone, indicatifDuMagasin } from '../utils/telephone.js';

const STATUTS = ['attente', 'commandee', 'arrivee', 'servie', 'abandonnee'];
const coupe = (v, max) => {
    const t = v === null || v === undefined ? '' : String(v).trim();
    return t ? t.slice(0, max) : null;
};
const refus = (res, message, code = 400) => res.status(code).json({ success: false, message });
const erreur = (res, e, ou) => {
    console.error(`❌ [Demandes] ${ou} :`, e.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
};

const auteurDe = (req) => (req.user.type === 'employe'
    ? { cree_par_type: 'employe', cree_par_id: Number(req.user.id_employe) || null, cree_par_nom: coupe(req.user.fullname, 150) }
    : { cree_par_type: 'utilisateur', cree_par_id: null, cree_par_nom: coupe(req.user.fullname, 150) });

/** Produit de la boutique (ou null) */
async function produitDe(id_utilisateur, id_produit) {
    const id = parseInt(id_produit, 10);
    if (!id) return null;
    const [[p]] = await pool.query(
        `SELECT p.id_produit, p.nom, p.quantite_stock, mdl.nom AS modele_nom
           FROM produits p LEFT JOIN modeles mdl ON mdl.id_modele = p.id_modele
          WHERE p.id_produit = ? AND p.id_utilisateur = ? AND p.supprime_le IS NULL`,
        [id, id_utilisateur]
    );
    return p || null;
}

/** Numéro du client : vide accepté, sinon il doit être valable */
async function lireTelephone(id_utilisateur, brut) {
    const t = coupe(brut, 30);
    if (!t) return { telephone: null };
    const indicatif = await indicatifDuMagasin(id_utilisateur);
    const a = analyserTelephone(t, indicatif);
    if (!a.norme) return { erreur: "Le numéro du client n'est pas valable" };
    return { telephone: normaliserTelephone(t, indicatif) };
}

class DemandeProduitController {
    /** GET /api/demandes-produits?vue=ouvertes|toutes */
    static async liste(req, res) {
        try {
            const vue = req.query.vue === 'toutes' ? 'toutes' : 'ouvertes';
            const data = await liste(req.user.id_utilisateur, { vue });
            // Boutique : pour le message de rappel au client (« votre produit est arrivé chez … »)
            const [[m]] = await pool.query(
                'SELECT nom_commercial, telephone FROM magasins WHERE id_utilisateur = ? ORDER BY id_magasin LIMIT 1',
                [req.user.id_utilisateur]
            );
            data.magasin = m ? { nom: m.nom_commercial || null, telephone: m.telephone || null } : null;
            return res.json({ success: true, data });
        } catch (e) { return erreur(res, e, 'liste'); }
    }

    /** GET /api/demandes-produits/compte : nombre de produits demandés et de clients à prévenir (menu) */
    static async compte(req, res) {
        try {
            const [[r]] = await pool.query(
                `SELECT COUNT(DISTINCT cle) AS produits, SUM(statut = 'arrivee') AS a_prevenir
                   FROM demandes_produits WHERE id_utilisateur = ? AND statut IN ('attente', 'commandee', 'arrivee')`,
                [req.user.id_utilisateur]
            );
            return res.json({ success: true, data: { produits: Number(r.produits) || 0, a_prevenir: Number(r.a_prevenir) || 0 } });
        } catch (e) { return erreur(res, e, 'compte'); }
    }

    /**
     * POST /api/demandes-produits
     * { id_produit?, libelle?, quantite?, nomclient?, telephone?, note? }
     * Il faut un produit du catalogue ou, à défaut, ce que le client a demandé (texte libre).
     */
    static async creer(req, res) {
        try {
            const b = req.body || {};
            const idU = req.user.id_utilisateur;
            const produit = b.id_produit ? await produitDe(idU, b.id_produit) : null;
            if (b.id_produit && !produit) return refus(res, 'Produit introuvable', 404);
            const libelle = produit ? [produit.nom, produit.modele_nom].filter(Boolean).join(' ').slice(0, 150) : coupe(b.libelle, 150);
            if (!libelle) return refus(res, 'Écrivez le produit que le client demande');
            const quantite = Math.min(Math.max(parseInt(b.quantite, 10) || 1, 1), 100000);
            const tel = await lireTelephone(idU, b.telephone);
            if (tel.erreur) return refus(res, tel.erreur);
            const ligne = {
                id_utilisateur: idU,
                id_produit: produit ? produit.id_produit : null,
                libelle,
                cle: cleDe({ id_produit: produit?.id_produit, libelle }),
                quantite,
                nomclient: coupe(b.nomclient, 150),
                telephone: tel.telephone,
                note: coupe(b.note, 255),
                stock_demande: produit ? Number(produit.quantite_stock) || 0 : null,
                ...auteurDe(req),
            };
            const [r] = await pool.query('INSERT INTO demandes_produits SET ?', [ligne]);
            // Combien de fois ce produit est demandé (pour l'afficher tout de suite)
            const [[c]] = await pool.query(
                `SELECT COUNT(*) AS n FROM demandes_produits
                  WHERE id_utilisateur = ? AND cle = ? AND statut IN ('attente', 'commandee', 'arrivee')`,
                [idU, ligne.cle]
            );
            const n = Number(c.n) || 1;
            return res.status(201).json({
                success: true,
                message: n > 1 ? `Demande notée : ce produit est demandé ${n} fois` : 'Demande notée',
                data: { id_demande: r.insertId, nb_demandes: n, en_stock: produit ? Number(produit.quantite_stock) || 0 : null },
            });
        } catch (e) { return erreur(res, e, 'creer'); }
    }

    /** PUT /api/demandes-produits/:id { quantite?, nomclient?, telephone?, note? } */
    static async modifier(req, res) {
        try {
            const b = req.body || {};
            const idU = req.user.id_utilisateur;
            const champs = {};
            if (b.quantite !== undefined) champs.quantite = Math.min(Math.max(parseInt(b.quantite, 10) || 1, 1), 100000);
            if (b.nomclient !== undefined) champs.nomclient = coupe(b.nomclient, 150);
            if (b.note !== undefined) champs.note = coupe(b.note, 255);
            if (b.telephone !== undefined) {
                const tel = await lireTelephone(idU, b.telephone);
                if (tel.erreur) return refus(res, tel.erreur);
                champs.telephone = tel.telephone;
            }
            if (!Object.keys(champs).length) return refus(res, 'Rien à modifier');
            const [r] = await pool.query('UPDATE demandes_produits SET ? WHERE id_demande = ? AND id_utilisateur = ?',
                [champs, parseInt(req.params.id, 10) || 0, idU]);
            if (!r.affectedRows) return refus(res, 'Demande introuvable', 404);
            return res.json({ success: true, message: 'Demande modifiée' });
        } catch (e) { return erreur(res, e, 'modifier'); }
    }

    /**
     * PATCH /api/demandes-produits/statut
     * { ids?: [id_demande], cle?: 'p:12', statut }  — une demande, plusieurs, ou tout un produit (cle)
     * Pour un produit entier, seules les demandes encore ouvertes changent.
     */
    static async changerStatut(req, res) {
        try {
            const b = req.body || {};
            const statut = STATUTS.includes(b.statut) ? b.statut : null;
            if (!statut) return refus(res, 'État inconnu');
            const idU = req.user.id_utilisateur;
            const cloture = statut === 'servie' || statut === 'abandonnee';
            const set = `statut = ?, date_cloture = ${cloture ? 'NOW()' : 'NULL'}${statut === 'arrivee' ? ', date_arrivee = COALESCE(date_arrivee, NOW())' : ''}`;
            let r;
            if (Array.isArray(b.ids) && b.ids.length) {
                const ids = b.ids.map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 500);
                [r] = await pool.query(`UPDATE demandes_produits SET ${set} WHERE id_utilisateur = ? AND id_demande IN (?)`, [statut, idU, ids]);
            } else if (b.cle) {
                [r] = await pool.query(
                    `UPDATE demandes_produits SET ${set} WHERE id_utilisateur = ? AND cle = ? AND statut IN (?)`,
                    [statut, idU, String(b.cle).slice(0, 160), OUVERTES]
                );
            } else {
                return refus(res, 'Choisissez les demandes à changer');
            }
            const n = r.affectedRows;
            const s = n > 1 ? 's' : '';
            const LIB = {
                attente: `remise${s} en attente`, commandee: `marquée${s} commandée${s}`, arrivee: `marquée${s} arrivée${s}`,
                servie: `marquée${s} servie${s}`, abandonnee: `abandonnée${s}`,
            };
            return res.json({ success: true, message: `${n} demande${s} ${LIB[statut]}`, data: { modifiees: n } });
        } catch (e) { return erreur(res, e, 'changerStatut'); }
    }

    /**
     * PATCH /api/demandes-produits/associer { cle: 't:...', id_produit }
     * Une demande en texte libre devient celle d'un produit du catalogue (par ex. une fois le produit créé).
     */
    static async associer(req, res) {
        try {
            const idU = req.user.id_utilisateur;
            const produit = await produitDe(idU, req.body?.id_produit);
            if (!produit) return refus(res, 'Choisissez un produit du catalogue', 404);
            const cle = String(req.body?.cle || '').slice(0, 160);
            if (!cle) return refus(res, 'Demande introuvable');
            const [r] = await pool.query(
                `UPDATE demandes_produits SET id_produit = ?, cle = ?, stock_demande = ?
                  WHERE id_utilisateur = ? AND cle = ?`,
                [produit.id_produit, `p:${produit.id_produit}`, Number(produit.quantite_stock) || 0, idU, cle]
            );
            return res.json({ success: true, message: `${r.affectedRows} demande${r.affectedRows > 1 ? 's' : ''} rattachée${r.affectedRows > 1 ? 's' : ''} à ${produit.nom}` });
        } catch (e) { return erreur(res, e, 'associer'); }
    }

    /**
     * POST /api/demandes-produits/commander { cles: ['p:12', ...] }
     * Met les produits demandés dans un brouillon de commande, un par fournisseur (le dernier brouillon
     * du magasin pour ce fournisseur, sinon un nouveau). Quantité = ce que les clients ont demandé.
     * Les demandes passent « commandées ». La commande se termine et se valide dans Commandes fournisseurs.
     */
    static async commander(req, res) {
        try {
            const idU = req.user.id_utilisateur;
            const cles = (Array.isArray(req.body?.cles) ? req.body.cles : []).map(String).filter((c) => c.startsWith('p:')).slice(0, 200);
            if (!cles.length) return refus(res, 'Choisissez des produits du catalogue à commander');
            const [rows] = await pool.query(
                `SELECT d.cle, d.id_produit, SUM(d.quantite) AS quantite,
                        p.nom, p.prix_achat, p.id_fournisseur, f.nom AS fournisseur_nom,
                        mdl.nom AS modele_nom, u.nom AS unite_nom, u.symbole AS unite_symbole
                   FROM demandes_produits d
                   JOIN produits p ON p.id_produit = d.id_produit AND p.id_utilisateur = d.id_utilisateur AND p.supprime_le IS NULL
                   LEFT JOIN fournisseurs f ON f.id_fournisseur = p.id_fournisseur AND f.id_utilisateur = p.id_utilisateur
                   LEFT JOIN modeles mdl ON mdl.id_modele = p.id_modele
                   LEFT JOIN unites u ON u.id_unite = p.id_unite
                  WHERE d.id_utilisateur = ? AND d.cle IN (?) AND d.statut IN ('attente', 'commandee', 'arrivee')
                  GROUP BY d.cle, d.id_produit, p.nom, p.prix_achat, p.id_fournisseur, f.nom, mdl.nom, u.nom, u.symbole`,
                [idU, cles]
            );
            if (!rows.length) return refus(res, 'Aucun produit à commander');
            const parFournisseur = new Map();
            for (const r of rows) {
                const k = r.fournisseur_nom ? Number(r.id_fournisseur) : 0;
                if (!parFournisseur.has(k)) parFournisseur.set(k, { id_fournisseur: k || null, fournisseur_nom: r.fournisseur_nom || null, lignes: [] });
                parFournisseur.get(k).lignes.push(r);
            }
            const auteur = { id_employe: req.user.type === 'employe' ? Number(req.user.id_employe) || null : null, auteur: coupe(req.user.fullname, 150) };
            const faits = [];
            for (const g of parFournisseur.values()) {
                // Dernier brouillon du magasin pour ce fournisseur, sinon un nouveau
                const [[b]] = await pool.query(
                    `SELECT id_brouillon, contenu FROM brouillons_commande
                      WHERE id_utilisateur = ? AND destination = 'magasin' AND ${g.id_fournisseur ? 'id_fournisseur = ?' : 'id_fournisseur IS NULL'}
                      ORDER BY date_maj DESC LIMIT 1`,
                    g.id_fournisseur ? [idU, g.id_fournisseur] : [idU]
                );
                let contenu = { id_fournisseur: g.id_fournisseur, date_commande: null, lignes: [] };
                if (b) { try { contenu = { ...contenu, ...JSON.parse(b.contenu) }; } catch { /* contenu illisible : on repart de zéro */ } }
                const lignes = Array.isArray(contenu.lignes) ? contenu.lignes : [];
                let ajoutes = 0;
                for (const r of g.lignes) {
                    const q = Math.max(1, Math.round(Number(r.quantite) || 1));
                    const deja = lignes.find((l) => Number(l.id_produit) === Number(r.id_produit) && (l.id_unite_vente === null || l.id_unite_vente === undefined));
                    if (deja) {
                        // Déjà dans le brouillon : on garde la plus grande quantité (pas de double comptage)
                        const qa = Number(deja.quantite) || 0;
                        if (q > qa) { deja.quantite = q; deja.quantite_totale_base = q * (Number(deja.quantite_base) || 1); }
                        continue;
                    }
                    lignes.push({
                        id_produit: Number(r.id_produit),
                        id_unite_vente: null,
                        nom_unite_vente: r.unite_nom || r.unite_symbole || 'Unité',
                        quantite_base: 1,
                        quantite: q,
                        quantite_totale_base: q,
                        prix_achat: Number(r.prix_achat) > 0 ? Number(r.prix_achat) : null,
                        produit_nom: r.nom,
                        modele_nom: r.modele_nom || '',
                        unite: r.unite_nom || r.unite_symbole || '',
                        reference: '',
                    });
                    ajoutes += 1;
                }
                contenu.lignes = lignes;
                const montant = lignes.reduce((s, l) => s + (Number(l.quantite) || 0) * (Number(l.prix_achat) || 0), 0);
                const valeurs = {
                    id_fournisseur: g.id_fournisseur, fournisseur_nom: g.fournisseur_nom, nb_lignes: lignes.length,
                    montant, contenu: JSON.stringify(contenu), ...auteur,
                };
                let id = b?.id_brouillon;
                if (id) await pool.query('UPDATE brouillons_commande SET ? WHERE id_brouillon = ?', [valeurs, id]);
                else {
                    const [r] = await pool.query('INSERT INTO brouillons_commande SET ?', [{ ...valeurs, id_utilisateur: idU, destination: 'magasin' }]);
                    id = r.insertId;
                }
                faits.push({ id_brouillon: id, fournisseur_nom: g.fournisseur_nom, ajoutes, nb_lignes: lignes.length });
            }
            await pool.query(
                `UPDATE demandes_produits SET statut = 'commandee' WHERE id_utilisateur = ? AND cle IN (?) AND statut = 'attente'`,
                [idU, rows.map((r) => r.cle)]
            );
            const nb = rows.length;
            const qui = faits.map((f) => f.fournisseur_nom || 'sans fournisseur').join(', ');
            return res.json({
                success: true,
                message: `${nb} produit${nb > 1 ? 's' : ''} ajouté${nb > 1 ? 's' : ''} au brouillon de commande (${qui}). Terminez-la dans Commandes fournisseurs.`,
                data: { brouillons: faits },
            });
        } catch (e) { return erreur(res, e, 'commander'); }
    }

    /** DELETE /api/demandes-produits/:id (une erreur de saisie) */
    static async supprimer(req, res) {
        try {
            const [r] = await pool.query('DELETE FROM demandes_produits WHERE id_demande = ? AND id_utilisateur = ?',
                [parseInt(req.params.id, 10) || 0, req.user.id_utilisateur]);
            if (!r.affectedRows) return refus(res, 'Demande introuvable', 404);
            return res.json({ success: true, message: 'Demande supprimée' });
        } catch (e) { return erreur(res, e, 'supprimer'); }
    }
}

export default DemandeProduitController;
