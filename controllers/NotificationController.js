// controllers/NotificationController.js
// Enregistrement des téléphones pour les notifications push (application Miyo)
// et historique des notifications reçues.
import { pool } from '../config/db.js';
import { envoyer, envoyerResume } from '../Services/notificationsPush.js';

const JETON_VALIDE = /^(Exponent|Expo)PushToken\[[^\]]{10,160}\]$/;

const lireJeton = (req) => String(req.body?.jeton || '').trim();

/** Destinataire connecté : le patron, ou un employé précis. */
const destinataire = (req) => {
    const employe = req.user.type === 'employe';
    return {
        sql: 'id_utilisateur = ? AND type_compte = ? AND (id_employe <=> ?)',
        params: [req.user.id_utilisateur, employe ? 'employe' : 'utilisateur', employe ? (req.user.id_employe || null) : null],
    };
};

const listeIds = (v) => (Array.isArray(v) ? v : [])
    .map(Number).filter((x) => Number.isInteger(x) && x > 0).slice(0, 500);

class NotificationController {
    /* ============================================================
       HISTORIQUE
       ============================================================ */

    /** GET /api/notifications/historique?page=&limit=&filtre=non_lues */
    static async historique(req, res) {
        try {
            const d = destinataire(req);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const nonLues = req.query.filtre === 'non_lues';
            const where = `${d.sql}${nonLues ? ' AND lue = 0' : ''}`;
            const [[c]] = await pool.query(
                `SELECT COUNT(*) AS total, SUM(lue = 0) AS non_lues FROM notifications WHERE ${d.sql}`,
                d.params
            );
            const [[f]] = nonLues
                ? await pool.query(`SELECT COUNT(*) AS total FROM notifications WHERE ${where}`, d.params)
                : [[c]];
            const [lignes] = await pool.query(
                `SELECT id_notification, titre, texte, type, ecran, lue, date_creation
                   FROM notifications WHERE ${where}
                  ORDER BY date_creation DESC, id_notification DESC
                  LIMIT ? OFFSET ?`,
                [...d.params, limit, (page - 1) * limit]
            );
            const total = Number(f.total) || 0;
            return res.json({
                success: true,
                data: {
                    lignes: lignes.map((l) => ({ ...l, lue: !!l.lue })),
                    total,
                    pages: Math.max(1, Math.ceil(total / limit)),
                    page,
                    tout: Number(c.total) || 0,
                    non_lues: Number(c.non_lues) || 0,
                },
            });
        } catch (e) {
            console.error('❌ [Notifications] historique :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** GET /api/notifications/historique/non-lues — pour la pastille du menu */
    static async nonLues(req, res) {
        try {
            const d = destinataire(req);
            const [[c]] = await pool.query(`SELECT COUNT(*) AS nb FROM notifications WHERE ${d.sql} AND lue = 0`, d.params);
            return res.json({ success: true, data: { non_lues: Number(c.nb) || 0 } });
        } catch (e) {
            console.error('❌ [Notifications] non lues :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** POST /api/notifications/historique/lues  { ids? } — sans ids : toutes */
    static async marquerLues(req, res) {
        try {
            const d = destinataire(req);
            const ids = listeIds(req.body?.ids);
            if (Array.isArray(req.body?.ids) && !ids.length) return res.json({ success: true, modifiees: 0 });
            const [r] = ids.length
                ? await pool.query(`UPDATE notifications SET lue = 1 WHERE ${d.sql} AND lue = 0 AND id_notification IN (?)`, [...d.params, ids])
                : await pool.query(`UPDATE notifications SET lue = 1 WHERE ${d.sql} AND lue = 0`, d.params);
            return res.json({ success: true, modifiees: r.affectedRows });
        } catch (e) {
            console.error('❌ [Notifications] marquer lues :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** DELETE /api/notifications/historique/:id */
    static async supprimer(req, res) {
        try {
            const d = destinataire(req);
            const id = parseInt(req.params.id, 10);
            if (!id) return res.status(400).json({ success: false, message: 'Notification invalide' });
            const [r] = await pool.query(`DELETE FROM notifications WHERE ${d.sql} AND id_notification = ?`, [...d.params, id]);
            if (!r.affectedRows) return res.status(404).json({ success: false, message: 'Notification introuvable' });
            return res.json({ success: true });
        } catch (e) {
            console.error('❌ [Notifications] suppression :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** DELETE /api/notifications/historique — vide l'historique du compte connecté */
    static async vider(req, res) {
        try {
            const d = destinataire(req);
            const [r] = await pool.query(`DELETE FROM notifications WHERE ${d.sql}`, d.params);
            return res.json({ success: true, supprimees: r.affectedRows });
        } catch (e) {
            console.error('❌ [Notifications] vider :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /* ============================================================
       TÉLÉPHONES
       ============================================================ */
    /** POST /api/notifications/appareils  { jeton, plateforme } */
    static async enregistrer(req, res) {
        try {
            const jeton = lireJeton(req);
            if (!JETON_VALIDE.test(jeton)) {
                return res.status(400).json({ success: false, message: 'Identifiant de téléphone invalide' });
            }
            const plateforme = String(req.body?.plateforme || '').slice(0, 20) || null;
            const type = req.user.type === 'employe' ? 'employe' : 'utilisateur';
            // Un même téléphone peut changer de compte : on le rattache au compte connecté
            await pool.query(
                `INSERT INTO appareils_push (id_utilisateur, type_compte, id_employe, jeton, plateforme, actif)
                 VALUES (?, ?, ?, ?, ?, 1)
                 ON DUPLICATE KEY UPDATE id_utilisateur = VALUES(id_utilisateur), type_compte = VALUES(type_compte),
                     id_employe = VALUES(id_employe), plateforme = VALUES(plateforme), actif = 1`,
                [req.user.id_utilisateur, type, req.user.id_employe || null, jeton, plateforme]
            );
            return res.json({ success: true });
        } catch (e) {
            console.error('❌ [Push] enregistrement :', e.message);
            return res.status(500).json({ success: false, message: "Impossible d'activer les notifications" });
        }
    }

    /** DELETE /api/notifications/appareils  { jeton } — à la déconnexion */
    static async retirer(req, res) {
        try {
            const jeton = lireJeton(req);
            if (jeton) {
                await pool.query('DELETE FROM appareils_push WHERE jeton = ? AND id_utilisateur = ?', [jeton, req.user.id_utilisateur]);
            }
            return res.json({ success: true });
        } catch (e) {
            console.error('❌ [Push] retrait :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** POST /api/notifications/test  { jeton? } — vérifie que ce téléphone reçoit bien */
    static async tester(req, res) {
        try {
            const jeton = lireJeton(req);
            const [rows] = jeton
                ? await pool.query('SELECT jeton FROM appareils_push WHERE jeton = ? AND id_utilisateur = ? AND actif = 1', [jeton, req.user.id_utilisateur])
                : await pool.query(
                    `SELECT jeton FROM appareils_push WHERE id_utilisateur = ? AND actif = 1
                       AND type_compte = ? AND (id_employe <=> ?)`,
                    [req.user.id_utilisateur, req.user.type === 'employe' ? 'employe' : 'utilisateur', req.user.id_employe || null]
                );
            if (!rows.length) {
                return res.status(404).json({ success: false, message: "Aucun téléphone enregistré pour ce compte. Ouvrez l'application Miyo sur le téléphone et acceptez les notifications." });
            }
            const { envoyes } = await envoyer(rows.map((r) => r.jeton), {
                titre: 'Miyo',
                texte: 'Les notifications fonctionnent sur ce téléphone.',
                donnees: { type: 'test' },
            });
            return res.json({ success: envoyes > 0, envoyes, message: envoyes ? 'Notification envoyée' : "Expo n'a pas accepté l'envoi" });
        } catch (e) {
            console.error('❌ [Push] test :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** POST /api/notifications/test-resume — envoie tout de suite le résumé du jour (patron) */
    static async testerResume(req, res) {
        try {
            if (req.user.type === 'employe') return res.status(403).json({ success: false, message: 'Réservé au propriétaire' });
            const envoyes = await envoyerResume(req.user.id_utilisateur, undefined, true);
            return res.json({ success: envoyes > 0, envoyes });
        } catch (e) {
            console.error('❌ [Push] test résumé :', e.message);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /* ============================================================
       PRÉFÉRENCES : bonjour du matin, fêtes, rappel de caisse
       (les annonces de Miyo arrivent toujours)
       ============================================================ */

    /** Ligne de préférences de la personne connectée */
    static _cle(req) {
        const employe = req.user.type === 'employe';
        return [req.user.id_utilisateur, employe ? 'employe' : 'utilisateur', employe ? (Number(req.user.id_employe) || 0) : 0];
    }

    /** GET /api/notifications/preferences */
    static async preferences(req, res) {
        try {
            const [rows] = await pool.query(
                `SELECT matin, fetes, caisse FROM preferences_notifications
                  WHERE id_utilisateur = ? AND type_compte = ? AND id_employe = ?`,
                NotificationController._cle(req)
            );
            const p = rows[0] || { matin: 1, fetes: 1, caisse: 1 };
            return res.json({ success: true, data: { matin: !!Number(p.matin), fetes: !!Number(p.fetes), caisse: !!Number(p.caisse) } });
        } catch (error) {
            console.error('NotificationController.preferences:', error);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }

    /** PUT /api/notifications/preferences { matin?, fetes?, caisse? } */
    static async modifierPreferences(req, res) {
        try {
            const b = req.body || {};
            const val = (v) => (v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);
            const cle = NotificationController._cle(req);
            const [rows] = await pool.query(
                'SELECT matin, fetes, caisse FROM preferences_notifications WHERE id_utilisateur = ? AND type_compte = ? AND id_employe = ?',
                cle
            );
            const avant = rows[0] || { matin: 1, fetes: 1, caisse: 1 };
            const p = {
                matin: b.matin === undefined ? Number(avant.matin) : val(b.matin),
                fetes: b.fetes === undefined ? Number(avant.fetes) : val(b.fetes),
                caisse: b.caisse === undefined ? Number(avant.caisse) : val(b.caisse),
            };
            await pool.query(
                `INSERT INTO preferences_notifications (id_utilisateur, type_compte, id_employe, matin, fetes, caisse)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE matin = VALUES(matin), fetes = VALUES(fetes), caisse = VALUES(caisse)`,
                [...cle, p.matin, p.fetes, p.caisse]
            );
            return res.json({ success: true, message: 'Préférences enregistrées', data: { matin: !!p.matin, fetes: !!p.fetes, caisse: !!p.caisse } });
        } catch (error) {
            console.error('NotificationController.modifierPreferences:', error);
            return res.status(500).json({ success: false, message: 'Erreur serveur' });
        }
    }
}

export default NotificationController;
