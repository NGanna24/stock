// controllers/CaisseController.js
import Caisse from '../models/Caisse.js';

const sendError = (res, error, fallback) => {
    console.error('❌', error);
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    return res.status(500).json({
        success: false,
        message: fallback,
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
};

/** Qui agit (compte principal ou employé) — posé par authenticateToken */
const auteur = (req) => ({
    type: req.user?.type === 'employe' ? 'employe' : 'utilisateur',
    id: req.user?.type === 'employe' ? req.user?.id_employe : req.user?.id,
    nom: req.user?.fullname || null,
});

class CaisseController {
    /* GET /api/caisse/courante */
    static async courante(req, res) {
        try {
            const [data, obligatoire, heure_jour] = await Promise.all([
                Caisse.getCourante(req.workspaceId),
                Caisse.estObligatoire(req.workspaceId),
                Caisse.heureJour(req.workspaceId),
            ]);
            res.json({ success: true, data: { ...data, obligatoire, heure_jour } });
        } catch (error) {
            sendError(res, error, "Erreur lors du chargement de la caisse");
        }
    }

    /* GET /api/caisse/reglage  → { obligatoire } */
    static async reglage(req, res) {
        try {
            const [obligatoire, heure_jour] = await Promise.all([Caisse.estObligatoire(req.workspaceId), Caisse.heureJour(req.workspaceId)]);
            res.json({ success: true, data: { obligatoire, heure_jour } });
        } catch (error) {
            sendError(res, error, 'Erreur lors du chargement du réglage de la caisse');
        }
    }

    /* PUT /api/caisse/reglage  { obligatoire }   (le patron seulement) */
    static async definirReglage(req, res) {
        try {
            if (req.user?.type === 'employe') {
                return res.status(403).json({ success: false, message: 'Seul le propriétaire du magasin peut changer ce réglage' });
            }
            // Heure du changement de jour seule (sans toucher à l'obligation)
            if (req.body?.heure_jour !== undefined && req.body?.obligatoire === undefined) {
                const heure_jour = await Caisse.definirHeureJour(req.workspaceId, req.body.heure_jour);
                return res.json({
                    success: true,
                    message: `La journée de caisse commence maintenant à ${heure_jour} h`,
                    data: { obligatoire: await Caisse.estObligatoire(req.workspaceId), heure_jour },
                });
            }
            const obligatoire = await Caisse.definirObligatoire(req.workspaceId, !!req.body?.obligatoire);
            const heure_jour = req.body?.heure_jour !== undefined
                ? await Caisse.definirHeureJour(req.workspaceId, req.body.heure_jour)
                : await Caisse.heureJour(req.workspaceId);
            res.json({
                success: true,
                message: obligatoire ? 'Les ventes demandent maintenant une caisse ouverte' : 'Les ventes sont possibles sans caisse ouverte',
                data: { obligatoire, heure_jour },
            });
        } catch (error) {
            sendError(res, error, "Erreur lors de l'enregistrement du réglage de la caisse");
        }
    }

    /* POST /api/caisse/ouvrir  { fond_initial, note? } */
    static async ouvrir(req, res) {
        try {
            await Caisse.ouvrir({
                id_utilisateur: req.workspaceId,
                fond_initial: req.body?.fond_initial,
                note: req.body?.note,
                par: auteur(req),
            });
            res.status(201).json({ success: true, message: 'Caisse ouverte', data: await Caisse.getCourante(req.workspaceId) });
        } catch (error) {
            sendError(res, error, "Erreur lors de l'ouverture de la caisse");
        }
    }

    /* POST /api/caisse/:id/cloturer  { montant_compte, detail_comptage?, note? } */
    static async cloturer(req, res) {
        try {
            const data = await Caisse.cloturer({
                id_session: parseInt(req.params.id, 10) || 0,
                id_utilisateur: req.workspaceId,
                montant_compte: req.body?.montant_compte,
                detail_comptage: req.body?.detail_comptage || null,
                note: req.body?.note,
                par: auteur(req),
            });
            res.json({ success: true, message: 'Caisse clôturée', data });
        } catch (error) {
            sendError(res, error, 'Erreur lors de la clôture de la caisse');
        }
    }

    /* GET /api/caisse/historique?dateDebut&dateFin   (admin, manager) */
    static async historique(req, res) {
        try {
            res.json({ success: true, data: await Caisse.historique(req.workspaceId, req.query) });
        } catch (error) {
            sendError(res, error, "Erreur lors du chargement de l'historique");
        }
    }

    /* GET /api/caisse/:id   (admin, manager) */
    static async detail(req, res) {
        try {
            res.json({ success: true, data: await Caisse.getById(parseInt(req.params.id, 10) || 0, req.workspaceId) });
        } catch (error) {
            sendError(res, error, 'Erreur lors du chargement de la session');
        }
    }
}

export default CaisseController;
