// controllers/ProformaController.js
//
// Factures proforma : liste, fiche, création, modification, envoi, réponse du client,
// et « Transformer en vente » (la vente est créée par le même chemin qu'une vente normale :
// caisse ouverte, stock vérifié, client rattaché, notification ; au prix de la proforma).
import Proforma from '../models/Proforma.js';
import CommandeVenteController from './CommandeVenteController.js';
import { permissionsDe, prixDuCatalogueSiInterdit } from '../utils/permissions.js';

const auteurDe = (req) => ({
    nom: req.user?.fullname || null,
    id_employe: req.user?.type === 'employe' ? req.user.id_employe : null,
});

const repondreErreur = (res, e, contexte) => {
    if (e.status && e.status < 500) return res.status(e.status).json({ success: false, code: e.code || undefined, message: e.message });
    console.error(`❌ Proforma ${contexte}:`, e);
    return res.status(500).json({ success: false, message: e.message || 'Erreur sur la proforma' });
};

const jourIso = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

class ProformaController {
    static async liste(req, res) {
        try {
            const { statut, q, limit, offset } = req.query;
            const r = await Proforma.liste(req.workspaceId, { statut, q, limit, offset });
            return res.json({ success: true, ...r });
        } catch (e) {
            return repondreErreur(res, e, 'liste');
        }
    }

    static async get(req, res) {
        try {
            const p = await Proforma.get(req.workspaceId, parseInt(req.params.id, 10) || 0);
            if (!p) return res.status(404).json({ success: false, message: 'Proforma introuvable' });
            return res.json({ success: true, data: p });
        } catch (e) {
            return repondreErreur(res, e, 'lecture');
        }
    }

    static async creer(req, res) {
        try {
            await permissionsDe(req);
            const p = await Proforma.creer(req.workspaceId, ProformaController._corps(req), {
                remise_max: req.permissions?.remise_max ?? null,
                auteur: auteurDe(req),
            });
            return res.status(201).json({ success: true, message: `Proforma ${p.numero_proforma} enregistrée`, data: p });
        } catch (e) {
            return repondreErreur(res, e, 'création');
        }
    }

    static async modifier(req, res) {
        try {
            await permissionsDe(req);
            const p = await Proforma.modifier(req.workspaceId, parseInt(req.params.id, 10) || 0, ProformaController._corps(req), {
                remise_max: req.permissions?.remise_max ?? null,
            });
            return res.json({ success: true, message: 'Proforma modifiée', data: p });
        } catch (e) {
            return repondreErreur(res, e, 'modification');
        }
    }

    /** Sans le droit de modifier les prix : le prix du catalogue s'applique (comme pour une vente) */
    static _corps(req) {
        return { ...req.body, lignes: prixDuCatalogueSiInterdit(req, req.body?.lignes) };
    }

    static async statut(req, res) {
        try {
            const p = await Proforma.changerStatut(req.workspaceId, parseInt(req.params.id, 10) || 0, req.body?.statut, {
                date_validite: req.body?.date_validite || null,
            });
            const libelles = { en_attente: 'remise en attente', refusee: 'marquée refusée', annulee: 'annulée' };
            return res.json({ success: true, message: `Proforma ${libelles[req.body?.statut] || 'mise à jour'}`, data: p });
        } catch (e) {
            return repondreErreur(res, e, 'statut');
        }
    }

    static async envoi(req, res) {
        try {
            await Proforma.noterEnvoi(req.workspaceId, parseInt(req.params.id, 10) || 0);
            return res.json({ success: true });
        } catch (e) {
            return repondreErreur(res, e, 'envoi');
        }
    }

    static async supprimer(req, res) {
        try {
            await Proforma.supprimer(req.workspaceId, parseInt(req.params.id, 10) || 0);
            return res.json({ success: true, message: 'Proforma supprimée' });
        } catch (e) {
            return repondreErreur(res, e, 'suppression');
        }
    }

    /**
     * Le client a confirmé : la proforma devient une vente (au prix de la proforma).
     * On passe par CommandeVenteController.create pour garder exactement les mêmes règles
     * (caisse ouverte, stock suffisant, téléphone, fiche client, notification au patron).
     */
    static async transformer(req, res) {
        const id = parseInt(req.params.id, 10) || 0;
        const ws = req.workspaceId;
        try {
            const p = await Proforma.get(ws, id);
            if (!p) return res.status(404).json({ success: false, message: 'Proforma introuvable' });
            if (p.statut_enregistre === 'acceptee') {
                return res.status(409).json({ success: false, message: `Cette proforma est déjà devenue la vente ${p.numero_commande_vente || ''}`.trim() });
            }
            if (p.statut_enregistre !== 'en_attente') {
                return res.status(409).json({ success: false, message: 'Remettez d’abord la proforma en attente pour la transformer en vente' });
            }
            const retires = p.lignes.filter((l) => l.produit_retire).map((l) => l.nom_produit);
            if (retires.length) {
                return res.status(409).json({ success: false, message: `Produit(s) supprimé(s) du catalogue : ${retires.join(', ')}. Modifiez la proforma.` });
            }
            // Verrou : une seule transformation, même en cas de double appui
            if (!(await Proforma.reserverTransformation(ws, id))) {
                return res.status(409).json({ success: false, message: 'Cette proforma est déjà en cours de transformation' });
            }

            req.body = {
                nomclient: p.nomclient,
                telephone: p.telephone,
                id_client: p.id_client,
                date_commande: jourIso(),
                notes: [`Proforma ${p.numero_proforma}`, p.notes].filter(Boolean).join(' · ').slice(0, 500),
                mode_paiement: 'especes',
                lignes: p.lignes.map((l) => ({
                    id_produit: l.id_produit,
                    id_unite_vente: l.id_unite_vente,
                    nom_unite_vente: l.nom_unite,
                    quantite: l.quantite,
                    quantite_base: l.quantite_base,
                    prix_vente: l.prix_vente,
                    remise: l.remise,
                })),
            };
            req.prixProforma = true; // prix annoncé au client : gardé tel quel

            // Réponse de la création de vente capturée ici
            let statut = 200;
            let corps = null;
            const capture = {
                status(code) { statut = code; return capture; },
                json(obj) { corps = obj; return capture; },
            };
            await CommandeVenteController.create(req, capture);

            if (statut === 201 && corps?.success && corps.data?.id_commande) {
                await Proforma.lierVente(ws, id, corps.data);
                return res.status(201).json({
                    success: true,
                    message: `La proforma ${p.numero_proforma} est devenue la vente ${corps.data.numero_commande || ''}`.trim(),
                    data: { proforma: await Proforma.get(ws, id), vente: corps.data },
                });
            }
            await Proforma.annulerReservation(ws, id);
            return res.status(statut >= 400 ? statut : 400).json(corps || { success: false, message: 'Vente impossible' });
        } catch (e) {
            await Proforma.annulerReservation(ws, id).catch(() => {});
            return repondreErreur(res, e, 'transformation');
        }
    }
}

export default ProformaController;
