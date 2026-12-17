// Services/rappels.js
//
// Rappels : à l'heure choisie, une notification arrive sur le téléphone de la personne concernée
// (le patron, ou l'employé à qui le rappel est confié). Vérifié chaque minute.
//   - un rappel en retard de plus de 12 heures (serveur arrêté, par exemple) n'envoie plus de notification :
//     il reste affiché « en retard » dans la liste ;
//   - chaque date de rappel n'est envoyée qu'une fois (colonne notifie_pour).
import { pool } from '../config/db.js';
import { envoyer, envoyerAuPatron, garder } from './notificationsPush.js';

const RETARD_MAX_HEURES = 12;

/**
 * Prochaine date d'un rappel qui se répète : au moins une fois plus loin (cette fois-ci est faite),
 * et strictement après « apres » (les fois manquées ne s'accumulent pas).
 */
export function prochaineDate(date, repetition, apres = new Date()) {
    const d = new Date(date);
    if (repetition === 'aucune' || Number.isNaN(d.getTime())) return d;
    let garde = 0;
    while ((garde === 0 || d <= apres) && garde < 2000) {
        if (repetition === 'jour') d.setDate(d.getDate() + 1);
        else if (repetition === 'semaine') d.setDate(d.getDate() + 7);
        else if (repetition === 'mois') {
            const jour = d.getDate();
            d.setDate(1);
            d.setMonth(d.getMonth() + 1);
            // 31 janvier -> 28/29 février, pas 3 mars
            const dernier = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
            d.setDate(Math.min(jour, dernier));
        }
        garde += 1;
    }
    return d;
}

/** « 2026-12-16 08:30:00 » (heure locale du serveur = heure d'Abidjan) */
export const versSql = (d) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
};

async function envoyerRappel(r) {
    const message = {
        titre: `Rappel : ${r.titre}`.slice(0, 150),
        texte: (r.note || "C'est l'heure. Touchez pour voir vos rappels.").slice(0, 500),
        donnees: { type: 'rappel', ecran: '/rappels' },
    };
    if (r.pour_type === 'employe' && r.pour_id) {
        const id = await garder(r.id_utilisateur, [{ type_compte: 'employe', id_employe: r.pour_id }], message);
        const [rows] = await pool.query(
            `SELECT jeton FROM appareils_push WHERE id_utilisateur = ? AND type_compte = 'employe' AND id_employe = ? AND actif = 1`,
            [r.id_utilisateur, r.pour_id]
        );
        if (rows.length) await envoyer(rows.map((x) => x.jeton), { ...message, donnees: { ...message.donnees, ...(id ? { id_notification: id } : {}) } });
        return;
    }
    await envoyerAuPatron(r.id_utilisateur, message);
}

/** Rappels arrivés à leur heure : une notification chacun (appelé chaque minute) */
export async function verifierRappels() {
    const [rows] = await pool.query(
        `SELECT * FROM rappels
          WHERE statut = 'a_faire'
            AND date_rappel <= NOW()
            AND date_rappel >= NOW() - INTERVAL ${RETARD_MAX_HEURES} HOUR
            AND (notifie_pour IS NULL OR notifie_pour <> date_rappel)
          ORDER BY date_rappel LIMIT 200`
    );
    for (const r of rows) {
        // Réservation : un seul envoi par date de rappel, même avec plusieurs serveurs
        const [u] = await pool.query(
            `UPDATE rappels SET notifie_pour = date_rappel
              WHERE id_rappel = ? AND date_rappel = ? AND (notifie_pour IS NULL OR notifie_pour <> date_rappel)`,
            [r.id_rappel, r.date_rappel]
        );
        if (!u.affectedRows) continue;
        try { await envoyerRappel(r); } catch (e) { console.warn(`⚠️ [Rappels] ${r.id_rappel} :`, e.message); }
    }
    return rows.length;
}

let minuterie = null;
export function demarrerRappels() {
    if (minuterie) return;
    minuterie = setInterval(() => {
        verifierRappels().catch((e) => console.warn('⚠️ [Rappels] vérification :', e.message));
    }, 60 * 1000);
}

export default { verifierRappels, demarrerRappels, prochaineDate, versSql };
