// controllers/RappelController.js
// Rappels (voir Services/rappels.js). Le patron voit et gère tous les rappels de la boutique et peut
// en confier à un employé ; un employé voit ceux qui lui sont confiés et ceux qu'il a créés.
import { pool } from '../config/db.js';
import { prochaineDate, versSql } from '../Services/rappels.js';

const REPETITIONS = ['aucune', 'jour', 'semaine', 'mois'];
const coupe = (v, max) => {
    const t = v === null || v === undefined ? '' : String(v).trim();
    return t ? t.slice(0, max) : null;
};
const refus = (res, message, code = 400) => res.status(code).json({ success: false, message });
const erreur = (res, e, ou) => {
    console.error(`❌ [Rappels] ${ou} :`, e.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
};

const estEmploye = (req) => req.user.type === 'employe';
const moi = (req) => (estEmploye(req) ? Number(req.user.id_employe) || 0 : 0);

/** Condition SQL : les rappels que la personne connectée peut voir */
const visibles = (req) => (estEmploye(req)
    ? { sql: "AND ((pour_type = 'employe' AND pour_id = ?) OR (cree_par_type = 'employe' AND cree_par_id = ?))", params: [moi(req), moi(req)] }
    : { sql: '', params: [] });

/** « 2026-12-16T08:30 » ou « 2026-12-16 08:30 » -> Date (heure locale), ou null */
const lireDate = (v) => {
    const m = String(v || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
    return Number.isNaN(d.getTime()) || d.getMonth() !== Number(m[2]) - 1 ? null : d;
};

async function rappelVisible(req, id) {
    const v = visibles(req);
    const [[r]] = await pool.query(`SELECT * FROM rappels WHERE id_rappel = ? AND id_utilisateur = ? ${v.sql}`,
        [parseInt(id, 10) || 0, req.user.id_utilisateur, ...v.params]);
    return r || null;
}

/** Champs communs à la création et à la modification */
async function lireChamps(req, b) {
    const titre = coupe(b.titre, 150);
    if (!titre) return { erreur: 'Écrivez ce qu’il ne faut pas oublier' };
    const date = lireDate(b.date_rappel);
    if (!date) return { erreur: 'Choisissez le jour et l’heure du rappel' };
    const repetition = REPETITIONS.includes(b.repetition) ? b.repetition : 'aucune';
    let pour = { pour_type: 'utilisateur', pour_id: null, pour_nom: null };
    if (estEmploye(req)) {
        // Un employé crée ses rappels pour lui-même
        pour = { pour_type: 'employe', pour_id: moi(req), pour_nom: coupe(req.user.fullname, 150) };
    } else if (b.pour && b.pour !== 'moi') {
        const [[e]] = await pool.query('SELECT id_employe, fullname FROM employes WHERE id_employe = ? AND id_utilisateur = ? AND actif = 1',
            [parseInt(b.pour, 10) || 0, req.user.id_utilisateur]);
        if (!e) return { erreur: 'Employé introuvable' };
        pour = { pour_type: 'employe', pour_id: e.id_employe, pour_nom: coupe(e.fullname, 150) };
    }
    return { champs: { titre, note: coupe(b.note, 500), date_rappel: versSql(date), repetition, ...pour } };
}

class RappelController {
    /** GET /api/rappels?vue=actifs|faits */
    static async liste(req, res) {
        try {
            const v = visibles(req);
            const faits = req.query.vue === 'faits';
            const [rows] = await pool.query(
                `SELECT * FROM rappels WHERE id_utilisateur = ? ${v.sql}
                    ${faits ? "AND statut = 'fait' AND fait_le >= NOW() - INTERVAL 60 DAY ORDER BY fait_le DESC" : "AND statut = 'a_faire' ORDER BY date_rappel"}
                  LIMIT 500`,
                [req.user.id_utilisateur, ...v.params]
            );
            return res.json({ success: true, data: rows });
        } catch (e) { return erreur(res, e, 'liste'); }
    }

    /** GET /api/rappels/compte → { en_retard, aujourdhui } (pastille du menu) */
    static async compte(req, res) {
        try {
            const v = visibles(req);
            const [[r]] = await pool.query(
                `SELECT SUM(date_rappel <= NOW()) AS en_retard,
                        SUM(date_rappel > NOW() AND DATE(date_rappel) = CURDATE()) AS aujourdhui
                   FROM rappels WHERE id_utilisateur = ? AND statut = 'a_faire' ${v.sql}`,
                [req.user.id_utilisateur, ...v.params]
            );
            return res.json({ success: true, data: { en_retard: Number(r.en_retard) || 0, aujourdhui: Number(r.aujourdhui) || 0 } });
        } catch (e) { return erreur(res, e, 'compte'); }
    }

    /** GET /api/rappels/personnes → employés à qui confier un rappel (patron seulement) */
    static async personnes(req, res) {
        try {
            if (estEmploye(req)) return res.json({ success: true, data: [] });
            const [rows] = await pool.query(
                'SELECT id_employe, fullname FROM employes WHERE id_utilisateur = ? AND actif = 1 ORDER BY fullname',
                [req.user.id_utilisateur]
            );
            return res.json({ success: true, data: rows });
        } catch (e) { return erreur(res, e, 'personnes'); }
    }

    /** POST /api/rappels { titre, note?, date_rappel, repetition?, pour? ('moi' | id_employe) } */
    static async creer(req, res) {
        try {
            const { champs, erreur: e } = await lireChamps(req, req.body || {});
            if (e) return refus(res, e);
            const [r] = await pool.query('INSERT INTO rappels SET ?', [{
                ...champs,
                id_utilisateur: req.user.id_utilisateur,
                cree_par_type: estEmploye(req) ? 'employe' : 'utilisateur',
                cree_par_id: estEmploye(req) ? moi(req) : null,
                cree_par_nom: coupe(req.user.fullname, 150),
            }]);
            return res.status(201).json({ success: true, message: 'Rappel enregistré', data: { id_rappel: r.insertId } });
        } catch (e) { return erreur(res, e, 'creer'); }
    }

    /** PUT /api/rappels/:id (mêmes champs) */
    static async modifier(req, res) {
        try {
            const avant = await rappelVisible(req, req.params.id);
            if (!avant) return refus(res, 'Rappel introuvable', 404);
            const { champs, erreur: e } = await lireChamps(req, req.body || {});
            if (e) return refus(res, e);
            // Un employé ne change pas la personne d'un rappel que le patron lui a confié
            if (estEmploye(req)) { delete champs.pour_type; delete champs.pour_id; delete champs.pour_nom; }
            await pool.query('UPDATE rappels SET ?, statut = \'a_faire\', notifie_pour = NULL WHERE id_rappel = ?', [champs, avant.id_rappel]);
            return res.json({ success: true, message: 'Rappel modifié' });
        } catch (e) { return erreur(res, e, 'modifier'); }
    }

    /**
     * PATCH /api/rappels/:id/fait
     * Une seule fois : le rappel passe « fait ». Qui se répète : il passe à la prochaine date.
     */
    static async fait(req, res) {
        try {
            const r = await rappelVisible(req, req.params.id);
            if (!r) return refus(res, 'Rappel introuvable', 404);
            const par = coupe(req.user.fullname, 150);
            if (r.repetition === 'aucune') {
                await pool.query("UPDATE rappels SET statut = 'fait', fait_le = NOW(), fait_par_nom = ?, nb_faits = nb_faits + 1 WHERE id_rappel = ?", [par, r.id_rappel]);
                return res.json({ success: true, message: 'Rappel fait' });
            }
            const suivante = prochaineDate(r.date_rappel, r.repetition, new Date());
            await pool.query(
                'UPDATE rappels SET date_rappel = ?, notifie_pour = NULL, fait_le = NOW(), fait_par_nom = ?, nb_faits = nb_faits + 1 WHERE id_rappel = ?',
                [versSql(suivante), par, r.id_rappel]
            );
            return res.json({ success: true, message: 'Fait. Prochain rappel noté', data: { date_rappel: versSql(suivante) } });
        } catch (e) { return erreur(res, e, 'fait'); }
    }

    /** PATCH /api/rappels/:id/reporter { minutes } ou { date_rappel } — remet aussi à faire un rappel fait */
    static async reporter(req, res) {
        try {
            const r = await rappelVisible(req, req.params.id);
            if (!r) return refus(res, 'Rappel introuvable', 404);
            let date = null;
            const minutes = parseInt(req.body?.minutes, 10);
            if (minutes > 0) date = new Date(Date.now() + Math.min(minutes, 60 * 24 * 365) * 60000);
            else date = lireDate(req.body?.date_rappel);
            if (!date) return refus(res, 'Choisissez quand être rappelé');
            await pool.query("UPDATE rappels SET date_rappel = ?, statut = 'a_faire', notifie_pour = NULL WHERE id_rappel = ?", [versSql(date), r.id_rappel]);
            return res.json({ success: true, message: 'Rappel reporté', data: { date_rappel: versSql(date) } });
        } catch (e) { return erreur(res, e, 'reporter'); }
    }

    /** DELETE /api/rappels/:id */
    static async supprimer(req, res) {
        try {
            const r = await rappelVisible(req, req.params.id);
            if (!r) return refus(res, 'Rappel introuvable', 404);
            await pool.query('DELETE FROM rappels WHERE id_rappel = ?', [r.id_rappel]);
            return res.json({ success: true, message: 'Rappel supprimé' });
        } catch (e) { return erreur(res, e, 'supprimer'); }
    }
}

export default RappelController;
